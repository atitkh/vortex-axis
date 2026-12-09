// OAuth 2.1 core for the MCP door: a client registry, one-time codes bound to
// PKCE (S256 only), and rotating access/refresh tokens. No HTTP here: the
// routes call these and turn an OAuthError into the matching response.
// Codes and tokens are kept only as SHA-256 hashes, like agent tokens.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { OAuthClientRecord, Store } from "./store.js";
import { hashSecret, newToken, secretMatches } from "./secrets.js";

export const CODE_TTL_MS = 60_000;
export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
export const MAX_DYNAMIC_CLIENTS = 50;
const MAX_REDIRECT_URIS = 10;
const MAX_NAME = 100;

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "invalid_redirect_uri"
  | "invalid_client_metadata"
  | "temporarily_unavailable";

/** An error with the OAuth error code the route should send back. */
export class OAuthError extends Error {
  constructor(
    readonly code: OAuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  tokenType: "Bearer";
  /** Seconds the access token lasts. */
  expiresIn: number;
}

/** True for https addresses and plain http only to this machine; no fragments. */
export function redirectUriAllowed(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || uri.includes("#")) return false;
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return url.hostname !== "";
  if (url.protocol === "http:") return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  return false;
}

/** The PKCE S256 challenge for a verifier. */
export function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

