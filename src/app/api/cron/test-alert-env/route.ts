import { NextRequest, NextResponse } from "next/server"
import { sendFailureAlert } from "@/lib/alerts"

export const dynamic = "force-dynamic"
export const maxDuration = 60

/**
 * Same test as /api/cron/test-alert, but forced to the environment fallback.
 *
 * This is the path that must survive a database outage: SMTP settings
 * normally live in the database, so when Neon is unreachable the only way an
 * alert can go out is via ALERT_SMTP_* / ALERT_TO. Registering a separate
 * route (rather than a ?source=env query) means Vercel's Run button can
 * exercise it directly, since cron invocations cannot carry query strings.
 *
 * Also scheduled at 0 0 29 2 * (Feb 29 - only leap years), so it never fires
 * automatically and can only be triggered on demand.
 */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization")
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  const present = {
    ALERT_SMTP_HOST: !!process.env.ALERT_SMTP_HOST,
    ALERT_SMTP_PORT: !!process.env.ALERT_SMTP_PORT,
    ALERT_SMTP_USER: !!process.env.ALERT_SMTP_USER,
    ALERT_SMTP_PASS: !!process.env.ALERT_SMTP_PASS,
    ALERT_TO: !!process.env.ALERT_TO,
  }
  const missing = Object.entries(present)
    .filter(([, v]) => !v)
    .map(([k]) => k)
  if (missing.length) {
    return NextResponse.json(
      { ok: false, mode: "env", missing, message: "Env fallback vars are not set" },
      { status: 500 }
    )
  }

  const alerted = await sendFailureAlert(
    {
      report: "Test alert (env fallback)",
      error: `Intentional test fired at ${new Date().toISOString()} - no report is affected.`,
      when: new Date().toISOString(),
    },
    // Skips the database entirely, reproducing the 2026-12-02 outage.
    { forceEnv: true }
  )

  return NextResponse.json({
    ok: alerted,
    mode: "env",
    message: alerted
      ? "Alert accepted by the mail server using env vars only - check the report recipients' inbox."
      : "Alert NOT accepted - see function logs for the reason.",
  })
}
