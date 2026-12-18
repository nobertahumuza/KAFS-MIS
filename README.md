# KAFS SACCO Management System

A management information system for **Kataho SACCO**, built with Next.js 15
(App Router), Prisma and PostgreSQL. It covers members, savings, shares, loans
and loan applications, treasury / general ledger, reports, SMS, membership fees,
fixed and joint accounts, and a member self-service portal.

| | |
|---|---|
| **Live site** | <https://kafs-mis.netlify.app> |
| **Source code** | <https://github.com/nobertahumuza/KAFS-MIS> |
| **Hosting** | Netlify (Next.js Runtime) — auto-deploys `main` |
| **Database** | PostgreSQL (Neon) |
| **Backups** | Nightly AES-256 dumps — see [docs/BACKUP.md](docs/BACKUP.md) |
| **Sign-in alerts** | Email on every sign-in (web app, portal, mobile) — see [docs/SIGN-IN-NOTIFICATIONS.md](docs/SIGN-IN-NOTIFICATIONS.md) |
| **Deployment runbook** | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) |
| **Contributing** | [CONTRIBUTING.md](CONTRIBUTING.md) |

## Stack

| Layer | Technology |
|---|---|
| Framework | Next.js 15 (App Router, React 19, TypeScript) |
| Styling | Tailwind CSS 4 |
| Auth | NextAuth 4 (credentials, JWT sessions) |
| ORM / DB | Prisma 6 / PostgreSQL |
| Reports | jsPDF + jsPDF-AutoTable, Recharts |
| Email / SMS | Nodemailer (SMTP), SMS provider via `src/lib/sms.ts` |
| File storage | S3-compatible bucket (R2 / B2 / S3 / MinIO) |
| Scheduling | Netlify scheduled functions (`netlify/functions/`) |

## Local development

Requirements: **Node.js 20** (see `.nvmrc`), npm, and a PostgreSQL database
(local Postgres or a free Neon project).

```bash
# 1. install dependencies (postinstall also runs `prisma generate`)
npm install

# 2. create your env file and fill in DATABASE_URL + NEXTAUTH_SECRET
cp .env.example .env          # Windows PowerShell: Copy-Item .env.example .env

# 3. create the schema and seed the first users/settings
npm run db:push               # or: npm run db:migrate:deploy to apply migrations
npm run db:seed

# 4. start the dev server
npm run dev
```

Open <http://localhost:3000> and sign in with the seeded account (see
`prisma/seed.ts`; change its password immediately in a real environment).

Generate a strong session secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

### Environment variables

The full list with comments lives in [`.env.example`](.env.example). Minimum
for local development:

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `NEXTAUTH_SECRET` | yes | Signs session JWTs — no fallback exists, by design |
| `NEXTAUTH_URL` | yes | `http://localhost:3000` locally, the public URL in production |
| `CRON_SECRET` | production | Bearer token the scheduled functions send to `/api/cron/*` |
| `SMTP_*`, `ALERT_*` | optional | Email reports and failure alerts |
| `S3_*` | production | Member-document uploads |

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Start Next.js in development |
| `npm run build` | Production build |
| `npm start` | Serve the production build |
| `npm run lint` | ESLint (`next/core-web-vitals` + TypeScript rules) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run db:push` | Push the Prisma schema (scratch/dev databases) |
| `npm run db:migrate:deploy` | Apply committed migrations (production) |
| `npm run db:seed` | Seed users, account types and settings |
| `npm run db:studio` | Open Prisma Studio |
| `npm run db:backfill-principal` | Backfill `outstanding_principal` on old loans |

## Scheduling (cron jobs)

The nightly reports and money-moving jobs run as **Netlify scheduled
functions**, one per route, in [`netlify/functions/`](netlify/functions/):

| Function | Schedule (UTC) | Calls |
|---|---|---|
| `daily-report.mjs` | `55 14 * * *` | `/api/cron/daily-report` |
| `weekly-report.mjs` | `5 18 * * 1` | `/api/cron/weekly-report` |
| `monthly-report.mjs` | `10 18 1 * *` | `/api/cron/monthly-report` |
| `penalties.mjs` | `0 15 * * *` | `/api/cron/penalties` |
| `interest.mjs` | `0 16 * * *` | `/api/cron/interest` |
| `service-fees.mjs` | `0 18 * * *` | `/api/cron/service-fees` |
| `charity.mjs` | `0 19 * * *` | `/api/cron/charity` |
| `auto-repay.mjs` | `0 7 * * *` | `/api/cron/auto-repay` |

They authenticate with `CRON_SECRET`. Netlify caps a scheduled run at 30
seconds; the jobs are idempotent (each checks for an existing row before
posting), so a run that stops part-way is completed by the next one. The
old Vercel cron definitions were moved to
[`docs/legacy-vercel.json`](docs/legacy-vercel.json) so the legacy Vercel
project can no longer run the same money-moving jobs a second time. See
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Project structure

```
src/
  app/
    (auth)/            login / password screens
    (dashboard)/       staff screens (members, savings, loans, treasury, reports…)
    member-portal/     member self-service
    api/               route handlers (mirrors the screens + cron + upload)
  components/          shared UI (layout, tables, forms, charts)
  lib/                 auth, prisma, money math, SMS/email, storage, helpers
  middleware.ts        session guard for every page/API route
prisma/
  schema.prisma        data model
  migrations/          committed SQL migrations
  seed.ts              first users / settings
netlify/
  functions/           scheduled cron wrappers
  lib/run-cron.mjs     shared cron helper
docs/                  backup + deployment runbooks
```

## Roles

Defined in `src/lib/constants.ts`:

- **Admin** — everything, including users, settings and deletions
- **Cashier** — members, savings, shares, transactions, fees, SMS
- **LoansOfficer** — loans, applications, advances, repayment schedule
- **Treasurer** — accounts, treasury, GL, journal entries, reports

The sidebar hides links by role, and a few sensitive API routes check roles.
**Enforcing role checks on every mutating API route is still an open hardening
item** — do not assume the UI hiding is protection (see the note below).

## Hardening backlog (known gaps)

Useful to know before extending the system:

1. **Authorization** — most write APIs only require a valid session, not a
   specific role (e.g. `POST/PATCH /api/users`, `PUT /api/settings`). Add a
   shared `requireRole()` guard to every mutating route.
2. **Money types** — amounts/balances are Prisma `Float`; migrate to `Decimal`
   (or integer minor units) for ledger accuracy.
3. **Tests** — there is no automated test suite yet; prioritise loan
   amortisation, interest accrual, penalties, savings totals and GL posting.
4. **Portal auth** — member portal uses `memberCode + phone`; replace with a
   real session (there is a `TODO(portal-sessions)` in `middleware.ts`).

## Docs

- [Deployment & hosting](docs/DEPLOYMENT.md)
- [Backup & restore runbook](docs/BACKUP.md)
- [Sign-in alert emails](docs/SIGN-IN-NOTIFICATIONS.md)
- [Contributing](CONTRIBUTING.md)
