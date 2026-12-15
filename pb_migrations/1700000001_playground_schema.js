/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const usersCollection = app.findCollectionByNameOrId("users");

  // 1. workspaces (rules set after workspace_members exists)
  const workspaces = new Collection({
    name: "workspaces",
    type: "base",
    listRule: null,
    viewRule: null,
    createRule: '@request.auth.id != "" && @request.body.owner = @request.auth.id',
    updateRule: null,
    deleteRule: '@request.auth.id != "" && owner = @request.auth.id',
    fields: [
      {
        name: "name",
        type: "text",
        required: true,
        min: 1,
        max: 120,
      },
      {
        name: "owner",
        type: "relation",
        required: true,
        collectionId: usersCollection.id,
        maxSelect: 1,
        cascadeDelete: false,
      },
      {
        name: "plan",
        type: "select",
        required: true,
        maxSelect: 1,
        values: ["free", "pro"],
      },
    ],
  });
  app.save(workspaces);

  // 2. workspace_members
  const workspaceMembers = new Collection({
    name: "workspace_members",
    type: "base",
    listRule: '@request.auth.id != "" && (user = @request.auth.id || workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.user ?= @request.auth.id)',
    viewRule: '@request.auth.id != "" && (user = @request.auth.id || workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.user ?= @request.auth.id)',
    createRule: '@request.auth.id != "" && (workspace.owner = @request.auth.id || (workspace.workspace_members_via_workspace.user ?= @request.auth.id && workspace.workspace_members_via_workspace.role ?= "admin"))',
    updateRule: '@request.auth.id != "" && (workspace.owner = @request.auth.id || (workspace.workspace_members_via_workspace.user ?= @request.auth.id && workspace.workspace_members_via_workspace.role ?= "admin"))',
    deleteRule: '@request.auth.id != "" && (workspace.owner = @request.auth.id || (workspace.workspace_members_via_workspace.user ?= @request.auth.id && workspace.workspace_members_via_workspace.role ?= "admin"))',
    indexes: [
      "CREATE UNIQUE INDEX idx_workspace_members_unique ON workspace_members (workspace, user)",
    ],
    fields: [
      {
        name: "workspace",
        type: "relation",
        required: true,
        collectionId: workspaces.id,
        maxSelect: 1,
        cascadeDelete: true,
      },
      {
        name: "user",
        type: "relation",
        required: true,
        collectionId: usersCollection.id,
        maxSelect: 1,
        cascadeDelete: true,
      },
      {
        name: "role",
        type: "select",
        required: true,
        maxSelect: 1,
        values: ["admin", "editor", "viewer"],
      },
    ],
  });
  app.save(workspaceMembers);

  // Now that workspace_members exists, set relational rules on workspaces
  workspaces.listRule = '@request.auth.id != "" && (owner = @request.auth.id || workspace_members_via_workspace.user ?= @request.auth.id)';
  workspaces.viewRule = '@request.auth.id != "" && (owner = @request.auth.id || workspace_members_via_workspace.user ?= @request.auth.id)';
  workspaces.updateRule = '@request.auth.id != "" && (owner = @request.auth.id || (workspace_members_via_workspace.user ?= @request.auth.id && workspace_members_via_workspace.role ?= "admin"))';
  app.save(workspaces);

  // 3. documents
  const documents = new Collection({
    name: "documents",
    type: "base",
    listRule: '@request.auth.id != "" && workspace.workspace_members_via_workspace.user ?= @request.auth.id',
    viewRule: '@request.auth.id != "" && workspace.workspace_members_via_workspace.user ?= @request.auth.id',
    createRule: '@request.auth.id != "" && workspace.workspace_members_via_workspace.user ?= @request.auth.id && (workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.role ?= "admin" || workspace.workspace_members_via_workspace.role ?= "editor")',
    updateRule: '@request.auth.id != "" && workspace.workspace_members_via_workspace.user ?= @request.auth.id && (workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.role ?= "admin" || workspace.workspace_members_via_workspace.role ?= "editor")',
    deleteRule: '@request.auth.id != "" && workspace.workspace_members_via_workspace.user ?= @request.auth.id && (workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.role ?= "admin" || workspace.workspace_members_via_workspace.role ?= "editor")',
    indexes: [
      "CREATE INDEX idx_documents_workspace ON documents (workspace)",
    ],
    fields: [
      {
        name: "workspace",
        type: "relation",
        required: true,
        collectionId: workspaces.id,
        maxSelect: 1,
        cascadeDelete: true,
      },
      {
        name: "author",
        type: "relation",
        required: true,
        collectionId: usersCollection.id,
        maxSelect: 1,
        cascadeDelete: false,
      },
      {
        name: "title",
        type: "text",
        required: true,
        min: 1,
        max: 255,
      },
      {
        name: "content",
        type: "editor",
        required: false,
      },
      {
        name: "attachment",
        type: "file",
        required: false,
        maxSelect: 1,
        maxSize: 5242880,
        mimeTypes: [
          "image/jpeg",
          "image/png",
          "image/webp",
          "image/gif",
          "application/pdf",
          "text/plain",
        ],
        thumbs: ["100x100", "300x300"],
      },
      {
        name: "version",
        type: "number",
        required: false,
        min: 1,
      },
    ],
  });
  app.save(documents);

  // 4. audit_logs (for webhook & cron)
  const auditLogs = new Collection({
    name: "audit_logs",
    type: "base",
    listRule: null,
    viewRule: null,
    createRule: null,
    updateRule: null,
    deleteRule: null,
    fields: [
      {
        name: "event",
        type: "text",
        required: true,
      },
      {
        name: "payload",
        type: "json",
        required: false,
      },
      {
        name: "signature_valid",
        type: "bool",
        required: false,
      },
    ],
  });
  app.save(auditLogs);
}, (app) => {
  for (const name of ["audit_logs", "documents", "workspace_members", "workspaces"]) {
    try {
      const col = app.findCollectionByNameOrId(name);
      app.delete(col);
    } catch (_) {}
  }
});
