import type { NextAuthOptions } from "next-auth"
import Credentials from "next-auth/providers/credentials"
import bcrypt from "bcryptjs"
import prisma from "@/lib/prisma"
import { authError } from "@/lib/auth-errors"
import { eventFromCredentials, notifySignIn } from "@/lib/sign-in-notify"

declare module "next-auth" {
  interface User {
    id: string
    username: string
    fullName: string
    role: string
  }

  interface Session {
    user: {
      id: string
      username: string
      fullName: string
      role: string
      name: string
      email: string | null
      image: string | null
    }
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    id: string
    username: string
    fullName: string
    role: string
  }
}

export const authOptions: NextAuthOptions = {
  providers: [
    Credentials({
      credentials: {
        username: { label: "Username", type: "text" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials, req) {
        if (!credentials?.username || !credentials?.password) {
          return null
        }

        const now = Date.now()
        const ip = clientIp(req?.headers)
        const username = String(credentials.username)
        // Rate-limit keys are normalised (trimmed + lowercased) so casing and
        // whitespace cannot be used to dodge the counter.
        const accountKey = `account:${username.trim().toLowerCase()}`
        const ipKey = `ip:${ip}`

        // Refuse BEFORE touching the database if this key is already locked.
        const locked = lockoutMessage(accountKey, ipKey, now)
        if (locked) {
          await auditLockout(locked, ip)
          // A blocked attempt is still a failed sign-in: report it through
          // the shared mailer (only when "failed sign-ins" is enabled in
          // Settings -> Sign-in Alerts; throttling collapses repeat hits).
          await notifySignIn(
            { ...eventFromCredentials(credentials, req?.headers, username), reason: locked },
            "failure"
          )
          throw authError(locked)
        }

        const result = await verifyCredentials(username, credentials.password)

        // A database/bcrypt failure is not the caller's fault and must not
        // count towards a lockout (otherwise a DB blip would lock everyone).
        if (result.status === "error") {
          console.error("Auth error:", result.error)
          return null
        }

        if (result.status === "ok") {
          // A correct password clears the slate: a member of staff who
          // mistyped a few times should not inherit a half-spent window.
          loginFailures.delete(accountKey)
          loginFailures.delete(ipKey)
          // Sign-in alert for management: website / web app / mobile all
          // arrive here (the platform sends its `source` plus device fields
          // in the login payload - see eventFromCredentials). Awaited on
          // purpose: on serverless, un-awaited work can be frozen before the
          // mail ever leaves, and the whole call is hard-capped in time.
          await notifySignIn(
            eventFromCredentials(credentials, req?.headers, username, {
              displayName: result.user.fullName,
              role: result.user.role,
            }),
            "success"
          )
          return {
            id: String(result.user.id),
            username: result.user.username,
            fullName: result.user.fullName,
            role: result.user.role,
          }
        }

        // Real credential failure - count it, then tell the caller if that
        // attempt is what pushed them over the limit.
        const message = registerFailure(accountKey, ipKey, ip, now, result.status)
        await notifySignIn(
          {
            ...eventFromCredentials(credentials, req?.headers, username),
            reason:
              result.status === "unknown-user"
                ? "unknown username"
                : result.status === "inactive"
                  ? "account is inactive"
                  : "incorrect password",
          },
          "failure"
        )
        if (message) {
          await auditLockout(message, ip)
          throw authError(message)
        }
        return null
      },
    }),
  ],
  session: {
    strategy: "jwt",
  },
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.id = user.id
        token.username = user.username
        token.fullName = user.fullName
        token.role = user.role
      }
      return token
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.id
        session.user.username = token.username
        session.user.fullName = token.fullName
        session.user.role = token.role
      }
      return session
    },
  },
  pages: {
    signIn: "/login",
  },
}

/* ---------------------------------------------------------------------------
 * Login throttling
 *
 * WHY: `authorize()` used to have no attempt limit, so the public /login form
 * could be pointed at this SACCO's four staff accounts and brute-forced
 * without any cost to the attacker. There is a real `Admin` account among
 * them, so this was the most serious gap in the auth layer.
 *
 * HOW: two sliding windows - one keyed by the submitted account name, one by
 * the caller's IP - kept in module scope. On Vercel that state lives inside a
 * warm serverless instance, so it is a best-effort control (a cold start
 * resets it) rather than a globally shared guarantee; it still throttles the
 * instance actually serving the traffic and adds no database writes per
 * attempt. If hard global limits are ever required, point this at a shared
 * store such as Upstash Redis - the call sites below would not change.
 * ------------------------------------------------------------------------- */

/** Rolling window for failed sign-ins. */
const LOGIN_WINDOW_MS = 15 * 60 * 1000
/** Failed attempts allowed for one account inside the window. */
const MAX_FAILURES_PER_ACCOUNT = 8
/** Failed attempts allowed from one IP inside the window (office NAT). */
const MAX_FAILURES_PER_IP = 40
/** Safety valve so a flood of distinct usernames cannot grow the map forever. */
const MAX_TRACKED_KEYS = 5000

