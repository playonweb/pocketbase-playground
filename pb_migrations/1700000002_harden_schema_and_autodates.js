/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  // 1. Disable authAlert on users so local environments without sendmail don't spam error logs
  const usersCol = app.findCollectionByNameOrId("users");
  unmarshal({ authAlert: { enabled: false } }, usersCol);
  app.save(usersCol);

  // 2. Helper to add created/updated AutodateField if not already present
  function ensureAutodates(col) {
    if (!col.fields.getByName("created")) {
      col.fields.add(
        new AutodateField({
          name: "created",
          onCreate: true,
          onUpdate: false,
        })
      );
    }
    if (!col.fields.getByName("updated")) {
      col.fields.add(
        new AutodateField({
          name: "updated",
          onCreate: true,
          onUpdate: true,
        })
      );
    }
  }

  // 3. Harden workspaces
  const workspaces = app.findCollectionByNameOrId("workspaces");
  ensureAutodates(workspaces);
  workspaces.listRule =
    '@request.auth.id != "" && (owner = @request.auth.id || workspace_members_via_workspace.user ?= @request.auth.id)';
  workspaces.viewRule =
    '@request.auth.id != "" && (owner = @request.auth.id || workspace_members_via_workspace.user ?= @request.auth.id)';
  workspaces.createRule =
    '@request.auth.id != "" && @request.body.owner = @request.auth.id && @request.body.plan = "free"';
  workspaces.updateRule =
    '@request.auth.id != "" && (owner = @request.auth.id || (workspace_members_via_workspace.user ?= @request.auth.id && workspace_members_via_workspace.role ?= "admin")) && (@request.body.plan:isset = false || @request.body.plan = plan) && (@request.body.owner:isset = false || @request.body.owner = owner)';
  workspaces.deleteRule =
    '@request.auth.id != "" && owner = @request.auth.id';
  app.save(workspaces);

  // 4. Harden workspace_members
  const workspaceMembers = app.findCollectionByNameOrId("workspace_members");
  ensureAutodates(workspaceMembers);
  workspaceMembers.listRule =
    '@request.auth.id != "" && (user = @request.auth.id || workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.user ?= @request.auth.id)';
  workspaceMembers.viewRule =
    '@request.auth.id != "" && (user = @request.auth.id || workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.user ?= @request.auth.id)';
  workspaceMembers.createRule =
    '@request.auth.id != "" && (workspace.owner = @request.auth.id || (workspace.workspace_members_via_workspace.user ?= @request.auth.id && workspace.workspace_members_via_workspace.role ?= "admin"))';
  workspaceMembers.updateRule =
    '@request.auth.id != "" && (workspace.owner = @request.auth.id || (workspace.workspace_members_via_workspace.user ?= @request.auth.id && workspace.workspace_members_via_workspace.role ?= "admin")) && (@request.body.workspace:isset = false || @request.body.workspace = workspace) && (@request.body.user:isset = false || @request.body.user = user)';
  workspaceMembers.deleteRule =
    '@request.auth.id != "" && (workspace.owner = @request.auth.id || (workspace.workspace_members_via_workspace.user ?= @request.auth.id && workspace.workspace_members_via_workspace.role ?= "admin"))';
  app.save(workspaceMembers);

  // 5. Harden documents (autodates, protected attachment, onlyInt version, index, strict RBAC)
  const documents = app.findCollectionByNameOrId("documents");
  ensureAutodates(documents);

  const attachmentField = documents.fields.getByName("attachment");
  if (attachmentField) {
    attachmentField.protected = true;
  }

  const versionField = documents.fields.getByName("version");
  if (versionField) {
    versionField.onlyInt = true;
  }

  documents.addIndex("idx_documents_workspace_updated", false, "workspace, updated", "");

  documents.listRule =
    '@request.auth.id != "" && (workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.user ?= @request.auth.id)';
  documents.viewRule =
    '@request.auth.id != "" && (workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.user ?= @request.auth.id)';
  documents.createRule =
    '@request.auth.id != "" && @request.body.author = @request.auth.id && (workspace.owner = @request.auth.id || (workspace.workspace_members_via_workspace.user ?= @request.auth.id && (workspace.workspace_members_via_workspace.role ?= "admin" || workspace.workspace_members_via_workspace.role ?= "editor")))';
  documents.updateRule =
    '@request.auth.id != "" && (workspace.owner = @request.auth.id || (workspace.workspace_members_via_workspace.user ?= @request.auth.id && (workspace.workspace_members_via_workspace.role ?= "admin" || workspace.workspace_members_via_workspace.role ?= "editor"))) && (@request.body.workspace:isset = false || @request.body.workspace = workspace) && (@request.body.author:isset = false || @request.body.author = author)';
  documents.deleteRule =
    '@request.auth.id != "" && (workspace.owner = @request.auth.id || (workspace.workspace_members_via_workspace.user ?= @request.auth.id && (workspace.workspace_members_via_workspace.role ?= "admin" || workspace.workspace_members_via_workspace.role ?= "editor")))';
  app.save(documents);

  // 6. Harden audit_logs
  const auditLogs = app.findCollectionByNameOrId("audit_logs");
  ensureAutodates(auditLogs);
  auditLogs.addIndex("idx_audit_logs_created", false, "created", "");
  app.save(auditLogs);
}, (app) => {
  try {
    const usersCol = app.findCollectionByNameOrId("users");
    unmarshal({ authAlert: { enabled: true } }, usersCol);
    app.save(usersCol);
  } catch (_) {}

  try {
    const auditLogs = app.findCollectionByNameOrId("audit_logs");
    auditLogs.removeIndex("idx_audit_logs_created");
    auditLogs.fields.removeByName("created");
    auditLogs.fields.removeByName("updated");
    app.save(auditLogs);
  } catch (_) {}

  try {
    const documents = app.findCollectionByNameOrId("documents");
    documents.removeIndex("idx_documents_workspace_updated");
    const attachmentField = documents.fields.getByName("attachment");
    if (attachmentField) {
      attachmentField.protected = false;
    }
    const versionField = documents.fields.getByName("version");
    if (versionField) {
      versionField.onlyInt = false;
    }
    documents.fields.removeByName("created");
    documents.fields.removeByName("updated");
    documents.listRule =
      '@request.auth.id != "" && workspace.workspace_members_via_workspace.user ?= @request.auth.id';
    documents.viewRule =
      '@request.auth.id != "" && workspace.workspace_members_via_workspace.user ?= @request.auth.id';
    documents.createRule =
      '@request.auth.id != "" && workspace.workspace_members_via_workspace.user ?= @request.auth.id && (workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.role ?= "admin" || workspace.workspace_members_via_workspace.role ?= "editor")';
    documents.updateRule =
      '@request.auth.id != "" && workspace.workspace_members_via_workspace.user ?= @request.auth.id && (workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.role ?= "admin" || workspace.workspace_members_via_workspace.role ?= "editor")';
    documents.deleteRule =
      '@request.auth.id != "" && workspace.workspace_members_via_workspace.user ?= @request.auth.id && (workspace.owner = @request.auth.id || workspace.workspace_members_via_workspace.role ?= "admin" || workspace.workspace_members_via_workspace.role ?= "editor")';
    app.save(documents);
  } catch (_) {}

  try {
    const workspaceMembers = app.findCollectionByNameOrId("workspace_members");
    workspaceMembers.fields.removeByName("created");
    workspaceMembers.fields.removeByName("updated");
    workspaceMembers.updateRule =
      '@request.auth.id != "" && (workspace.owner = @request.auth.id || (workspace.workspace_members_via_workspace.user ?= @request.auth.id && workspace.workspace_members_via_workspace.role ?= "admin"))';
    app.save(workspaceMembers);
  } catch (_) {}

  try {
    const workspaces = app.findCollectionByNameOrId("workspaces");
    workspaces.fields.removeByName("created");
    workspaces.fields.removeByName("updated");
    workspaces.createRule =
      '@request.auth.id != "" && @request.body.owner = @request.auth.id';
    workspaces.updateRule =
      '@request.auth.id != "" && (owner = @request.auth.id || (workspace_members_via_workspace.user ?= @request.auth.id && workspace_members_via_workspace.role ?= "admin"))';
    app.save(workspaces);
  } catch (_) {}
});
