import { runCron } from "../lib/run-cron.mjs"

// Daily at 07:00 UTC = 10:00 EAT.
export const config = { schedule: "0 7 * * *" }

export default async () => {
  await runCron("/api/cron/auto-repay")
}
