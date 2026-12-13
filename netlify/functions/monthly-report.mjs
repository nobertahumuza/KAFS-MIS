import { runCron } from "../lib/run-cron.mjs"

// 1st of the month at 18:10 UTC = 21:10 EAT.
export const config = { schedule: "10 18 1 * *" }

export default async () => {
  await runCron("/api/cron/monthly-report")
}
