/**
 * sign-in-notify — one shared service so the website, web app and mobile app
 * all produce the exact same sign-in notification email.
 *
 * WHY THIS EXISTS
 * ---------------
 * Management wanted to know whenever anyone signs in - from the staff web
 * app, the public member portal, or the mobile app - with enough device
 * detail to spot a sign-in that is not theirs. Doing that per platform would
 * drift into three different email formats; this module is the single place
 * that builds and sends the mail, so every platform produces identical
 * output (the platform only supplies its `source` and device fields).
 *
 * DESIGN NOTES
 * - Never throws: a broken notification must never break a sign-in. Every
 *   path is wrapped and the whole call is capped by a hard budget (see
 *   NOTIFY_BUDGET_MS), so login latency is bounded even if SMTP hangs.
 * - Awaiting the send inside authorize()/the portal route is deliberate:
 *   on serverless (Netlify) work that is not awaited can be frozen before
 *   the mail leaves, and "email sent" is the whole point of the feature.
 * - Settings live in AppSetting (Settings page -> "Sign-in Alerts" tab),
 *   SMTP comes from the same database settings the Email tab uses, with the
 *   ALERT_SMTP_* environment fallback borrowed from alerts.ts so a database
 *   outage degrades to "no mail" instead of "login broken".
 * - GDPR posture: the IP is masked in the email by default (last octet /
 *   hextet zeroed) unless signin_notify_full_ip is turned on. Location is
 *   approximate (city-level, from a best-effort HTTPS IP geolocation lookup)
 *   and simply reads "unavailable" when the lookup fails or the IP is
 *   private. No passwords, tokens or session data are ever included.
 * - Throttled in-process: the same (username, source, IP) inside
 *   SIGN_IN_NOTIFY_THROTTLE_SECONDS (default 60s) collapses to one mail, so
 *   double-submits, parallel tabs or a retry loop cannot spam the inbox.
 *   The state is per warm instance - best effort, same as the login rate
 *   limiter in auth-options.ts.
 */
import nodemailer from "nodemailer"
import prisma from "@/lib/prisma"

export type SignInSource = "web" | "web-app" | "mobile"

export interface SignInEvent {
  /** Username / member code / account ID of whoever signed in. */
  username: string
  /** Display name (staff full name, member farmer name) when known. */
  displayName?: string
  /** Email address when the platform knows it (staff accounts have none). */
  email?: string
  /** Staff role, when the caller knows it. */
  role?: string
  /** Where the sign-in came from: website, web app or mobile app. */
  source: SignInSource
  /** Raw client IP - masked at render time unless full-IP is enabled. */
  ip?: string
  /** User-Agent: browser/OS for web, device model/app UA for mobile. */
  userAgent?: string
  /** IANA timezone reported by the client when available. */
  timezone?: string
  /** Extra device details (device name, model, OS, app version, ID...). */
  device?: Record<string, string | undefined>
  /** Failure emails only: why the attempt was rejected. */
  reason?: string
}

export interface NotifyResult {
  sent: boolean
  skipped?:
    | "disabled"
    | "throttled"
    | "no-recipient"
    | "no-smtp"
    | "no-username"
    | "error"
  recipient?: string
}

/** AppSetting keys written by the Settings -> Sign-in Alerts tab. */
export const SIGN_IN_NOTIFY_SETTING_KEYS = {
  enabled: "signin_notify_enabled",
  failedEnabled: "signin_notify_failed_enabled",
  recipient: "signin_notify_recipient",
  fullIp: "signin_notify_full_ip",
} as const

/**
 * Hard cap on the whole notify() call so login latency stays bounded.
 *
 * 6s, not 3s: the very first sign-in after a cold start pays the Prisma pool
 * setup, the geo lookup and the SMTP handshake in one shot, and a 3s cap was
 * observed abandoning that first alert (measured live: first probe hit the
 * cap, the warm retry delivered). It must also stay above GEO_TIMEOUT_MS +
 * SMTP_TIMEOUT_MS, otherwise the budget always wins and the inner timeouts
 * are dead code. Worst case is still bounded; a warm send is ~1s.
 */
const NOTIFY_BUDGET_MS = 6000
const GEO_TIMEOUT_MS = 1500
const SMTP_TIMEOUT_MS = 4000
const GEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_THROTTLE_SECONDS = 60

/* ---------------------------------------------------------------------------
 * Header / payload helpers (shared by NextAuth, the portal route and the
 * mobile endpoint so every platform extracts the same fields the same way).
 * ------------------------------------------------------------------------- */

