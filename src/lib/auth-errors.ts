/**
 * Shared by the server-side NextAuth `authorize()` and the client login page.
 *
 * WHY THIS EXISTS
 * ---------------
 * NextAuth turns anything thrown out of `authorize()` into a 401 whose
 * redirect is `/error?error=<encodeURIComponent(error.message)>`, and the
 * client `signIn(..., { redirect: false })` hands that decoded message back
 * as `result.error`. That gives us a clean way to show a deliberate message
 * (e.g. "you are rate limited") on the login form.
 *
 * The catch: an *unexpected* error would be surfaced the same way, so a
 * stack-ish message could end up displayed to whoever is sitting at the
 * public login form. The marker prefix lets the page tell our own messages
 * apart from an internal failure and fall back to a generic one.
 *
 * Keep this file free of server-only imports (prisma, next/server, bcrypt,
 * ...) - the login page is a client component and imports it directly.
 */

/** Marker we prepend to messages that are safe to show on the login form. */
export const AUTH_ERROR_PREFIX = "KAFS_AUTH::"

/** Build an Error whose message is safe to display on the login form. */
export function authError(message: string): Error {
  return new Error(AUTH_ERROR_PREFIX + message)
}

/**
 * If `value` is one of our deliberate messages, return the user-facing text;
 * otherwise return null so the caller shows its generic copy.
 */
export function readableAuthError(value: string | null | undefined): string | null {
  if (!value || !value.startsWith(AUTH_ERROR_PREFIX)) return null
  return value.slice(AUTH_ERROR_PREFIX.length)
}
