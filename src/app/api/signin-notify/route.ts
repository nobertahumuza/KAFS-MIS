import { NextRequest, NextResponse } from "next/server"
import { createHash, timingSafeEqual } from "crypto"
import { eventFromHeaders, notifySignIn, type SignInSource } from "@/lib/sign-in-notify"

/**
 * POST /api/signin-notify — the one shared reporting API for platforms that
 * do not sign in through NextAuth (the mobile app), so every platform still
 * produces the identical sign-in alert email built by src/lib/sign-in-notify.
 *
 * The staff web app and member portal never call this: their sign-ins already
 * flow through authorize() / the portal route. The mobile app calls it right
 * after its own successful (or failed) sign-in.
 *
 * Authentication: shared secret, not a user session (the app has none here).
 *   Header  x-signin-secret: <SIGN_IN_NOTIFY_TOKEN>
 *   or      Authorization: Bearer <SIGN_IN_NOTIFY_TOKEN>
 * The endpoint answers 503 until SIGN_IN_NOTIFY_TOKEN is configured, so it
 * can never be used as an open mail relay by simply leaving it unset.
 *
 * Body (JSON):
 *   {
 *     "username":    "jdoe"            (required - account / member code)
 *     "displayName": "John Doe"        (optional)
 *     "email":       "john@example.com"(optional)
 *     "role":        "Teller"          (optional)
 *     "source":      "mobile"          (optional, default "mobile")
 *     "success":     true              (optional, default true; false = failed sign-in)
 *     "reason":      "incorrect password" (optional, failure only)
 *     "timezone":    "Africa/Kampala"  (optional, IANA name)
 *     "device":      { "model": "Samsung A54", "os": "Android 14",
 *                      "appVersion": "1.0.0", "deviceId": "..." }
 *   }
 * IP address and User-Agent are taken from the request headers server-side;
 * no password, token or session data is ever accepted or emailed.
 *
 * Response: 200 { ok, sent, skipped?, recipient? } — `sent: true` only when
 * the mail server accepted the message.
 */
function validSecret(provided: string | null, expected: string): boolean {
  if (!provided) return false
  // Hash both sides first so lengths match before the constant-time compare.
  const a = createHash("sha256").update(provided).digest()
  const b = createHash("sha256").update(expected).digest()
  return timingSafeEqual(a, b)
}

export async function POST(request: NextRequest) {
  try {
    const expected = process.env.SIGN_IN_NOTIFY_TOKEN
    if (!expected) {
      return NextResponse.json(
        {
          error:
            "Sign-in notifications are not configured on the server. Set SIGN_IN_NOTIFY_TOKEN to enable this endpoint.",
        },
        { status: 503 }
      )
    }

    const bearer = request.headers.get("authorization")
    const provided =
      request.headers.get("x-signin-secret") ||
      (bearer ? bearer.replace(/^Bearer\s+/i, "") : null)
    if (!validSecret(provided, expected)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json().catch(() => null)
    const username = String(body?.username || "").trim()
    if (!username) {
      return NextResponse.json({ error: "username is required" }, { status: 400 })
    }

    const rawSource = String(body?.source || "mobile").toLowerCase()
    const source = (
      ["web", "web-app", "mobile"].includes(rawSource) ? rawSource : "mobile"
    ) as SignInSource

    const device =
      body?.device && typeof body.device === "object" && !Array.isArray(body.device)
        ? (body.device as Record<string, string>)
        : undefined

    const event = eventFromHeaders(request.headers, username, {
      source,
      displayName: typeof body?.displayName === "string" ? body.displayName : undefined,
      email: typeof body?.email === "string" ? body.email : undefined,
      role: typeof body?.role === "string" ? body.role : undefined,
      timezone: typeof body?.timezone === "string" ? body.timezone : undefined,
      device,
      reason: typeof body?.reason === "string" ? body.reason : undefined,
    })

    const kind = body?.success === false ? "failure" : "success"
    const result = await notifySignIn(event, kind)
    return NextResponse.json({ ok: true, ...result })
  } catch (error) {
    console.error("POST /api/signin-notify error:", error)
    return NextResponse.json(
      { error: "Failed to process sign-in notification" },
      { status: 500 }
    )
  }
}
