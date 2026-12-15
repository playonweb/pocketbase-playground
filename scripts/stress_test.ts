import PocketBase from "pocketbase";
import crypto from "node:crypto";
import assert from "node:assert/strict";

const PB_URL = process.env.PB_URL || "http://127.0.0.1:8090";
const SUPERUSER_EMAIL = "admin@playground.local";
const SUPERUSER_PASS = "password123456";
const WEBHOOK_SECRET = process.env.PLAYGROUND_WEBHOOK_SECRET || "playground-secret-key";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

async function runPool<T>(
  tasks: (() => Promise<T>)[],
  concurrency: number
): Promise<{ latencies: number[]; errors: number; errorSamples: string[] }> {
  const latencies: number[] = [];
  let errors = 0;
  const errorSamples: string[] = [];
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < tasks.length) {
      const i = nextIdx++;
      const start = performance.now();
      try {
        await tasks[i]();
        latencies.push(performance.now() - start);
      } catch (err: any) {
        errors++;
        if (errorSamples.length < 5) {
          errorSamples.push(err?.message || String(err));
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  latencies.sort((a, b) => a - b);
  return { latencies, errors, errorSamples };
}

async function main() {
  console.log("=== PocketBase Sovereign Architecture & Stress-Test ===");
  console.log(`Target: ${PB_URL}\n`);

  const adminPb = new PocketBase(PB_URL);
  await adminPb.collection("_superusers").authWithPassword(SUPERUSER_EMAIL, SUPERUSER_PASS);
  console.log("[1/5] Superuser authenticated.");

  // Helper to create or fetch test user
  async function ensureUser(email: string, password: string) {
    try {
      return await adminPb.collection("users").create({
        email,
        password,
        passwordConfirm: password,
        verified: true,
      });
    } catch {
      return await adminPb.collection("users").getFirstListItem(`email="${email}"`);
    }
  }

  const ownerUser = await ensureUser("owner@playground.local", "password123456");
  const editorUser = await ensureUser("editor@playground.local", "password123456");
  const viewerUser = await ensureUser("viewer@playground.local", "password123456");

  // Authenticate as owner
  const ownerPb = new PocketBase(PB_URL);
  await ownerPb.collection("users").authWithPassword("owner@playground.local", "password123456");

  // Create free & pro workspaces
  const freeWs = await ownerPb.collection("workspaces").create({
    name: `Free WS ${Date.now()}`,
    owner: ownerUser.id,
    plan: "free",
  });
  const proWs = await ownerPb.collection("workspaces").create({
    name: `Pro WS ${Date.now()}`,
    owner: ownerUser.id,
    plan: "pro",
  });

  // Add members (owner as admin, editor as editor, viewer as viewer)
  for (const ws of [freeWs, proWs]) {
    await ownerPb.collection("workspace_members").create({ workspace: ws.id, user: ownerUser.id, role: "admin" });
    await ownerPb.collection("workspace_members").create({ workspace: ws.id, user: editorUser.id, role: "editor" });
    await ownerPb.collection("workspace_members").create({ workspace: ws.id, user: viewerUser.id, role: "viewer" });
  }
  console.log("[2/5] Workspaces & RBAC members seeded.");

  // Test RBAC: viewer can read, but gets 403 on create/update/delete
  const editorPb = new PocketBase(PB_URL);
  await editorPb.collection("users").authWithPassword("editor@playground.local", "password123456");

  const viewerPb = new PocketBase(PB_URL);
  await viewerPb.collection("users").authWithPassword("viewer@playground.local", "password123456");

  const doc1 = await editorPb.collection("documents").create({
    workspace: freeWs.id,
    author: editorUser.id,
    title: "RBAC Test Doc",
    content: "<p>Hello Sovereign World</p>",
    version: 1,
  });

  // Viewer read -> 200
  const viewerRead = await viewerPb.collection("documents").getOne(doc1.id);
  assert.equal(viewerRead.id, doc1.id);

  // Viewer update -> 403/404 (PocketBase returns 404 when updateRule denies a record)
  let viewerUpdateStatus = 0;
  try {
    await viewerPb.collection("documents").update(doc1.id, { title: "Hacked" });
  } catch (e: any) {
    viewerUpdateStatus = e.status;
  }
  assert.ok([403, 404].includes(viewerUpdateStatus), `Expected 403 or 404 for viewer update, got ${viewerUpdateStatus}`);

  // Viewer delete -> 403/404
  let viewerDeleteStatus = 0;
  try {
    await viewerPb.collection("documents").delete(doc1.id);
  } catch (e: any) {
    viewerDeleteStatus = e.status;
  }
  assert.ok([403, 404].includes(viewerDeleteStatus), `Expected 403 or 404 for viewer delete, got ${viewerDeleteStatus}`);
  console.log("[3/5] RBAC verified: viewer can read (200), blocked on update/delete (403).");

  // Test Optimistic Concurrency Control
  const updatedDoc1 = await editorPb.collection("documents").update(doc1.id, {
    title: "RBAC Test Doc v2",
    version: 1,
  });
  assert.equal(updatedDoc1.version, 2, "Version should auto-increment to 2");

  let staleStatus = 0;
  try {
    await editorPb.collection("documents").update(doc1.id, {
      title: "Stale Write",
      version: 1,
    });
  } catch (e: any) {
    staleStatus = e.status;
  }
  assert.equal(staleStatus, 400, "Stale write should be rejected with 400");

  // Test Free Workspace Quota (max 10 docs; 1 already created, create 9 more, 11th must fail)
  for (let i = 2; i <= 10; i++) {
    await editorPb.collection("documents").create({
      workspace: freeWs.id,
      author: editorUser.id,
      title: `Quota Doc ${i}`,
    });
  }
  let quotaStatus = 0;
  try {
    await editorPb.collection("documents").create({
      workspace: freeWs.id,
      author: editorUser.id,
      title: "Quota Doc 11 (Should Fail)",
    });
  } catch (e: any) {
    quotaStatus = e.status;
  }
  assert.equal(quotaStatus, 400, "11th document in free workspace should be rejected with 400");

  // Test Custom Webhook HMAC + Transaction
  const webhookPayload = JSON.stringify({ event: "stress_test.ping", ts: Date.now() });
  const sig = crypto.createHmac("sha256", WEBHOOK_SECRET).update(webhookPayload).digest("hex");
  const whRes = await fetch(`${PB_URL}/api/playground/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Playground-Signature": sig,
    },
    body: webhookPayload,
  });
  assert.equal(whRes.status, 200, "Valid HMAC webhook should return 200");
  console.log("[4/5] Goja JS Hooks verified: OCC, Free Quota (10 max), and HMAC Webhook.");

  // Stress Test: 500 concurrent creates + 2,000 concurrent reads
  console.log("\n[5/5] Running SQLite Concurrency Benchmark...");
  const writeStart = performance.now();
  const writeTasks = Array.from({ length: 500 }, (_, i) => () =>
    editorPb.collection("documents").create(
      {
        workspace: proWs.id,
        author: editorUser.id,
        title: `Stress Doc ${i}`,
      },
      { requestKey: null }
    )
  );
  const writeRes = await runPool(writeTasks, 50);
  const writeTotalMs = performance.now() - writeStart;

  const readStart = performance.now();
  const readTasks = Array.from({ length: 2000 }, () => () =>
    viewerPb.collection("documents").getList(1, 20, {
      filter: `workspace="${proWs.id}"`,
      requestKey: null,
    })
  );
  const readRes = await runPool(readTasks, 100);
  const readTotalMs = performance.now() - readStart;

  console.log("\n--- BENCHMARK RESULTS ---");
  console.log(
    `WRITES (500 creates, concurrency=50): total=${writeTotalMs.toFixed(1)}ms, rps=${(
      (500 / writeTotalMs) *
      1000
    ).toFixed(1)}, p50=${percentile(writeRes.latencies, 50).toFixed(1)}ms, p95=${percentile(
      writeRes.latencies,
      95
    ).toFixed(1)}ms, errors=${writeRes.errors}`
  );
  console.log(
    `READS  (2000 lists, concurrency=100): total=${readTotalMs.toFixed(1)}ms, rps=${(
      (2000 / readTotalMs) *
      1000
    ).toFixed(1)}, p50=${percentile(readRes.latencies, 50).toFixed(1)}ms, p95=${percentile(
      readRes.latencies,
      95
    ).toFixed(1)}ms, errors=${readRes.errors}`
  );

  // Backup API test
  const backupName = `playground_backup_${Date.now()}.zip`;
  await adminPb.backups.create(backupName);
  const backups = await adminPb.backups.getFullList();
  const found = backups.some((b) => b.key === backupName);
  assert.equal(found, true, "Created backup should appear in backups list");
  console.log(`\nBackup created & verified via API: ${backupName}`);
}

main().catch((err) => {
  console.error("Stress test failed:", err);
  process.exit(1);
});
