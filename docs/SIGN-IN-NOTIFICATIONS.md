# Sign-in Alert Emails

Management gets an email on **every successful sign-in** — staff web app,
member portal (website) and mobile app — and all three produce the *same*
email because one shared service builds and sends it:

```
src/lib/sign-in-notify.ts        ← the only place that renders/sends the mail
src/lib/auth-options.ts          ← staff web app  (NextAuth authorize())
src/app/api/member-portal/route.ts ← member portal (event: "login")
src/app/api/signin-notify/route.ts ← mobile app   (shared-secret API)
```

Failed sign-in emails use the same service and the same format.

---

## 1. What the email contains

| Field | Notes |
|---|---|
| User | Display name, username / account ID, email, role. Staff accounts have no email column in this system, so those read "not on file". |
| Platform / source | `Website (member portal)`, `Web application (staff dashboard)` or `Mobile application` |
| Signed in at | Local date + time **with the client's IANA timezone**, plus a UTC line |
| IP address | **Masked by default** (`203.0.113.42` → `203.0.113.0`); full IP only if explicitly enabled |
| Location | Approximate city/region/country from an HTTPS IP-geolocation lookup when available; `unavailable` for private IPs or lookup failure |
| Device details | User-Agent (browser/OS for web, app UA for mobile) plus anything the platform sends: device name, model, OS, app version, device ID |
| Failure reason | Failed-sign-in mails only: unknown username, account inactive, incorrect password, or the rate-limiter message |

Never included: passwords, tokens, session cookies, CSRF values.

---

## 2. How each platform reports

| Platform | Sign-in path | Mechanism |
|---|---|---|
| Staff web app | `/login` → `signIn("credentials", …)` → `authorize()` | The login form sends `source: "web-app"`; any extra payload fields (timezone, device) reach `authorize()` because NextAuth passes the whole POST body through |
| Member portal | `POST /api/member-portal` | The portal page marks the **real** login with `event: "login"`; the automatic refresh after a repayment omits it and stays silent |
| Mobile app | `POST /api/signin-notify` | Shared-secret API (below) — for clients that do not sign in through NextAuth |

Failed staff sign-ins (bad password, unknown user, inactive account, lockout)
are reported from `authorize()` too — but only when the *failed sign-in* toggle
is on.

---

## 3. Configuration

### Settings UI (primary)

**Settings → Sign-in Alerts** tab:

- **Email on every successful sign-in** — on by default.
- **Also email failed sign-in attempts** — off by default.
- **Alert recipient** — leave empty to reuse the report recipients from the
  Email tab.
- **Show full IP address in alerts** — off by default (privacy).
- **Send Test Alert** — sends a real sample through the same code path and
  reports the exact outcome (including why it could not send).

These are stored as `AppSetting` rows (`signin_notify_*`) — no migration.

### Environment variables (fallback / overrides)

| Variable | Default | Purpose |
|---|---|---|
| `SIGN_IN_NOTIFY_EMAIL` | — | Recipient override |
| `SIGN_IN_NOTIFY_ENABLED` | on | `0` forces the feature off |
| `SIGN_IN_NOTIFY_FAILED_ENABLED` | off | `1` forces failed-sign-in mails on |
| `SIGN_IN_NOTIFY_FULL_IP` | masked | `1` includes unmasked IPs |
| `SIGN_IN_NOTIFY_THROTTLE_SECONDS` | `60` | Duplicate window (`0` disables) |
| `SIGN_IN_NOTIFY_TOKEN` | unset | Shared secret for the mobile endpoint; **unset ⇒ endpoint answers 503** |

Resolution order:

- **Recipient**: `signin_notify_recipient` → `report_recipients_to` →
  `email_from` → `SIGN_IN_NOTIFY_EMAIL` → `REPORT_RECIPIENTS_TO` → `ALERT_TO`
- **SMTP**: database settings from Settings → Email (`email_user` /
  `email_password` / …) → `ALERT_SMTP_*` → `SMTP_*`
  (the same two-step DB-then-env philosophy as `alerts.ts`, so a database
  outage degrades to "no mail", never "login broken")

---

## 4. Behaviour guarantees

- **Never breaks a sign-in.** Every path is wrapped; failures are logged as a
  console warning and reported as `{ sent: false, skipped: … }`.
- **Bounded latency.** The whole call is hard-capped at 6 s (SMTP timeouts,
  1.5 s geolocation timeout) and is *awaited* before the response is returned,
  because un-awaited work can be frozen mid-send on serverless.
- **Throttled.** The same (username, platform, IP) within
  `SIGN_IN_NOTIFY_THROTTLE_SECONDS` collapses to one email — double submits,
  refresh loops and retry storms cannot spam the inbox.
- **Audited.** Each sent alert writes an `Audit Trail` row
  (`SECURITY / Sign-in … notification emailed to …`).
- **Skipped reasons** (returned by the API and shown by the test button):
  `disabled`, `throttled`, `no-recipient`, `no-smtp`, `no-username`, `error`.

---

## 5. Mobile app contract

`POST /api/signin-notify` — call it immediately after your own successful
(or failed) sign-in.

```
POST https://kafs-mis.netlify.app/api/signin-notify
Content-Type: application/json
x-signin-secret: <SIGN_IN_NOTIFY_TOKEN>        # or: Authorization: Bearer <token>

{
  "username":     "jdoe",                       // required
  "displayName":  "John Doe",
  "email":        "john@example.com",
  "role":         "Teller",
  "source":       "mobile",                     // default "mobile"
  "success":      true,                         // false = failed sign-in
  "reason":       "incorrect password",         // failure only
  "timezone":     "Africa/Kampala",             // IANA name
  "device": {
    "model":      "Samsung A54",
    "os":         "Android 14",
    "appVersion": "1.0.0",
    "deviceId":   "a1b2c3d4"
  }
}
```

IP address and User-Agent are read from the request headers server-side.

Responses:

| Status | Meaning |
|---|---|
| `200` | `{ ok: true, sent: true, recipient }` accepted by the mail server, or `{ ok: true, sent: false, skipped }` (e.g. `throttled`, `disabled`) |
| `400` | `username` missing |
| `401` | wrong/missing secret (compared constant-time) |
| `503` | `SIGN_IN_NOTIFY_TOKEN` not configured on the server |
| `500` | unexpected server error |

> The endpoint is public in middleware **on that exact path only**
> (`/api/signin-notify`); it authenticates with the token, and leaving the
> token unset disables it rather than opening a mail relay.

---

## 6. Troubleshooting

1. **Settings → Sign-in Alerts → Send Test Alert.** The hint tells you which
   piece is missing (recipient, SMTP, disabled, throttled).
2. Email not arriving but the button says "sent"? Check spam and the
   `From` address on the Email tab.
3. Nothing sends on real logins? Confirm the toggle is on, then check the
   Netlify function logs for `[sign-in-notify]` lines — every attempt logs
   its outcome.
4. Location always "unavailable"? The lookup is best-effort (HTTPS,
   1.5 s cap, 24 h cache); corporate/VPN IPs often resolve to nothing. The
   email is still sent.
