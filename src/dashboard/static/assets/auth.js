// Browser login: Auth0 Authorization Code + PKCE with a public SPA client.
// - The login asks ONLY for memory:read memory:admin (config.scopes); never memory:write.
// - state + code verifier live in sessionStorage only for the redirect round trip.
// - The access token lives in memory only (a module variable): a reload starts a silent
//   redirect with prompt=none (once per minute per tab), falling back to the login button.
// - history.replaceState strips code / state from the address bar right away.
// - The token is sent only to same-origin /api/v1/* (api.js).
// - Write actions use a SEPARATE step-up token (config.writeScopes, memory:write included),
//   obtained only when the first write action needs it, kept in its own in-memory slot, sent only
//   with non-GET admin calls, and dropped after 10 minutes without use or on any 401.
//   Step-up = two full-page redirects, no hidden iframe: (1) authorize with the write scopes
//   (prompt=none, falling back to an interactive login) - its code and verifier wait in
//   sessionStorage for a few seconds - then (2) a silent read login; on return both codes are
//   exchanged, so the tab ends with both tokens in memory. The action that asked for write access
//   is remembered only as an opaque id (e.g. "event-edit"), never with its form data.
//   Write forms ask for the step-up BEFORE the user types (write.js writeGate), keep the token
//   alive while being edited (touchWriteToken), and warn before a save would redirect, so typed
//   text is never silently thrown away by the redirect.

import { challengeFor, createVerifier, randomUrlSafe } from "./lib/pkce.js";

const PKCE_KEY = "life-archive.dashboard.pkce";
const STEP_UP_KEY = "life-archive.dashboard.stepup";
const WRITE_IDLE_MS = 10 * 60_000;
const SILENT_KEY = "life-archive.dashboard.silent";
const SILENT_RETRY_MS = 60_000;
const ROUND_TRIP_MAX_AGE_MS = 10 * 60_000;
const SILENT_ERRORS = new Set(["login_required", "consent_required", "interaction_required"]);

let config = null;
let accessToken = null;
let accessTokenExpiresAt = 0;
let writeToken = null;
let writeTokenExpiresAt = 0;
let writeTokenLastUsed = 0;
let pendingAction = null;

/** The hash to come back to after login: only simple dashboard routes. */
function currentReturnHash() {
  const hash = window.location.hash;
  return /^#\/[A-Za-z0-9/_\-.~%?=&]*$/.test(hash) && hash.length <= 300 ? hash : "#/events";
}

async function loadConfig() {
  const response = await fetch("/dashboard/config.json", { credentials: "same-origin", cache: "no-store" });
  if (!response.ok) {
    throw new Error(response.status === 503 ? "The dashboard is not configured on the server." : `Could not load the dashboard configuration (${response.status}).`);
  }
  return response.json();
}

function readRoundTrip() {
  const raw = sessionStorage.getItem(PKCE_KEY);
  sessionStorage.removeItem(PKCE_KEY);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (typeof value?.state !== "string" || typeof value?.verifier !== "string") return null;
    if (Date.now() - Number(value.createdAt ?? 0) > ROUND_TRIP_MAX_AGE_MS) return null;
    return value;
  } catch {
    return null;
  }
}

