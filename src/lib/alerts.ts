import nodemailer from "nodemailer"
import prisma from "@/lib/prisma"

/**
 * Failure alerting for the scheduled report crons.
 *
 * WHY THIS EXISTS
 * ---------------
 * Before this, a failed report only wrote to the audit trail and returned
 * 500. Nobody was told. On 2026-12-02 the database was unreachable, the
 * daily report died, and it went unnoticed until someone read the logs.
 *
 * The important subtlety: SMTP settings normally live IN the database
 * (see getSmtpConfig in lib/email.ts). On a database outage that means the
 * normal email path is dead too - so an alert built on it would fail at
 * exactly the moment it is most needed. This module therefore resolves its
 * configuration in two steps:
 *
 *   1. the database (keeps recipients/settings in sync with the admin UI)
 *   2. environment variables (works while the database is down)
 *
 * ALERT_SMTP_* / ALERT_TO must be set in Vercel for step 2 to work.
 *
 * Every path is wrapped so this can never throw into the caller: a broken
 * alert must not turn a report failure into a harder failure.
 */

interface AlertConfig {
  host: string
  port: number
  user: string
  pass: string
  from: string
  to: string
  cc?: string
}

async function resolveConfig(forceEnv = false): Promise<AlertConfig | null> {
  // Step 1: live settings from the database.
  // forceEnv skips this so the fallback can be exercised on demand - without
  // it there would be no way to prove the env path works before an outage.
  if (!forceEnv) {
    try {
      const rows = await prisma.appSetting.findMany()
      const s: Record<string, string> = {}
      rows.forEach((r) => {
        s[r.settingKey] = r.settingValue || ""
      })
      if (s.email_user && s.email_password && s.report_recipients_to) {
        return {
          host: s.email_host || "smtp.gmail.com",
          port: Number(s.email_port) || 465,
          user: s.email_user,
          pass: s.email_password,
          from: s.email_from || s.email_user,
          to: s.report_recipients_to,
          cc: s.report_recipients_cc || undefined,
        }
      }
    } catch {
      // Database unreachable - that is precisely the case we must survive.
    }
  }

  // Step 2: environment fallback.
  const host = process.env.ALERT_SMTP_HOST
  const user = process.env.ALERT_SMTP_USER
  const pass = process.env.ALERT_SMTP_PASS
  const to = process.env.ALERT_TO
  if (!host || !user || !pass || !to) return null

  return {
    host,
    port: Number(process.env.ALERT_SMTP_PORT) || 465,
    user,
    pass,
    from: process.env.ALERT_SMTP_FROM || user,
    to,
    cc: process.env.ALERT_CC || undefined,
  }
}

export interface ReportFailure {
  /** "Daily report", "Weekly report", ... */
  report: string
  /** What went wrong - an Error, a message, or a send failure. */
  error: unknown
  /** When it was attempted (ISO string). */
  when: string
}

/**
 * Notify the report recipients that a scheduled report failed.
 * Never throws. Returns true only when the alert was actually accepted
 * by the mail server, so callers can log the outcome.
 */
export async function sendFailureAlert(
  failure: ReportFailure,
  options: { forceEnv?: boolean } = {}
): Promise<boolean> {
  try {
    const config = await resolveConfig(options.forceEnv)
    if (!config) {
      console.error(
        `[alert] Cannot send failure alert - no SMTP config in database or environment. ${failure.report} failed: ${describe(failure.error)}`
      )
      return false
    }

    const transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.port === 465,
      auth: { user: config.user, pass: config.pass },
    })

    const subject = `⚠️ KAFS ${failure.report} FAILED - ${failure.when}`
    const html = `
      <div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden">
        <div style="background:#dc2626;color:#fff;padding:16px 20px">
          <h2 style="margin:0;font-size:18px">⚠️ ${escapeHtml(failure.report)} failed</h2>
        </div>
        <div style="padding:20px">
          <p style="margin-top:0">The scheduled <strong>${escapeHtml(failure.report.toLowerCase())}</strong> did not go out.</p>
          <table style="width:100%;border-collapse:collapse;font-size:14px">
            <tr><td style="padding:6px 0;color:#6b7280;width:110px">Attempted</td><td style="padding:6px 0">${escapeHtml(failure.when)}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">Error</td><td style="padding:6px 0;color:#dc2626;font-family:monospace;word-break:break-word">${escapeHtml(describe(failure.error))}</td></tr>
          </table>
          <p style="margin-bottom:0;font-size:13px;color:#6b7280">
            This alert was raised automatically by the KAFS report scheduler.
            The system will try again on the next scheduled run.
          </p>
        </div>
      </div>`

    await transporter.sendMail({
      from: config.from,
      to: config.to,
      cc: config.cc,
      subject,
      html,
      text: `${failure.report} failed at ${failure.when}: ${describe(failure.error)}`,
    })

    console.log(`[alert] Failure alert sent for ${failure.report}`)
    return true
  } catch (alertError) {
    // Never let an alerting problem mask or escalate the original failure.
    console.error("[alert] Failed to deliver failure alert:", alertError)
    return false
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}
