import { describe, expect, it } from "vitest";
import { OAuth, s256 } from "../src/oauth.js";
import { ADMIN_TOKEN, admin, ctx, useServer } from "./harness.js";

useServer();

const VERIFIER = "w".repeat(30) + "-._~" + "Q9".repeat(10);
const CHALLENGE = s256(VERIFIER);
const REDIRECT = "http://127.0.0.1:33418/callback";

async function enable(extra: Record<string, unknown> = {}) {
  expect((await admin("PATCH", "/admin/integrations", { oauthEnabled: true, ...extra })).status).toBe(200);
}

async function register(name = "Test <harness>") {
  const res = await fetch(`${ctx.base}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeUrl(clientId: string, overrides: Record<string, string | null> = {}, base = ctx.base) {
  const params: Record<string, string | null> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "st-123",
    resource: `${base}/mcp`,
    ...overrides,
  };
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null) q.set(k, v);
  return `${base}/oauth/authorize?${q}`;
}

async function open(url: string, headers: Record<string, string> = {}) {
  const res = await fetch(url, { redirect: "manual", headers });
  const html = await res.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  return { res, html, csrf };
}

async function decide(fields: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await fetch(`${ctx.base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
  const html = await res.text();
  return { res, html, location: res.headers.get("location") };
}

async function postForm(path: string, fields: Record<string, string>, base = ctx.base) {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

async function ping(token: string, base = ctx.base, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  await res.text();
  return res.status;
}

/** The whole browser side: open the consent page, approve as the admin, return the code from the redirect. */
async function approve(clientId: string) {
  const page = await open(authorizeUrl(clientId));
  expect(page.res.status).toBe(200);
  const done = await decide({ csrf: page.csrf!, decision: "approve", admin_token: ADMIN_TOKEN });
  expect(done.res.status).toBe(302);
  const back = new URL(done.location!);
  return { back, csrf: page.csrf! };
}

describe("OAuth authorize and consent", () => {
  it("runs code + PKCE end to end into /mcp", async () => {
    await enable();
    const clientId = await register();
    const page = await open(authorizeUrl(clientId));
    expect(page.res.status).toBe(200);
    expect(page.res.headers.get("cache-control")).toBe("no-store");
    expect(page.res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.res.headers.get("x-frame-options")).toBe("DENY");
    expect(page.html).toContain("Test &lt;harness&gt;");
    expect(page.html).not.toContain("Test <harness>");
    expect(page.html).toContain("127.0.0.1:33418");
    expect(page.csrf).toBeTruthy();
    expect((await fetch(`${ctx.base}/oauth/consent.js`)).status).toBe(200);

    const done = await decide({ csrf: page.csrf!, decision: "approve", admin_token: ADMIN_TOKEN });
    expect(done.res.status).toBe(302);
    const back = new URL(done.location!);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("st-123");
    const code = back.searchParams.get("code")!;
    expect(code).toBeTruthy();

    // The CSRF token is single use.
    expect((await decide({ csrf: page.csrf!, decision: "approve", admin_token: ADMIN_TOKEN })).res.status).toBe(400);

    const tokens = await postForm("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER, resource: `${ctx.base}/mcp` });
    expect(tokens.status).toBe(200);
    expect(await ping(tokens.body.access_token)).toBe(200);
    // The code is single use too.
    const again = await postForm("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER });
    expect(again.body.error).toBe("invalid_grant");
  });

  it("never redirects to an address the client did not register", async () => {
    await enable();
    const clientId = await register();
    const unknown = await open(authorizeUrl("nope"));
    expect(unknown.res.status).toBe(400);
    expect(unknown.res.headers.get("location")).toBeNull();
    const wrong = await open(authorizeUrl(clientId, { redirect_uri: "http://127.0.0.1:33418/other" }));
    expect(wrong.res.status).toBe(400);
    expect(wrong.res.headers.get("location")).toBeNull();
    expect(wrong.csrf).toBeUndefined();
  });

  it("sends request errors back to the registered address", async () => {
    await enable();
    const clientId = await register();
    const cases: [Record<string, string | null>, string][] = [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge: null }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: null }, "invalid_request"],
      [{ resource: "https://elsewhere.example.com/mcp" }, "invalid_target"],
    ];
    for (const [overrides, error] of cases) {
      const { res } = await open(authorizeUrl(clientId, overrides));
      expect(res.status).toBe(302);
      const back = new URL(res.headers.get("location")!);
      expect(back.searchParams.get("error")).toBe(error);
      expect(back.searchParams.get("state")).toBe("st-123");
    }
  });

  it("denies, refuses a wrong admin token, and refuses a form from another site", async () => {
    await enable();
    const clientId = await register();
    const denied = await open(authorizeUrl(clientId));
    const no = await decide({ csrf: denied.csrf!, decision: "deny" });
    expect(no.res.status).toBe(302);
    const back = new URL(no.location!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("st-123");
    expect(back.searchParams.get("code")).toBeNull();

    const page = await open(authorizeUrl(clientId));
    expect((await decide({ csrf: page.csrf!, decision: "approve" })).res.status).toBe(401);
    expect((await decide({ csrf: page.csrf!, decision: "approve", admin_token: "wrong-token" })).res.status).toBe(401);
    expect((await decide({ csrf: page.csrf!, decision: "approve", admin_token: ADMIN_TOKEN }, { origin: "https://evil.example.com" })).res.status).toBe(403);
    expect((await decide({ csrf: "made-up", decision: "approve", admin_token: ADMIN_TOKEN })).res.status).toBe(400);
    // The request is still waiting after those refusals, and a right token approves it.
    const ok = await decide({ csrf: page.csrf!, decision: "approve", admin_token: ADMIN_TOKEN }, { origin: ctx.base });
    expect(ok.res.status).toBe(302);
    expect(new URL(ok.location!).searchParams.get("code")).toBeTruthy();
  });

  it("is not offered under a public name", async () => {
    await enable({ publicHosts: "axis.example.org", mcpPublic: true });
    const clientId = await register();
    const outside = { "x-forwarded-host": "axis.example.org" };
    const page = await open(authorizeUrl(clientId, {}, ctx.base).replace(encodeURIComponent(`${ctx.base}/mcp`), encodeURIComponent("https://axis.example.org/mcp")), outside);
    expect(page.res.status).toBe(403);
    expect(page.csrf).toBeUndefined();
  });

  it("takes an OAuth token only under the address it was granted for", async () => {
    await enable({ publicHosts: "axis.example.org", mcpPublic: true });
    const clientId = await register();
    const { back } = await approve(clientId);
    const tokens = await postForm("/oauth/token", { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER });
    expect(tokens.status).toBe(200);
    expect(await ping(tokens.body.access_token)).toBe(200);
    expect(await ping(tokens.body.access_token, `http://localhost:${ctx.app.port}`)).toBe(401);
    expect(await ping(tokens.body.access_token, ctx.base, { "x-forwarded-host": "axis.example.org" })).toBe(401);
  });
});

describe("OAuth hardening", () => {
  it("asks a confidential client for its secret before revoking", async () => {
    await enable();
    const oauth = new OAuth(ctx.app.store);
    const { clientId, clientSecret } = oauth.registerClient({ name: "Admin app", redirectUris: [REDIRECT], source: "admin", withSecret: true });
    const code = oauth.createCode({ clientId, redirectUri: REDIRECT, codeChallenge: CHALLENGE, codeChallengeMethod: "S256", resource: `${ctx.base}/mcp` });
    const tokens = oauth.exchangeCode({ code, clientId, clientSecret: clientSecret!, redirectUri: REDIRECT, codeVerifier: VERIFIER });
    expect((await postForm("/oauth/revoke", { token: tokens.accessToken, client_id: clientId })).status).toBe(401);
    expect((await postForm("/oauth/revoke", { token: tokens.accessToken, client_id: clientId, client_secret: "wrong" })).status).toBe(401);
    expect(await ping(tokens.accessToken)).toBe(200);
    expect((await postForm("/oauth/revoke", { token: tokens.accessToken, client_id: clientId, client_secret: clientSecret! })).status).toBe(200);
    expect(await ping(tokens.accessToken)).toBe(401);
  });

  it("counts failed token calls toward the lockout", async () => {
    await enable();
    const clientId = await register();
    for (let i = 0; i < 10; i++) {
      const bad = await postForm("/oauth/token", { grant_type: "authorization_code", code: `bad-${i}`, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER });
      expect(bad.body.error).toBe("invalid_grant");
    }
    const locked = await postForm("/oauth/token", { grant_type: "authorization_code", code: "bad", client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER });
    expect(locked.status).toBe(429);
    expect(locked.body.error).toBe("temporarily_unavailable");
  });

  it("purges expired codes", async () => {
    let at = 1_000_000;
    const oauth = new OAuth(ctx.app.store, () => at);
    await enable();
    const clientId = await register();
    const code = oauth.createCode({ clientId, redirectUri: REDIRECT, codeChallenge: CHALLENGE, codeChallengeMethod: "S256", resource: null });
    at += 120_000;
    oauth.purge();
    at -= 120_000;
    expect(() => oauth.exchangeCode({ code, clientId, redirectUri: REDIRECT, codeVerifier: VERIFIER })).toThrow();
  });
});
