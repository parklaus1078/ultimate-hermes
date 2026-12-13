// PKCE (RFC 7636) helpers for the Authorization Code flow: S256 challenges only.

/** Unpadded base64url of bytes. */
export function base64UrlEncode(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A random URL-safe string of `byteLength` random bytes (default 32 -> 43 characters). */
export function randomUrlSafe(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

/** A code verifier: 43..128 characters of [A-Za-z0-9-._~] (here 64 random bytes -> 86 chars). */
export function createVerifier() {
  return randomUrlSafe(64);
}

/** code_challenge = BASE64URL(SHA256(ASCII(code_verifier))). */
export async function challengeFor(verifier) {
  if (typeof verifier !== "string" || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) {
    throw new Error("Invalid PKCE code verifier.");
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}
