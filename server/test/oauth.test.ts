import { beforeEach, describe, expect, it } from "vitest";
import { ACCESS_TTL_MS, CODE_TTL_MS, OAuth, OAuthError, REFRESH_TTL_MS, redirectUriAllowed, s256 } from "../src/oauth.js";
import { Store } from "../src/store.js";

const T0 = 1_800_000_000_000;
let clock = T0;
const fakeNow = () => clock;

const VERIFIER = "a".repeat(20) + "-._~" + "B9".repeat(12);
const REDIRECT = "http://127.0.0.1:33418/callback";
const RESOURCE = "https://axis.example.com/mcp";

let store: Store;
let oauth: OAuth;

beforeEach(() => {
  clock = T0;
  store = new Store(":memory:", fakeNow);
  oauth = new OAuth(store, fakeNow, 3);
});

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof OAuthError) return error.code;
    throw error;
  }
  return undefined;
}

function grant(clientId: string, over: { resource?: string | null; secret?: string } = {}) {
  const code = oauth.createCode({ clientId, redirectUri: REDIRECT, codeChallenge: s256(VERIFIER), codeChallengeMethod: "S256", resource: over.resource ?? RESOURCE });
  return oauth.exchangeCode({ code, clientId, clientSecret: over.secret, redirectUri: REDIRECT, codeVerifier: VERIFIER, resource: over.resource ?? RESOURCE });
}

describe("redirect URIs", () => {
  it("allows https and http to this machine only", () => {
    expect(redirectUriAllowed("https://app.example.com/cb")).toBe(true);
    expect(redirectUriAllowed("http://localhost:8080/cb")).toBe(true);
    expect(redirectUriAllowed("http://127.0.0.1/cb")).toBe(true);
    expect(redirectUriAllowed("http://example.com/cb")).toBe(false);
    expect(redirectUriAllowed("http://localhost.evil.com/cb")).toBe(false);
    expect(redirectUriAllowed("myapp://cb")).toBe(false);
    expect(redirectUriAllowed("https://app.example.com/cb#x")).toBe(false);
    expect(redirectUriAllowed("not a url")).toBe(false);
  });
});

describe("client registry", () => {
  it("registers a public client and lists it", () => {
    const { clientId, clientSecret } = oauth.registerClient({ name: "Claude", redirectUris: [REDIRECT] });
    expect(clientSecret).toBeUndefined();
    expect(oauth.listClients()).toEqual([
      expect.objectContaining({ id: clientId, name: "Claude", redirectUris: [REDIRECT], hasSecret: false, source: "dynamic" }),
    ]);
  });

  it("refuses bad metadata and unsafe redirects", () => {
    expect(errorCode(() => oauth.registerClient({ name: "", redirectUris: [REDIRECT] }))).toBe("invalid_client_metadata");
    expect(errorCode(() => oauth.registerClient({ name: "x", redirectUris: [] }))).toBe("invalid_redirect_uri");
    expect(errorCode(() => oauth.registerClient({ name: "x", redirectUris: ["http://evil.com/cb"] }))).toBe("invalid_redirect_uri");
    expect(errorCode(() => oauth.registerClient({ name: "x", redirectUris: [REDIRECT], withSecret: true }))).toBe("invalid_client_metadata");
  });

  it("caps dynamic clients but not admin ones", () => {
    for (let i = 0; i < 3; i++) oauth.registerClient({ name: `c${i}`, redirectUris: [REDIRECT] });
    expect(errorCode(() => oauth.registerClient({ name: "c3", redirectUris: [REDIRECT] }))).toBe("temporarily_unavailable");
    expect(oauth.registerClient({ name: "admin", redirectUris: [REDIRECT], source: "admin" }).clientId).toMatch(/^oc_/);
  });

  it("revoking a client removes its tokens", () => {
    const { clientId } = oauth.registerClient({ name: "Claude", redirectUris: [REDIRECT] });
    const tokens = grant(clientId);
    expect(oauth.verifyAccess(tokens.accessToken)).toEqual({ clientId, clientName: "Claude", resource: RESOURCE });
    expect(oauth.revokeClient(clientId)).toBe(true);
    expect(oauth.verifyAccess(tokens.accessToken)).toBeNull();
    expect(oauth.listClients()).toEqual([]);
  });
});