interface AttemptBucket {
  failures: number
  windowStart: number
}

const loginFailures = new Map<string, AttemptBucket>()

/** Read a bucket, dropping it if its window has already expired. */
function peek(key: string, now: number): AttemptBucket | null {
  const bucket = loginFailures.get(key)
  if (!bucket) return null
  if (now - bucket.windowStart > LOGIN_WINDOW_MS) {
    loginFailures.delete(key)
    return null
  }
  return bucket
}

function prune(now: number) {
  if (loginFailures.size <= MAX_TRACKED_KEYS) return
  for (const [key, bucket] of loginFailures) {
    if (now - bucket.windowStart > LOGIN_WINDOW_MS) loginFailures.delete(key)
  }
}

function noteFailure(key: string, now: number): number {
  const bucket = peek(key, now) ?? { failures: 0, windowStart: now }
  bucket.failures += 1
  loginFailures.set(key, bucket)
  prune(now)
  return bucket.failures
}

function minutesLeft(bucket: AttemptBucket, now: number): number {
  const elapsed = now - bucket.windowStart
  return Math.max(1, Math.ceil((LOGIN_WINDOW_MS - elapsed) / 60000))
}

/**
 * True (with a ready-to-display message) when either key is already locked.
 * Checked before any database work so a locked caller costs nothing.
 */
function lockoutMessage(
  accountKey: string,
  ipKey: string,
  now: number
): string | null {
  const account = peek(accountKey, now)
  if (account && account.failures >= MAX_FAILURES_PER_ACCOUNT) {
    return `Too many failed sign-in attempts for this account. Please wait ${minutesLeft(
      account,
      now
    )} minute(s) before trying again.`
  }
  const ip = peek(ipKey, now)
  if (ip && ip.failures >= MAX_FAILURES_PER_IP) {
    return `Too many failed sign-in attempts from this network. Please wait ${minutesLeft(
      ip,
      now
    )} minute(s) before trying again.`
  }
  return null
}

/**
 * Count a failed attempt against both keys. Returns a displayable message
 * only on the attempt that crosses a limit, so the user is told immediately
 * instead of discovering it on their next try.
 */
function registerFailure(
  accountKey: string,
  ipKey: string,
  ip: string,
  now: number,
  reason: "unknown-user" | "inactive" | "bad-password"
): string | null {
  noteFailure(accountKey, now)
  noteFailure(ipKey, now)
  // Logging the reason keeps it out of the response (which must not reveal
  // whether an account exists) while still being useful in the audit trail.
  console.warn(`[auth] failed sign-in (${reason}) from ${ip}`)

  const message = lockoutMessage(accountKey, ipKey, now)
  return message
}

/**
 * Record a lockout in the audit trail so management can see brute-force
 * attempts. Fire-and-forget: alerting/auditing must never break a login.
 * The rate limiter's own DB errors are swallowed, so a database outage
 * degrades to "no audit line" rather than "login broken".
 */
async function auditLockout(message: string, ip: string): Promise<void> {
  try {
    await prisma.auditTrail.create({
      data: {
        actionType: "SECURITY",
        tableName: "User",
        description: `Sign-in blocked: ${message}`,
        ipAddress: ip,
      },
    })
  } catch {
    // Intentionally ignored - see above.
  }
}

/** Best-effort caller IP. Vercel always sets x-forwarded-for. */
function clientIp(headers: Record<string, unknown> | undefined): string {
  const forwarded = headers?.["x-forwarded-for"]
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim()
  }
  const real = headers?.["x-real-ip"]
  if (typeof real === "string" && real.trim()) return real.trim()
  return "unknown"
}

type VerifyResult =
  | {
      status: "ok"
      user: { id: number; username: string; fullName: string; role: string }
    }
  | { status: "unknown-user" | "inactive" | "bad-password" }
  | { status: "error"; error: unknown }

/**
 * Check a username/password pair. Split out of `authorize()` so that the
 * rate-limit bookkeeping (which may throw) never falls into the same
 * try/catch as the credential lookup - otherwise the lockout message would
 * be swallowed and reported as a generic failure.
 */
async function verifyCredentials(
  username: string,
  password: string
): Promise<VerifyResult> {
  try {
    const user = await prisma.user.findUnique({ where: { username } })
    if (!user) return { status: "unknown-user" }
    if (user.status !== "Active") return { status: "inactive" }

    const isPasswordValid = await bcrypt.compare(password, user.password)
    if (!isPasswordValid) return { status: "bad-password" }

    return {
      status: "ok",
      user: {
        id: user.id,
        username: user.username,
        fullName: user.fullName,
        role: user.role,
      },
    }
  } catch (error) {
    return { status: "error", error }
  }
}
