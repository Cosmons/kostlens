<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/wordmark.svg">
    <img alt="KostLens" src="brand/wordmark-light.svg" width="260">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/Cosmons/kostlens/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Cosmons/kostlens/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="657 tests" src="https://img.shields.io/badge/tests-657-brightgreen">
  <img alt="TypeScript, Python, Go" src="https://img.shields.io/badge/SDKs-TypeScript%20%7C%20Python%20%7C%20Go-blue">
  <img alt="Archived" src="https://img.shields.io/badge/status-archived-lightgrey">
</p>

> **Archived.** The service is no longer running: the servers are shut down and the
> domain may not be mine any more, so treat any kostlens.com link below as
> historical rather than live. The same goes for the Go import path: the module
> shipped as `github.com/kostlens/sdks/go` and that address is not mine any more,
> so read it as a record of what was published rather than somewhere to install
> from. The source is in this repository, under `sdk-go/` and `sdk-python/`.
> What this repository is for is the code and the
> tests. The reasoning behind most of it is in the comments: where a decision was
> hard, the file says what was measured and what was deliberately left unbuilt.

See exactly where your AI money goes: cost per feature, per customer, per model, across every provider.

## Monorepo layout

| Workspace | Status | Purpose |
|---|---|---|
| `packages/shared` | ✅ Phase 0 | Event schema (Zod) + cost engine, the contract everything derives from |
| `packages/db` | ✅ Phase 1 | Drizzle schema, migrations, `EventStore` (idempotent ingest + daily rollups) |
| `packages/sdk` | ✅ Phase 1 | Drop-in SDK (`@kostlens/track`): buffered, batched, can never crash the host app |
| `apps/ingest` | ✅ Phase 1 | Ingestion API (`POST /v1/events`), integration-tested against PGlite |
| `packages/auth` | ✅ | Better Auth (email/password + organizations) over Drizzle |
| `packages/connectors` | ✅ | Layer 1: encrypted admin-key connections + OpenAI/Anthropic usage pull |
| `apps/api` | ✅ | Auth-gated dashboard API: overview/projection, breakdowns, users, log, keys, budget, billing (Stripe by env), connections, /admin |
| `apps/jobs` | ✅ | Anomaly + budget alerts (Slack/Resend by env), price backfill, retention purge |
| `apps/web` | ✅ | Dashboard SPA (Vite + React): login, onboarding, Overview/Costs/Customers/Requests/Settings/Simulator/Admin |
| `apps/landing` | ✅ | Landing + docs + LLM cost calculator (Astro), 347 static pages |

## Development

```sh
yarn install
yarn typecheck
yarn test          # 657 tests across 65 files

# Terminal 1 - unified dev server (auth + api + ingest, embedded Postgres in ./.data):
yarn workspace @kostlens/api dev:local          # → http://localhost:8788

# Terminal 2 - the dashboard:
yarn workspace @kostlens/web dev                # → http://localhost:5173

# Sign up, create org + project, then click "Load demo data" on the empty state.

# Ingest-only server (SDK integration testing):
yarn workspace @kostlens/ingest dev:local       # → :8787, key kl_dev_local_key
```

The product plan, the decision log and the pricing research were private
documents and are not part of this repository.
