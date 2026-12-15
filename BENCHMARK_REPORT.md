# PocketBase Sovereign Architecture & Stress-Test Benchmark Report

**Environment:** Linux `x86_64` | PocketBase `v0.43.1` (`https://ganigeorgiev.com/meta/pocketbase/pocketbase/download/v0.43.1/pocketbase_0.43.1_linux_amd64.zip`) | SQLite WAL mode | Single-process `127.0.0.1:8090`

---

## 1. Concurrency, Latency & DR Benchmarks

Executed via `make stress-test` ([`scripts/stress_test.ts`](./scripts/stress_test.ts)) with full relational RBAC, autodate sorting (`sort=-updated`), transactional hooks, and protected file verification active:

| Workload | Volume | Concurrency | Total Time | Throughput | p50 | p95 | p99 | Errors |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Writes** (`documents.create` in `pro` ws) | 500 | 50 | 1290.6 ms | **387.4 req/s** | 105.0 ms | 283.7 ms | 382.2 ms | **0** |
| **Reads** (`documents.getList` `sort=-updated`) | 2,000 | 100 | 3746.0 ms | **533.9 req/s** | 175.9 ms | 354.6 ms | 433.6 ms | **0** |
| **Realtime SSE** (`documents/*` delivery) | 5 seq | 1 stream | — | — | **3.15 ms** | — | **3.94 ms** (max) | **0** |
| **DR Drill** (live backup -> wipe -> restore `:8091`) | 1028 docs | 1 archive | **800.9 ms** | — | — | — | — | **0** |

### Key Takeaways
- **Zero `SQLITE_BUSY` errors** across 50 concurrent writers and 100 concurrent readers while evaluating multi-table RBAC rules and transactional hooks on every request.
- **Sub-4ms Realtime SSE:** Sequential `documents.create` broadcasts arrived at the SSE subscriber with `p50 = 3.15 ms` and `max = 3.94 ms` (well below the `<50 ms` target).
- **800.9 ms Zero-Downtime Backup & Cold Restore:** Triggered `adminPb.backups.create(...)` while live, downloaded the zip archive, unzipped into a freshly wiped `pb_data_dr_verify/`, booted a separate PocketBase instance on `127.0.0.1:8091`, and verified:
  - All 5 users (including newly signed-up public users) authenticated cleanly (password hashes preserved).
  - Exact counts matched (`documents=1028`, `users=5`, `workspaces=7`, `audit_logs=4`).
  - Uploaded 200x200 PNG attachment matched byte-for-byte (`SHA-256: 4fe5468df437512a...`) and `?thumb=100x100&token=...` served a valid `100x100` PNG.

---

## 2. Security, RBAC & Server-Side Hook Verification

1. **Multi-Tenant Relational RBAC (`pb_migrations/1700000001_playground_schema.js` + `1700000002_harden_schema_and_autodates.js`):**
   - **Public Sign Up & Plan Escalation Protection:** Unauthenticated users can self-register (`users.create`), can create `free` workspaces (owner auto-provisioned as `admin`), and are blocked from creating `pro` workspaces (`400`) or self-upgrading `plan` (`404`).
   - **Tenant Isolation (`outsider`):** Lists `0` workspaces and `0` documents; gets `404` on `getOne` and `400` on `create`.
   - **Role Enforcement (`viewer`):** Reads `documents` (`200`), blocked on `create` (`400`), `update` (`404`, with or without `version`), and `delete` (`404`).
   - **Anti-Spoofing (`editor`):** Blocked from forging `author` on `create` (`400`) or moving documents across workspaces (`404`).
