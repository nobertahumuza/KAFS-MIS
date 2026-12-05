/**
 * Retry a database operation on transient connection failures.
 *
 * Neon's pooler occasionally refuses a connection for a few seconds. On
 * 2026-12-02 the daily report died with "Can't reach database server at
 * ep-muddy-sea-...:5432" and the whole run was discarded, even though the
 * audit write moments later succeeded - i.e. the server was back almost
 * immediately. One refused connection cost a full day's report.
 *
 * The report routes gather ~12 aggregates in a single Promise.all, so a
 * single hiccup used to throw away everything. Wrapping the read phase in
 * this helper recovers those runs.
 *
 * IMPORTANT: only ever wrap READS with this. Never wrap the email send -
 * a retry there could deliver the same report twice.
 */
export async function withDbRetry<T>(
  operation: () => Promise<T>,
  { attempts = 3, baseDelayMs = 3000 }: { attempts?: number; baseDelayMs?: number } = {}
): Promise<T> {
  let lastError: unknown

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      const message = error instanceof Error ? error.message : String(error)

      // Only retry errors that mean "the database was momentarily
      // unreachable". Real bugs (bad query, schema mismatch) must surface
      // immediately instead of being retried three times.
      const transient =
        /Can't reach database|Connection terminated|Connection refused|Connection reset|ETIMEDOUT|ECONNRESET|ECONNREFUSED|Engine is disconnected|P1001|P1002|P1008|P1017|timed out|Timed out/i.test(
          message
        )

      if (!transient || attempt === attempts) throw error

      const delay = baseDelayMs * attempt
      console.warn(
        `Transient database error (attempt ${attempt}/${attempts}), retrying in ${delay}ms: ${message}`
      )
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }

  throw lastError
}
