import "./style.css";
import PocketBase, { ClientResponseError } from "pocketbase";

// Connect to same origin when served from pb_public/, or 127.0.0.1:8090 in Vite dev
const pbUrl =
  window.location.port === "5173" ? "http://127.0.0.1:8090" : window.location.origin;
const pb = new PocketBase(pbUrl);

interface WorkspaceRecord {
  id: string;
  name: string;
  owner: string;
  plan: "free" | "pro";
  created: string;
}

interface WorkspaceMemberRecord {
  id: string;
  workspace: string;
  user: string;
  role: "admin" | "editor" | "viewer";
}

interface DocRecord {
  id: string;
  workspace: string;
  author: string;
  title: string;
  content: string;
  attachment: string;
  version: number;
  created: string;
  updated: string;
}

const app = document.getElementById("app")!;

let authMode: "signin" | "signup" = "signin";
let workspaces: WorkspaceRecord[] = [];
let activeWorkspaceId = "";
let activeRole: "admin" | "editor" | "viewer" | "none" = "none";
let currentSearchFilter = "";
let docStatusMessage = "";
let docStatusError = false;

let realtimeStatus: "disconnected" | "connecting" | "connected" = "disconnected";
let realtimeEvents: string[] = [];
let burstLogs: string[] = [];
let unsubscribeDocs: (() => void) | null = null;
let unsubscribeConnect: (() => void) | null = null;

let cachedFileToken = "";
let cachedFileTokenAt = 0;

