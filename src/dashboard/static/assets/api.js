// Same-origin admin API client. The bearer token is attached only to /api/v1/* paths of this
// origin. 401 clears the token and shows the login (no retry: the server's auth-failure limiter
// blocks after 10 failures in 5 minutes); 403 means the token lacks memory:admin.
// Writes (apiWrite / apiUpload) use the separate step-up write token from auth.js and only for
// non-GET /api/v1/admin/* calls; a 401 on a write drops just the write token.

import { clearToken, clearWriteToken, getToken, getWriteToken, isDevBypass } from "./auth.js";

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

const authListeners = new Set();

/** fn() runs when the session ended (401 or no token). */
export function onAuthRequired(fn) {
  authListeners.add(fn);
  return () => authListeners.delete(fn);
}

function authRequired() {
  clearToken();
  for (const fn of authListeners) fn();
}

function assertApiPath(path) {
  if (typeof path !== "string" || !path.startsWith("/api/v1/") || path.includes("//")) {
    throw new Error("Only same-origin /api/v1/ paths are allowed.");
  }
}

function headersFor(extra) {
  const headers = { Accept: "application/json", ...extra };
  const token = getToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  } else if (!isDevBypass()) {
    authRequired();
    throw new ApiError(401, "Your session ended. Log in again.");
  }
  return headers;
}

async function errorFor(response) {
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (response.status === 401) {
    authRequired();
    return new ApiError(401, "Your session ended. Log in again.");
  }
  if (response.status === 403 && Array.isArray(data?.requiredScopes)) {
    if (data.requiredScopes.includes("memory:write")) return new ApiError(403, "memory:write is required for write actions.");
    return new ApiError(403, "memory:admin is required to use the dashboard.");
  }
  if (response.status === 429) return new ApiError(429, "Too many requests. Wait a moment and try again.");
  const message = typeof data?.error === "string" ? data.error : `Request failed (${response.status}).`;
  return new ApiError(response.status, message);
}

async function request(method, path, { query, body } = {}) {
  assertApiPath(path);
  let url = path;
  if (query) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "" || value === false) continue;
      params.set(key, String(value));
    }
    const text = params.toString();
    if (text) url += `?${text}`;
  }
  const response = await fetch(url, {
    method,
    headers: headersFor(body === undefined ? {} : { "Content-Type": "application/json" }),
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "omit",
    cache: "no-store",
    redirect: "error"
  });
  if (!response.ok) throw await errorFor(response);
  return response.json();
}

/** GET with query parameters (never put search text here: use apiPost). */
export function apiGet(path, query) {
  return request("GET", path, { query });
}

/** POST a JSON body (searches use this so the text never appears in a URL). */
export function apiPost(path, body) {
  return request("POST", path, { body });
}

/** Raw bytes of an authenticated download (blob routes). */
export async function apiBytes(path) {
  assertApiPath(path);
  const response = await fetch(path, {
    headers: headersFor({ Accept: "application/octet-stream" }),
    credentials: "omit",
    cache: "no-store",
    redirect: "error"
  });
  if (!response.ok) throw await errorFor(response);
  return new Uint8Array(await response.arrayBuffer());
}

function assertAdminWritePath(path) {
  assertApiPath(path);
  if (!path.startsWith("/api/v1/admin/")) throw new Error("Write calls go only to /api/v1/admin/.");
}

async function writeHeaders(action, extra) {
  const headers = { Accept: "application/json", ...extra };
  const token = await getWriteToken(action);
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function writeErrorFor(response) {
  if (response.status === 401) {
    clearWriteToken();
    return new ApiError(401, "Write access ended. Try the action again to renew it.");
  }
  return errorFor(response);
}

/**
 * A non-GET admin call (POST / PUT) with a JSON body and the step-up write token. `action` is the
 * opaque id remembered across the step-up redirect. Resolves to the JSON response.
 */
export async function apiWrite(method, path, body, action) {
  if (method !== "POST" && method !== "PUT") throw new Error("apiWrite supports POST and PUT.");
  assertAdminWritePath(path);
  const response = await fetch(path, {
    method,
    headers: await writeHeaders(action, { "Content-Type": "application/json" }),
    body: JSON.stringify(body ?? {}),
    credentials: "omit",
    cache: "no-store",
    redirect: "error"
  });
  if (!response.ok) throw await writeErrorFor(response);
  return response.json();
}

/** Upload of raw bytes to /api/v1/admin/uploads with the base64url metadata header. */
export async function apiUpload(bytes, metaHeader, action = "upload") {
  const path = "/api/v1/admin/uploads";
  const response = await fetch(path, {
    method: "POST",
    headers: await writeHeaders(action, { "Content-Type": "application/octet-stream", "X-Life-Archive-Upload-Meta": metaHeader }),
    body: bytes,
    credentials: "omit",
    cache: "no-store",
    redirect: "error"
  });
  if (!response.ok) throw await writeErrorFor(response);
  return response.json();
}