describe("authorization code", () => {
  let clientId: string;
  beforeEach(() => {
    clientId = oauth.registerClient({ name: "Claude", redirectUris: [REDIRECT] }).clientId;
  });

  it("exchanges once for an access and refresh token", () => {
    const tokens = grant(clientId);
    expect(tokens).toMatchObject({ tokenType: "Bearer", expiresIn: ACCESS_TTL_MS / 1000 });
    expect(tokens.accessToken).not.toBe(tokens.refreshToken);
    expect(oauth.verifyAccess(tokens.accessToken)?.clientName).toBe("Claude");
    expect(oauth.verifyAccess(tokens.refreshToken)).toBeNull();
    expect(oauth.verifyAccess("nonsense")).toBeNull();
  });

  it("needs a registered redirect and S256", () => {
    const base = { clientId, redirectUri: REDIRECT, codeChallenge: s256(VERIFIER), codeChallengeMethod: "S256" };
    expect(errorCode(() => oauth.createCode({ ...base, redirectUri: "http://127.0.0.1:33418/other" }))).toBe("invalid_request");
    expect(errorCode(() => oauth.createCode({ ...base, codeChallengeMethod: "plain" }))).toBe("invalid_request");
    expect(errorCode(() => oauth.createCode({ ...base, codeChallenge: "short" }))).toBe("invalid_request");
    expect(errorCode(() => oauth.createCode({ ...base, clientId: "oc_nobody" }))).toBe("invalid_client");
  });

  it("rejects a wrong verifier, redirect, client or resource", () => {
    const other = oauth.registerClient({ name: "Other", redirectUris: [REDIRECT] }).clientId;
    const make = () => oauth.createCode({ clientId, redirectUri: REDIRECT, codeChallenge: s256(VERIFIER), codeChallengeMethod: "S256", resource: RESOURCE });
    const ok = { clientId, redirectUri: REDIRECT, codeVerifier: VERIFIER, resource: RESOURCE };
    expect(errorCode(() => oauth.exchangeCode({ ...ok, code: make(), codeVerifier: "x".repeat(43) }))).toBe("invalid_grant");
    expect(errorCode(() => oauth.exchangeCode({ ...ok, code: make(), redirectUri: "http://localhost/cb" }))).toBe("invalid_grant");
    expect(errorCode(() => oauth.exchangeCode({ ...ok, code: make(), clientId: other }))).toBe("invalid_grant");
    expect(errorCode(() => oauth.exchangeCode({ ...ok, code: make(), resource: "https://elsewhere/mcp" }))).toBe("invalid_grant");
    expect(errorCode(() => oauth.exchangeCode({ ...ok, code: "made-up" }))).toBe("invalid_grant");
  });

  it("expires after 60 seconds", () => {
    const code = oauth.createCode({ clientId, redirectUri: REDIRECT, codeChallenge: s256(VERIFIER), codeChallengeMethod: "S256" });
    clock += CODE_TTL_MS;
    expect(errorCode(() => oauth.exchangeCode({ code, clientId, redirectUri: REDIRECT, codeVerifier: VERIFIER }))).toBe("invalid_grant");
  });

  it("a second use of a code revokes what the first gave", () => {
    const code = oauth.createCode({ clientId, redirectUri: REDIRECT, codeChallenge: s256(VERIFIER), codeChallengeMethod: "S256" });
    const input = { code, clientId, redirectUri: REDIRECT, codeVerifier: VERIFIER };
    const tokens = oauth.exchangeCode(input);
    expect(errorCode(() => oauth.exchangeCode(input))).toBe("invalid_grant");
    expect(oauth.verifyAccess(tokens.accessToken)).toBeNull();
  });

  it("access tokens expire after an hour", () => {
    const tokens = grant(clientId);
    clock += ACCESS_TTL_MS - 1;
    expect(oauth.verifyAccess(tokens.accessToken)).not.toBeNull();
    clock += 1;
    expect(oauth.verifyAccess(tokens.accessToken)).toBeNull();
  });
});