/** Case-insensitive header read that works for Headers and plain records. */
function readHeader(
  headers: Headers | Record<string, unknown> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined
  const h = headers as Headers & Record<string, unknown>
  let value: unknown
  if (typeof h.get === "function") value = h.get(name)
  else value = h[name] ?? h[name.toLowerCase()]
  if (typeof value === "string" && value.trim()) return value.trim()
  return undefined
}

export function ipFromHeaders(
  headers: Headers | Record<string, unknown> | undefined
): string | undefined {
  const forwarded = readHeader(headers, "x-forwarded-for")
  if (forwarded) return forwarded.split(",")[0].trim()
  return readHeader(headers, "x-real-ip")
}

export function uaFromHeaders(
  headers: Headers | Record<string, unknown> | undefined
): string | undefined {
  return readHeader(headers, "user-agent")
}

function normalizeSource(raw: unknown): SignInSource {
  const value = String(raw || "").toLowerCase()
  if (["mobile", "mobile-app", "mobile_app", "app", "android", "ios"].includes(value)) {
    return "mobile"
  }
  if (["web-app", "web_app", "webapp", "dashboard", "admin"].includes(value)) {
    return "web-app"
  }
  return "web"
}

/**
 * Pull device details out of a payload.
 *
 * `allowUnknown` is false for NextAuth credentials, where the payload also
 * contains the password: only the explicit whitelist below is ever read, so
 * a secret can never leak into the email. Trusted payloads (the mobile
 * endpoint's dedicated `device` object) may pass extra fields through.
 */
function collectDevice(
  fields: Record<string, unknown> | undefined,
  allowUnknown = false
): Record<string, string> {
  const device: Record<string, string> = {}
  if (!fields) return device
  const labels: Array<[string, string]> = [
    ["deviceName", "Device name"],
    ["model", "Device model"],
    ["deviceModel", "Device model"],
    ["os", "OS"],
    ["osVersion", "OS version"],
    ["appVersion", "App version"],
    ["deviceId", "Device ID"],
  ]
  const usedKeys = new Set<string>()
  const usedLabels = new Set<string>()
  for (const [key, label] of labels) {
    const value = fields[key]
    if (typeof value === "string" && value.trim() && !usedKeys.has(key) && !usedLabels.has(label)) {
      device[label] = value.trim()
      usedKeys.add(key)
      usedLabels.add(label)
    }
  }
  if (allowUnknown) {
    // Never forward auth material even from a "trusted" payload.
    const forbidden = new Set([
      "username",
      "password",
      "csrfToken",
      "callbackUrl",
      "json",
      "redirect",
      "source",
      "timezone",
    ])
    for (const [key, value] of Object.entries(fields)) {
      if (usedKeys.has(key) || forbidden.has(key)) continue
      if (typeof value === "string" && value.trim()) {
        const label = key.charAt(0).toUpperCase() + key.slice(1)
        if (!usedLabels.has(label)) {
          device[label] = value.trim()
          usedLabels.add(label)
        }
      }
    }
  }
  return device
}

/**
 * Build an event from a NextAuth authorize() call: `credentials` IS the full
 * POST body (next-auth core: `const credentials = body`), so any extra field
 * a client puts in signIn("credentials", {...}) - source, timezone, device
 * details - arrives here, while IP/User-Agent come from the request headers.
 */
export function eventFromCredentials(
  credentials: Record<string, unknown> | undefined,
  headers: Headers | Record<string, unknown> | undefined,
  username: string,
  extra: Partial<SignInEvent> = {}
): SignInEvent {
  const device = collectDevice(credentials)
  return {
    username,
    source: normalizeSource(credentials?.source),
    ip: ipFromHeaders(headers),
    userAgent: uaFromHeaders(headers),
    timezone:
      typeof credentials?.timezone === "string" ? credentials.timezone : undefined,
    device: Object.keys(device).length ? device : undefined,
    ...extra,
  }
}

/** Build an event for route handlers (member portal, mobile endpoint). */
export function eventFromHeaders(
  headers: Headers | Record<string, unknown> | undefined,
  username: string,
  extra: Partial<SignInEvent> = {}
): SignInEvent {
  return {
    username,
    source: extra.source ?? "web",
    ip: ipFromHeaders(headers),
    userAgent: uaFromHeaders(headers),
    ...extra,
  }
}

