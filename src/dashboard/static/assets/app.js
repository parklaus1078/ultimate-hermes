// Dashboard entry point: login state, navigation and the hash router.
// Routes: #/events, #/events/<id>, #/graph?project=<name>, #/health, #/duplicates, #/entities,
// #/entities/<id>, #/core-memory?project=<name>, #/upload, #/audit.
// Search text is never put into the URL (the events view keeps it in memory).

import { onAuthRequired } from "./api.js";
import { initAuth, isDevBypass, logout, startLogin, takePendingAction } from "./auth.js";
import { h, mount } from "./lib/dom.js";
import { renderEventDetail } from "./views/eventDetail.js";
import { renderEvents } from "./views/events.js";
import { renderGraph } from "./views/graph.js";
import { renderHealth } from "./views/health.js";
import { renderAuditLog } from "./views/auditLog.js";
import { renderCoreMemory } from "./views/coreMemory.js";
import { renderDuplicates } from "./views/duplicates.js";
import { renderEntities, renderEntityDetail } from "./views/entities.js";
import { renderUpload } from "./views/upload.js";

const main = document.getElementById("main");
const nav = document.getElementById("nav");
const session = document.getElementById("session");
const status = document.getElementById("status");

const SECTIONS = [
  { key: "events", label: "Events", hash: "#/events" },
  { key: "graph", label: "Graph", hash: "#/graph" },
  { key: "duplicates", label: "Duplicates", hash: "#/duplicates" },
  { key: "entities", label: "Entities", hash: "#/entities" },
  { key: "core-memory", label: "Core memory", hash: "#/core-memory" },
  { key: "upload", label: "Upload", hash: "#/upload" },
  { key: "audit", label: "Audit log", hash: "#/audit" },
  { key: "health", label: "Health", hash: "#/health" }
];

/** Labels of the opaque action ids remembered across the write step-up redirect. */
const PENDING_ACTION_LABELS = {
  "event-edit": "edit the event",
  "event-confirm": "confirm the event",
  "event-archive": "archive the event",
  "event-restore": "restore the event",
  "edge-add": "add the edge",
  "edge-archive": "remove the edge",
  "events-merge": "merge the duplicates",
  "entity-merge": "merge the entity",
  "core-memory-save": "save the core memory",
  "core-memory-revert": "revert the core memory",
  upload: "upload the file",
  "embeddings-backfill": "run the embedding backfill",
  "embeddings-retry-dead": "retry the dead embedding jobs"
};

let renderSeq = 0;
let ready = false;
// The action that asked for write access before the step-up redirect; handed to the first route
// only (e.g. the event detail reopens its Edit form).
let bootPendingAction = null;

/** Announces a short message to screen readers. */
export function announce(text) {
  status.textContent = text;
}

/** Parses "#/a/b?x=1" into { parts: ["a","b"], params: URLSearchParams }. null for non-routes. */
export function parseHash(hash) {
  if (!hash.startsWith("#/")) return null;
  const [path, search = ""] = hash.slice(2).split("?", 2);
  const parts = path.split("/").filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  return { parts, params: new URLSearchParams(search) };
}

function renderNav(active) {
  mount(
    nav,
    h(
      "ul",
      { class: "nav-list" },
      SECTIONS.map((section) =>
        h(
          "li",
          null,
          h("a", { href: section.hash, class: section.key === active ? "nav-link active" : "nav-link", "aria-current": section.key === active ? "page" : false }, section.label)
        )
      )
    )
  );
}

function renderSession(state) {
  if (state === "dev") {
    mount(session, h("span", { class: "badge badge-warn", title: "Auth0 is not configured; the local development principal is used." }, "local dev bypass"));
    return;
  }
  if (state === "ready") {
    mount(session, h("button", { type: "button", class: "button button-quiet", onclick: () => logout() }, "Log out"));
    return;
  }
  mount(session);
}

function showLogin(message) {
  ready = false;
  renderNav(null);
  renderSession("login");
  mount(
    main,
    h(
      "section",
      { class: "panel login", "aria-labelledby": "login-title" },
      h("h1", { id: "login-title" }, "Sign in"),
      h("p", null, "The dashboard needs an Auth0 login with the memory:read and memory:admin permissions. The token is kept in this tab's memory only."),
      message ? h("p", { class: "notice notice-error", role: "alert" }, message) : null,
      h("button", { type: "button", class: "button button-primary", onclick: () => startLogin({ silent: false }) }, "Log in with Auth0")
    )
  );
}

function showError(message) {
  mount(main, h("section", { class: "panel" }, h("h1", null, "Dashboard unavailable"), h("p", { class: "notice notice-error", role: "alert" }, message)));
}

async function route() {
  if (!ready) return;
  const parsed = parseHash(window.location.hash || "#/events");
  if (!parsed) return; // e.g. the skip link (#main)
  const seq = ++renderSeq;
  const isCurrent = () => seq === renderSeq;
  const [section = "events", id] = parsed.parts;
  const known = SECTIONS.some((item) => item.key === section);
  renderNav(known ? section : null);
  const ctx = { isCurrent, announce, params: parsed.params, pendingAction: bootPendingAction };
  bootPendingAction = null;
  try {
    if (section === "events" && id) await renderEventDetail(main, id, ctx);
    else if (section === "events") await renderEvents(main, ctx);
    else if (section === "graph") await renderGraph(main, ctx);
    else if (section === "health") await renderHealth(main, ctx);
    else if (section === "duplicates") await renderDuplicates(main, ctx);
    else if (section === "entities" && id) await renderEntityDetail(main, id, ctx);
    else if (section === "entities") await renderEntities(main, ctx);
    else if (section === "core-memory") await renderCoreMemory(main, ctx);
    else if (section === "upload") await renderUpload(main, ctx);
    else if (section === "audit") await renderAuditLog(main, ctx);
    else mount(main, h("section", { class: "panel" }, h("h1", null, "Not found"), h("p", null, "Unknown dashboard page."), h("a", { href: "#/events" }, "Go to events")));
  } catch (error) {
    if (!isCurrent()) return;
    if (error?.status === 401) return; // onAuthRequired shows the login
    mount(main, h("section", { class: "panel" }, h("p", { class: "notice notice-error", role: "alert" }, error?.message ?? "Something went wrong.")));
  }
}

async function boot() {
  onAuthRequired(() => showLogin("Your session ended. Log in again."));
  let result;
  try {
    result = await initAuth();
  } catch (error) {
    showError(error?.message ?? "Could not start the dashboard.");
    return;
  }
  if (result.state === "redirecting") {
    mount(main, h("p", { class: "muted" }, "Signing in…"));
    return;
  }
  if (result.state === "login-required") {
    showLogin(result.message ?? null);
    return;
  }
  if (result.state === "error") {
    showLogin(result.message);
    return;
  }
  ready = true;
  renderSession(isDevBypass() ? "dev" : "ready");
  if (!window.location.hash.startsWith("#/")) window.history.replaceState(null, "", `${window.location.pathname}#/events`);
  const pending = takePendingAction();
  bootPendingAction = pending;
  await route();
  if (pending || result.message) {
    const text =
      result.message ??
      (pending === "event-edit"
        ? "Write access is ready; the edit form is open. Typing keeps write access alive."
        : `Write access is ready for 10 minutes after the last use. Repeat the action to ${PENDING_ACTION_LABELS[pending] ?? "continue"}.`);
    announce(text);
    main.prepend(h("p", { class: "notice", role: "status" }, text));
  }
}

window.addEventListener("hashchange", () => {
  void route();
});

void boot();