describe("refresh", () => {
  let clientId: string;
  beforeEach(() => {
    clientId = oauth.registerClient({ name: "Claude", redirectUris: [REDIRECT] }).clientId;
  });

  it("rotates: new pair, old pair no longer works", () => {
    const first = grant(clientId);
    const second = oauth.refresh({ refreshToken: first.refreshToken, clientId });
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(oauth.verifyAccess(second.accessToken)?.resource).toBe(RESOURCE);
    expect(oauth.verifyAccess(first.accessToken)).toBeNull();
    const third = oauth.refresh({ refreshToken: second.refreshToken, clientId });
    expect(oauth.verifyAccess(third.accessToken)).not.toBeNull();
  });

  it("reuse of a used refresh token revokes the whole family", () => {
    const first = grant(clientId);
    const second = oauth.refresh({ refreshToken: first.refreshToken, clientId });
    expect(errorCode(() => oauth.refresh({ refreshToken: first.refreshToken, clientId }))).toBe("invalid_grant");
    expect(oauth.verifyAccess(second.accessToken)).toBeNull();
    expect(errorCode(() => oauth.refresh({ refreshToken: second.refreshToken, clientId }))).toBe("invalid_grant");
  });

  it("other families are untouched", () => {
    const a = grant(clientId);
    const b = grant(clientId);
    oauth.refresh({ refreshToken: a.refreshToken, clientId });
    errorCode(() => oauth.refresh({ refreshToken: a.refreshToken, clientId }));
    expect(oauth.verifyAccess(b.accessToken)).not.toBeNull();
  });

  it("refuses another client, a wrong resource and an expired token", () => {
    const other = oauth.registerClient({ name: "Other", redirectUris: [REDIRECT] }).clientId;
    const t = grant(clientId);
    expect(errorCode(() => oauth.refresh({ refreshToken: t.refreshToken, clientId: other }))).toBe("invalid_grant");
    expect(errorCode(() => oauth.refresh({ refreshToken: t.refreshToken, clientId, resource: "https://elsewhere/mcp" }))).toBe("invalid_grant");
    clock += REFRESH_TTL_MS;
    expect(errorCode(() => oauth.refresh({ refreshToken: t.refreshToken, clientId }))).toBe("invalid_grant");
  });
});

describe("pre-registered clients with a secret", () => {
  it("need the secret at the token endpoint", () => {
    const { clientId, clientSecret } = oauth.registerClient({ name: "Server app", redirectUris: ["https://app.example.com/cb"], source: "admin", withSecret: true });
    expect(clientSecret).toBeTruthy();
    expect(oauth.getClient(clientId)).toMatchObject({ hasSecret: true, source: "admin" });
    const code = () => oauth.createCode({ clientId, redirectUri: "https://app.example.com/cb", codeChallenge: s256(VERIFIER), codeChallengeMethod: "S256" });
    const base = { clientId, redirectUri: "https://app.example.com/cb", codeVerifier: VERIFIER };
    expect(errorCode(() => oauth.exchangeCode({ ...base, code: code() }))).toBe("invalid_client");
    expect(errorCode(() => oauth.exchangeCode({ ...base, code: code(), clientSecret: "wrong" }))).toBe("invalid_client");
    const tokens = oauth.exchangeCode({ ...base, code: code(), clientSecret });
    expect(errorCode(() => oauth.refresh({ refreshToken: tokens.refreshToken, clientId }))).toBe("invalid_client");
    expect(oauth.refresh({ refreshToken: tokens.refreshToken, clientId, clientSecret }).tokenType).toBe("Bearer");
  });
});

describe("revoke", () => {
  it("revokes the grant by access or refresh token, only for its own client", () => {
    const clientId = oauth.registerClient({ name: "Claude", redirectUris: [REDIRECT] }).clientId;
    const a = grant(clientId);
    expect(oauth.revoke(a.accessToken, "oc_someone_else")).toBe(false);
    expect(oauth.revoke(a.refreshToken, clientId)).toBe(true);
    expect(oauth.verifyAccess(a.accessToken)).toBeNull();
    expect(oauth.revoke("unknown")).toBe(false);
    const b = grant(clientId);
    expect(oauth.revoke(b.accessToken)).toBe(true);
    expect(errorCode(() => oauth.refresh({ refreshToken: b.refreshToken, clientId }))).toBe("invalid_grant");
  });

  it("purge drops expired tokens", () => {
    const clientId = oauth.registerClient({ name: "Claude", redirectUris: [REDIRECT] }).clientId;
    const t = grant(clientId);
    clock += REFRESH_TTL_MS + 1;
    oauth.purge();
    expect(store.findOAuthTokenByAccess("x")).toBeUndefined();
    expect(oauth.revoke(t.accessToken)).toBe(false);
  });
});
