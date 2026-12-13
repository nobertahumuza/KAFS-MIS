/**
 * Shared helper for the scheduled functions in `netlify/functions/`.
 *
 * Netlify runs these on its scheduler. Each one calls the matching Next.js
 * cron route over HTTP, so the job logic stays in one place
 * (`src/app/api/cron/*`) and behaves exactly like the old Vercel crons.
 *
 * Required Netlify environment variable:
 *   CRON_SECRET - must match the value in the Next.js runtime, otherwise the
 *                 middleware (`src/middleware.ts`) rejects the call with 401.
 *
 * Optional:
 *   SITE_URL    - override the base URL (defaults to Netlify's own URL vars).
 */
const DEFAULT_SITE_URL = "https://kafs-mis.netlify.app"

export async function runCron(path) {
  const base =
    process.env.SITE_URL ||
    process.env.URL ||
    process.env.DEPLOY_PRIME_URL ||
    DEFAULT_SITE_URL

  const url = `${base.replace(/\/+$/, "")}${path}`
  const headers = { "user-agent": "kafs-netlify-cron" }
  if (process.env.CRON_SECRET) {
    headers.authorization = `Bearer ${process.env.CRON_SECRET}`
  }

  const startedAt = Date.now()
  let response
  try {
    response = await fetch(url, {
      headers,
      // Netlify caps scheduled functions at 30 s. Abort a little earlier so a
      // slow job fails with a clear log line instead of a bare timeout.
      signal: AbortSignal.timeout(25_000),
    })
  } catch (error) {
    console.error(`[cron] ${path} failed after ${Date.now() - startedAt}ms: ${error}`)
    throw error
  }
  const body = await response.text()

  console.log(
    `[cron] ${path} -> ${response.status} in ${Date.now() - startedAt}ms: ${body.slice(0, 500)}`
  )

  if (!response.ok) {
    throw new Error(`Cron call ${path} failed with HTTP ${response.status}`)
  }

  return { status: response.status, body }
}
