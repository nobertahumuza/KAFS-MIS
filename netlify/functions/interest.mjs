import { runCron } from "../lib/run-cron.mjs"

// Daily at 16:00 UTC = 19:00 EAT.
export const config = { schedule: "0 16 * * *" }

export default async () => {
  await runCron("/api/cron/interest")
}
