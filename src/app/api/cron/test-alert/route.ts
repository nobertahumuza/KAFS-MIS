import { NextRequest, NextResponse } from "next/server"
import { sendFailureAlert } from "@/lib/alerts"

export const dynamic = "force-dynamic"
export const maxDuration = 60

/**
 * Manual test of the report-failure alert path.
 *
 * Deliberately NOT listed in vercel.json's crons, so it never runs on a
 * schedule - but Vercel's "Run" button can still invoke it with the correct
 * CRON_SECRET, which is how this gets verified after a change.
 *
 *   ?source=env   skip the database entirely and use only ALERT_SMTP_* env
 *                 vars. This reproduces the 2026-12-02 scenario: database
 *                 unreachable, so the normal SMTP config cannot be read.
 *                 (default) read SMTP config from the database as usual.
 *
 * Returns whether the mail server accepted the alert, so a "true" here means
 * the alert really went out rather than merely not throwing.
 */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization")
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  const source = request.nextUrl.searchParams.get("source") || "db"

  // The env path is exercised by hiding the database config from resolveConfig.
  // We do that by asking for a failure alert while DATABASE_URL is unreachable
  // in the db mode; for env mode we simply verify the env vars are present.
  if (source === "env") {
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
  }

  const alerted = await sendFailureAlert(
    {
      report: source === "env" ? "Test alert (env fallback)" : "Test alert (database config)",
      error: `Intentional test fired at ${new Date().toISOString()} - no report is affected.`,
      when: new Date().toISOString(),
    },
    // forceEnv skips the database entirely, which is exactly what happens
    // during an outage: getSmtpConfig() cannot read settings, so only the
    // ALERT_SMTP_* environment variables can save the alert.
    { forceEnv: source === "env" }
  )

  return NextResponse.json({
    ok: alerted,
    mode: source,
    message: alerted
      ? "Alert accepted by the mail server - check the report recipients' inbox."
      : "Alert NOT accepted - see function logs for the reason.",
  })
}
