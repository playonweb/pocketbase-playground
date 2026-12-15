/// <reference path="../pb_data/types.d.ts" />

// 1. Server-side quota enforcement on documents create
onRecordCreateRequest((e) => {
  const workspaceId = e.record.getString("workspace");
  if (!workspaceId) {
    throw new BadRequestError("workspace is required");
  }

  const workspace = $app.findRecordById("workspaces", workspaceId);
  if (workspace.getString("plan") === "free") {
    const existing = $app.findRecordsByFilter(
      "documents",
      "workspace = {:wsId}",
      "",
      10,
      0,
      { wsId: workspaceId }
    );
    if (existing.length >= 10) {
      throw new BadRequestError(
        "Free workspace quota exceeded: maximum 10 documents allowed on the free plan."
      );
    }
  }

  if (!e.record.getInt("version") || e.record.getInt("version") < 1) {
    e.record.set("version", 1);
  }

  return e.next();
}, "documents");

// 2. Optimistic concurrency control & version auto-increment on documents update
onRecordUpdateRequest((e) => {
  const original = e.record.original();
  const currentVersion = original.getInt("version") || 1;

  // Check if client provided a version for optimistic concurrency control
  const body = e.requestInfo().body;
  if (body && body.version !== undefined && body.version !== null) {
    const clientVersion = Number(body.version);
    if (clientVersion !== currentVersion) {
      throw new BadRequestError(
        `Stale write rejected: expected version ${currentVersion}, got ${clientVersion}`
      );
    }
  }

  e.record.set("version", currentVersion + 1);
  return e.next();
}, "documents");

// 3. Custom Webhook Endpoint with HMAC verification & DB transaction
routerAdd("POST", "/api/playground/webhook", (e) => {
  const secret = $os.getenv("PLAYGROUND_WEBHOOK_SECRET") || "playground-secret-key";
  const signature = e.request.header.get("X-Playground-Signature") || "";
  const rawBody = readerToString(e.request.body);

  const expectedSig = $security.hs256(rawBody, secret);
  const isValid = $security.equal(signature, expectedSig);

  if (!isValid) {
    return e.json(401, {
      error: "Invalid HMAC signature",
      expectedHeader: "X-Playground-Signature",
    });
  }

  let parsed = {};
  try {
    parsed = JSON.parse(rawBody || "{}");
  } catch (_) {
    parsed = { raw: rawBody };
  }

  let logId = "";
  $app.runInTransaction((txApp) => {
    const collection = txApp.findCollectionByNameOrId("audit_logs");
    const record = new Record(collection);
    record.set("event", parsed.event || "webhook.received");
    record.set("payload", parsed);
    record.set("signature_valid", true);
    txApp.save(record);
    logId = record.id;
  });

  return e.json(200, {
    ok: true,
    auditLogId: logId,
    event: parsed.event || "webhook.received",
  });
});

// 4. Scheduled Cron Job: SQLite WAL checkpoint & stats logging
cronAdd("playground_wal_checkpoint", "*/5 * * * *", () => {
  try {
    const result = arrayOf(
      new DynamicModel({
        busy: 0,
        log: 0,
        checkpointed: 0,
      })
    );
    $app.db().newQuery("PRAGMA wal_checkpoint(PASSIVE)").all(result);
    console.log("[cron:wal_checkpoint] WAL stats:", JSON.stringify(result));
  } catch (err) {
    console.error("[cron:wal_checkpoint] Error:", err);
  }
});
