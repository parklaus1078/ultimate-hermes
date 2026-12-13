import { loadConfig } from "../../config/env.js";
import type { SecretStore } from "../../secrets/secret-store.js";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/drive.metadata.readonly",
  "https://www.googleapis.com/auth/gmail.readonly"
];

/**
 * The only scope `life drive-auth` requests (incremental consent, stored under its own token
 * entry config.keychain.googleDriveToken). GOOGLE_SCOPES stays unchanged.
 */
export const GOOGLE_DRIVE_IMPORT_SCOPES = ["https://www.googleapis.com/auth/drive.readonly"];

export type TokenEntry = { service: string; account: string };

export type StoredGoogleToken = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  /** Unix seconds when the access token was obtained (set by exchangeCode / refresh). */
  obtained_at?: number;
};

export type GoogleOAuthOptions = {
  fetchImpl?: typeof fetch;
  /** Unix seconds (tests). */
  now?: () => number;
  tokenUrl?: string;
};

/** Seconds before expiry from which a stored access token is refreshed. */
const REFRESH_MARGIN_SECONDS = 60;

export class GoogleOAuthClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly tokenUrl: string;

  constructor(private readonly secretStore: SecretStore, options: GoogleOAuthOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.tokenUrl = options.tokenUrl ?? GOOGLE_TOKEN_URL;
  }

  private async clientCredentials(): Promise<{ clientId: string; clientSecret: string }> {
    const config = loadConfig();
    const clientId = await this.secretStore.get(config.keychain.googleClient.service, config.keychain.googleClient.clientIdAccount);
    const clientSecret = await this.secretStore.get(config.keychain.googleClient.service, config.keychain.googleClient.clientSecretAccount);
    if (!clientId || !clientSecret) throw new Error("Missing Google OAuth client credentials in secret store.");
    return { clientId, clientSecret };
  }

  async authUrl(redirectUri: string, state = "hermes", scopes: readonly string[] = GOOGLE_SCOPES): Promise<string> {
    const config = loadConfig();
    const clientId = await this.secretStore.get(config.keychain.googleClient.service, config.keychain.googleClient.clientIdAccount);
    if (!clientId) {
      throw new Error(`Missing Google OAuth client_id in ${this.secretStore.describe()} service=${config.keychain.googleClient.service} account=${config.keychain.googleClient.clientIdAccount}`);
    }
    const url = new URL(GOOGLE_AUTH_URL);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("scope", scopes.join(" "));
    url.searchParams.set("state", state);
    if (scopes !== GOOGLE_SCOPES) url.searchParams.set("include_granted_scopes", "true");
    return url.toString();
  }

  /**
   * Exchanges an authorization code and stores the token JSON plus obtained_at in the secret
   * store under `tokenEntry` (default: the general Google token). Never logs or returns bodies
   * in errors.
   */
  async exchangeCode(code: string, redirectUri: string, options: { tokenEntry?: TokenEntry } = {}): Promise<StoredGoogleToken> {
    const config = loadConfig();
    const entry = options.tokenEntry ?? config.keychain.googleToken;
    const { clientId, clientSecret } = await this.clientCredentials();
    const response = await this.postToken({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code"
    });
    if (!response.ok) throw new Error(`Google token exchange failed: ${response.status}`);
    const tokens = (await response.json()) as StoredGoogleToken;
    if (!tokens.access_token) throw new Error("Google token exchange returned no access_token.");
    const stored: StoredGoogleToken = { ...tokens, obtained_at: this.now() };
    await this.secretStore.set(entry.service, entry.account, JSON.stringify(stored));
    return stored;
  }

  private async postToken(body: Record<string, string>): Promise<Response> {
    try {
      return await this.fetchImpl(this.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body)
      });
    } catch {
      throw new Error("Google token request failed: network error");
    }
  }

  /**
   * Access token from `tokenEntry` (default: the general Google token). When it has expired (or
   * expires within a minute) and a refresh_token is stored, it is refreshed with
   * grant_type=refresh_token and the new token is persisted (the refresh_token is kept).
   */
  async accessToken(options: { tokenEntry?: TokenEntry } = {}): Promise<string> {
    const config = loadConfig();
    const entry = options.tokenEntry ?? config.keychain.googleToken;
    const raw = await this.secretStore.get(entry.service, entry.account);
    if (!raw) throw new Error(`Missing Google OAuth token in ${this.secretStore.describe()} service=${entry.service} account=${entry.account}`);
    let tokens: StoredGoogleToken;
    try {
      tokens = JSON.parse(raw) as StoredGoogleToken;
    } catch {
      throw new Error("Stored Google OAuth token is not valid JSON. Reconnect Google.");
    }
    if (!tokens.access_token) throw new Error("Stored Google OAuth token has no access_token. Reconnect Google.");
    const expiresAt = typeof tokens.obtained_at === "number" && typeof tokens.expires_in === "number"
      ? tokens.obtained_at + tokens.expires_in
      : null;
    if (expiresAt === null || expiresAt - REFRESH_MARGIN_SECONDS > this.now()) return tokens.access_token;
    if (!tokens.refresh_token) throw new Error("Stored Google OAuth token has expired and has no refresh_token. Reconnect Google.");
    const { clientId, clientSecret } = await this.clientCredentials();
    const response = await this.postToken({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: tokens.refresh_token,
      grant_type: "refresh_token"
    });
    if (!response.ok) throw new Error(`Google token refresh failed: ${response.status}`);
    const refreshed = (await response.json()) as StoredGoogleToken;
    if (!refreshed.access_token) throw new Error("Google token refresh returned no access_token.");
    const stored: StoredGoogleToken = { ...tokens, ...refreshed, refresh_token: refreshed.refresh_token ?? tokens.refresh_token, obtained_at: this.now() };
    await this.secretStore.set(entry.service, entry.account, JSON.stringify(stored));
    return refreshed.access_token;
  }
}