2. **Race-Free Goja JS Hooks (`pb_hooks/main.pb.js`):**
   - **Strict Atomic OCC:** Missing `version` returns `400`; stale `version` returns `409 Conflict`; firing **10 concurrent updates** at `version=2` yielded **exactly 1 winner (`version=3`) and 9 `409` rejections**.
   - **Atomic Free-Plan Quota:** Firing **10 concurrent creates** into a `free` workspace already at `8/10` documents yielded **exactly 2 winners (`10/10` total) and 8 `400` rejections**.
   - **Protected Attachments & Thumbnails:** Unauthenticated/tokenless file fetches return `404`; valid `pb.files.getToken()` fetches return `200` with exact SHA-256 and `100x100` thumbnails; disallowed `text/html` MIME uploads return `400`.
   - **HMAC Webhook & Multi-Table Rollback:** Invalid `X-Playground-Signature` returns `401`; a valid `workspace.upgrade` targeting a nonexistent `workspaceId` rolls back its `audit_logs` write cleanly; a valid `workspace.upgrade` atomically logs the audit event and upgrades `plan` to `pro`.
   - **Scheduled Cron (`playground_wal_checkpoint`):** Verified via `adminPb.crons.run(...)` — executes `PRAGMA wal_checkpoint(PASSIVE)` (`busy=0, log=104, checkpointed=104`), writes structured logs via `$app.logger().info(...)`, and records an `audit_logs` entry.

---

## 3. Friction Points & Architectural Lessons Discovered

1. **Missing `created`/`updated` Autodates in Custom Migrations (v0.23+ / v0.43.1):**
   - In PocketBase v0.23+, collections created programmatically via `new Collection(...)` do **not** auto-create `created`/`updated` columns unless `AutodateField` entries are explicitly added. Querying `sort: "-updated"` against a collection lacking `updated` fails with HTTP `400` (`"Something went wrong while processing your request."`). Fixed via forward-only migration `1700000002_harden_schema_and_autodates.js`.
2. **Migration Ordering for Back-Relations (`*_via_*`):**
   - Referencing `workspace_members_via_workspace` inside `workspaces` rules fails if `workspace_members` has not yet been saved. Solution: save `workspaces` with `null` rules first, create `workspace_members`, then update `workspaces` rules.
3. **`404` vs `403` on Failed Record Access Rules:**
   - PocketBase returns `404 Not Found` when record-level `viewRule`, `updateRule`, or `deleteRule` fails (preventing record-existence enumeration), and `400 Bad Request` when `createRule` fails. Clients and test suites should treat `400`/`403`/`404` appropriately rather than hardcoding `403`.
4. **TOCTOU Races & Rule Ordering in Hooks:**
   - `onRecordCreateRequest` / `onRecordUpdateRequest` run *before* PocketBase's write transaction and *before* `updateRule` evaluation:
     - Quota checks and OCC version checks in `*Request` hooks suffer from TOCTOU races under parallel bursts; moving them into `onRecordCreateExecute` / `onRecordUpdateExecute` wrapped in `e.app.runInTransaction(...)` serializes them safely under SQLite's write lock.
     - Validating `body.version` in `onRecordUpdateRequest` without first checking `e.app.canAccessRecord(e.record, info, e.collection.updateRule)` leaks `400 version is required` to unauthorized `viewer`s instead of letting PocketBase return `404`.
5. **`console.log()` Hidden Outside `--dev`:**
   - Standard `console.log()` calls in `pb_hooks/` only print when `--dev` is enabled. Production hooks and cron jobs should use `$app.logger().info(...)` so events persist in `pb_data/auxiliary.db` (`_logs`).
6. **Async `POST /api/crons/:id` Execution:**
   - Triggering a cron via `adminPb.crons.run(...)` returns `204 No Content` immediately (`~0.25ms`) while the job executes asynchronously in a background goroutine. Callers verifying side effects must wait/poll for completion.
7. **Protected File Tokens for Private Attachments & Thumbnails:**
   - Setting `protected: true` on `documents.attachment` prevents public file enumeration, requiring clients to fetch short-lived tokens (`pb.files.getToken()`) and append `?thumb=100x100&token=...`.
8. **JS SDK Request Auto-Cancellation:**
   - PocketBase's JS SDK cancels duplicate in-flight requests automatically by default (`requestKey`). Intentional parallel reads/writes (dashboards, stress tests) must pass `{ requestKey: null }`.
