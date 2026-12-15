/// <reference path="../pb_data/types.d.ts" />

// 1. Atomically auto-provision workspace owner as admin in workspace_members
onRecordCreate((e) => {
  const ownerId = e.record.getString("owner");
  return e.app.runInTransaction((txApp) => {
    const origApp = e.app;
    e.app = txApp;
    try {
      e.next();
    } finally {
      e.app = origApp;
    }

    if (ownerId) {
      const existingCount = txApp.countRecords(
        "workspace_members",
        $dbx.hashExp({ workspace: e.record.id, user: ownerId })
      );
      if (existingCount === 0) {
        const membersCol = txApp.findCollectionByNameOrId("workspace_members");
        const membership = new Record(membersCol);
        membership.set("workspace", e.record.id);
        membership.set("user", ownerId);
        membership.set("role", "admin");
        txApp.save(membership);
      }
    }
  });
}, "workspaces");

// 2. Force initial document version = 1 on create (prevent client spoofing)
onRecordValidate((e) => {
  if (e.record.isNew()) {
    e.record.set("version", 1);
  }
  return e.next();
}, "documents");

// 3. Atomic free-plan quota enforcement (serialized under SQLite write tx)
onRecordCreateExecute((e) => {
  const workspaceId = e.record.getString("workspace");
  if (!workspaceId) {
    throw new BadRequestError("workspace is required");
  }

  return e.app.runInTransaction((txApp) => {
    const workspace = txApp.findRecordById("workspaces", workspaceId);
    if (workspace.getString("plan") === "free") {
      const count = txApp.countRecords(
        "documents",
        $dbx.hashExp({ workspace: workspaceId })
      );
      if (count >= 10) {
        throw new BadRequestError(
          "Free workspace quota exceeded: maximum 10 documents allowed on the free plan."
        );
      }
    }

    const origApp = e.app;
    e.app = txApp;
    try {
      return e.next();
    } finally {
      e.app = origApp;
    }
  });
}, "documents");

// 4a. Require explicit integer version on document update requests (after auth check)
onRecordUpdateRequest((e) => {
  const info = e.requestInfo();
  if (!e.hasSuperuserAuth()) {
    const canAccess =
      e.collection.updateRule !== null &&
      e.app.canAccessRecord(e.record, info, e.collection.updateRule);
    if (!canAccess) {
      return e.next();
    }
  }

  const body = info.body;
  if (!body || body.version === undefined || body.version === null || body.version === "") {
    throw new BadRequestError("version is required for optimistic concurrency control");
  }

  const parsedVersion = Number(body.version);
  if (!Number.isInteger(parsedVersion) || parsedVersion < 1) {
    throw new BadRequestError("version must be a positive integer");
  }

  e.record.set("version", parsedVersion);
  return e.next();
}, "documents");

// 4b. Atomic optimistic concurrency control & version increment inside write tx
onRecordUpdateExecute((e) => {
  return e.app.runInTransaction((txApp) => {
    const fresh = txApp.findRecordById("documents", e.record.id);
    const dbVersion = fresh.getInt("version") || 1;
    const claimedVersion = e.record.getInt("version");

    if (claimedVersion !== dbVersion) {
      throw new ApiError(
        409,
        "Stale write rejected: expected version " + dbVersion + ", got " + claimedVersion,
        { expectedVersion: dbVersion, receivedVersion: claimedVersion }
      );
    }

    e.record.set("version", dbVersion + 1);

    const origApp = e.app;
    e.app = txApp;
    try {
      return e.next();
    } finally {
      e.app = origApp;
    }
  });
}, "documents");

// 5. Hardened HMAC Webhook with multi-table atomic transaction
routerAdd("POST", "/api/playground/webhook", (e) => {
  const secret = $os.getenv("PLAYGROUND_WEBHOOK_SECRET") || "playground-secret-key";
  const signature = e.request.header.get("X-Playground-Signature") || "";
  const rawBody = toString(e.request.body, 1024 * 1024);

  const expectedSig = $security.hs256(rawBody, secret);
  const isValid = $security.equal(signature, expectedSig);

  if (!isValid) {
    return e.json(401, {
      error: "Invalid HMAC signature",
      expectedHeader: "X-Playground-Signature",
    });
  }

  let parsed = null;
  try {
    parsed = JSON.parse(rawBody || "{}");
  } catch (_) {
    return e.json(400, { error: "Invalid JSON payload" });
  }

  let logId = "";
  let upgradedWorkspaceId = null;

  $app.runInTransaction((txApp) => {
    const auditCol = txApp.findCollectionByNameOrId("audit_logs");
    const logRecord = new Record(auditCol);
    logRecord.set("event", parsed.event || "webhook.received");
    logRecord.set("payload", parsed);
    logRecord.set("signature_valid", true);
    txApp.save(logRecord);
    logId = logRecord.id;

    if (parsed.event === "workspace.upgrade") {
      if (!parsed.workspaceId || typeof parsed.workspaceId !== "string") {
        throw new BadRequestError("workspaceId is required for workspace.upgrade");
      }
      const ws = txApp.findRecordById("workspaces", parsed.workspaceId);
      ws.set("plan", "pro");
      txApp.save(ws);
      upgradedWorkspaceId = ws.id;
    }
  });

  return e.json(200, {
    ok: true,
    auditLogId: logId,
    event: parsed.event || "webhook.received",
    upgradedWorkspaceId,
  });
});

// 6. Scheduled Cron Job: SQLite WAL checkpoint + structured logger + audit_logs persistence
cronAdd("playground_wal_checkpoint", "*/5 * * * *", () => {
  try {
    const stats = new DynamicModel({
      busy: 0,
      log: 0,
      checkpointed: 0,
    });
    $app.db().newQuery("PRAGMA wal_checkpoint(PASSIVE)").one(stats);

    $app.logger().info(
      "[cron:wal_checkpoint] WAL checkpoint complete",
      "busy",
      stats.busy,
      "log",
      stats.log,
      "checkpointed",
      stats.checkpointed
    );

    const auditCol = $app.findCollectionByNameOrId("audit_logs");
    const logRecord = new Record(auditCol);
    logRecord.set("event", "cron.wal_checkpoint");
    logRecord.set("payload", {
      busy: stats.busy,
      log: stats.log,
      checkpointed: stats.checkpointed,
    });
    logRecord.set("signature_valid", true);
    $app.save(logRecord);
  } catch (err) {
    $app.logger().error("[cron:wal_checkpoint] Error", "error", String(err));
  }
});
