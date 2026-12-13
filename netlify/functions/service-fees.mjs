import { runCron } from "../lib/run-cron.mjs"

// Daily at 18:00 UTC = 21:00 EAT. The route itself only acts on the last day
// of the month (Africa/Kampala), so a daily trigger is safe and idempotent.
export const config = { schedule: "0 18 * * *" }

export default async () => {
  await runCron("/api/cron/service-fees")
}