// Track local mutations to measure SSE roundtrip delivery latency
const pendingDocWrites = new Map<string, number>();
let lastLocalCreateAt = 0;

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/`/g, "&#96;");
}

function stripHtmlTags(value: unknown): string {
  return String(value ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function formatPbError(err: unknown): string {
  if (err instanceof ClientResponseError) {
    const data = err.response?.data;
    const details: string[] = [];
    if (data && typeof data === "object") {
      for (const [field, info] of Object.entries(data as Record<string, any>)) {
        if (info && typeof info === "object" && "message" in info) {
          details.push(`${field}: ${info.message}`);
        }
      }
    }
    const prefix = err.status ? `[${err.status}] ` : "";
    const base = err.message || "Request failed";
    return details.length > 0 ? `${prefix}${base} (${details.join("; ")})` : `${prefix}${base}`;
  }
  if (err instanceof Error) return err.message;
  return String(err || "Unknown error");
}

async function getFileToken(): Promise<string> {
  if (!pb.authStore.isValid) return "";
  const ageMs = Date.now() - cachedFileTokenAt;
  if (cachedFileToken && ageMs < 120_000) {
    return cachedFileToken;
  }
  cachedFileToken = await pb.files.getToken();
  cachedFileTokenAt = Date.now();
  return cachedFileToken;
}

function updateRealtimeBadge() {
  const badge = document.getElementById("sseStatusBadge");
  if (!badge) return;
  if (realtimeStatus === "connected") {
    badge.className =
      "text-xs px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20";
    badge.textContent = "Live SSE (*)";
  } else if (realtimeStatus === "connecting") {
    badge.className =
      "text-xs px-2 py-0.5 rounded bg-amber-500/10 text-amber-400 border border-amber-500/20";
    badge.textContent = "Connecting...";
  } else {
    badge.className =
      "text-xs px-2 py-0.5 rounded bg-rose-500/10 text-rose-400 border border-rose-500/20";
    badge.textContent = "Disconnected";
  }
}

function appendBurstLog(line: string) {
  burstLogs.unshift(line);
  if (burstLogs.length > 30) burstLogs.pop();
  const el = document.getElementById("burstLog");
  if (el) el.textContent = burstLogs.join("\n");
}

function setDocBanner(msg: string, isError: boolean) {
  docStatusMessage = msg;
  docStatusError = isError;
  const el = document.getElementById("docStatusBanner");
  if (!el) return;
  if (!msg) {
    el.className = "hidden";
    el.textContent = "";
    return;
  }
  el.className = isError
    ? "text-xs px-3 py-2 rounded-md bg-rose-500/10 text-rose-300 border border-rose-500/30"
    : "text-xs px-3 py-2 rounded-md bg-emerald-500/10 text-emerald-300 border border-emerald-500/30";
  el.textContent = msg;
}

async function loadWorkspaces() {
  const user = pb.authStore.record;
  if (!user) {
    workspaces = [];
    activeWorkspaceId = "";
    activeRole = "none";
    return;
  }

  workspaces = await pb.collection("workspaces").getFullList<WorkspaceRecord>({
    sort: "-created",
    requestKey: null,
  });

  if (workspaces.length === 0) {
    activeWorkspaceId = "";
    activeRole = "none";
    return;
  }

  if (!workspaces.some((w) => w.id === activeWorkspaceId)) {
    activeWorkspaceId = workspaces[0].id;
  }

  await loadActiveRole();
}

async function loadActiveRole() {
  const user = pb.authStore.record;
  if (!user || !activeWorkspaceId) {
    activeRole = "none";
    return;
  }

  const ws = workspaces.find((w) => w.id === activeWorkspaceId);
  try {
    const member = await pb
      .collection("workspace_members")
      .getFirstListItem<WorkspaceMemberRecord>(
        pb.filter("workspace = {:ws} && user = {:uid}", {
          ws: activeWorkspaceId,
          uid: user.id,
        }),
        { requestKey: null }
      );
    activeRole = member.role;
  } catch {
    activeRole = ws?.owner === user.id ? "admin" : "none";
  }
}

async function teardownRealtime() {
  if (unsubscribeDocs) {
    try {
      await unsubscribeDocs();
    } catch {
      // ignore unsubscribe errors on teardown
    }
    unsubscribeDocs = null;
  }
  if (unsubscribeConnect) {
    try {
      await unsubscribeConnect();
    } catch {
      // ignore
    }
    unsubscribeConnect = null;
  }
  realtimeStatus = "disconnected";
  updateRealtimeBadge();
}

async function setupRealtime() {
  if (!pb.authStore.isValid || unsubscribeDocs) return;

  realtimeStatus = pb.realtime.isConnected ? "connected" : "connecting";
  updateRealtimeBadge();

  pb.realtime.onDisconnect = () => {
    realtimeStatus = "disconnected";
    updateRealtimeBadge();
  };

  unsubscribeConnect = await pb.realtime.subscribe("PB_CONNECT", () => {
    realtimeStatus = "connected";
    updateRealtimeBadge();
  });

  unsubscribeDocs = await pb.collection("documents").subscribe<DocRecord>("*", (e) => {
    realtimeStatus = "connected";
    updateRealtimeBadge();

    const now = performance.now();
    let latencyNote = "";
    const trackedStart = pendingDocWrites.get(e.record.id);
    if (trackedStart !== undefined) {
      pendingDocWrites.delete(e.record.id);
      latencyNote = ` — local SSE latency: ${(now - trackedStart).toFixed(1)}ms`;
    } else if (e.action === "create" && lastLocalCreateAt > 0 && now - lastLocalCreateAt < 5000) {
      latencyNote = ` — local SSE latency: ${(now - lastLocalCreateAt).toFixed(1)}ms`;
      lastLocalCreateAt = 0;
    }

    const time = new Date().toISOString().slice(11, 23);
    const line = `[${time}] ${e.action.toUpperCase()} ${e.record.id} (v${e.record.version ?? 1})${latencyNote}`;
    realtimeEvents.unshift(line);
    if (realtimeEvents.length > 30) realtimeEvents.pop();
    const logEl = document.getElementById("realtimeLog");
    if (logEl) logEl.textContent = realtimeEvents.join("\n");

    if (!activeWorkspaceId || e.record.workspace === activeWorkspaceId) {
      loadDocuments(currentSearchFilter);
    }
  });

  if (pb.realtime.isConnected) {
    realtimeStatus = "connected";
    updateRealtimeBadge();
  }
}

function render() {
  const user = pb.authStore.record;

  app.innerHTML = `
    <header class="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
      <div>
        <h1 class="text-2xl font-bold tracking-tight text-white">PocketBase Sovereign Playground</h1>
        <p class="text-sm text-slate-400">Connected to <code class="text-emerald-400">${escapeHtml(pbUrl)}</code></p>
      </div>
      <div class="text-right">
        ${
          user
            ? `<div class="flex items-center gap-3">
                 <div class="text-right">
                   <div class="text-sm text-slate-200">${escapeHtml(user.email)}</div>
                   <div class="text-[11px] text-slate-400">ID: <code class="text-slate-300">${escapeHtml(user.id)}</code></div>
                 </div>
                 <button id="logoutBtn" class="px-3 py-1.5 text-xs font-medium bg-slate-800 hover:bg-slate-700 rounded-md">Logout</button>
               </div>`
            : `<span class="text-xs px-2.5 py-1 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/20">Unauthenticated</span>`
        }
      </div>
    </header>

    ${!user ? renderAuthForm() : renderDashboard()}
  `;

  if (!user) {
    wireAuthEvents();
  } else {
    wireDashboardEvents();
    updateRealtimeBadge();
    loadDocuments(currentSearchFilter);
  }
}

function renderAuthForm() {
  const isSignup = authMode === "signup";
  return `
    <section class="max-w-md mx-auto bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-4">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-semibold">${isSignup ? "Create Account" : "Sign In"} (Users)</h2>
        <button id="toggleAuthMode" type="button" class="text-xs text-emerald-400 hover:underline">
          ${isSignup ? "Have an account? Sign In" : "Need an account? Sign Up"}
        </button>
      </div>
      <form id="authForm" class="space-y-3">
        <div>
          <label class="block text-xs text-slate-400 mb-1">Email</label>
          <input id="email" type="email" required placeholder="you@playground.local"
            class="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-sm" />
        </div>
        <div>
          <label class="block text-xs text-slate-400 mb-1">Password (min 8 chars)</label>
          <input id="password" type="password" required minlength="8" placeholder="••••••••"
            class="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-sm" />
        </div>
        ${
          isSignup
            ? `<div>
                 <label class="block text-xs text-slate-400 mb-1">Confirm Password</label>
                 <input id="passwordConfirm" type="password" required minlength="8" placeholder="••••••••"
                   class="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-sm" />
               </div>`
            : ""
        }
        <p id="loginError" class="text-xs text-rose-400 min-h-4"></p>
        <button type="submit" class="w-full py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-medium rounded-md text-sm">
          ${isSignup ? "Sign Up" : "Sign In"}
        </button>
      </form>
      <div class="border-t border-slate-800 pt-3 text-xs text-slate-400 space-y-1">
        <p class="font-medium text-slate-300">Seeded RBAC Accounts (after <code>make stress-test</code>):</p>
        <p><code>owner@playground.local</code> / <code>editor@playground.local</code> / <code>viewer@playground.local</code></p>
        <p>Password: <code>password123456</code></p>
      </div>
    </section>
  `;
}

function renderDashboard() {
  const activeWs = workspaces.find((w) => w.id === activeWorkspaceId);
  const planBadge = activeWs
    ? activeWs.plan === "pro"
      ? `<span class="text-xs px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">PRO — unlimited</span>`
      : `<span class="text-xs px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">FREE — max 10 docs</span>`
    : "";

  const roleBadge = activeWs
    ? `<span class="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-200 border border-slate-700">Role: ${escapeHtml(activeRole)}</span>`
    : "";

  return `
    <!-- Workspace Management Bar -->
    <section class="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-4">
        <div class="flex flex-wrap items-center gap-3">
          <label for="workspaceSelect" class="text-sm font-semibold text-white">Workspace</label>
          <select id="workspaceSelect" class="px-3 py-1.5 bg-slate-950 border border-slate-800 rounded-md text-sm text-slate-100">
            ${
              workspaces.length === 0
                ? `<option value="">No workspaces yet — create one</option>`
                : workspaces
                    .map(
                      (ws) =>
                        `<option value="${escapeHtml(ws.id)}" ${ws.id === activeWorkspaceId ? "selected" : ""}>${escapeHtml(ws.name)} (${escapeHtml(ws.plan)})</option>`
                    )
                    .join("")
            }
          </select>
          ${planBadge}
          ${roleBadge}
        </div>
        <form id="createWorkspaceForm" class="flex flex-wrap items-center gap-2">
          <input id="newWorkspaceName" type="text" required maxlength="120" placeholder="New workspace name..."
            class="px-3 py-1.5 bg-slate-950 border border-slate-800 rounded-md text-sm" />
          <button type="submit" class="px-3 py-1.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white rounded-md">
            + New Free Workspace
          </button>
        </form>
      </div>
      ${
        activeWs && activeRole === "admin"
          ? `<form id="inviteMemberForm" class="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-800/80 text-xs">
               <span class="text-slate-400">Add Member:</span>
               <input id="inviteUserId" type="text" required minlength="15" maxlength="15" placeholder="User ID (15 chars)"
                 class="px-2.5 py-1 bg-slate-950 border border-slate-800 rounded-md text-slate-200" />
               <select id="inviteRole" class="px-2.5 py-1 bg-slate-950 border border-slate-800 rounded-md text-slate-200">
                 <option value="editor">editor</option>
                 <option value="viewer">viewer</option>
                 <option value="admin">admin</option>
               </select>
               <button type="submit" class="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 rounded-md text-slate-100">Add Member</button>
               <span id="workspaceFeedback" class="text-slate-400"></span>
             </form>`
          : `<div id="workspaceFeedback" class="text-xs text-slate-400"></div>`
      }
    </section>

    <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
      <!-- Auto-Cancellation Stress Test -->
      <section class="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-3">
        <h2 class="text-base font-semibold">Auto-Cancellation &amp; Safe Filter Search</h2>
        <p class="text-xs text-slate-400">Type rapidly or fire bursts to inspect PocketBase SDK duplicate request cancellation.</p>
        <input id="searchInput" type="text" value="${escapeHtml(currentSearchFilter)}" placeholder="Search documents by title..."
          class="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-sm" />
        <div class="flex flex-wrap gap-2">
          <button id="burstAutoCancel" type="button" class="px-3 py-1.5 text-xs bg-indigo-600 hover:bg-indigo-500 rounded-md">
            Fire 5x Burst (Auto-Cancel ON)
          </button>
          <button id="burstParallel" type="button" class="px-3 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 rounded-md">
            Fire 5x Burst (requestKey: null)
          </button>
        </div>
        <pre id="burstLog" class="text-xs bg-slate-950 p-3 rounded-md border border-slate-800 h-28 overflow-y-auto text-slate-300">${escapeHtml(burstLogs.join("\n"))}</pre>
      </section>

      <!-- Realtime SSE Feed -->
      <section class="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-base font-semibold">Realtime SSE Stream</h2>
          <span id="sseStatusBadge" class="text-xs px-2 py-0.5 rounded bg-amber-500/10 text-amber-400 border border-amber-500/20">Connecting...</span>
        </div>
        <pre id="realtimeLog" class="text-xs bg-slate-950 p-3 rounded-md border border-slate-800 h-40 overflow-y-auto text-emerald-300">${escapeHtml(realtimeEvents.join("\n") || "Waiting for document events...")}</pre>
      </section>
    </div>

    <!-- Create Document -->
    <section class="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-3">
      <h2 class="text-base font-semibold">Create Document (Quota + Protected File Upload)</h2>
      <form id="createDocForm" class="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
        <div>
          <label class="block text-xs text-slate-400 mb-1">Title</label>
          <input id="docTitle" type="text" required maxlength="255" placeholder="Architecture Spec"
            class="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-sm" />
        </div>
        <div>
          <label class="block text-xs text-slate-400 mb-1">Content</label>
          <input id="docContent" type="text" placeholder="Optional content..."
            class="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-sm" />
        </div>
        <div>
          <label class="block text-xs text-slate-400 mb-1">Attachment (Image / PDF / Text, max 5MB)</label>
          <input id="docAttachment" type="file" accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain"
            class="w-full text-xs text-slate-300 file:mr-2 file:py-1.5 file:px-2.5 file:rounded file:border-0 file:bg-slate-800 file:text-slate-200 hover:file:bg-slate-700" />
        </div>
        <button type="submit" ${!activeWorkspaceId ? "disabled" : ""}
          class="py-2 px-4 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white font-medium rounded-md text-sm">
          Create Document
        </button>
      </form>
      <div id="docStatusBanner" class="${docStatusMessage ? (docStatusError ? "text-xs px-3 py-2 rounded-md bg-rose-500/10 text-rose-300 border border-rose-500/30" : "text-xs px-3 py-2 rounded-md bg-emerald-500/10 text-emerald-300 border border-emerald-500/30") : "hidden"}">${escapeHtml(docStatusMessage)}</div>
    </section>

    <!-- Documents & Thumbnails -->
    <section class="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4">
      <div class="flex items-center justify-between">
        <h2 class="text-base font-semibold">Documents &amp; Protected Thumbnails (?thumb=100x100&amp;token=...)</h2>
        <button id="refreshDocs" type="button" class="px-3 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 rounded-md">Refresh</button>
      </div>
      <div id="docsList" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 text-sm"></div>
    </section>
  `;
}

function wireAuthEvents() {
  document.getElementById("toggleAuthMode")?.addEventListener("click", () => {
    authMode = authMode === "signin" ? "signup" : "signin";
    render();
  });

  document.getElementById("authForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = (document.getElementById("email") as HTMLInputElement).value.trim();
    const password = (document.getElementById("password") as HTMLInputElement).value;
    const errEl = document.getElementById("loginError")!;
    errEl.textContent = "";
    try {
      if (authMode === "signup") {
        const passwordConfirm = (document.getElementById("passwordConfirm") as HTMLInputElement).value;
        await pb.collection("users").create({ email, password, passwordConfirm });
      }
      await pb.collection("users").authWithPassword(email, password);
      cachedFileToken = "";
      cachedFileTokenAt = 0;
      await loadWorkspaces();
      await setupRealtime();
      render();
    } catch (err) {
      errEl.textContent = formatPbError(err);
    }
  });
}

function wireDashboardEvents() {
  document.getElementById("logoutBtn")?.addEventListener("click", async () => {
    pb.authStore.clear();
    cachedFileToken = "";
    cachedFileTokenAt = 0;
    workspaces = [];
    activeWorkspaceId = "";
    activeRole = "none";
    docStatusMessage = "";
    await teardownRealtime();
    render();
  });

  document.getElementById("workspaceSelect")?.addEventListener("change", async (e) => {
    activeWorkspaceId = (e.target as HTMLSelectElement).value;
    setDocBanner("", false);
    await loadActiveRole();
    render();
  });

  document.getElementById("createWorkspaceForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const user = pb.authStore.record;
    if (!user) return;
    const nameInput = document.getElementById("newWorkspaceName") as HTMLInputElement;
    const name = nameInput.value.trim();
    if (!name) return;
    const fb = document.getElementById("workspaceFeedback");
    try {
      const ws = await pb.collection("workspaces").create<WorkspaceRecord>({
        name,
        owner: user.id,
        plan: "free",
      });
      nameInput.value = "";
      activeWorkspaceId = ws.id;
      await loadWorkspaces();
      render();
    } catch (err) {
      if (fb) fb.textContent = formatPbError(err);
    }
  });

  document.getElementById("inviteMemberForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!activeWorkspaceId) return;
    const targetUserId = (document.getElementById("inviteUserId") as HTMLInputElement).value.trim();
    const role = (document.getElementById("inviteRole") as HTMLSelectElement).value;
    const fb = document.getElementById("workspaceFeedback");
    try {
      await pb.collection("workspace_members").create({
        workspace: activeWorkspaceId,
        user: targetUserId,
        role,
      });
      if (fb) fb.textContent = `Added ${targetUserId} as ${role}.`;
    } catch (err) {
      if (fb) fb.textContent = formatPbError(err);
    }
  });

  document.getElementById("createDocForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const user = pb.authStore.record;
    if (!user || !activeWorkspaceId) return;

    const titleEl = document.getElementById("docTitle") as HTMLInputElement;
    const contentEl = document.getElementById("docContent") as HTMLInputElement;
    const fileEl = document.getElementById("docAttachment") as HTMLInputElement;

    const formData = new FormData();
    formData.append("workspace", activeWorkspaceId);
    formData.append("author", user.id);
    formData.append("title", titleEl.value.trim());
    if (contentEl.value.trim()) {
      formData.append("content", contentEl.value.trim());
    }
    if (fileEl.files && fileEl.files[0]) {
      formData.append("attachment", fileEl.files[0]);
    }

    try {
      lastLocalCreateAt = performance.now();
      const created = await pb.collection("documents").create<DocRecord>(formData);
      titleEl.value = "";
      contentEl.value = "";
      fileEl.value = "";
      setDocBanner(`Created "${created.title}" (v${created.version})`, false);
      await loadDocuments(currentSearchFilter);
    } catch (err) {
      lastLocalCreateAt = 0;
      setDocBanner(formatPbError(err), true);
    }
  });

  document.getElementById("refreshDocs")?.addEventListener("click", () => {
    loadDocuments(currentSearchFilter);
  });

  document.getElementById("searchInput")?.addEventListener("input", (e) => {
    currentSearchFilter = (e.target as HTMLInputElement).value;
    loadDocuments(currentSearchFilter, true);
  });

  const runBurst = async (disableAutoCancel: boolean) => {
    if (!activeWorkspaceId) {
      appendBurstLog("Select or create a workspace first.");
      return;
    }
    appendBurstLog(`--- Burst 5x (requestKey: ${disableAutoCancel ? "null" : "auto"}) ---`);
    const filterExpr = pb.filter("workspace = {:ws}", { ws: activeWorkspaceId });
    const promises = Array.from({ length: 5 }, (_, i) =>
      pb
        .collection("documents")
        .getList(1, 5, {
          filter: filterExpr,
          sort: "-updated",
          ...(disableAutoCancel ? { requestKey: null } : {}),
        })
        .then((r) => `Req #${i + 1}: OK (${r.items.length} items)`)
        .catch((err) => `Req #${i + 1}: ${err?.isAbort ? "AUTO-CANCELLED" : formatPbError(err)}`)
    );
    const results = await Promise.all(promises);
    for (const line of results) {
      appendBurstLog(line);
    }
  };

  document.getElementById("burstAutoCancel")?.addEventListener("click", () => runBurst(false));
  document.getElementById("burstParallel")?.addEventListener("click", () => runBurst(true));

  document.getElementById("docsList")?.addEventListener("click", async (e) => {
    const target = (e.target as HTMLElement).closest("button[data-action]") as HTMLButtonElement | null;
    if (!target) return;

    const action = target.dataset.action;
    const id = target.dataset.id || "";
    const version = Number(target.dataset.version || "1");
    const title = target.dataset.title || "Untitled";

    if (action === "bump") {
      try {
        pendingDocWrites.set(id, performance.now());
        const updated = await pb.collection("documents").update<DocRecord>(id, {
          title: `${title.replace(/\s+\[v\d+\]$/, "")} [v${version + 1}]`,
          version,
        });
        setDocBanner(`Updated ${updated.id} -> v${updated.version}`, false);
        await loadDocuments(currentSearchFilter);
      } catch (err) {
        pendingDocWrites.delete(id);
        setDocBanner(formatPbError(err), true);
      }
    } else if (action === "stale") {
      const staleVersion = version > 1 ? version - 1 : 999;
      try {
        await pb.collection("documents").update(id, {
          title: `${title} (stale)`,
          version: staleVersion,
        });
        setDocBanner("Unexpectedly succeeded on stale write!", true);
      } catch (err) {
        setDocBanner(`OCC Check -> ${formatPbError(err)}`, true);
      }
    } else if (action === "delete") {
      try {
        pendingDocWrites.set(id, performance.now());
        await pb.collection("documents").delete(id);
        setDocBanner(`Deleted document ${id}`, false);
        await loadDocuments(currentSearchFilter);
      } catch (err) {
        pendingDocWrites.delete(id);
        setDocBanner(formatPbError(err), true);
      }
    }
  });
}