/* ---------------------------------------------------------------------------
 * Formatting
 * ------------------------------------------------------------------------- */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/** GDPR-friendly IP for display: 203.0.113.42 -> 203.0.113.0 */
export function maskIp(ip: string | undefined): string {
  if (!ip || !ip.trim() || ip === "unknown") return "unknown"
  const trimmed = ip.trim()
  if (trimmed.includes(":")) {
    const parts = trimmed.split(":")
    const last = parts.length - 1
    parts[last] = parts[last] && parts[last].length > 1 ? "0" : ""
    return parts.join(":")
  }
  const octets = trimmed.split(".")
  if (octets.length === 4) octets[3] = "0"
  return octets.join(".")
}

function displayIp(ip: string | undefined, full: boolean): string {
  if (!ip || !ip.trim() || ip === "unknown") return "unknown"
  return full ? ip.trim() : maskIp(ip)
}

function sourceLabel(source: SignInSource): string {
  switch (source) {
    case "web":
      return "Website (member portal)"
    case "web-app":
      return "Web application (staff dashboard)"
    case "mobile":
      return "Mobile application"
    default:
      return String(source)
  }
}

function serverTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

function formatWhen(timezone: string | undefined): { local: string; tz: string; utc: string } {
  const tz = timezone || serverTimeZone()
  const now = new Date()
  let local: string
  try {
    local = new Intl.DateTimeFormat("en-GB", {
      dateStyle: "full",
      timeStyle: "medium",
      timeZone: tz,
    }).format(now)
  } catch {
    local = now.toISOString()
  }
  return { local, tz, utc: now.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC") }
}

/* ---------------------------------------------------------------------------
 * Settings + SMTP resolution (one database read feeds both)
 * ------------------------------------------------------------------------- */

async function readSettings(): Promise<Record<string, string>> {
  try {
    const rows = await prisma.appSetting.findMany()
    const settings: Record<string, string> = {}
    rows.forEach((r) => {
      settings[r.settingKey] = r.settingValue || ""
    })
    return settings
  } catch {
    // Database unreachable: fall through to environment fallbacks below.
    return {}
  }
}

interface ResolvedConfig {
  enabled: boolean
  failedEnabled: boolean
  fullIp: boolean
  recipient: string
  smtp: { host: string; port: number; user: string; pass: string; from: string } | null
}

function resolveConfig(settings: Record<string, string>): ResolvedConfig {
  // Enabled by default; the Settings toggle (or SIGN_IN_NOTIFY_ENABLED=0)
  // turns it off.
  const enabled =
    settings[SIGN_IN_NOTIFY_SETTING_KEYS.enabled] !== "false" &&
    process.env.SIGN_IN_NOTIFY_ENABLED !== "0"
  const failedEnabled =
    settings[SIGN_IN_NOTIFY_SETTING_KEYS.failedEnabled] === "true" ||
    process.env.SIGN_IN_NOTIFY_FAILED_ENABLED === "1"
  const fullIp =
    settings[SIGN_IN_NOTIFY_SETTING_KEYS.fullIp] === "true" ||
    process.env.SIGN_IN_NOTIFY_FULL_IP === "1"

  // Recipient: dedicated setting -> report recipients -> From address ->
  // environment fallbacks (same chain philosophy as alerts.ts).
  const recipient = [
    settings[SIGN_IN_NOTIFY_SETTING_KEYS.recipient],
    settings.report_recipients_to,
    settings.email_from,
    process.env.SIGN_IN_NOTIFY_EMAIL,
    process.env.REPORT_RECIPIENTS_TO,
    process.env.ALERT_TO,
  ]
    .map((value) => (value || "").trim())
    .find((value) => value) || ""

  // SMTP from the database first (Settings -> Email), then environment.
  let smtp: ResolvedConfig["smtp"] = null
  if (settings.email_user && settings.email_password) {
    smtp = {
      host: settings.email_host || "smtp.gmail.com",
      port: Number(settings.email_port) || 465,
      user: settings.email_user,
      pass: settings.email_password,
      from: settings.email_from || settings.email_user,
    }
  } else {
    const host = process.env.ALERT_SMTP_HOST || process.env.SMTP_HOST
    const user = process.env.ALERT_SMTP_USER || process.env.SMTP_USER
    const pass = process.env.ALERT_SMTP_PASS || process.env.SMTP_PASS
    if (host && user && pass) {
      smtp = {
        host,
        port: Number(process.env.ALERT_SMTP_PORT || process.env.SMTP_PORT) || 465,
        user,
        pass,
        from: process.env.ALERT_SMTP_FROM || process.env.SMTP_FROM || user,
      }
    }
  }

  return { enabled, failedEnabled, fullIp, recipient, smtp }
}

/* ---------------------------------------------------------------------------
 * IP geolocation (best effort, cached, HTTPS, never blocking beyond budget)
 * ------------------------------------------------------------------------- */

interface GeoInfo {
  city?: string
  region?: string
  country?: string
}

const geoCache = new Map<string, { at: number; info: GeoInfo | null }>()

function isPrivateIp(ip: string): boolean {
  return (
    ip === "::1" ||
    ip === "127.0.0.1" ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    ip.startsWith("169.254.") ||
    ip.startsWith("fc") ||
    ip.startsWith("fd") ||
    ip.startsWith("fe80")
  )
}

async function lookupGeo(ip: string | undefined): Promise<GeoInfo | null> {
  if (!ip || ip === "unknown" || isPrivateIp(ip)) return null
  const cached = geoCache.get(ip)
  if (cached && Date.now() - cached.at < GEO_CACHE_TTL_MS) return cached.info

  let info: GeoInfo | null = null
  try {
    // ipwho.is: HTTPS, no API key, city-level accuracy - good enough for
    // "approximate location" and nothing more precise is stored or sent.
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
      signal: AbortSignal.timeout(GEO_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    })
    if (res.ok) {
      const data = (await res.json()) as {
        success?: boolean
        city?: string
        region?: string
        country?: string
      }
      if (data && data.success !== false) {
        info = {
          city: data.city || undefined,
          region: data.region || undefined,
          country: data.country || undefined,
        }
      }
    }
  } catch {
    info = null
  }
  geoCache.set(ip, { at: Date.now(), info })
  if (geoCache.size > 500) {
    const oldest = geoCache.keys().next().value
    if (oldest) geoCache.delete(oldest)
  }
  return info
}