async function exchangeCode(code, verifier) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: config.clientId,
    code_verifier: verifier,
    code,
    redirect_uri: config.redirectUri
  });
  const response = await fetch(`${config.issuer}oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    credentials: "omit",
    cache: "no-store"
  });
  if (!response.ok) throw new Error(`Login failed (token endpoint answered ${response.status}).`);
  const data = await response.json();
  if (typeof data.access_token !== "string" || !data.access_token) throw new Error("Login failed (no access token).");
  const lifetime = Number(data.expires_in);
  return { token: data.access_token, expiresAt: Date.now() + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime : 300) * 1000 };
}

/** The waiting write code of a step-up (removed when read). */
function readStepUp() {
  const raw = sessionStorage.getItem(STEP_UP_KEY);
  sessionStorage.removeItem(STEP_UP_KEY);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (typeof value?.code !== "string" || typeof value?.verifier !== "string") return null;
    if (Date.now() - Number(value.createdAt ?? 0) > ROUND_TRIP_MAX_AGE_MS) return null;
    return value;
  } catch {
    return null;
  }
}

function safeActionId(value) {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,40}$/.test(value) ? value : null;
}

async function completeLogin(params) {
  const roundTrip = readRoundTrip();
  const returnHash = roundTrip?.returnHash && /^#\//.test(roundTrip.returnHash) ? roundTrip.returnHash : "#/events";
  // Strip code / state / error from the address bar before anything else can read or log it.
  window.history.replaceState(null, "", `${window.location.pathname}${returnHash}`);
  const purpose = roundTrip?.purpose === "write" ? "write" : "read";
  const error = params.get("error");
  if (error) {
    sessionStorage.removeItem(STEP_UP_KEY);
    if (purpose === "write" && roundTrip?.silent && SILENT_ERRORS.has(error)) {
      // No session with the write scopes yet: ask interactively once.
      await startLogin({ purpose: "write", silent: false, action: roundTrip.action });
      return { state: "redirecting" };
    }
    if (purpose === "write") return { state: "login-required", message: "Write access was not granted." };
    return SILENT_ERRORS.has(error) ? { state: "login-required" } : { state: "error", message: "Login was not completed." };
  }
  const code = params.get("code");
  if (!roundTrip || !code || params.get("state") !== roundTrip.state) {
    sessionStorage.removeItem(STEP_UP_KEY);
    return { state: "error", message: "The login response did not match this tab. Log in again." };
  }
  if (purpose === "write") {
    // Keep the write code for the few seconds of the read round trip, then log in silently for reads.
    sessionStorage.setItem(
      STEP_UP_KEY,
      JSON.stringify({ code, verifier: roundTrip.verifier, action: safeActionId(roundTrip.action), createdAt: Date.now() })
    );
    await startLogin({ silent: true, purpose: "read" });
    return { state: "redirecting" };
  }
  const read = await exchangeCode(code, roundTrip.verifier);
  accessToken = read.token;
  accessTokenExpiresAt = read.expiresAt;
  sessionStorage.removeItem(SILENT_KEY);
  const stepUp = readStepUp();
  if (stepUp) {
    try {
      const write = await exchangeCode(stepUp.code, stepUp.verifier);
      writeToken = write.token;
      writeTokenExpiresAt = write.expiresAt;
      writeTokenLastUsed = Date.now();
      pendingAction = stepUp.action ?? null;
    } catch {
      return { state: "ready", message: "Write access could not be completed. Try the action again." };
    }
  }
  return { state: "ready" };
}

/**
 * Loads the configuration and resolves the login state:
 * dev (no Auth0, local development) | ready | redirecting | login-required | error.
 */
export async function initAuth() {
  config = await loadConfig();
  if (config.devBypass) return { state: "dev" };
  const params = new URLSearchParams(window.location.search);
  if (params.has("code") || params.has("error")) return completeLogin(params);
  const lastSilent = Number(sessionStorage.getItem(SILENT_KEY) ?? 0);
  if (Date.now() - lastSilent > SILENT_RETRY_MS) {
    sessionStorage.setItem(SILENT_KEY, String(Date.now()));
    await startLogin({ silent: true });
    return { state: "redirecting" };
  }
  return { state: "login-required" };
}

/**
 * Full-page redirect to the Auth0 authorize endpoint (prompt=none when silent). purpose 'write'
 * asks for config.writeScopes (step-up); 'read' (default) for config.scopes.
 */
export async function startLogin({ silent = false, purpose = "read", action = null } = {}) {
  if (!config || config.devBypass) return;
  const verifier = createVerifier();
  const state = randomUrlSafe(32);
  sessionStorage.setItem(
    PKCE_KEY,
    JSON.stringify({ state, verifier, returnHash: currentReturnHash(), createdAt: Date.now(), purpose, silent, action: safeActionId(action) })
  );
  const url = new URL(`${config.issuer}authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    audience: config.audience,
    scope: purpose === "write" ? config.writeScopes : config.scopes,
    state,
    code_challenge: await challengeFor(verifier),
    code_challenge_method: "S256",
    ...(silent ? { prompt: "none" } : {})
  }).toString();
  window.location.assign(url.toString());
}

/** Forgets the token and ends the Auth0 session. */
export function logout() {
  clearToken();
  sessionStorage.removeItem(SILENT_KEY);
  if (!config || config.devBypass) {
    window.location.reload();
    return;
  }
  const url = new URL(`${config.issuer}v2/logout`);
  url.search = new URLSearchParams({ client_id: config.clientId, returnTo: config.redirectUri }).toString();
  window.location.assign(url.toString());
}

/** The in-memory read token, or null when there is none or it is about to expire. */
export function getToken() {
  if (!accessToken || Date.now() > accessTokenExpiresAt - 30_000) return null;
  return accessToken;
}

export function clearToken() {
  accessToken = null;
  accessTokenExpiresAt = 0;
  clearWriteToken();
}

/** Drops the step-up write token (idle timeout, a 401, logout). */
export function clearWriteToken() {
  writeToken = null;
  writeTokenExpiresAt = 0;
  writeTokenLastUsed = 0;
}

export function isDevBypass() {
  return Boolean(config?.devBypass);
}

/** True while a usable write token is in memory (dev bypass: always). */
export function hasWriteToken() {
  if (config?.devBypass) return true;
  if (!writeToken) return false;
  const now = Date.now();
  if (now > writeTokenExpiresAt - 30_000 || now - writeTokenLastUsed > WRITE_IDLE_MS) {
    clearWriteToken();
    return false;
  }
  return true;
}

/**
 * Marks the write token as in use (e.g. while the user types in an open write form), so the
 * 10-minute idle timer does not run out mid-edit. Does nothing when there is no usable token: an
 * expired token is never revived.
 */
export function touchWriteToken() {
  if (config?.devBypass) return;
  if (hasWriteToken()) writeTokenLastUsed = Date.now();
}

/**
 * The step-up token for a non-GET admin call, or null in the local dev bypass (no token is
 * needed there). Without a usable token it starts the step-up redirect (the page navigates away)
 * and throws, so the caller stops. `action` is an opaque id the view can use after the return.
 */
export async function getWriteToken(action = null) {
  if (config?.devBypass) return null;
  if (hasWriteToken()) {
    writeTokenLastUsed = Date.now();
    return writeToken;
  }
  await startLogin({ silent: true, purpose: "write", action });
  const error = new Error("Redirecting to Auth0 for write access…");
  error.redirecting = true;
  throw error;
}

/** The action that asked for write access before the step-up redirect (read once). */
export function takePendingAction() {
  const action = pendingAction;
  pendingAction = null;
  return action;
}