async function loadDocuments(filter = "", fromSearch = false) {
  const listEl = document.getElementById("docsList");
  if (!listEl) return;

  if (!activeWorkspaceId) {
    listEl.innerHTML = `<p class="text-xs text-slate-400 col-span-full">Create a workspace above to start creating documents.</p>`;
    return;
  }

  try {
    const filterExpr = filter.trim()
      ? pb.filter("workspace = {:ws} && title ~ {:q}", {
          ws: activeWorkspaceId,
          q: filter.trim(),
        })
      : pb.filter("workspace = {:ws}", { ws: activeWorkspaceId });

    const res = await pb.collection("documents").getList<DocRecord>(1, 30, {
      filter: filterExpr,
      sort: "-updated",
      requestKey: fromSearch ? "docs_search" : null,
    });

    if (fromSearch) {
      appendBurstLog(`Search "${filter}" -> OK (${res.items.length} docs)`);
    }

    if (res.items.length === 0) {
      listEl.innerHTML = `<p class="text-xs text-slate-400 col-span-full">No documents match in this workspace.</p>`;
      return;
    }

    const hasAttachments = res.items.some((d) => Boolean(d.attachment));
    const fileToken = hasAttachments ? await getFileToken() : "";

    listEl.innerHTML = res.items
      .map((doc) => {
        const isImage = /\.(png|jpe?g|webp|gif)$/i.test(doc.attachment || "");
        const thumbUrl =
          doc.attachment && isImage
            ? pb.files.getURL(doc as any, doc.attachment, { thumb: "100x100", token: fileToken })
            : "";
        const fullUrl = doc.attachment
          ? pb.files.getURL(doc as any, doc.attachment, { token: fileToken })
          : "";
        const safeSnippet = escapeHtml(stripHtmlTags(doc.content).slice(0, 120));

        return `
          <div class="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2.5 flex flex-col justify-between">
            <div class="space-y-2">
              <div class="flex items-start justify-between gap-2">
                <span class="font-medium text-white truncate" title="${escapeHtml(doc.title)}">${escapeHtml(doc.title)}</span>
                <span class="text-xs px-1.5 py-0.5 rounded bg-slate-800 text-emerald-300 shrink-0">v${escapeHtml(doc.version)}</span>
              </div>
              ${safeSnippet ? `<p class="text-xs text-slate-400 line-clamp-2">${safeSnippet}</p>` : ""}
              ${
                thumbUrl
                  ? `<a href="${escapeHtml(fullUrl)}" target="_blank" rel="noopener noreferrer" class="inline-block">
                       <img src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(doc.title)}" class="w-[100px] h-[100px] object-cover rounded border border-slate-800 hover:border-emerald-500" />
                     </a>`
                  : fullUrl
                  ? `<a href="${escapeHtml(fullUrl)}" target="_blank" rel="noopener noreferrer" class="text-xs text-indigo-400 hover:underline block truncate">Download ${escapeHtml(doc.attachment)}</a>`
                  : `<div class="text-xs text-slate-500">No attachment</div>`
              }
            </div>
            <div class="space-y-2 pt-2 border-t border-slate-900">
              <div class="text-[11px] text-slate-500">Updated: ${escapeHtml((doc.updated || "").slice(0, 19))}</div>
              <div class="flex flex-wrap gap-1.5">
                <button type="button" data-action="bump" data-id="${escapeHtml(doc.id)}" data-version="${escapeHtml(doc.version)}" data-title="${escapeHtml(doc.title)}"
                  class="px-2 py-1 text-[11px] bg-slate-800 hover:bg-slate-700 rounded text-slate-200">
                  Edit (+1v)
                </button>
                <button type="button" data-action="stale" data-id="${escapeHtml(doc.id)}" data-version="${escapeHtml(doc.version)}" data-title="${escapeHtml(doc.title)}"
                  class="px-2 py-1 text-[11px] bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 rounded text-amber-300">
                  Stale OCC (409)
                </button>
                <button type="button" data-action="delete" data-id="${escapeHtml(doc.id)}" data-version="${escapeHtml(doc.version)}" data-title="${escapeHtml(doc.title)}"
                  class="px-2 py-1 text-[11px] bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 rounded text-rose-300">
                  Delete
                </button>
              </div>
            </div>
          </div>
        `;
      })
      .join("");
  } catch (err: any) {
    if (err?.isAbort) {
      if (fromSearch) {
        appendBurstLog(`Search "${filter}" -> AUTO-CANCELLED`);
      }
      return;
    }
    listEl.innerHTML = `<p class="text-xs text-rose-400 col-span-full">${escapeHtml(formatPbError(err))}</p>`;
  }
}

pb.authStore.onChange(() => {
  cachedFileToken = "";
  cachedFileTokenAt = 0;
});

async function init() {
  if (pb.authStore.isValid) {
    try {
      await pb.collection("users").authRefresh({ requestKey: null });
      await loadWorkspaces();
      await setupRealtime();
    } catch {
      pb.authStore.clear();
    }
  }
  render();
}

init();
