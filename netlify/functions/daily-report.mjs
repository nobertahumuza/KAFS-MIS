import { runCron } from "../lib/run-cron.mjs"

// 14:55 UTC = 17:55 EAT. Mirrors the previous vercel.json schedule.
export const config = { schedule: "55 14 * * *" }

export default async () => {
  await runCron("/api/cron/daily-report")
}
