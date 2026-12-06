import { redirect } from "next/navigation"
import { requireAuth } from "@/lib/auth"

/**
 * Root entry point for the MIS.
 *
 * This decides the destination on the SERVER, so the very first response a
 * visitor receives is already a redirect to the right place:
 *
 *   anonymous  -> 307 /login        (the KAFS sign-in page)
 *   signed in  -> 307 /dashboard
 *
 * It previously rendered a client-side spinner and redirected from a
 * `useEffect` after hydration. That worked, but it cost an extra round trip
 * and depended on JavaScript finishing before anyone saw the login form -
 * which is exactly the wrong trade on the slow mobile connections SACCO
 * staff use in the field. Doing it here means the login page is reached in a
 * single hop, and it still works if scripts are blocked or still loading.
 *
 * `requireAuth()` redirects to /login when there is no session, so control
 * only reaches the second redirect for authenticated users.
 */
export default async function HomePage() {
  await requireAuth()
  redirect("/dashboard")
}