/* ---------------------------------------------------------------------------
 * Throttling
 * ------------------------------------------------------------------------- */

const recentEvents = new Map<string, number>()

function throttleKey(kind: string, ev: SignInEvent): string {
  return `${kind}|${ev.source}|${ev.username}|${ev.ip || ""}`
}

function shouldThrottle(kind: string, ev: SignInEvent): boolean {
  const key = throttleKey(kind, ev)
  const now = Date.now()
  let seconds = DEFAULT_THROTTLE_SECONDS
  // Empty string counts as unset (Number("") is 0, which would silently
  // disable throttling).
  const raw = process.env.SIGN_IN_NOTIFY_THROTTLE_SECONDS
  const env = raw === undefined || raw === "" ? NaN : Number(raw)
  if (Number.isFinite(env) && env >= 0) seconds = env
  if (seconds === 0) return false

  const last = recentEvents.get(key)
  recentEvents.set(key, now)
  if (recentEvents.size > 1000) {
    for (const [k, at] of recentEvents) {
      if (now - at > seconds * 1000) recentEvents.delete(k)
    }
  }
  return last !== undefined && now - last < seconds * 1000
}

/* ---------------------------------------------------------------------------
 * Email rendering (identical for every platform)
 * ------------------------------------------------------------------------- */

function deviceRows(ev: SignInEvent): Array<[string, string]> {
  const rows: Array<[string, string]> = []
  if (ev.role) rows.push(["Role", ev.role])
  if (ev.userAgent) rows.push(["User agent", ev.userAgent])
  if (ev.device) {
    for (const [key, value] of Object.entries(ev.device)) {
      if (value) rows.push([key, value])
    }
  }
  return rows
}