export class OAuth {
  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
    private readonly maxDynamicClients = MAX_DYNAMIC_CLIENTS,
  ) {}

  // --- clients -----------------------------------------------------------------

  /**
   * Registers a client. Dynamic ones (RFC 7591) are public and capped in number;
   * an admin may make one with a secret. The secret is returned once.
   */
  registerClient(input: { name: string; redirectUris: string[]; source?: "dynamic" | "admin"; withSecret?: boolean }): {
    clientId: string;
    clientSecret?: string;
  } {
    const source = input.source ?? "dynamic";
    const name = (input.name ?? "").trim();
    if (!name || name.length > MAX_NAME) throw new OAuthError("invalid_client_metadata", `client name must be 1 to ${MAX_NAME} characters`);
    const uris = input.redirectUris ?? [];
    if (uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
      throw new OAuthError("invalid_redirect_uri", `between 1 and ${MAX_REDIRECT_URIS} redirect URIs are needed`);
    }
    for (const uri of uris) {
      if (typeof uri !== "string" || !redirectUriAllowed(uri)) {
        throw new OAuthError("invalid_redirect_uri", "redirect URIs must be https, or http to localhost or 127.0.0.1, without a fragment");
      }
    }
    if (input.withSecret && source !== "admin") throw new OAuthError("invalid_client_metadata", "only an admin may make a client with a secret");
    if (source === "dynamic" && this.store.countOAuthClients("dynamic") >= this.maxDynamicClients) {
      throw new OAuthError("temporarily_unavailable", "too many registered clients; remove some first");
    }
    const clientId = `oc_${randomBytes(12).toString("base64url")}`;
    const clientSecret = input.withSecret ? newToken() : undefined;
    this.store.addOAuthClient({
      id: clientId,
      name,
      redirectUris: [...new Set(uris)],
      secretHash: clientSecret ? hashSecret(clientSecret) : null,
      source,
    });
    return clientSecret ? { clientId, clientSecret } : { clientId };
  }

  getClient(clientId: string): OAuthClientRecord | undefined {
    const c = this.store.getOAuthClient(clientId);
    if (!c) return undefined;
    const { secretHash: _secret, ...rest } = c;
    return rest;
  }

  listClients(): OAuthClientRecord[] {
    return this.store.listOAuthClients();
  }

  /** Live tokens per client id (not revoked, refresh not expired). */
  activeTokenCounts(): Map<string, number> {
    return this.store.activeOAuthTokenCounts();
  }

  /** Revokes every token of a client (and its unused codes); the client stays. */
  revokeClientTokens(clientId: string): number {
    return this.store.revokeOAuthClientTokens(clientId);
  }

  /** Removes a client with all its codes and tokens. */
  revokeClient(clientId: string): boolean {
    return this.store.removeOAuthClient(clientId);
  }

  /** The client, if the id is known and the secret (when it has one) is right. */
  authenticateClient(clientId: string, clientSecret?: string): OAuthClientRecord {
    const c = this.store.getOAuthClient(clientId);
    if (!c) throw new OAuthError("invalid_client", "unknown client");
    if (c.secretHash !== null) {
      if (!clientSecret || !secretMatches(clientSecret, c.secretHash)) throw new OAuthError("invalid_client", "client authentication failed");
    }
    const { secretHash: _secret, ...rest } = c;
    return rest;
  }

  // --- codes -------------------------------------------------------------------

  /**
   * A one-time code, after an admin approved the request. Lasts 60 s and is
   * bound to the client, the exact redirect URI, the PKCE challenge and the resource.
   */
  createCode(input: { clientId: string; redirectUri: string; codeChallenge: string; codeChallengeMethod: string; resource?: string | null }): string {
    const c = this.store.getOAuthClient(input.clientId);
    if (!c) throw new OAuthError("invalid_client", "unknown client");
    if (!c.redirectUris.includes(input.redirectUri)) throw new OAuthError("invalid_request", "redirect URI is not registered for this client");
    if (input.codeChallengeMethod !== "S256") throw new OAuthError("invalid_request", "code_challenge_method must be S256");
    if (!CHALLENGE.test(input.codeChallenge ?? "")) throw new OAuthError("invalid_request", "code_challenge is missing or malformed");
    const code = newToken();
    this.store.addOAuthCode(hashSecret(code), {
      clientId: c.id,
      redirectUri: input.redirectUri,
      challenge: input.codeChallenge,
      resource: input.resource ?? null,
      expiresAt: this.now() + CODE_TTL_MS,
    });
    return code;
  }

  /** authorization_code grant. A code used twice revokes what its first use gave. */
  exchangeCode(input: { code: string; clientId: string; clientSecret?: string; redirectUri: string; codeVerifier: string; resource?: string | null }): TokenSet {
    const client = this.authenticateClient(input.clientId, input.clientSecret);
    const codeHash = hashSecret(input.code ?? "");
    const code = this.store.takeOAuthCode(codeHash);
    if (!code) throw new OAuthError("invalid_grant", "unknown code");
    if (code.usedAt !== null) {
      if (code.familyId) this.store.revokeOAuthFamily(code.familyId);
      throw new OAuthError("invalid_grant", "code already used");
    }
    if (code.expiresAt <= this.now()) throw new OAuthError("invalid_grant", "code expired");
    if (!sameText(code.clientId, client.id)) throw new OAuthError("invalid_grant", "code was issued to another client");
    if (!sameText(code.redirectUri, input.redirectUri ?? "")) throw new OAuthError("invalid_grant", "redirect URI does not match");
    if (input.resource != null && input.resource !== (code.resource ?? "")) throw new OAuthError("invalid_grant", "resource does not match");
    if (!VERIFIER.test(input.codeVerifier ?? "") || !sameText(s256(input.codeVerifier), code.challenge)) {
      throw new OAuthError("invalid_grant", "PKCE verification failed");
    }
    const familyId = randomBytes(12).toString("base64url");
    this.store.setOAuthCodeFamily(codeHash, familyId);
    this.store.touchOAuthClient(client.id);
    return this.issue(client.id, familyId, code.resource);
  }

  /** refresh_token grant, rotating. A refresh token used twice revokes its whole family. */
  refresh(input: { refreshToken: string; clientId: string; clientSecret?: string; resource?: string | null }): TokenSet {
    const client = this.authenticateClient(input.clientId, input.clientSecret);
    const token = this.store.findOAuthTokenByRefresh(hashSecret(input.refreshToken ?? ""));
    if (!token) throw new OAuthError("invalid_grant", "unknown refresh token");
    if (!sameText(token.clientId, client.id)) throw new OAuthError("invalid_grant", "refresh token was issued to another client");
    if (token.refreshUsedAt !== null) {
      this.store.revokeOAuthFamily(token.familyId);
      throw new OAuthError("invalid_grant", "refresh token already used; the grant is revoked");
    }
    if (token.revoked) throw new OAuthError("invalid_grant", "refresh token revoked");
    if (token.refreshExpiresAt <= this.now()) throw new OAuthError("invalid_grant", "refresh token expired");
    if (input.resource != null && input.resource !== (token.resource ?? "")) throw new OAuthError("invalid_grant", "resource does not match");
    if (!this.store.useOAuthRefresh(token.id)) {
      this.store.revokeOAuthFamily(token.familyId);
      throw new OAuthError("invalid_grant", "refresh token already used; the grant is revoked");
    }
    this.store.touchOAuthClient(client.id);
    return this.issue(client.id, token.familyId, token.resource);
  }

  private issue(clientId: string, familyId: string, resource: string | null): TokenSet {
    const accessToken = newToken();
    const refreshToken = newToken();
    const now = this.now();
    this.store.addOAuthToken({
      clientId,
      familyId,
      accessHash: hashSecret(accessToken),
      refreshHash: hashSecret(refreshToken),
      resource,
      accessExpiresAt: now + ACCESS_TTL_MS,
      refreshExpiresAt: now + REFRESH_TTL_MS,
    });
    return { accessToken, refreshToken, tokenType: "Bearer", expiresIn: Math.floor(ACCESS_TTL_MS / 1000) };
  }

  // --- use and revoke -------------------------------------------------------------

  /** Who holds this access token, or null when it is unknown, expired or revoked. */
  verifyAccess(accessToken: string): { clientId: string; clientName: string; resource: string | null } | null {
    if (!accessToken) return null;
    const token = this.store.findOAuthTokenByAccess(hashSecret(accessToken));
    if (!token || token.revoked || token.accessExpiresAt <= this.now()) return null;
    const client = this.store.getOAuthClient(token.clientId);
    if (!client) return null;
    return { clientId: client.id, clientName: client.name, resource: token.resource };
  }

  /**
   * RFC 7009: revokes the grant an access or refresh token belongs to. Unknown
   * tokens, or tokens of another client when one is given, are ignored.
   */
  revoke(token: string, clientId?: string): boolean {
    const hash = hashSecret(token ?? "");
    const found = this.store.findOAuthTokenByAccess(hash) ?? this.store.findOAuthTokenByRefresh(hash);
    if (!found) return false;
    if (clientId !== undefined && found.clientId !== clientId) return false;
    return this.store.revokeOAuthFamily(found.familyId) > 0;
  }

  /** Drops expired codes and tokens. */
  purge(): void {
    this.store.purgeOAuth();
  }
}
