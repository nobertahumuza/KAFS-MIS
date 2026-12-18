# Deployment & Hosting Runbook

Production runs on **Netlify** at <https://kafs-mis.netlify.app>, connected to
the GitHub repository <https://github.com/nobertahumuza/KAFS-MIS>. Every push to
`main` builds and deploys; pull requests get deploy previews.

---

## 1. How the connection works

```
GitHub repo (main branch)
      │  push / merge
      ▼
Netlify build  ── npm ci ──► prisma generate (postinstall)
      │         └─ npm run build  (next build)
      ▼
Netlify Next.js Runtime
      ├─ site:     https://kafs-mis.netlify.app
      ├─ API:      Next.js route handlers (src/app/api/**)
      └─ crons:    netlify/functions/*.mjs  →  /api/cron/*
```

- Build settings come from [`netlify.toml`](../netlify.toml), not the dashboard.
- The Next.js Runtime is installed automatically by Netlify; there is no plugin
  to add to `package.json`.
- Node version is pinned in three compatible places: `.nvmrc` (`20`),
  `netlify.toml` (`NODE_VERSION = "20"`) and CI (`node-version: 20`).

### One-time Netlify site settings

1. **Site configuration → Build & deploy → Repository**: link
   `nobertahumuza/KAFS-MIS`, production branch `main`.
2. **Build command** `npm run build`, **Publish directory** `.next` (already in
   `netlify.toml`; the dashboard values must match).
3. **Environment variables** (Site configuration → Environment variables):
   add every required key from [`.env.example`](../.env.example), scoped at
   least to *Production*. `NEXTAUTH_URL` must be the full public URL.
4. **Deploy previews**: enabled by default. `NEXTAUTH_URL` for preview contexts
   can be left pointing at production; set `SITE_URL` only if you run jobs from
   previews (they do not run on previews by default).
5. **Scheduled functions**: deployed automatically. No dashboard setting.

---

## 2. Required environment variables

| Variable | Example | Notes |
|---|---|---|
| `DATABASE_URL` | `postgresql://…@…neon.tech/kafs?sslmode=require` | Neon pooled connection string for the app |
| `NEXTAUTH_SECRET` | 32+ random bytes (base64) | **No fallback in code** — build/run fails loudly if missing |
| `NEXTAUTH_URL` | `https://kafs-mis.netlify.app` | Exact public origin |
| `CRON_SECRET` | random string | Sent by scheduled functions as `Authorization: Bearer …` |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | Gmail SMTP | Report delivery |
| `REPORT_RECIPIENTS_TO` / `_CC` | comma-separated | Report recipients |
| `ALERT_SMTP_*`, `ALERT_TO`, `ALERT_CC` | | Fallback alerting while the DB is down |
| `SIGN_IN_NOTIFY_*` (see [SIGN-IN-NOTIFICATIONS.md](SIGN-IN-NOTIFICATIONS.md)) | `SIGN_IN_NOTIFY_TOKEN` = random string | Sign-in alert emails + the mobile app's reporting endpoint (optional; feature works from the Settings UI alone) |
| `S3_ENDPOINT` / `S3_REGION` / `S3_BUCKET` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` / `S3_PUBLIC_URL` | R2/B2/S3 | Member document uploads; uploads return 503 when unset |
| `SITE_URL` | `https://kafs-mis.netlify.app` | Optional override for cron base URL |

Never commit `.env`. The template `.env.example` is intentionally tracked.

Generate secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

---

## 3. Database migrations

The repository contains committed SQL in `prisma/migrations/`. Production
should use migrations, not `db push`:

```bash
# with DATABASE_URL pointing at production
npm run db:migrate:deploy
```

Recommended flow for a schema change:

1. Edit `prisma/schema.prisma` locally.
2. `npx prisma migrate dev --name <change>` (creates the migration + regenerates
   the client).
3. Commit `schema.prisma` **and** `prisma/migrations/**`.
4. Run `npm run db:migrate:deploy` against production **before** merging code
   that depends on the new columns, then merge.
