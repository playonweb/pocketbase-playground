# PocketBase Sovereign Architecture & Stress-Test Benchmark Report

**Environment:** Linux `x86_64` | PocketBase `v0.43.1` (downloaded from `https://ganigeorgiev.com/meta/pocketbase/pocketbase/download/v0.43.1/pocketbase_0.43.1_linux_amd64.zip`) | SQLite WAL mode | Single-process `127.0.0.1:8090`

---

## 1. Concurrency & Throughput Benchmarks

Executed via `make stress-test` (`scripts/stress_test.ts`):

| Workload | Requests | Concurrency | Total Time | Throughput (req/s) | p50 Latency | p95 Latency | Errors (`SQLITE_BUSY` / HTTP) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Writes** (`documents.create`) | 500 | 50 | 1008.9 ms | **495.6 req/s** | 79.5 ms | 220.6 ms | **0** |
| **Reads** (`documents.getList`) | 2,000 | 100 | 3110.9 ms | **642.9 req/s** | 143.5 ms | 263.4 ms | **0** |

### Key Takeaways
- **Zero `SQLITE_BUSY` errors** under 50 concurrent writers and 100 concurrent readers. PocketBase's built-in SQLite WAL mode + Go connection pooling handled the burst cleanly.
- **On-the-fly RBAC evaluation** (`workspace.workspace_members_via_workspace.user ?= @request.auth.id`) was active on every single read and write during the benchmark.

---

## 2. Functional & Security Verification

1. **Relational RBAC (`pb_migrations/1700000001_playground_schema.js`):**
   - `viewer` role can `getList` / `getOne` on `documents` (`200 OK`).
   - `viewer` role is blocked on `update` and `delete` (`404 Not Found` — PocketBase intentionally returns `404` when record-level `updateRule`/`deleteRule` denies access, preventing record existence leakage).
2. **Embedded Goja JS Hooks (`pb_hooks/main.pb.js`):**
   - **Free Plan Quota:** 10-document limit enforced server-side on `documents` create; 11th document rejected with `400 Bad Request`.
   - **Optimistic Concurrency Control:** `version` auto-increments on update; stale writes with mismatched `version` are rejected with `400 Bad Request`.
   - **Custom HMAC Webhook:** `POST /api/playground/webhook` verifies `X-Playground-Signature` (`HMAC-SHA256`), rejects invalid signatures (`401`), and writes `audit_logs` inside `$app.runInTransaction(...)`.
   - **Scheduled Cron:** `cronAdd("playground_wal_checkpoint", "*/5 * * * *", ...)` runs `PRAGMA wal_checkpoint(PASSIVE)` every 5 minutes.
3. **Zero-Downtime Backup & Restore:**
   - Triggered `adminPb.backups.create(...)` via SDK; verified archive creation (`playground_backup_*.zip`) in `pb_data/backups/` while the server remained live.
4. **Single-Binary Full-Stack Packaging:**
   - `make build-single-binary` compiles the Vite + TypeScript + Tailwind frontend into `pb_public/`, allowing `./pocketbase serve` to serve the SPA, REST API, Realtime SSE, and Admin UI from a single binary and port.

---

## 3. Friction Points Discovered

- **Migration Ordering for Back-Relations:** In `pb_migrations/`, referencing a back-relation (e.g. `workspace_members_via_workspace`) in `workspaces` rules fails if `workspace_members` has not been saved yet. Solution: create `workspaces` with `null` rules first, save `workspace_members`, then update `workspaces` rules.
- **404 vs 403 on Denied Record Mutations:** PocketBase returns `404` instead of `403` when `updateRule` or `deleteRule` evaluates to `false`. Clients expecting `403` should handle both `403` and `404` as authorization denials.
- **Auto-Cancellation in Benchmarks:** PocketBase's JS SDK auto-cancels duplicate in-flight requests by default. Intentional parallel queries (like stress tests or multi-widget dashboards) must pass `{ requestKey: null }`.