async function renderSuccessEmail(
  ev: SignInEvent,
  geo: GeoInfo | null,
  fullIp: boolean
): Promise<{ subject: string; text: string; html: string }> {
  const when = formatWhen(ev.timezone)
  const ipDisplay = displayIp(ev.ip, fullIp)
  const location = geo
    ? [geo.city, geo.region, geo.country].filter(Boolean).join(", ") || "approximate area"
    : "unavailable"

  const subject = `KAFS sign-in alert: ${ev.username} via ${sourceLabel(ev.source)}`
  const lines = [
    "A sign-in was recorded on KAFS SACCO Management System.",
    "",
    `User:            ${ev.displayName || ev.username}`,
    `Username:        ${ev.username}`,
    `Email:           ${ev.email || "not on file"}`,
    ev.role ? `Role:            ${ev.role}` : null,
    `Platform/source: ${sourceLabel(ev.source)}`,
    `Signed in at:    ${when.local} (${when.tz})`,
    `UTC:             ${when.utc}`,
    `IP address:      ${ipDisplay}`,
    `Location:        ${location}`,
    "",
    "Device details:",
    ...deviceRows(ev).map(([k, v]) => `  - ${k}: ${v}`),
    "",
    "This is an automated security notification from KAFS. No action is required.",
  ].filter((line): line is string => line !== null)
  const text = lines.join("\n")

  const deviceHtml = deviceRows(ev)
    .map(([k, v]) => `<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">${escapeHtml(k)}</th><td style="padding:4px 0">${escapeHtml(v)}</td></tr>`)
    .join("")

  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#111;margin:0;padding:16px">
<h2 style="margin:0 0 4px;font-size:18px">Sign-in recorded</h2>
<p style="margin:0 0 12px;color:#6b7280">A sign-in was recorded on KAFS SACCO Management System.</p>
<table cellpadding="0" style="border-collapse:collapse;font-size:14px">
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">User</th><td style="padding:4px 0">${escapeHtml(ev.displayName || ev.username)}</td></tr>
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">Username</th><td style="padding:4px 0">${escapeHtml(ev.username)}</td></tr>
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">Email</th><td style="padding:4px 0">${escapeHtml(ev.email || "not on file")}</td></tr>
${ev.role ? `<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">Role</th><td style="padding:4px 0">${escapeHtml(ev.role)}</td></tr>` : ""}
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">Platform / source</th><td style="padding:4px 0">${escapeHtml(sourceLabel(ev.source))}</td></tr>
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">Signed in at</th><td style="padding:4px 0">${escapeHtml(when.local)} (${escapeHtml(when.tz)})</td></tr>
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">UTC</th><td style="padding:4px 0">${escapeHtml(when.utc)}</td></tr>
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">IP address</th><td style="padding:4px 0">${escapeHtml(ipDisplay)}</td></tr>
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">Location</th><td style="padding:4px 0">${escapeHtml(location)}</td></tr>
${deviceHtml}
</table>
<p style="color:#9ca3af;font-size:12px;margin-top:16px">Automated security notification from KAFS. No action is required.</p>
</body></html>`

  return { subject, text, html }
}

function renderFailureEmail(
  ev: SignInEvent,
  fullIp: boolean
): { subject: string; text: string; html: string } {
  const when = formatWhen(ev.timezone)
  const reason = ev.reason || "invalid credentials"
  const subject = `KAFS failed sign-in: ${ev.username} via ${sourceLabel(ev.source)}`
  const text = [
    "A failed sign-in attempt was recorded on KAFS SACCO Management System.",
    "",
    `Attempted user:  ${ev.username}`,
    `Email:           ${ev.email || "not on file"}`,
    `Platform/source: ${sourceLabel(ev.source)}`,
    `Time:            ${when.local} (${when.tz})`,
    `UTC:             ${when.utc}`,
    `IP address:      ${displayIp(ev.ip, fullIp)}`,
    `Result:          ${reason}`,
    "",
    "Device details:",
    ...deviceRows(ev).map(([k, v]) => `  - ${k}: ${v}`),
    "",
    "If this was you and the password was mistyped, no action is needed.",
    "If you do not recognise this attempt, reset your password and contact the administrator.",
  ].join("\n")

  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#111;margin:0;padding:16px">
<h2 style="margin:0 0 4px;font-size:18px">Failed sign-in attempt</h2>
<table cellpadding="0" style="border-collapse:collapse;font-size:14px">
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">Attempted user</th><td style="padding:4px 0">${escapeHtml(ev.username)}</td></tr>
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">Email</th><td style="padding:4px 0">${escapeHtml(ev.email || "not on file")}</td></tr>
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">Platform / source</th><td style="padding:4px 0">${escapeHtml(sourceLabel(ev.source))}</td></tr>
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">Time</th><td style="padding:4px 0">${escapeHtml(when.local)} (${escapeHtml(when.tz)})</td></tr>
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">IP address</th><td style="padding:4px 0">${escapeHtml(displayIp(ev.ip, fullIp))}</td></tr>
<tr><th align="left" style="padding:4px 12px 4px 0;color:#6b7280">Result</th><td style="padding:4px 0">${escapeHtml(reason)}</td></tr>
</table>
<p style="color:#9ca3af;font-size:12px;margin-top:16px">If this was you and the password was mistyped, no action is needed. If you do not recognise this attempt, reset your password and contact the administrator.</p>
</body></html>`

  return { subject, text, html }
}

