# pocketbase-playground

A zero-bloat, reproducible evaluation of **PocketBase v0.43.1** as a sovereign Firebase alternative—covering programmatic schema migrations, multi-tenant relational RBAC, embedded Goja JS hooks, TypeScript + SSE frontend integration, SQLite WAL concurrency benchmarks, and a full cold-restore disaster recovery drill.

## Architecture Overview

- **`pb_migrations/`** — Deterministic JS migrations rebuilding `workspaces`, `workspace_members`, `documents`, and `audit_logs` from an empty `pb_data/`, including `AutodateField` (`created`/`updated`), protected attachments (`5MB`, strict MIME allowlist), and multi-tenant RBAC rules.
- **`pb_hooks/main.pb.js`** — Embedded Goja JS hooks executing in-process alongside SQLite:
  - Transactional workspace owner-as-`admin` provisioning (`onRecordCreate`).
  - Server-enforced initial `version = 1` (`onRecordValidate`).
  - Atomic free-plan 10-document quota enforcement (`onRecordCreateExecute` + `runInTransaction`).
  - Strict `version`-checked Optimistic Concurrency Control returning `409 Conflict` (`onRecordUpdateRequest` + `onRecordUpdateExecute`).
  - `POST /api/playground/webhook` with `HMAC-SHA256` signature validation and multi-table transactional `workspace.upgrade` + `audit_logs`.
  - Scheduled `playground_wal_checkpoint` cron running `PRAGMA wal_checkpoint(PASSIVE)` every 5 minutes.
- **`frontend/`** — Minimal Vite + TypeScript + Tailwind v4 SPA (`pocketbase` JS SDK) supporting Sign Up / Sign In, Workspace creation & member invites, Document CRUD with OCC (`409` stale-write test), protected image upload & `?thumb=100x100&token=...`, live Realtime SSE stream, and duplicate request auto-cancellation.
- **`scripts/stress_test.ts`** — 12-stage automated verification & concurrency benchmark suite including a real backup -> wipe -> cold-restore DR drill.

## Quickstart

```bash
# 1. Fetch PocketBase v0.43.1, apply migrations, seed superuser, install test deps
make setup

# 2. Build the frontend SPA into pb_public/ for single-binary serving
make build-single-binary

# 3. Start PocketBase (API + Admin UI + Realtime SSE + SPA on 127.0.0.1:8090)
make dev
```

In a separate terminal:

```bash
# Optional: run Vite dev server with HMR on :5173
make dev-frontend

# Run the full 12-check verification, concurrency benchmark, and DR drill
make stress-test
```

## Credentials

- **Superuser (`/_/`):** `admin@playground.local` / `password123456`
- **Seeded RBAC users (created by `make stress-test`):**
  - `owner@playground.local` / `password123456`
  - `editor@playground.local` / `password123456`
  - `viewer@playground.local` / `password123456`
  - `outsider@playground.local` / `password123456`

See [BENCHMARK_REPORT.md](./BENCHMARK_REPORT.md) for measured throughput, p50/p95/p99 latencies, SSE delivery timing, DR verification results, and production caveats.