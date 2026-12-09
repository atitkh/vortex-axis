import { describe, expect, it } from "vitest";
import { OAuth, s256 } from "../src/oauth.js";
import { admin, ctx, useServer } from "./harness.js";

useServer();

const VERIFIER = "v".repeat(30) + "-._~" + "X7".repeat(10);
const REDIRECT = "http://127.0.0.1:33418/callback";

async function get(path: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${ctx.base}${path}`, { headers });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
}

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${ctx.base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
}

async function postForm(path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await fetch(`${ctx.base}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
}

async function ping(token: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${ctx.base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  await res.text();
  return res;
}

async function enable() {
  expect((await admin("PATCH", "/admin/integrations", { oauthEnabled: true })).body.settings.oauthEnabled).toBe(true);
}

async function register(name = "Test harness") {
  const made = await postJson("/oauth/register", { client_name: name, redirect_uris: [REDIRECT] });
  expect(made.status).toBe(201);
  return made.body.client_id as string;
}

/** A code as the consent page (batch 3) will mint it, then the token endpoint's answer for it. */
async function tokensFor(clientId: string) {
  const code = new OAuth(ctx.app.store).createCode({ clientId, redirectUri: REDIRECT, codeChallenge: s256(VERIFIER), codeChallengeMethod: "S256", resource: `${ctx.base}/mcp` });
  return postForm("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER, resource: `${ctx.base}/mcp` });
}

describe("OAuth switched off (the default)", () => {
  it("has no OAuth routes and leaves the MCP door as it was", async () => {
    expect((await admin("GET", "/admin/integrations")).body.settings.oauthEnabled).toBe(false);
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/oauth/authorize"]) {
      expect((await get(path)).status).toBe(404);
    }
    expect((await postJson("/oauth/register", { client_name: "x", redirect_uris: [REDIRECT] })).status).toBe(404);
    expect((await postForm("/oauth/token", { grant_type: "refresh_token" })).status).toBe(404);
    expect((await postForm("/oauth/revoke", { token: "x" })).status).toBe(404);
    const denied = await ping("");
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toBe("Bearer");
    const token = (await admin("POST", "/admin/mcp/tokens", { name: "Agent" })).body.token;
    expect((await ping(token)).status).toBe(200);
  });
});

describe("OAuth switched on", () => {
  it("describes itself at the well-known addresses", async () => {
    await enable();
    const as = await get("/.well-known/oauth-authorization-server");
    expect(as.status).toBe(200);
    expect(as.body).toMatchObject({
      issuer: ctx.base,
      authorization_endpoint: `${ctx.base}/oauth/authorize`,
      token_endpoint: `${ctx.base}/oauth/token`,
      registration_endpoint: `${ctx.base}/oauth/register`,
      revocation_endpoint: `${ctx.base}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    });
    const pr = await get("/.well-known/oauth-protected-resource");
    expect(pr.body).toMatchObject({ resource: `${ctx.base}/mcp`, authorization_servers: [ctx.base] });
    expect((await get("/.well-known/oauth-protected-resource/mcp")).body.resource).toBe(`${ctx.base}/mcp`);
    expect((await fetch(`${ctx.base}/oauth/authorize`)).status).toBe(400);
  });

  it("registers public clients and refuses bad metadata with the standard error body", async () => {
    await enable();
    const made = await postJson("/oauth/register", { client_name: "Claude", redirect_uris: [REDIRECT] });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ client_id: expect.stringMatching(/^oc_/), client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
    expect(made.body.client_secret).toBeUndefined();
    const bad = await postJson("/oauth/register", { client_name: "x", redirect_uris: ["http://evil.example.com/cb"] });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: "invalid_redirect_uri", error_description: expect.any(String) });
    for (const method of ["client_secret_post", "client_secret_basic"]) {
      const asked = await postJson("/oauth/register", { client_name: "x", redirect_uris: [REDIRECT], token_endpoint_auth_method: method });
      expect(asked.status).toBe(201);
      expect(asked.body.token_endpoint_auth_method).toBe("none");
      expect(asked.body.client_secret).toBeUndefined();
    }
  });

  it("trades a code for tokens, rotates the refresh token, and lets the access token into /mcp", async () => {
    await enable();
    const clientId = await register("Claude Desktop");
    const issued = await tokensFor(clientId);
    expect(issued.status).toBe(200);
    expect(issued.headers.get("cache-control")).toBe("no-store");
    expect(issued.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, access_token: expect.any(String), refresh_token: expect.any(String) });
    expect((await ping(issued.body.access_token)).status).toBe(200);

    const rotated = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: clientId });
    expect(rotated.status).toBe(200);
    expect(rotated.body.refresh_token).not.toBe(issued.body.refresh_token);
    expect((await ping(rotated.body.access_token)).status).toBe(200);
    // Using the old refresh token again revokes the whole grant.
    const reused = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: clientId });
    expect(reused.status).toBe(400);
    expect(reused.body.error).toBe("invalid_grant");
    expect((await ping(rotated.body.access_token)).status).toBe(401);
  });

  it("checks the resource, the grant type and the form", async () => {
    await enable();
    const clientId = await register();
    const wrong = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: "x", client_id: clientId, resource: "https://elsewhere.example.com/mcp" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe("invalid_target");
    expect((await postForm("/oauth/token", { grant_type: "password", client_id: clientId })).body.error).toBe("unsupported_grant_type");
    expect((await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: "x", client_id: "oc_nobody" })).status).toBe(401);
    expect((await postJson("/oauth/token", { grant_type: "refresh_token" })).body.error).toBe("invalid_request");
  });

  it("revokes a token, and answers 200 for one it does not know", async () => {
    await enable();
    const clientId = await register();
    const issued = await tokensFor(clientId);
    const unknown = await fetch(`${ctx.base}/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "token=nonsense" });
    expect(unknown.status).toBe(200);
    expect((await postForm("/oauth/revoke", { token: issued.body.access_token, client_id: clientId })).status).toBe(200);
    expect((await ping(issued.body.access_token)).status).toBe(401);
  });

  it("points a caller without a good token at the resource metadata, and still takes agent tokens", async () => {
    await enable();
    const denied = await ping("not-a-token");
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ctx.base}/.well-known/oauth-protected-resource"`);
    const token = (await admin("POST", "/admin/mcp/tokens", { name: "Agent" })).body.token;
    expect((await ping(token)).status).toBe(200);
  });

  it("does not exist under a public name unless the MCP door answers there", async () => {
    await enable();
    await admin("PATCH", "/admin/integrations", { publicHosts: "axis.example.org" });
    const outside = { "x-forwarded-host": "axis.example.org" };
    expect((await get("/.well-known/oauth-authorization-server", outside)).status).toBe(404);
    expect((await postJson("/oauth/register", { client_name: "x", redirect_uris: [REDIRECT] }, outside)).status).toBe(404);
    await admin("PATCH", "/admin/integrations", { mcpPublic: true });
    const meta = await get("/.well-known/oauth-authorization-server", outside);
    expect(meta.status).toBe(200);
    expect(meta.body.issuer).toBe("https://axis.example.org");
    expect((await ping("", outside)).headers.get("www-authenticate")).toBe('Bearer resource_metadata="https://axis.example.org/.well-known/oauth-protected-resource"');
  });
});