5. Netlify deploys the new build.

> Backups run nightly (see [BACKUP.md](BACKUP.md)). For destructive migrations,
> take a manual dump first.

---

## 4. Scheduled jobs

`vercel.json` is legacy. On Netlify the jobs are:

| Netlify function | UTC | Route |
|---|---|---|
| `daily-report` | `55 14 * * *` | `/api/cron/daily-report` |
| `weekly-report` | `5 18 * * 1` | `/api/cron/weekly-report` |
| `monthly-report` | `10 18 1 * *` | `/api/cron/monthly-report` |
| `penalties` | `0 15 * * *` | `/api/cron/penalties` |
| `interest` | `0 16 * * *` | `/api/cron/interest` |
| `service-fees` | `0 18 * * *` | `/api/cron/service-fees` |
| `charity` | `0 19 * * *` | `/api/cron/charity` |
| `auto-repay` | `0 7 * * *` | `/api/cron/auto-repay` |

Notes:

- Each function calls its route with `CRON_SECRET`; without it the middleware
  only allows anonymous cron calls when `CRON_SECRET` is **unset** — always set
  it in production.
- Jobs are idempotent by design (they check for an existing deduction/fine row
  before posting), so retries are safe. Still, **disable the old Vercel
  project** so the same job cannot be triggered twice.
- **Netlify caps scheduled functions at 30 seconds per run.** The helper aborts
  at 25 s so a slow job is logged clearly. The jobs are idempotent, so a run
  that stops part-way is finished by the next one. If the member base grows
  enough that a single run cannot finish, split the route into batches or have
  the scheduled function trigger a `background: true` function (15 min budget)
  instead.
- To test a job manually: `curl -H "Authorization: Bearer $CRON_SECRET" https://kafs-mis.netlify.app/api/cron/penalties`
- The `test-alert` / `test-alert-env` routes are intentionally not scheduled
  (they were leap-day test entries on Vercel).

---

## 5. Prisma on Netlify

`prisma/schema.prisma` generates two engines:

```prisma
binaryTargets = ["native", "rhel-openssl-3.0.x"]
```

- `native` — local development.
- `rhel-openssl-3.0.x` — Netlify Functions (AWS Lambda, OpenSSL 3).

`prisma generate` runs in `postinstall`, so a normal `npm ci` build includes the
runtime engine. If you see "Query engine library for current platform could not
be found" in the function logs, the build ran without the `rhel` target.

---

## 6. Deploy checklist

Before merging to `main`:

- [ ] `npm run typecheck` clean
- [ ] `npm run lint` clean (or no new errors)
- [ ] `npm run build` succeeds locally
- [ ] Database migration applied to production
- [ ] New/changed env vars added in Netlify
- [ ] PR deploy preview looks right

After deploy:

- [ ] `/login` loads over HTTPS
- [ ] Sign-in works; dashboard loads
- [ ] Netlify deploy log shows no function bundling errors
- [ ] Check **Functions** logs for the next scheduled run if you changed crons

---

## 7. Rollback

- **Code**: Netlify → Deploys → pick the previous successful deploy → *Publish
  deploy*. Or revert the commit on `main` and let it redeploy.
- **Database**: restore from the nightly encrypted dump; see
  [BACKUP.md](BACKUP.md). Migrations are forward-only — roll back the code and
  write a compensating migration rather than editing history.

---

## 8. Legacy Vercel deployment

An older Vercel project still exists (`kafs-mis-aaaz.vercel.app`). It is **not**
the production host anymore.

The old cron definitions were moved out of the repo root to
[`docs/legacy-vercel.json`](legacy-vercel.json), so even if the Vercel project
is still linked to GitHub it can no longer schedule the money-moving jobs
(penalties, interest, service fees) a second time. Keep it only as a reference.

To finish the cleanup:

1. In Vercel, pause/delete the KAFS-MIS project (and the stray `don-suites`
   project linked to this repo).
2. Update the GitHub repository **Website** field to
   `https://kafs-mis.netlify.app`.
