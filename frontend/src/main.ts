import "./style.css";
import PocketBase from "pocketbase";

// Connect to same origin when served from pb_public/, or 127.0.0.1:8090 in dev
const pbUrl = window.location.port === "5173" ? "http://127.0.0.1:8090" : window.location.origin;
const pb = new PocketBase(pbUrl);

interface DocRecord {
  id: string;
  workspace: string;
  author: string;
  title: string;
  content: string;
  attachment: string;
  version: number;
  updated: string;
}

const app = document.getElementById("app")!;
let realtimeEvents: string[] = [];
let unsubscribeDocs: (() => void) | null = null;
let authMode: "signin" | "signup" = "signin";

function render() {
  const user = pb.authStore.record;

  app.innerHTML = `
    <header class="flex items-center justify-between border-b border-slate-800 pb-4">
      <div>
        <h1 class="text-2xl font-bold tracking-tight text-white">PocketBase Sovereign Playground</h1>
        <p class="text-sm text-slate-400">Connected to <code class="text-emerald-400">${pbUrl}</code></p>
      </div>
      <div class="text-right">
        ${
          user
            ? `<div class="flex items-center gap-3">
                 <span class="text-sm text-slate-300">${user.email}</span>
                 <button id="logoutBtn" class="px-3 py-1.5 text-xs font-medium bg-slate-800 hover:bg-slate-700 rounded-md">Logout</button>
               </div>`
            : `<span class="text-xs px-2.5 py-1 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/20">Unauthenticated</span>`
        }
      </div>
    </header>

    ${!user ? renderAuthForm() : renderDashboard()}
  `;

  if (!user) {
    document.getElementById("toggleAuthMode")?.addEventListener("click", () => {
      authMode = authMode === "signin" ? "signup" : "signin";
      render();
    });

    document.getElementById("authForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = (document.getElementById("email") as HTMLInputElement).value;
      const password = (document.getElementById("password") as HTMLInputElement).value;
      const errEl = document.getElementById("loginError")!;
      errEl.textContent = "";
      try {
        if (authMode === "signup") {
          const passwordConfirm = (document.getElementById("passwordConfirm") as HTMLInputElement).value;
          await pb.collection("users").create({ email, password, passwordConfirm });
        }
        await pb.collection("users").authWithPassword(email, password);
        await setupRealtime();
        render();
      } catch (err: any) {
        errEl.textContent = err?.message || (authMode === "signup" ? "Sign up failed" : "Login failed");
      }
    });
  } else {
    document.getElementById("logoutBtn")?.addEventListener("click", () => {
      pb.authStore.clear();
      if (unsubscribeDocs) {
        unsubscribeDocs();
        unsubscribeDocs = null;
      }
      render();
    });
    wireDashboardEvents();
    loadDocuments();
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
          <input id="email" type="email" required placeholder="editor@playground.local"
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
        <p id="loginError" class="text-xs text-rose-400"></p>
        <button type="submit" class="w-full py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-medium rounded-md text-sm">
          ${isSignup ? "Sign Up" : "Sign In"}
        </button>
      </form>
    </section>
  `;
}

function renderDashboard() {
  return `
    <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
      <!-- Auto-Cancellation Stress Test -->
      <section class="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-3">
        <h2 class="text-base font-semibold">Auto-Cancellation &amp; Search</h2>
        <p class="text-xs text-slate-400">Type rapidly to observe PocketBase's built-in duplicate request auto-cancellation.</p>
        <input id="searchInput" type="text" placeholder="Search documents by title..."
          class="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-sm" />
        <div class="flex gap-2">
          <button id="burstAutoCancel" class="px-3 py-1.5 text-xs bg-indigo-600 hover:bg-indigo-500 rounded-md">
            Fire 5x Burst (Auto-Cancel ON)
          </button>
          <button id="burstParallel" class="px-3 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 rounded-md">
            Fire 5x Burst (requestKey: null)
          </button>
        </div>
        <pre id="burstLog" class="text-xs bg-slate-950 p-3 rounded-md border border-slate-800 h-28 overflow-y-auto text-slate-300"></pre>
      </section>

      <!-- Realtime SSE Feed -->
      <section class="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-base font-semibold">Realtime SSE Stream</h2>
          <span class="text-xs px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">Subscribed *</span>
        </div>
        <pre id="realtimeLog" class="text-xs bg-slate-950 p-3 rounded-md border border-slate-800 h-40 overflow-y-auto text-emerald-300">${realtimeEvents.join("\n") || "Waiting for document events..."}</pre>
      </section>
    </div>

    <!-- Documents & Thumbnails -->
    <section class="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4">
      <div class="flex items-center justify-between">
        <h2 class="text-base font-semibold">Documents &amp; On-the-Fly Thumbnails (?thumb=100x100)</h2>
        <button id="refreshDocs" class="px-3 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 rounded-md">Refresh</button>
      </div>
      <div id="docsList" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 text-sm"></div>
    </section>
  `;
}

async function setupRealtime() {
  if (unsubscribeDocs) return;
  unsubscribeDocs = await pb.collection("documents").subscribe("*", (e) => {
    const line = `[${new Date().toISOString().slice(11, 23)}] ${e.action.toUpperCase()} ${e.record.id} (v${e.record.version})`;
    realtimeEvents.unshift(line);
    if (realtimeEvents.length > 30) realtimeEvents.pop();
    const logEl = document.getElementById("realtimeLog");
    if (logEl) logEl.textContent = realtimeEvents.join("\n");
    loadDocuments();
  });
}

async function loadDocuments(filter = "") {
  const listEl = document.getElementById("docsList");
  if (!listEl) return;
  try {
    const res = await pb.collection("documents").getList<DocRecord>(1, 20, {
      filter: filter ? `title ~ "${filter}"` : "",
      sort: "-updated",
    });
    listEl.innerHTML = res.items
      .map((doc) => {
        const thumbUrl = doc.attachment
          ? pb.files.getURL(doc as any, doc.attachment, { thumb: "100x100" })
          : "";
        return `
          <div class="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2">
            <div class="flex items-start justify-between gap-2">
              <span class="font-medium text-white truncate">${doc.title}</span>
              <span class="text-xs px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">v${doc.version}</span>
            </div>
            ${
              thumbUrl
                ? `<img src="${thumbUrl}" alt="thumb" class="w-[100px] h-[100px] object-cover rounded border border-slate-800" />`
                : `<div class="text-xs text-slate-500">No attachment</div>`
            }
          </div>
        `;
      })
      .join("");
  } catch (err: any) {
    if (!err?.isAbort) {
      listEl.innerHTML = `<p class="text-xs text-rose-400">${err?.message || "Failed to load"}</p>`;
    }
  }
}

function wireDashboardEvents() {
  document.getElementById("refreshDocs")?.addEventListener("click", () => loadDocuments());
  document.getElementById("searchInput")?.addEventListener("input", (e) => {
    loadDocuments((e.target as HTMLInputElement).value);
  });

  const runBurst = async (disableAutoCancel: boolean) => {
    const logEl = document.getElementById("burstLog")!;
    logEl.textContent = `Firing 5 requests (requestKey: ${disableAutoCancel ? "null" : "default"})...\n`;
    const promises = Array.from({ length: 5 }, (_, i) =>
      pb
        .collection("documents")
        .getList(1, 5, disableAutoCancel ? { requestKey: null } : {})
        .then((r) => `Req #${i + 1}: OK (${r.items.length} items)`)
        .catch((e) => `Req #${i + 1}: ${e.isAbort ? "AUTO-CANCELLED" : e.message}`)
    );
    const results = await Promise.all(promises);
    logEl.textContent += results.join("\n");
  };

  document.getElementById("burstAutoCancel")?.addEventListener("click", () => runBurst(false));
  document.getElementById("burstParallel")?.addEventListener("click", () => runBurst(true));
}

pb.authStore.onChange(() => {
  if (pb.authStore.isValid) setupRealtime();
});

render();
