import { runCron } from "../lib/run-cron.mjs"

// Mondays at 18:05 UTC = 21:05 EAT.
export const config = { schedule: "5 18 * * 1" }

export default async () => {
  await runCron("/api/cron/weekly-report")
}