/* ---------------------------------------------------------------------------
 * Sending
 * ------------------------------------------------------------------------- */

async function sendMail(
  smtp: NonNullable<ResolvedConfig["smtp"]>,
  to: string,
  subject: string,
  text: string,
  html: string
): Promise<void> {
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465,
    auth: { user: smtp.user, pass: smtp.pass },
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
  })
  await transport.sendMail({
    from: `"KAFS SACCO" <${smtp.from}>`,
    to,
    subject,
    text,
    html,
    headers: { "X-KAFS-MIS-Notification": "sign-in" },
  })
}

/** Best-effort audit line so the Audit Trail page shows the alert went out. */
async function auditNotification(ev: SignInEvent, recipient: string, kind: string): Promise<void> {
  try {
    await prisma.auditTrail.create({
      data: {
        actionType: "SECURITY",
        tableName: "User",
        description: `Sign-in ${kind} notification emailed to ${recipient} (${sourceLabel(ev.source)})`,
        ipAddress: ev.ip && ev.ip !== "unknown" ? ev.ip : null,
      },
    })
  } catch {
    // Auditing must never fail a sign-in - same contract as auditLockout().
  }
}

export interface NotifyOptions {
  /** Skip the duplicate throttle (used by the settings "send test" button). */
  bypassThrottle?: boolean
  /** Send even when the feature is toggled off (test button only). */
  bypassEnabled?: boolean
}

/**
 * Send the shared sign-in notification. Safe to call from any platform and
 * safe to await: never throws, throttles duplicates, hard-capped in time.
 *
 * Returns `{ sent: true, recipient }` only when the mail server accepted
 * the message, so callers/tests can report the real outcome.
 */
export async function notifySignIn(
  ev: SignInEvent,
  kind: "success" | "failure" = "success",
  options: NotifyOptions = {}
): Promise<NotifyResult> {
  let budgetTimer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<NotifyResult>((resolve) => {
    budgetTimer = setTimeout(() => resolve({ sent: false, skipped: "error" }), NOTIFY_BUDGET_MS)
  })
  try {
    return await Promise.race([runNotify(ev, kind, options), budget])
  } finally {
    // Clear the safety timer once the race settles, otherwise every sign-in
    // would leave a timer holding the process open for up to 3 more seconds.
    if (budgetTimer) clearTimeout(budgetTimer)
  }
}

async function runNotify(
  ev: SignInEvent,
  kind: "success" | "failure",
  options: NotifyOptions
): Promise<NotifyResult> {
  try {
    if (!ev.username) return { sent: false, skipped: "no-username" }

    const settings = await readSettings()
    const config = resolveConfig(settings)

    if (!options.bypassEnabled) {
      if (kind === "success" && !config.enabled) return { sent: false, skipped: "disabled" }
      if (kind === "failure" && !config.failedEnabled) return { sent: false, skipped: "disabled" }
    }
    if (!config.recipient) return { sent: false, skipped: "no-recipient" }
    if (!config.smtp) return { sent: false, skipped: "no-smtp" }
    if (!options.bypassThrottle && shouldThrottle(kind, ev)) {
      return { sent: false, skipped: "throttled" }
    }

    // Location only for successful sign-ins (keeps failure mails fast and
    // avoids a third-party lookup for every typo).
    const geo = kind === "success" ? await lookupGeo(ev.ip) : null
    const mail =
      kind === "success"
        ? await renderSuccessEmail(ev, geo, config.fullIp)
        : renderFailureEmail(ev, config.fullIp)

    await sendMail(config.smtp, config.recipient, mail.subject, mail.text, mail.html)
    console.log(
      `[sign-in-notify] ${kind} notification for ${ev.username} (${sourceLabel(ev.source)}) -> ${config.recipient}`
    )
    await auditNotification(ev, config.recipient, kind)
    return { sent: true, recipient: config.recipient }
  } catch (err) {
    // Never throw into the caller: a notification problem must not fail a
    // sign-in (same rule as sendFailureAlert in alerts.ts).
    console.warn("[sign-in-notify] failed to send notification:", err)
    return { sent: false, skipped: "error" }
  }
}
