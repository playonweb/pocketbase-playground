import PocketBase from "pocketbase";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn, ChildProcess } from "node:child_process";

const PB_URL = process.env.PB_URL || "http://127.0.0.1:8090";
const DR_PORT = 8091;
const DR_URL = `http://127.0.0.1:${DR_PORT}`;
const SUPERUSER_EMAIL = "admin@playground.local";
const SUPERUSER_PASS = "password123456";
const WEBHOOK_SECRET = process.env.PLAYGROUND_WEBHOOK_SECRET || "playground-secret-key";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

// Pure-TS PNG generator (CRC32 + zlib.deflateSync) for real image upload & thumbnail testing
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createSolidRgbPng(width: number, height: number): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const idx = rowStart + 1 + x * 3;
      raw[idx] = (x * 255) / width;
      raw[idx + 1] = (y * 255) / height;
      raw[idx + 2] = 180;
    }
  }

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function parsePngDimensions(buf: Buffer): { width: number; height: number } {
  const expectedSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(buf.length >= 24, `PNG buffer too small: ${buf.length}`);
  assert.ok(buf.subarray(0, 8).equals(expectedSig), "Invalid PNG signature");
  assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", "Missing IHDR chunk");
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function sha256Hex(buf: Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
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

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(url: string, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for health at ${url}`);
}

async function main() {
  console.log("=== PocketBase Sovereign Architecture & Stress-Test ===");
  console.log(`Target: ${PB_URL}\n`);

  // 1. Superuser auth + users + public self-service Sign Up
  const adminPb = new PocketBase(PB_URL);
  await adminPb.collection("_superusers").authWithPassword(SUPERUSER_EMAIL, SUPERUSER_PASS);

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
  const outsiderUser = await ensureUser("outsider@playground.local", "password123456");

  // Public self-service Sign Up test
  const signupEmail = `signup_test_${Date.now()}@playground.local`;
  const signupPass = "password123456";
  const publicPb = new PocketBase(PB_URL);
  const signedUpUser = await publicPb.collection("users").create({
    email: signupEmail,
    password: signupPass,
    passwordConfirm: signupPass,
  });
  await publicPb.collection("users").authWithPassword(signupEmail, signupPass);
  assert.equal(publicPb.authStore.record?.id, signedUpUser.id);
  console.log(`[1/12] Superuser auth, RBAC users & public Sign Up verified (${signupEmail}).`);

  // Authenticate actors
  const ownerPb = new PocketBase(PB_URL);
  await ownerPb.collection("users").authWithPassword("owner@playground.local", "password123456");
  const editorPb = new PocketBase(PB_URL);
  await editorPb.collection("users").authWithPassword("editor@playground.local", "password123456");
  const viewerPb = new PocketBase(PB_URL);
  await viewerPb.collection("users").authWithPassword("viewer@playground.local", "password123456");
  const outsiderPb = new PocketBase(PB_URL);
  await outsiderPb.collection("users").authWithPassword("outsider@playground.local", "password123456");

  // 2. Plan escalation protection
  let proCreateStatus = 0;
  try {
    await ownerPb.collection("workspaces").create({
      name: "Sneaky Pro WS",
      owner: ownerUser.id,
      plan: "pro",
    });
  } catch (e: any) {
    proCreateStatus = e.status;
  }
  assert.ok([400, 403].includes(proCreateStatus), `Expected 400/403 on pro self-create, got ${proCreateStatus}`);

  const freeWs = await ownerPb.collection("workspaces").create({
    name: `Free WS ${Date.now()}`,
    owner: ownerUser.id,
    plan: "free",
  });
  const upgradeWs = await ownerPb.collection("workspaces").create({
    name: `Upgrade WS ${Date.now()}`,
    owner: ownerUser.id,
    plan: "free",
  });

  let proUpdateStatus = 0;
  try {
    await ownerPb.collection("workspaces").update(freeWs.id, { plan: "pro" });
  } catch (e: any) {
    proUpdateStatus = e.status;
  }
  assert.ok([400, 403, 404].includes(proUpdateStatus), `Expected 400/403/404 on plan self-upgrade, got ${proUpdateStatus}`);
  console.log(`[2/12] Plan escalation blocked (create=${proCreateStatus}, update=${proUpdateStatus}).`);

  // 3. Atomic owner membership provisioning
  for (const ws of [freeWs, upgradeWs]) {
    const ownerMembers = await ownerPb.collection("workspace_members").getFullList({
      filter: ownerPb.filter("workspace = {:ws} && user = {:uid}", { ws: ws.id, uid: ownerUser.id }),
    });
    assert.equal(ownerMembers.length, 1, "Owner should be auto-provisioned as member");
    assert.equal(ownerMembers[0].role, "admin", "Owner auto-provisioned role should be admin");

    await ownerPb.collection("workspace_members").create({ workspace: ws.id, user: editorUser.id, role: "editor" });
    await ownerPb.collection("workspace_members").create({ workspace: ws.id, user: viewerUser.id, role: "viewer" });
  }
  console.log("[3/12] Atomic owner admin provisioning & workspace members verified.");

  // 4. Full Multi-Tenant RBAC Matrix
  const doc1 = await editorPb.collection("documents").create({
    workspace: freeWs.id,
    author: editorUser.id,
    title: "RBAC Test Doc",
    content: "<p>Hello Sovereign World</p>",
    version: 99, // Verify server forces version=1 on create
  });
  assert.equal(doc1.version, 1, "Server must force initial version=1 on create");

  // Outsider isolation
  const outsiderWorkspaces = await outsiderPb.collection("workspaces").getFullList({
    filter: outsiderPb.filter("id = {:ws}", { ws: freeWs.id }),
  });
  assert.equal(outsiderWorkspaces.length, 0, "Outsider must list 0 workspaces");
  const outsiderDocs = await outsiderPb.collection("documents").getFullList({
    filter: outsiderPb.filter("workspace = {:ws}", { ws: freeWs.id }),
  });
  assert.equal(outsiderDocs.length, 0, "Outsider must list 0 documents");

  let outsiderGetOneStatus = 0;
  try {
    await outsiderPb.collection("documents").getOne(doc1.id);
  } catch (e: any) {
    outsiderGetOneStatus = e.status;
  }
  assert.equal(outsiderGetOneStatus, 404);

  let outsiderCreateStatus = 0;
  try {
    await outsiderPb.collection("documents").create({
      workspace: freeWs.id,
      author: outsiderUser.id,
      title: "Outsider Intrusion",
    });
  } catch (e: any) {
    outsiderCreateStatus = e.status;
  }
  assert.ok([400, 403].includes(outsiderCreateStatus), `Expected 400/403 for outsider create, got ${outsiderCreateStatus}`);

  // Viewer RBAC
  const viewerRead = await viewerPb.collection("documents").getOne(doc1.id);
  assert.equal(viewerRead.id, doc1.id);

  let viewerCreateStatus = 0;
  try {
    await viewerPb.collection("documents").create({
      workspace: freeWs.id,
      author: viewerUser.id,
      title: "Viewer Write",
    });
  } catch (e: any) {
    viewerCreateStatus = e.status;
  }
  assert.ok([400, 403].includes(viewerCreateStatus), `Expected 400/403 for viewer create, got ${viewerCreateStatus}`);

  let viewerUpdateNoVerStatus = 0;
  try {
    await viewerPb.collection("documents").update(doc1.id, { title: "Viewer Hack" });
  } catch (e: any) {
    viewerUpdateNoVerStatus = e.status;
  }
  assert.equal(viewerUpdateNoVerStatus, 404, `Expected 404 for viewer update without version, got ${viewerUpdateNoVerStatus}`);

  let viewerUpdateWithVerStatus = 0;
  try {
    await viewerPb.collection("documents").update(doc1.id, { title: "Viewer Hack", version: 1 });
  } catch (e: any) {
    viewerUpdateWithVerStatus = e.status;
  }
  assert.equal(viewerUpdateWithVerStatus, 404, `Expected 404 for viewer update with version, got ${viewerUpdateWithVerStatus}`);

  let viewerDeleteStatus = 0;
  try {
    await viewerPb.collection("documents").delete(doc1.id);
  } catch (e: any) {
    viewerDeleteStatus = e.status;
  }
  assert.equal(viewerDeleteStatus, 404, `Expected 404 for viewer delete, got ${viewerDeleteStatus}`);

  // Author spoofing & cross-workspace move
  let authorSpoofStatus = 0;
  try {
    await editorPb.collection("documents").create({
      workspace: freeWs.id,
      author: ownerUser.id,
      title: "Spoofed Author",
    });
  } catch (e: any) {
    authorSpoofStatus = e.status;
  }
  assert.ok([400, 403].includes(authorSpoofStatus), `Expected 400/403 for author spoof, got ${authorSpoofStatus}`);

  let crossWsMoveStatus = 0;
  try {
    await editorPb.collection("documents").update(doc1.id, { workspace: upgradeWs.id, version: 1 });
  } catch (e: any) {
    crossWsMoveStatus = e.status;
  }
  assert.equal(crossWsMoveStatus, 404, `Expected 404 for cross-workspace move, got ${crossWsMoveStatus}`);
  console.log(
    `[4/12] Multi-tenant RBAC verified (outsider=0/404/${outsiderCreateStatus}, viewer=200/create:${viewerCreateStatus}/upd:${viewerUpdateWithVerStatus}/del:${viewerDeleteStatus}, spoof=${authorSpoofStatus}, move=${crossWsMoveStatus}).`
  );

  // 5. Strict & Atomic Optimistic Concurrency Control
  let noVerStatus = 0;
  try {
    await editorPb.collection("documents").update(doc1.id, { title: "Missing version" });
  } catch (e: any) {
    noVerStatus = e.status;
  }
  assert.equal(noVerStatus, 400, `Expected 400 when omitting version, got ${noVerStatus}`);

  const doc1v2 = await editorPb.collection("documents").update(doc1.id, {
    title: "RBAC Test Doc v2",
    version: 1,
  });
  assert.equal(doc1v2.version, 2);

  let staleStatus = 0;
  try {
    await editorPb.collection("documents").update(doc1.id, {
      title: "Stale Write",
      version: 1,
    });
  } catch (e: any) {
    staleStatus = e.status;
  }
  assert.equal(staleStatus, 409, `Expected 409 Conflict on stale write, got ${staleStatus}`);

  // Concurrent OCC race test: 10 parallel updates all targeting version=2
  const occRaceResults = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      editorPb
        .collection("documents")
        .update(doc1.id, { title: `Race Winner ${idx}`, version: 2 }, { requestKey: null })
        .then((rec) => ({ ok: true, version: rec.version, status: 200 }))
        .catch((err) => ({ ok: false, version: 0, status: err.status }))
    )
  );
  const occSuccesses = occRaceResults.filter((r) => r.ok);
  const occConflicts = occRaceResults.filter((r) => !r.ok && r.status === 409);
  assert.equal(occSuccesses.length, 1, `Expected exactly 1 OCC race winner, got ${occSuccesses.length}`);
  assert.equal(occSuccesses[0].version, 3);
  assert.equal(occConflicts.length, 9, `Expected 9 OCC 409 conflicts, got ${occConflicts.length}`);
  console.log("[5/12] Strict & Atomic OCC verified (missing=400, stale=409, 10x race=1 winner / 9x 409).");

  // 6. Atomic Free-Plan 10-Doc Quota (currently 1 doc in freeWs; add 7 more -> 8; fire 10 parallel -> 2 ok, 8 fail)
  for (let i = 2; i <= 8; i++) {
    await editorPb.collection("documents").create({
      workspace: freeWs.id,
      author: editorUser.id,
      title: `Quota Doc ${i}`,
    });
  }
  const quotaRaceResults = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      editorPb
        .collection("documents")
        .create(
          { workspace: freeWs.id, author: editorUser.id, title: `Quota Race ${idx}` },
          { requestKey: null }
        )
        .then(() => ({ ok: true, status: 200 }))
        .catch((err) => ({ ok: false, status: err.status }))
    )
  );
  const quotaSuccesses = quotaRaceResults.filter((r) => r.ok);
  const quotaRejected = quotaRaceResults.filter((r) => !r.ok && r.status === 400);
  assert.equal(quotaSuccesses.length, 2, `Expected exactly 2 quota race winners, got ${quotaSuccesses.length}`);
  assert.equal(quotaRejected.length, 8, `Expected 8 quota race rejections, got ${quotaRejected.length}`);
  const freeDocsList = await viewerPb.collection("documents").getFullList({
    filter: viewerPb.filter("workspace = {:ws}", { ws: freeWs.id }),
  });
  assert.equal(freeDocsList.length, 10, `Expected exactly 10 docs in freeWs, got ${freeDocsList.length}`);
  console.log("[6/12] Atomic Free-Plan 10-doc quota verified (10x parallel race at 8/10 -> 2 ok, 8 rejected).");

  // 7. Protected File Upload, MIME Rejection & ?thumb=100x100
  const badForm = new FormData();
  badForm.append("workspace", upgradeWs.id);
  badForm.append("author", editorUser.id);
  badForm.append("title", "Disallowed HTML");
  badForm.append("attachment", new Blob(["<h1>evil</h1>"], { type: "text/html" }), "evil.html");
  let badMimeStatus = 0;
  try {
    await editorPb.collection("documents").create(badForm);
  } catch (e: any) {
    badMimeStatus = e.status;
  }
  assert.equal(badMimeStatus, 400, `Expected 400 for disallowed text/html MIME, got ${badMimeStatus}`);

  const pngBytes = createSolidRgbPng(200, 200);
  const originalPngSha = sha256Hex(pngBytes);
  const goodForm = new FormData();
  goodForm.append("workspace", upgradeWs.id);
  goodForm.append("author", editorUser.id);
  goodForm.append("title", "Protected PNG Doc");
  goodForm.append("content", "PNG 200x200 attachment test");
  goodForm.append("attachment", new Blob([new Uint8Array(pngBytes)], { type: "image/png" }), "test_200x200.png");
  const pngDoc = await editorPb.collection("documents").create(goodForm);
  assert.ok(pngDoc.attachment, "Attachment filename should be set");

  // Fetch without token -> 403/404
  const unauthFileUrl = viewerPb.files.getURL(pngDoc, pngDoc.attachment);
  const unauthFileRes = await fetch(unauthFileUrl);
  assert.ok([403, 404].includes(unauthFileRes.status), `Expected 403/404 without token, got ${unauthFileRes.status}`);

  // Fetch with token -> 200 + SHA-256 match
  const viewerFileToken = await viewerPb.files.getToken();
  const authFileUrl = viewerPb.files.getURL(pngDoc, pngDoc.attachment, { token: viewerFileToken });
  const authFileRes = await fetch(authFileUrl);
  assert.equal(authFileRes.status, 200);
  const downloadedPng = Buffer.from(await authFileRes.arrayBuffer());
  assert.equal(sha256Hex(downloadedPng), originalPngSha, "Downloaded PNG SHA-256 mismatch");

  // Fetch ?thumb=100x100&token=... -> 200 + 100x100 PNG
  const thumbUrl = viewerPb.files.getURL(pngDoc, pngDoc.attachment, {
    thumb: "100x100",
    token: viewerFileToken,
  });
  const thumbRes = await fetch(thumbUrl);
  assert.equal(thumbRes.status, 200);
  const thumbBuf = Buffer.from(await thumbRes.arrayBuffer());
  const thumbDims = parsePngDimensions(thumbBuf);
  assert.deepEqual(thumbDims, { width: 100, height: 100 }, "Thumbnail must be 100x100 PNG");
  console.log("[7/12] Protected file upload, MIME rejection (400), token gate, SHA-256 & 100x100 thumbnail verified.");

  // 8. Custom HMAC Webhook + Multi-Table Atomic Transaction & Rollback
  const badWhRes = await fetch(`${PB_URL}/api/playground/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Playground-Signature": "deadbeef" },
    body: JSON.stringify({ event: "invalid.test" }),
  });
  assert.equal(badWhRes.status, 401);

  const auditBeforeRollback = (await adminPb.collection("audit_logs").getList(1, 1)).totalItems;
  const rollbackPayload = JSON.stringify({
    event: "workspace.upgrade",
    workspaceId: "nonexistent1234",
  });
  const rollbackSig = crypto.createHmac("sha256", WEBHOOK_SECRET).update(rollbackPayload).digest("hex");
  const rollbackRes = await fetch(`${PB_URL}/api/playground/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Playground-Signature": rollbackSig },
    body: rollbackPayload,
  });
  assert.ok(rollbackRes.status >= 400, `Expected failure for nonexistent workspaceId, got ${rollbackRes.status}`);
  const auditAfterRollback = (await adminPb.collection("audit_logs").getList(1, 1)).totalItems;
  assert.equal(auditAfterRollback, auditBeforeRollback, "audit_logs insert must roll back on workspace failure");

  const upgradePayload = JSON.stringify({
    event: "workspace.upgrade",
    workspaceId: upgradeWs.id,
  });
  const upgradeSig = crypto.createHmac("sha256", WEBHOOK_SECRET).update(upgradePayload).digest("hex");
  const upgradeRes = await fetch(`${PB_URL}/api/playground/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Playground-Signature": upgradeSig },
    body: upgradePayload,
  });
  assert.equal(upgradeRes.status, 200);
  const upgradedWs = await ownerPb.collection("workspaces").getOne(upgradeWs.id);
  assert.equal(upgradedWs.plan, "pro");
  const auditAfterUpgrade = (await adminPb.collection("audit_logs").getList(1, 1)).totalItems;
  assert.equal(auditAfterUpgrade, auditBeforeRollback + 1);
  console.log("[8/12] HMAC webhook verified (401 invalid sig, rollback on bad ws, atomic free->pro upgrade).");

  // 9. Scheduled Cron Job Verification
  const cronBefore = (
    await adminPb.collection("audit_logs").getList(1, 1, {
      filter: 'event = "cron.wal_checkpoint"',
    })
  ).totalItems;
  await adminPb.crons.run("playground_wal_checkpoint");

  let cronLog: any = null;
  for (let i = 0; i < 30; i++) {
    const res = await adminPb.collection("audit_logs").getList(1, 1, {
      filter: 'event = "cron.wal_checkpoint"',
      sort: "-created",
    });
    if (res.totalItems > cronBefore) {
      cronLog = res.items[0];
      break;
    }
    await sleep(100);
  }
  assert.ok(cronLog, "Expected cron.wal_checkpoint record in audit_logs");
  assert.equal(typeof cronLog.payload?.busy, "number");
  assert.equal(typeof cronLog.payload?.log, "number");
  assert.equal(typeof cronLog.payload?.checkpointed, "number");
  console.log(
    `[9/12] Cron WAL checkpoint verified (busy=${cronLog.payload.busy}, log=${cronLog.payload.log}, checkpointed=${cronLog.payload.checkpointed}).`
  );

  // 10. Realtime SSE Delivery Latency (<50ms)
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${PB_URL}/api/realtime`, {
    headers: { Accept: "text/event-stream" },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();

  let buffer = "";
  let clientId = "";
  const docWaiters: Array<(rec: { action: string; id: string; receivedAt: number }) => void> = [];

  const pumpSse = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let splitIdx: number;
        while ((splitIdx = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + 2);
          let eventName = "";
          let dataStr = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          const parsed = JSON.parse(dataStr);
          if (eventName === "PB_CONNECT") {
            clientId = parsed.clientId;
          } else if (eventName === "documents/*" || eventName.startsWith("documents/")) {
            const waiter = docWaiters.shift();
            if (waiter) {
              waiter({ action: parsed.action, id: parsed.record?.id, receivedAt: performance.now() });
            }
          }
        }
      }
    } catch {
      // expected on abort
    }
  })();

  for (let i = 0; i < 50 && !clientId; i++) {
    await sleep(20);
  }
  assert.ok(clientId, "Failed to receive PB_CONNECT clientId");

  const subRes = await fetch(`${PB_URL}/api/realtime`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: viewerPb.authStore.token,
    },
    body: JSON.stringify({ clientId, subscriptions: ["documents/*"] }),
  });
  assert.equal(subRes.status, 204);
  await sleep(50);

  const sseLatencies: number[] = [];
  for (let i = 0; i < 5; i++) {
    const evtPromise = new Promise<{ action: string; id: string; receivedAt: number }>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("SSE event timeout")), 3000);
      docWaiters.push((evt) => {
        clearTimeout(t);
        resolve(evt);
      });
    });
    const sentAt = performance.now();
    const created = await editorPb.collection("documents").create({
      workspace: upgradeWs.id,
      author: editorUser.id,
      title: `SSE Ping ${i}`,
    });
    const evt = await evtPromise;
    assert.equal(evt.id, created.id);
    sseLatencies.push(evt.receivedAt - sentAt);
  }
  sseAbort.abort();
  await pumpSse;

  sseLatencies.sort((a, b) => a - b);
  const sseP50 = percentile(sseLatencies, 50);
  const sseMax = sseLatencies[sseLatencies.length - 1];
  assert.ok(sseP50 < 50, `Expected SSE p50 < 50ms, got ${sseP50.toFixed(2)}ms`);
  console.log(`[10/12] Realtime SSE delivery verified (5 events: p50=${sseP50.toFixed(2)}ms, max=${sseMax.toFixed(2)}ms).`);

  // 11. SQLite WAL Concurrency Benchmark (500 writes @ 50c + 2000 reads @ 100c with sort=-updated)
  console.log("\n[11/12] Running SQLite WAL Concurrency Benchmark...");
  const writeStart = performance.now();
  const writeTasks = Array.from({ length: 500 }, (_, i) => () =>
    editorPb.collection("documents").create(
      {
        workspace: upgradeWs.id,
        author: editorUser.id,
        title: `Stress Doc ${i}`,
      },
      { requestKey: null }
    )
  );
  const writeRes = await runPool(writeTasks, 50);
  const writeTotalMs = performance.now() - writeStart;
  assert.equal(writeRes.errors, 0, `Write errors: ${writeRes.errorSamples.join("; ")}`);

  const readStart = performance.now();
  const listFilter = viewerPb.filter("workspace = {:ws}", { ws: upgradeWs.id });
  const readTasks = Array.from({ length: 2000 }, () => () =>
    viewerPb.collection("documents").getList(1, 20, {
      filter: listFilter,
      sort: "-updated",
      requestKey: null,
    })
  );
  const readRes = await runPool(readTasks, 100);
  const readTotalMs = performance.now() - readStart;
  assert.equal(readRes.errors, 0, `Read errors: ${readRes.errorSamples.join("; ")}`);

  const writeRps = (500 / writeTotalMs) * 1000;
  const readRps = (2000 / readTotalMs) * 1000;
  console.log("\n--- BENCHMARK RESULTS ---");
  console.log(
    `WRITES (500 creates, c=50):  total=${writeTotalMs.toFixed(1)}ms, rps=${writeRps.toFixed(1)}, p50=${percentile(writeRes.latencies, 50).toFixed(1)}ms, p95=${percentile(writeRes.latencies, 95).toFixed(1)}ms, p99=${percentile(writeRes.latencies, 99).toFixed(1)}ms, errors=${writeRes.errors}`
  );
  console.log(
    `READS  (2000 lists, c=100):  total=${readTotalMs.toFixed(1)}ms, rps=${readRps.toFixed(1)}, p50=${percentile(readRes.latencies, 50).toFixed(1)}ms, p95=${percentile(readRes.latencies, 95).toFixed(1)}ms, p99=${percentile(readRes.latencies, 99).toFixed(1)}ms, errors=${readRes.errors}`
  );

  // 12. Real Zero-Downtime Backup, Wipe & Restore DR Drill
  const preDocsCount = (await adminPb.collection("documents").getList(1, 1)).totalItems;
  const preUsersCount = (await adminPb.collection("users").getList(1, 1)).totalItems;
  const preWorkspacesCount = (await adminPb.collection("workspaces").getList(1, 1)).totalItems;
  const preAuditCount = (await adminPb.collection("audit_logs").getList(1, 1)).totalItems;

  const backupName = `playground_backup_${Date.now()}.zip`;
  const drStart = performance.now();
  await adminPb.backups.create(backupName);

  const adminFileToken = await adminPb.files.getToken();
  const backupDownloadUrl = adminPb.backups.getDownloadURL(adminFileToken, backupName);
  const zipRes = await fetch(backupDownloadUrl);
  assert.equal(zipRes.status, 200);
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());

  const tmpZipPath = `/tmp/${backupName}`;
  const drDir = path.resolve(process.cwd(), "pb_data_dr_verify");
  let drProc: ChildProcess | null = null;

  try {
    fs.writeFileSync(tmpZipPath, zipBuf);
    fs.rmSync(drDir, { recursive: true, force: true });
    fs.mkdirSync(drDir, { recursive: true });
    execFileSync("unzip", ["-oq", tmpZipPath, "-d", drDir]);

    drProc = spawn("./pocketbase", ["serve", `--dir=${drDir}`, `--http=127.0.0.1:${DR_PORT}`], {
      cwd: process.cwd(),
      stdio: "ignore",
    });

    await waitForHealth(DR_URL, 15000);

    const drAdminPb = new PocketBase(DR_URL);
    await drAdminPb.collection("_superusers").authWithPassword(SUPERUSER_EMAIL, SUPERUSER_PASS);

    // Verify all user auth hashes survived
    for (const email of ["owner@playground.local", "editor@playground.local", "viewer@playground.local", signupEmail]) {
      const uPb = new PocketBase(DR_URL);
      await uPb.collection("users").authWithPassword(email, "password123456");
      assert.ok(uPb.authStore.isValid, `Auth failed after restore for ${email}`);
    }

    // Verify exact record counts survived
    assert.equal((await drAdminPb.collection("documents").getList(1, 1)).totalItems, preDocsCount);
    assert.equal((await drAdminPb.collection("users").getList(1, 1)).totalItems, preUsersCount);
    assert.equal((await drAdminPb.collection("workspaces").getList(1, 1)).totalItems, preWorkspacesCount);
    assert.equal((await drAdminPb.collection("audit_logs").getList(1, 1)).totalItems, preAuditCount);

    // Verify uploaded PNG & 100x100 thumbnail survived intact on restored instance
    const drViewerPb = new PocketBase(DR_URL);
    await drViewerPb.collection("users").authWithPassword("viewer@playground.local", "password123456");
    const drPngDoc = await drViewerPb.collection("documents").getOne(pngDoc.id);
    const drToken = await drViewerPb.files.getToken();

    const drOrigRes = await fetch(drViewerPb.files.getURL(drPngDoc, drPngDoc.attachment, { token: drToken }));
    assert.equal(drOrigRes.status, 200);
    const drOrigSha = sha256Hex(Buffer.from(await drOrigRes.arrayBuffer()));
    assert.equal(drOrigSha, originalPngSha, "Restored PNG SHA-256 mismatch");

    const drThumbRes = await fetch(
      drViewerPb.files.getURL(drPngDoc, drPngDoc.attachment, { thumb: "100x100", token: drToken })
    );
    assert.equal(drThumbRes.status, 200);
    const drThumbDims = parsePngDimensions(Buffer.from(await drThumbRes.arrayBuffer()));
    assert.deepEqual(drThumbDims, { width: 100, height: 100 });

    const drTotalMs = performance.now() - drStart;
    console.log(
      `[12/12] Zero-downtime Backup + Cold Wipe & Restore DR Drill passed in ${drTotalMs.toFixed(1)}ms!`
    );
    console.log(
      `        Restored & verified: docs=${preDocsCount}, users=${preUsersCount}, workspaces=${preWorkspacesCount}, audit_logs=${preAuditCount}, PNG SHA-256=${drOrigSha.slice(0, 16)}...`
    );
  } finally {
    if (drProc && !drProc.killed) {
      drProc.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          drProc?.kill("SIGKILL");
          resolve();
        }, 3000);
        drProc!.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    fs.rmSync(drDir, { recursive: true, force: true });
    fs.rmSync(tmpZipPath, { force: true });
  }

  console.log("\nALL 12 SOVEREIGN ARCHITECTURE & STRESS-TEST CHECKS PASSED.");
}

main().catch((err) => {
  console.error("Stress test failed:", err);
  process.exit(1);
});
