# Contributing

This is the workflow that keeps `main` deployable to
<https://kafs-mis.netlify.app> while features are added.

## 1. Get a working copy

The folder this was unzipped into is **not a git repository**, so changes made
there cannot be pushed or deployed. Work from a clone instead:

```bash
git clone https://github.com/nobertahumuza/KAFS-MIS.git
cd KAFS-MIS
npm install
cp .env.example .env      # Windows PowerShell: Copy-Item .env.example .env
# edit .env, then:
npm run db:migrate:deploy # or db:push for a scratch database
npm run db:seed
npm run dev
```

Requires Node 20 (`.nvmrc`) and Git. On Windows, GitHub Desktop is a fine
alternative to the command line.

## 2. Branch per change

```bash
git switch -c feature/member-statement-export
```

Use short, descriptive names: `feature/…`, `fix/…`, `chore/…`, `docs/…`.

## 3. Before you push

```bash
npm run typecheck
npm run lint
npm run build
```

All three must pass. `npm run build` is what Netlify runs, so a local build is
the best predictor of a green deploy.

## 4. Pull request

1. Push the branch and open a PR against `main`.
2. CI (`.github/workflows/ci.yml`) runs typecheck, lint and build.
3. Netlify posts a **deploy preview** URL on the PR — click through the screens
   you changed.
4. Merge once CI and the preview are green.

Merging to `main` triggers the production deploy automatically.

## 5. Database changes

- Always commit `prisma/schema.prisma` **and** `prisma/migrations/**`.
- Create migrations with `npx prisma migrate dev --name <change>`.
- Never run `prisma db push` against production.
- Apply to production with `npm run db:migrate:deploy` before merging code that
  reads the new columns.
- Destructive change? Take a manual backup first (see
  [docs/BACKUP.md](docs/BACKUP.md)).

## 6. Secrets

- `.env` is git-ignored. Never commit credentials, tokens or passphrases.
- Production values live in **Netlify → Site configuration → Environment
  variables** (see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)).
- Never log secrets. Error responses should stay generic.

## 7. Code conventions

- TypeScript strict; prefer explicit types at module boundaries.
- Server code in `src/lib`, route handlers in `src/app/api`, screens under
  `src/app/(dashboard)`.
- Validate input in the route handler before touching Prisma.
- Money math goes through `src/lib/loan-repayment.ts` helpers (`roundMoney`) —
  do not hand-roll rounding.
- Wrap multi-step financial writes in `prisma.$transaction`.
- Add a `TODO` with a ticket/description instead of leaving silent gaps.

## 8. Where to help first

The highest-value hardening work (also listed in the README):

1. Role checks on every mutating API route (start with `/api/users`,
   `/api/settings`).
2. Server-side role checks on sensitive pages, not just hidden sidebar links.
3. `Float` → `Decimal` for money.
4. Tests for loan amortisation, interest, penalties, savings and GL posting.
