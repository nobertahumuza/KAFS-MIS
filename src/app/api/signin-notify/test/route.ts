import { NextRequest, NextResponse } from "next/server"
import { getServerSession } from "@/lib/auth"
import { eventFromHeaders, notifySignIn } from "@/lib/sign-in-notify"

/**
 * POST /api/signin-notify/test — "Send Test Alert" button on
 * Settings -> Sign-in Alerts.
 *
 * Session-protected (deliberately NOT in the middleware public list: only the
 * bare /api/signin-notify path is public, this sub-path is not). Sends a
 * realistic sample success alert through the exact same shared service as a
 * real sign-in, bypassing the enable-toggle and throttle so the button always
 * reports the true SMTP/recipient state.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession()
    if (!session?.user) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
    }

    const result = await notifySignIn(
      eventFromHeaders(request.headers, session.user.username, {
        source: "web-app",
        displayName: `${session.user.fullName || session.user.username} (test)`,
        role: session.user.role,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        device: { "Device name": "Settings → Sign-in Alerts test button" },
      }),
      "success",
      { bypassThrottle: true, bypassEnabled: true }
    )

    if (result.sent) {
      return NextResponse.json({ ok: true, ...result })
    }

    // Turn the common misconfigurations into something an admin can act on
    // without reading server logs.
    const hints: Record<string, string> = {
      "no-recipient":
        "No recipient found. Set one on this tab, or set report recipients / From address on the Email tab.",
      "no-smtp":
        "SMTP is not configured. Complete the Email tab (Settings → Email) — the alert uses the same mail settings as reports.",
      error: "The mail server did not accept the message. Check the Email tab settings.",
      disabled: "Sign-in alerts are disabled on this tab.",
      throttled: "Suppressed as a duplicate of a recent alert — wait a minute and try again.",
      "no-username": "Could not build the test alert.",
    }
    return NextResponse.json({
      ok: false,
      ...result,
      hint: hints[result.skipped || ""] || "The alert could not be sent.",
    })
  } catch (error) {
    console.error("POST /api/signin-notify/test error:", error)
    return NextResponse.json({ error: "Failed to send test alert" }, { status: 500 })
  }
}
