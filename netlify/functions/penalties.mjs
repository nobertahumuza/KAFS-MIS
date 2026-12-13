import { runCron } from "../lib/run-cron.mjs"

// Daily at 15:00 UTC = 18:00 EAT.
export const config = { schedule: "0 15 * * *" }

export default async () => {
  await runCron("/api/cron/penalties")
}
