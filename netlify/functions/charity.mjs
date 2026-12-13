import { runCron } from "../lib/run-cron.mjs"

// Daily at 19:00 UTC = 22:00 EAT.
export const config = { schedule: "0 19 * * *" }

export default async () => {
  await runCron("/api/cron/charity")
}
