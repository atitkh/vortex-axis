import type { Timers } from "./timers.js";
import type { Reminders } from "./reminders.js";
import { describeWhen } from "./recurrence.js";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { tmpdir } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { CAPABILITIES, PAIR_PATH, PROTOCOL_VERSION, isPairRequest, type Capability, type PairResponse, type Scalar, type ScalarMap } from "@vortex-axis/protocol";
import type { Activity } from "./activity.js";
import type { Backup } from "./backup.js";
import type { Delivery } from "./delivery.js";
import type { HomeAssistant } from "./homeassistant.js";
import { publicHubSettings, saveHubSettings } from "./hubconfig.js";
import type { Live } from "./live.js";
import { DEFAULT_GUEST_NOTE, type Voiceprints } from "./voiceprint.js";
import type { Attachment } from "./attach.js";
import type { SelfCheck } from "./selfcheck.js";
import type { RealtimeTalk } from "./talk.js";
import type { Progress } from "./progress.js";
import type { PushService } from "./push.js";
import type { Config } from "./config.js";
import type { GatewayClient, InvokeHandler } from "./gateway/client.js";
import { createMcpHandler } from "./mcp.js";
import { HOOK_ID, HookInputError, hasCredential, verify as verifyHook, type HookSourceInput, type HookSourcePatch, type HookSources } from "./hooks.js";
import { ADMIN_FAILURES, ADMIN_LOCK_MS, Lockout } from "./lockout.js";
import type { ToolAccess } from "./tools.js";
import { OAuth, OAuthError } from "./oauth.js";
import { DESKTOP_TYPE, MACOS_DESKTOP_TYPE, type DesktopApp } from "./desktopapp.js";
import { QUEST_TYPE, type QuestApp } from "./questapp.js";
import type { Desktops } from "./desktop.js";
import { FirmwareStore, MAX_FIRMWARE_BYTES, updateParams } from "./firmware.js";
import { RolloutBusy, type Rollouts } from "./rollout.js";
import { MAX_WAKE_WORD_BYTES, type WakeWordStore, type WakeWordSync } from "./wakewords.js";
import type { Hub } from "./hub.js";
import { withBuiltIns, settingProblem, type ClientSchema } from "./schema.js";
import { parseProfile, PROFILES } from "./profiles.js";
import type { SettingsScope, Store } from "./store.js";
import { inboxIds, inboxItem, inboxQuery } from "./inbox.js";
import type { Services } from "./turns.js";
import { BLUEPRINT, type LiveActivities } from "./liveactivity.js";
import type { MediaStore } from "./media.js";
import { SHOW_MAX_BYTES, readPicture, type Shows, type SourceDeps } from "./show.js";
import { Devices, offlineAfterMs } from "./deviceinfo.js";
import { buildMap, startMapFeed } from "./mapfeed.js";
import { CatalogError, loadCatalog } from "./elevenlabs-catalog.js";
import { loadRuntimeConfig, publicRuntimeConfig, saveRuntimeConfig, speechLevel, speechStatus, testChatAgent, testServices } from "./upstream.js";

const MAX_BODY_BYTES = 64 * 1024;
const PAIR_ATTEMPTS_PER_MINUTE = 10;
/** Wrong pairing codes, from anywhere, before every unused code is thrown away. A code has a million values. */
const PAIR_FAILURES_BEFORE_RESET = 30;
const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};
/** The pages load only their own files and talk only to Axis. Inline styles are used by the admin page. */
const PAGE_POLICY =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' https:; connect-src 'self' ws: wss:; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "request body is not valid JSON");
  }
}

/** Text made safe to put inside HTML. */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Fills the consent form with the admin token this browser already keeps from the admin page (same origin). */
const CONSENT_SCRIPT = `(function () {
  var field = document.getElementById("admin_token");
  var kept = "";
  try { kept = localStorage.getItem("axis-admin-token") || sessionStorage.getItem("axis-admin-token") || ""; } catch (e) {}
  if (field && kept && !field.value) {
    field.value = kept;
    var row = document.getElementById("token-row");
    if (row) row.hidden = true;
    var note = document.getElementById("signed-in");
    if (note) note.hidden = false;
  }
  var form = document.querySelector("form");
  if (!form || !window.fetch) return;
  var msg = document.createElement("p");
  msg.className = "err";
  msg.hidden = true;
  form.parentNode.insertBefore(msg, form);
  function show(text, askToken) {
    msg.textContent = text;
    msg.hidden = false;
    if (askToken) {
      if (field) field.value = "";
      var r = document.getElementById("token-row");
      if (r) r.hidden = false;
      var n = document.getElementById("signed-in");
      if (n) n.hidden = true;
    }
    var buttons = form.querySelectorAll("button");
    for (var i = 0; i < buttons.length; i++) buttons[i].disabled = false;
  }
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var body = new URLSearchParams(new FormData(form));
    body.set("decision", e.submitter && e.submitter.value ? e.submitter.value : "approve");
    var buttons = form.querySelectorAll("button");
    for (var i = 0; i < buttons.length; i++) buttons[i].disabled = true;
    msg.hidden = true;
    fetch(form.action, { method: "POST", credentials: "same-origin", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: body.toString() })
      .then(function (res) {
        var type = res.headers.get("content-type") || "";
        if (type.indexOf("application/json") === 0) {
          return res.json().then(function (j) {
            if (j && j.redirect) { msg.textContent = "Done. Going back to the app."; msg.className = "muted"; msg.hidden = false; window.location.assign(j.redirect); }
            else show("Something went wrong.");
          });
        }
        return res.text().then(function (t) {
          var found = new DOMParser().parseFromString(t, "text/html").querySelector(".err");
          show(found ? found.textContent : "Something went wrong (" + res.status + ").", res.status === 401);
        });
      })
      .catch(function () { show("Could not reach Axis. Try again."); });
  });
})();
`;

/** An OAuth page (consent or error): never cached, never framed, scripts only from Axis, forms only to Axis and `formTarget`. */
function sendOAuthPage(res: ServerResponse, status: number, title: string, inner: string, formTarget?: string): void {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222}h1{font-size:1.4rem}.box{border:1px solid #ccc;border-radius:8px;padding:1rem 1.25rem}button{font:inherit;padding:.5rem 1.25rem;margin-right:.5rem;border-radius:6px;border:1px solid #888;cursor:pointer}button.go{background:#1a5fd0;color:#fff;border-color:#1a5fd0}input{font:inherit;width:100%;box-sizing:border-box;padding:.4rem}.err{color:#a00}.muted{color:#666;font-size:.9rem}</style></head><body>${inner}</body></html>`;
  const formAction = ["'self'", formTarget].filter(Boolean).join(" ");
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
    pragma: "no-cache",
    "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
  });
  res.end(html);
}

/** Sends the browser back to a redirect URI that was checked against the client's list, with the answer in the query. */
function redirectBack(res: ServerResponse, redirectUri: string, params: Record<string, string | undefined>, asJson = false): void {
  const target = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) target.searchParams.set(key, value);
  if (asJson) {
    // The consent page sends its form with fetch and navigates itself: a browser refuses to follow a redirect from a form
    // post to another site under form-action, and Gemini's return address is another site.
    const text = JSON.stringify({ redirect: target.toString() });
    res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store", pragma: "no-cache" });
    res.end(text);
    return;
  }
  res.writeHead(302, { ...SECURITY_HEADERS, location: target.toString(), "cache-control": "no-store", "content-length": 0 });
  res.end();
}

/** An OAuth error body (RFC 6749 5.2), never cached. */
function sendOAuthError(res: ServerResponse, status: number, error: string, description: string): void {
  const text = JSON.stringify({ error, error_description: description });
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store", pragma: "no-cache" });
  res.end(text);
}

/** The status an OAuthError is sent with: a client that failed to authenticate gets 401, the rest 400. */
function oauthStatus(error: OAuthError): number {
  return error.code === "invalid_client" ? 401 : error.code === "temporarily_unavailable" ? 503 : 400;
}

async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function isScalarMap(value: unknown): value is ScalarMap {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([key, entry]) =>
      key.length > 0 &&
      key.length <= 64 &&
      (entry === null ||
        typeof entry === "boolean" ||
        (typeof entry === "number" && Number.isFinite(entry)) ||
        (typeof entry === "string" && entry.length <= 512)),
  );
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

/** Reads the web pages into memory once. Only files in this flat list can ever be served. */
function loadWebFiles(dir: string | undefined, version = ""): Map<string, { type: string; body: Buffer }> {
  const files = new Map<string, { type: string; body: Buffer }>();
  if (!dir) return files;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return files;
  }
  for (const name of names) {
    const type = CONTENT_TYPES[extname(name)];
    if (!type || !/^[\w.-]+$/.test(name)) continue;
    let body = readFileSync(join(dir, name));
    // The pages say which Axis they came with: the web client reports it as its own version.
    if (/\.(html|js)$/.test(name)) body = Buffer.from(body.toString().replaceAll("__AXIS_VERSION__", version || "0.0.0"));
    files.set(name, { type, body });
  }
  stampWebFiles(files);
  return files;
}

/** The stamp put on every address a page loads its own files by. Changes whenever any web file does. */
let webVersion = "";

/**
 * Makes every reference from one web file to another carry a stamp of the
 * current build (`/web/client.js?v=3f9a…`). A proxy or a phone may keep
 * scripts and styles for hours whatever the server says; with the stamp, a
 * new build is a new address, so the page that is always fetched fresh brings
 * fresh scripts with it.
 */
function stampWebFiles(files: Map<string, { type: string; body: Buffer }>): void {
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) hash.update(name).update(files.get(name)!.body);
  webVersion = hash.digest("hex").slice(0, 12);
  for (const [name, file] of files) {
    if (!/\.(html|js|css|webmanifest)$/.test(name)) continue;
    const stamped = file.body
      .toString()
      .replace(/(\/web\/[\w.-]+\.(?:js|css|png)|\/sw\.js|\/manifest\.webmanifest)(?=["'`)\s])/g, `$1?v=${webVersion}`);
    files.set(name, { type: file.type, body: Buffer.from(stamped) });
  }
}

export interface HttpDeps {
  /** Devices with their vitals and attention, for the client list and the map. One without held builds is made when absent. */
  devices?: Devices;
  /** The desktop app build computers update to. */
  desktopApp?: DesktopApp;
  /** Staged firmware rollouts ("Update all"). */
  rollouts?: Rollouts;
  /** The Quest panel client build headsets update to. */
  questApp?: QuestApp;
  /** The computers, for which ones an agent is using. */
  desktops?: Desktops;
  config: Config;
  store: Store;
  hub: Hub;
  /** Turns, connections and changes, for the activity and overview pages. */
  activity?: Activity;
  /** Turns and wake words as they happen, for the Live view. */
  live?: Live;
  /** The link to Home Assistant as it is now, when one is set up. It is rebuilt when its settings change. */
  homeAssistant?: () => HomeAssistant | undefined;
  /** Pictures from agent replies, served at their unguessable addresses. */
  mediaStore?: MediaStore;
  /** Pictures put on screens (the show tool, the device's Tools tab), and where they may be read from. */
  shows?: Shows;
  pictureSource?: SourceDeps;
  /** Tasks and timers as live activities on phones, through Home Assistant. */
  liveActivities?: LiveActivities;
  /** Which tools agents have and which agents hold a token, and the function that carries a tool call out. */
  tools?: ToolAccess;
  /** OAuth for the MCP door (only used while the `oauthEnabled` setting is on). Made from the store when not given. */
  oauth?: OAuth;
  invoke?: InvokeHandler;
  /** Webhook sources: the door at /v1/hook/<source>. */
  hooks?: HookSources;
  /** Long work agents are doing, shown on the screens and on the admin page. */
  progress?: Progress;
  talk?: RealtimeTalk;
  selfCheck?: SelfCheck;
  attachment?: Attachment;
  /** Telling voices apart: the voices taught, the settings, and turns heard lately. */
  voices?: Voiceprints;
  /** Copies of the data folder, when a backup folder is set up. */
  backup?: Backup;
  /** Carries saved hub settings to the parts of Axis that use them. */
  applyHubSettings?: (changed: { mqtt: boolean }) => void;
  /** When this process started, for uptime. */
  startedAt?: number;
  version?: string;
  /** The commit this build was made from, when the build was told. */
  commit?: string;
  gateway: GatewayClient;
  services: Services;
  /** Wake word models, and the thing that keeps devices on the one their settings choose. */
  wakeWords?: WakeWordStore;
  wakeWordSync?: WakeWordSync;
  /** Timers agents set, shown and cancelled on the admin page. */
  timers?: Timers;
  /** Wall-clock reminders, shown on the admin Now list. */
  reminders?: Reminders;
  /** Notifications to browser clients whose page is closed. */
  push?: PushService;
  delivery?: Delivery;
  /** Rebuilds the upstream clients after the saved settings changed. */
  reloadServices: () => void;
  now?: () => number;
}

/** Builds the request handler for pairing, health and the admin API. */
export function createHttpHandler(deps: HttpDeps) {
  const { config, store, hub, gateway, services, activity } = deps;
  const startedAt = deps.startedAt ?? Date.now();
  const web = loadWebFiles(config.webDir, deps.version);
  const now = deps.now ?? Date.now;
  const pairAttempts = new Map<string, number[]>();
  const firmware = new FirmwareStore(config.dataDir);
  const devices = deps.devices ?? new Devices(store, hub, (type) => firmware.info(type)?.version, now);
  const wakeIds = () => (deps.wakeWords?.list() ?? []).map((word) => word.id);

  function allowPairAttempt(address: string): boolean {
    const cutoff = now() - 60_000;
    const recent = (pairAttempts.get(address) ?? []).filter((at) => at > cutoff);
    if (recent.length >= PAIR_ATTEMPTS_PER_MINUTE) {
      pairAttempts.set(address, recent);
      return false;
    }
    recent.push(now());
    pairAttempts.set(address, recent);
    return true;
  }

  /**
   * Who is asking. Behind a reverse proxy every connection comes from the
   * proxy, so its `X-Forwarded-For` is used, but only when the connection
   * really is from a proxy named in AXIS_TRUSTED_PROXIES. Anyone else could
   * write whatever they like in that header.
   */
  function addressOf(req: IncomingMessage): string {
    const peer = (req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/, "");
    if (!config.trustedProxies.includes(peer)) return peer;
    const forwarded = String(req.headers["x-forwarded-for"] ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    // The last entry is the one the trusted proxy added itself.
    return forwarded.at(-1) ?? peer;
  }

  /** The public name the request came in under, if any. */
  function publicNameOf(req: IncomingMessage): string | undefined {
    if (!config.publicHosts.length) return undefined;
    const names = [req.headers.host, req.headers["x-forwarded-host"]]
      .flatMap((value) => String(value ?? "").split(","))
      .map((value) => value.trim().toLowerCase().replace(/:\d+$/, ""))
      .filter(Boolean);
    return names.find((name) => config.publicHosts.includes(name));
  }

  /** True when the request came in under a public name, where only the client side is served. */
  function isPublic(req: IncomingMessage): boolean {
    return publicNameOf(req) !== undefined;
  }

  /** The address Axis is reached at for this request: https://<public name> under a public name, else the Host it was asked by. */
  function baseUrlOf(req: IncomingMessage): string {
    const name = publicNameOf(req);
    if (name) return `https://${name}`;
    const peer = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    const forwardedProto = config.trustedProxies.includes(peer) ? String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim() : "";
    const proto = forwardedProto === "https" ? "https" : "http";
    return `${proto}://${String(req.headers.host ?? "localhost")}`;
  }

  const oauth = deps.oauth ?? new OAuth(store, now);
  /** Dynamic registrations per address in the last hour. */
  const registrations = new Map<string, number[]>();
  const REGISTRATIONS_PER_HOUR = 10;
  /** Authorization requests waiting on the consent page, by their CSRF token: the checked parameters live here, not in the form. */
  const pendingConsents = new Map<string, { clientId: string; redirectUri: string; codeChallenge: string; resource: string; state?: string; expires: number }>();
  const CONSENT_TTL_MS = 10 * 60_000;

  const mcp = deps.tools && deps.invoke ? createMcpHandler({ tools: deps.tools, invoke: deps.invoke, version: deps.version ?? "" }) : undefined;
  /** Wrong agent tokens per address, shut out the same way wrong admin tokens are. */
  const mcpLock = new Lockout("agent tokens", now, activity, (status, message) => new HttpError(status, message));
  /** Wrong webhook credentials, counted apart: a source with a wrong secret must not shut the agent harness out. */
  const hookLock = new Lockout("webhook credentials", now, activity, (status, message) => new HttpError(status, message));

  const adminFailures = new Map<string, { count: number; until: number }>();
  let pairFailures: number[] = [];

  /** The inbox calls shared by the admin page (everything) and a browser client (what it may see, `viewer`). */
  async function inboxCall(req: IncomingMessage, url: URL, method: string, action: string | undefined, viewer?: string): Promise<unknown> {
    const bad = (error: unknown): never => {
      throw new HttpError(400, (error as Error).message);
    };
    const at = now();
    if (method === "GET" && action === undefined) {
      let q;
      try {
        q = inboxQuery((k) => url.searchParams.get(k));
      } catch (error) {
        return bad(error);
      }
      const scope = { ...(viewer !== undefined ? { viewer } : {}) };
      const { limit, ...rest } = q;
      return {
        items: store.listNotifications({ ...rest, ...scope, limit }).map((n) =>
          // The admin (no viewer) also sees which devices it went to; a phone sees only its own list.
          inboxItem(n, at, undefined, viewer === undefined ? store.deliveriesOf(n.id).map((d) => ({ name: store.getClient(d.clientId)?.name ?? d.clientId, route: d.route, state: d.state })) : undefined),
        ),
        unread: store.unreadCount(scope),
        sources: store.inboxSources(viewer),
      };
    }
    if (method === "POST" && (action === "read" || action === "dismiss")) {
      const body = (await readJson(req)) as { ids?: unknown; all?: unknown; source?: unknown; name?: unknown };
      let ids;
      try {
        ids = inboxIds(body);
      } catch (error) {
        return bad(error);
      }
      const filter = {
        ...(viewer !== undefined ? { viewer } : {}),
        ...(typeof body.source === "string" && ["agent", "reminder", "ask", "system", "webhook"].includes(body.source) ? { source: body.source as "agent" } : {}),
        ...(typeof body.name === "string" && body.name ? { sourceName: body.name } : {}),
      };
      const changed = action === "read" ? store.markRead(ids, at, filter) : store.dismissNotifications(ids, at, filter);
      return { [action === "read" ? "read" : "dismissed"]: changed, unread: store.unreadCount(viewer !== undefined ? { viewer } : {}) };
    }
    throw new HttpError(404, "not found");
  }

  /** Checks the admin token: the Bearer header, or `formToken` when the token came in a form (the OAuth consent page). */
  function requireAdmin(req: IncomingMessage, formToken?: string): void {
    if (!config.adminToken)
      throw new HttpError(503, config.adminTokenTooShort ? "admin API is disabled: AXIS_ADMIN_TOKEN is too short (24 characters or more)" : "admin API is disabled: AXIS_ADMIN_TOKEN is not set");
    const address = addressOf(req);
    const record = adminFailures.get(address);
    if (record && record.count >= ADMIN_FAILURES) {
      if (now() < record.until) throw new HttpError(429, "too many wrong admin tokens from this address, wait five minutes");
      adminFailures.delete(address);
    }
    const header = req.headers.authorization ?? "";
    const given = Buffer.from(formToken ?? (header.startsWith("Bearer ") ? header.slice(7) : ""));
    const expected = Buffer.from(config.adminToken);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      // A request with no token at all is the sign-in page asking, not a guess.
      if (given.length) {
        const failed = adminFailures.get(address) ?? { count: 0, until: 0 };
        failed.count += 1;
        failed.until = now() + ADMIN_LOCK_MS;
        adminFailures.set(address, failed);
        if (failed.count === ADMIN_FAILURES) activity?.note("admin", "", `Ten wrong admin tokens from ${address}; that address is shut out for five minutes`, "warn");
        if (adminFailures.size > 5000) adminFailures.clear();
      }
      throw new HttpError(401, "missing or wrong admin token");
    }
    adminFailures.delete(address);
  }

  /** A wrong pairing code. Enough of them, from anywhere, and every unused code is thrown away. */
  function pairingFailed(address: string): void {
    const cutoff = now() - config.pairingCodeTtlMs;
    pairFailures = pairFailures.filter((at) => at > cutoff);
    pairFailures.push(now());
    if (pairFailures.length < PAIR_FAILURES_BEFORE_RESET) return;
    pairFailures = [];
    const dropped = store.clearPairingCodes();
    if (dropped) {
      activity?.note("admin", "", `${PAIR_FAILURES_BEFORE_RESET} wrong pairing codes (last from ${address}); ${dropped} unused ${dropped === 1 ? "code was" : "codes were"} thrown away. Make a new one.`, "warn");
    }
  }

  function describeClient(id: string) {
    const client = store.getClient(id);
    if (!client) throw new HttpError(404, "no such client");
    const session = hub.session(id);
    const info = devices.info(client);
    return {
      ...hub.withProfileCaps(client),
      online: Boolean(session),
      // The kind and the offline alert time the attention list goes by (null: never), and what "auto" would be.
      kind: info.kind,
      offlineAfterMs: info.offlineAfterMs,
      offlineAfterAutoMs: offlineAfterMs(info.kind, "auto"),
      // The newer build Axis holds for it, when it is behind; absent when it is on that build or ahead (server/src/versions.ts).
      ...(info.updateAvailable ? { updateAvailable: info.updateAvailable } : {}),
      // The profile it is on and why (server/src/profiles.ts).
      profile: info.profile,
      profileReason: info.profileReason,
      settings: store.resolveSettings(client),
      // What it is sent now: its settings with the profile and quiet hours applied.
      effective: hub.effectiveSettings(client),
      // The three layers separately, so the editor can show which one a value comes from.
      layers: {
        global: store.getLayer("global", ""),
        type: store.getLayer("type", client.type),
        device: store.getLayer("device", client.id),
      },
      readings: session?.readings ?? {},
      address: session?.address ?? null,
      // Whether it can be reached with its page closed, and what is being kept for it while it is away.
      notifications: deps.push?.has(id) ?? false,
      waiting: deps.delivery?.waitingFor(id) ?? 0,
      // Sent to its closed page as notifications and not yet opened there.
      notified: deps.delivery?.notifiedFor(id) ?? 0,
    };
  }

  function systemMap() {
    const usesGateway = services.agent === gateway;
    const status = gateway.status();
    return buildMap({
      devices: devices.all(),
      upstream: hub.upstreamStatus(),
      speech: { stt: speechLevel(services.stt), tts: speechLevel(services.tts) },
      usesGateway,
      node: { state: status.node.state, error: status.node.error },
      ...(deps.voices ? { voiceprint: deps.voices.active() } : {}),
      homeAssistant: deps.homeAssistant?.()?.status() ?? null,
      recentTurns: activity?.summary(24).recentTurns ?? [],
      axis: { version: deps.version ?? "", startedAt },
      at: now(),
    });
  }

  /**
   * Switches capabilities off for one client, or on again: only what it reports can be taken away, nothing given.
   * The device is told through its own settings (`capabilitiesOff`); Axis itself goes by the record from now on.
   */
  function setCapabilitiesOff(id: string, value: unknown): void {
    if (!Array.isArray(value) || value.some((c) => typeof c !== "string")) {
      throw new HttpError(400, "capabilitiesOff must be a list of capability names, such as [\"mic\"]; an empty list switches everything back on");
    }
    const unknown = value.filter((c) => !(CAPABILITIES as readonly string[]).includes(c));
    if (unknown.length) throw new HttpError(400, `not a capability: ${unknown.join(", ")} (known: ${CAPABILITIES.join(", ")})`);
    const before = store.getClient(id);
    if (!before) throw new HttpError(404, "no such client");
    const off = CAPABILITIES.filter((c) => value.includes(c)) as Capability[];
    if (off.join() === before.off.join()) return;
    const client = store.setCapabilitiesOff(id, off)!;
    store.patchLayer("device", id, { capabilitiesOff: off.length ? off.join(",") : null });
    hub.capabilitiesChanged(client);
    activity?.note("admin", id, off.length ? `${client.name}: switched off ${off.join(", ")}` : `${client.name}: everything it reports switched on again`);
  }

  /** The schema for each client type that exists, built-ins included. */
  /**
   * What each client type in use offers, with the name a person gave it. The
   * type itself is the firmware's own identifier: settings, firmware builds
   * and the firmware all go by it, so only this display name can be changed.
   */
  function typeSchemas(): Record<string, ClientSchema & { label?: string }> {
    const out: Record<string, ClientSchema & { label?: string }> = {};
    for (const client of store.listClients()) {
      if (out[client.type]) continue;
      const label = store.getMeta(`type_label:${client.type}`);
      out[client.type] = { ...withBuiltIns(store.getSchema(client.type), wakeIds(), hub.profiles.names()), ...(label ? { label } : {}) };
    }
    return out;
  }

  function requireOnline(id: string) {
    const client = store.getClient(id);
    if (!client) throw new HttpError(404, "no such client");
    const session = hub.session(id);
    if (!session) throw new HttpError(409, `${client.name} is offline`);
    return { client, session };
  }

  /** Refuses a value the client's own schema does not allow. Unknown keys are allowed. */
  function checkAgainstSchema(type: string, values: Record<string, unknown>) {
    const schema = withBuiltIns(store.getSchema(type), wakeIds(), hub.profiles.names());
    for (const [key, value] of Object.entries(values)) {
      const def = schema.settings.find((s) => s.key === key);
      const problem = def ? settingProblem(def, value as Scalar) : undefined;
      if (problem) throw new HttpError(400, problem);
    }
  }

  async function patchSettings(req: IncomingMessage, scope: SettingsScope, scopeId: string) {
    const body = (await readJson(req)) as { values?: unknown };
    if (!isScalarMap(body.values)) {
      throw new HttpError(400, "body must be { values: { key: string | number | boolean | null } }");
    }
    // Kept in step with the client's record, so it is only set through the client itself.
    if ("capabilitiesOff" in body.values) {
      throw new HttpError(400, "capabilitiesOff is set per device with PATCH /admin/clients/:id { capabilitiesOff: [...] }");
    }
    if (scope === "device") {
      const client = store.getClient(scopeId);
      if (!client) throw new HttpError(404, "no such client");
      checkAgainstSchema(client.type, body.values);
    }
    if (scope === "type") checkAgainstSchema(scopeId, body.values);
    const before = store.getLayer(scope, scopeId);
    const version = store.patchLayer(scope, scopeId, body.values);
    recordSettingsChange(scope, scopeId, before, body.values);
    hub.pushSettings();
    return { version, values: store.getLayer(scope, scopeId) };
  }

  /** Notes a settings change in the event list, old value to new, so it can be traced later. */
  function recordSettingsChange(scope: SettingsScope, scopeId: string, before: ScalarMap, values: ScalarMap) {
    if (!activity) return;
    const show = (v: Scalar | undefined) => (v === undefined || v === null ? "unset" : JSON.stringify(v));
    const changes = Object.entries(values)
      .filter(([key, value]) => (before[key] ?? null) !== value)
      .map(([key, value]) => (value === null ? `${key} back to shared (was ${show(before[key])})` : `${key} ${show(before[key])} → ${show(value)}`));
    if (!changes.length) return;
    const where =
      scope === "global" ? "All devices"
      : scope === "type" ? `All ${scopeId} devices`
      : store.getClient(scopeId)?.name ?? scopeId;
    activity.note("settings", scope === "global" ? "" : scopeId, `${where}: ${changes.join("; ")}`);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://axis");
    const method = req.method ?? "GET";
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

    if (method === "GET" && url.pathname === "/healthz") {
      return sendJson(res, 200, { ok: true });
    }

    // The Home Assistant blueprint for live activities, for Home Assistant to import by address. It holds nothing private,
    // but like the admin page it is there on the local network only.
    if (method === "GET" && url.pathname === "/ha/vortex_axis_live_activities.yaml" && !isPublic(req)) {
      res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/yaml; charset=utf-8", "cache-control": "no-cache" });
      res.end(BLUEPRINT);
      return;
    }

    // A picture from an agent's reply. The address is the key (long, random, gone after a day), so it is
    // served under a public name too: a phone away from home fetches it there.
    if (method === "GET" && parts.length === 3 && parts[0] === "v1" && parts[1] === "media") {
      const item = deps.mediaStore?.get(parts[2]!);
      if (!item) throw new HttpError(404, "not found");
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": item.mime,
        "content-length": item.bytes.length,
        "cache-control": "private, max-age=86400, immutable",
      });
      res.end(item.bytes);
      return;
    }

    // The stamp of the web files being served, so an open page can tell it has been replaced.
    if (method === "GET" && url.pathname === "/v1/web-version") return sendJson(res, 200, { version: webVersion });

    // The flasher: a page that puts the firmware on a new board over USB from the browser (Chrome or Edge, and
    // only over https or from localhost: the browser's rule for USB). It installs what is on this hub's own
    // shelf. Nothing here is secret (the firmware is public), so it is served to anyone who can reach Axis.
    if (method === "GET" && (url.pathname === "/flash" || parts[0] === "flash") && config.flasherDir) {
      // Without the slash the page's own files would be looked for one level up.
      if (url.pathname === "/flash") {
        res.writeHead(302, { ...SECURITY_HEADERS, location: "/flash/" });
        return void res.end();
      }
      const types = firmware.shelves().map((shelf) => shelf.type);
      const wanted = url.searchParams.get("type");
      const ready = (wanted ? [wanted] : types).map((t) => firmware.factory(t)).find((f) => f !== undefined);
      // Every type it can install, so the page can offer a choice of board when there is more than one.
      if (parts.length === 2 && parts[1] === "types.json") {
        return sendJson(
          res,
          200,
          types
            .map((t) => firmware.factory(t))
            .filter((f) => f !== undefined)
            .map((f) => ({ type: f.type, name: store.getMeta(`type_label:${f.type}`) || f.type, version: f.version, manifest: `manifest.json?type=${encodeURIComponent(f.type)}` })),
        );
      }
      if (parts.length === 2 && parts[1] === "manifest.json") {
        if (!ready) throw new HttpError(404, "there is no firmware with a factory image on this hub");
        return sendJson(res, 200, {
          name: store.getMeta(`type_label:${ready.type}`) || ready.type,
          version: ready.version,
          // The person is asked whether to wipe the board first: yes for one that ran something else.
          new_install_prompt_erase: true,
          new_install_improv_wait_time: 0,
          builds: [{ chipFamily: "ESP32-S3", parts: [{ path: `firmware/${encodeURIComponent(ready.type)}.bin`, offset: 0 }] }],
        });
      }
      if (parts.length === 3 && parts[1] === "firmware" && parts[2]!.endsWith(".bin")) {
        const found = firmware.factory(decodeURIComponent(parts[2]!.slice(0, -4)));
        if (!found) throw new HttpError(404, "there is no such firmware");
        res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "application/octet-stream", "content-length": found.size, "cache-control": "no-cache" });
        createReadStream(firmware.factoryPath(found.type, found.version)).pipe(res);
        return;
      }
      // The page and its installer: plain files, by name only.
      const name = parts.length === 1 ? "index.html" : parts.length === 2 ? parts[1]! : parts.length === 3 && parts[1] === "esp-web-tools" ? `esp-web-tools/${parts[2]}` : "";
      const type = CONTENT_TYPES[extname(name)];
      if (!type || !/^(?:esp-web-tools\/)?[\w-][\w.-]*$/.test(name)) throw new HttpError(404, "not found");
      let body: Buffer;
      try {
        body = readFileSync(join(config.flasherDir, name));
      } catch {
        throw new HttpError(404, name.startsWith("esp-web-tools/") ? "the installer is not in this build of Axis" : "not found");
      }
      res.writeHead(200, { ...SECURITY_HEADERS, "content-security-policy": PAGE_POLICY, "content-type": type, "content-length": body.length, "cache-control": "no-cache" });
      return void res.end(body);
    }

    // The pages themselves hold no secrets. Everything they do goes through
    // the same endpoints, with the same checks, as any other caller.
    if (method === "GET") {
      // The new page's address while it was built: a bookmark of it lands on /admin, its #route kept by the browser.
      if (url.pathname === "/admin-next" && !isPublic(req)) {
        res.writeHead(302, { ...SECURITY_HEADERS, location: `/admin${url.search}`, "cache-control": "no-cache" });
        return void res.end();
      }
      const file =
        url.pathname === "/" ? web.get("index.html")
        : url.pathname === "/admin" ? (isPublic(req) ? undefined : web.get("admin-next.html"))
        : parts.length === 2 && parts[0] === "web" ? web.get(parts[1]!)
        // The service worker has to live at the top to be allowed to act for the whole web client.
        : url.pathname === "/sw.js" ? web.get("sw.js")
        : url.pathname === "/manifest.webmanifest" ? web.get("manifest.webmanifest")
        : undefined;
      if (file) {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "content-security-policy": PAGE_POLICY,
          "content-type": file.type,
          "content-length": file.body.length,
          // A stamped address never changes what it means, so it may be kept for good; anything else is checked every time.
          "cache-control": url.searchParams.get("v") === webVersion ? "public, max-age=31536000, immutable" : "no-cache",
        });
        res.end(file.body);
        return;
      }
    }

    // A device fetching the firmware Axis told it to install. It proves who it is with its own token.
    if (method === "GET" && parts.length === 3 && parts[0] === "v1" && parts[1] === "firmware") {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const client = store.authenticate(String(req.headers["x-axis-client"] ?? ""), token);
      if (!client) throw new HttpError(401, "unknown client or wrong token");
      const info = client.type === parts[2] ? firmware.info(client.type) : undefined;
      if (!info) throw new HttpError(404, "there is no firmware for this client type");
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": info.size, "x-md5": info.md5 });
      createReadStream(firmware.path(info.type, info.version)).pipe(res);
      return;
    }

    // A computer fetching the desktop app Axis told it to update to, with its own token.
    if (method === "GET" && url.pathname === "/v1/desktop/app" && deps.desktopApp) {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const client = store.authenticate(String(req.headers["x-axis-client"] ?? ""), token);
      if (!client) throw new HttpError(401, "unknown client or wrong token");
      if (client.type === MACOS_DESKTOP_TYPE) throw new HttpError(404, "this hub keeps only the Windows desktop app; a Mac is updated by hand for now");
      if (client.type !== DESKTOP_TYPE) throw new HttpError(404, "the desktop app is for computers");
      const build = deps.desktopApp.build();
      if (!build) throw new HttpError(404, "the desktop app has not been built on this hub");
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": build.size, "x-sha256": build.sha256, "x-version": build.version });
      createReadStream(build.file).pipe(res);
      return;
    }

    // A headset fetching the Quest app Axis told it to update to, with its own token.
    if (method === "GET" && url.pathname === "/v1/quest/app" && deps.questApp) {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const client = store.authenticate(String(req.headers["x-axis-client"] ?? ""), token);
      if (!client) throw new HttpError(401, "unknown client or wrong token");
      if (client.type !== QUEST_TYPE) throw new HttpError(404, "the Quest app is for Quest headsets");
      const build = deps.questApp.build();
      if (!build) throw new HttpError(404, "the Quest app has not been built on this hub");
      res.writeHead(200, {
        "content-type": "application/vnd.android.package-archive",
        "content-length": build.size,
        "cache-control": "no-store",
        "x-sha256": build.sha256,
        "x-version": build.version,
      });
      createReadStream(build.file).pipe(res);
      return;
    }

    // A client with a cancel button on its countdown, cancelling the timer it is showing.
    if (method === "POST" && url.pathname === "/v1/timers/cancel" && deps.timers) {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const client = store.authenticate(String(req.headers["x-axis-client"] ?? ""), token);
      if (!client) throw new HttpError(401, "unknown client or wrong token");
      const body = (await readJson(req)) as { id?: unknown };
      if (typeof body.id !== "number") throw new HttpError(400, "say which timer: id");
      const gone = deps.timers.cancel({ id: body.id });
      if (gone.length) activity?.note("timer", client.id, `Timer "${gone[0]!.label || "Timer"}" cancelled from ${client.name}`);
      return sendJson(res, 200, { cancelled: gone.length });
    }

    // The webhook door: a service posting a notification. Answered before the body is read when it cannot be taken.
    if (parts[0] === "v1" && parts[1] === "hook" && parts.length === 3 && deps.hooks) {
      if (method !== "POST") {
        res.setHeader("allow", "POST");
        throw new HttpError(405, "post a notification here");
      }
      const address = addressOf(req);
      hookLock.check(address);
      const source = deps.hooks.record(parts[2]!);
      if (!source || !source.enabled || (isPublic(req) && !source.public)) {
        if (hasCredential(req.headers)) hookLock.fail(address);
        if (source && !source.enabled && hasCredential(req.headers)) deps.hooks.touch(source.id, "disabled");
        throw new HttpError(404, "not found");
      }
      // Only a caller that presented a credential may write to the source's row or count toward the lockout.
      const credentialed = hasCredential(req.headers);
      if (Number(req.headers["content-length"] ?? 0) > source.maxBody) {
        if (credentialed) {
          hookLock.fail(address);
          deps.hooks.touch(source.id, "too-large");
        }
        throw new HttpError(413, "request body too large");
      }
      let raw: Buffer;
      try {
        raw = await readBytes(req, source.maxBody);
      } catch (error) {
        if (error instanceof HttpError && error.status === 413 && credentialed) {
          hookLock.fail(address);
          deps.hooks.touch(source.id, "too-large");
        }
        throw error;
      }
      if (!verifyHook(source, req.headers, raw)) {
        hookLock.fail(address);
        deps.hooks.touch(source.id, "bad-auth");
        if (source.auth === "bearer") res.setHeader("www-authenticate", "Bearer");
        throw new HttpError(401, source.auth === "bearer" ? "missing or wrong token" : "missing or wrong signature");
      }
      hookLock.clear(address);
      const answer = deps.hooks.handle(source, raw, req.headers);
      sendJson(res, answer.status, answer.body);
      // Delivered after the answer has gone back, so a slow speaker never holds the sender; deliver() notes its own failures.
      if (answer.deliver) answer.deliver().catch((error) => activity?.note("webhook", source.id, `Webhook notice delivery failed after sending: ${(error as Error).message}`, "bad"));
      return;
    }

    // OAuth for the MCP door (RFC 8414, 9728, 7591, 7009 and OAuth 2.1 with PKCE). None of it exists while the
    // `oauthEnabled` setting is off, and under a public name only when the MCP door itself answers there.
    const oauthPath =
      url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === "/.well-known/oauth-protected-resource/mcp" ||
      url.pathname.startsWith("/oauth/");
    if (oauthPath) {
      if (!config.oauthEnabled || !mcp || (isPublic(req) && !config.mcpPublic)) throw new HttpError(404, "not found");
      const base = baseUrlOf(req);
      const resources = new Set([`${base}/mcp`, base, `${base}/`]);

      if (url.pathname.startsWith("/.well-known/")) {
        if (method !== "GET") throw new HttpError(405, "GET only");
        if (url.pathname === "/.well-known/oauth-authorization-server") {
          return sendJson(res, 200, {
            issuer: base,
            authorization_endpoint: `${base}/oauth/authorize`,
            token_endpoint: `${base}/oauth/token`,
            registration_endpoint: `${base}/oauth/register`,
            revocation_endpoint: `${base}/oauth/revoke`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
            revocation_endpoint_auth_methods_supported: ["none", "client_secret_post"],
          });
        }
        return sendJson(res, 200, {
          resource: `${base}/mcp`,
          authorization_servers: [base],
          bearer_methods_supported: ["header"],
          resource_name: "VorteX Axis",
        });
      }

      if (url.pathname === "/oauth/consent.js") {
        if (method !== "GET") throw new HttpError(405, "GET only");
        res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/javascript; charset=utf-8", "content-length": Buffer.byteLength(CONSENT_SCRIPT), "cache-control": "no-store" });
        res.end(CONSENT_SCRIPT);
        return;
      }

      if (url.pathname === "/oauth/authorize") {
        // Approving is admin work. Under a public name it is allowed only while the MCP door and OAuth both answer
        // there; the admin token, CSRF, Origin and lockout checks are the same as on the local network.
        const approvalClosed = () => isPublic(req) && !(config.mcpPublic && config.oauthEnabled);
        const localOnly = () =>
          sendOAuthPage(res, 403, "Approve on the local network", `<h1>Approve on the local network</h1><p>An app can only be allowed in from the local network, where the VorteX Axis admin page is. Open this link there.</p>`);
        if (method === "GET") {
          const q = url.searchParams;
          const clientId = q.get("client_id") ?? "";
          const client = clientId && q.getAll("client_id").length === 1 ? oauth.getClient(clientId) : undefined;
          if (!client) return sendOAuthPage(res, 400, "Unknown app", `<h1>Unknown app</h1><p class="err">This app is not known to VorteX Axis (client_id missing or wrong). Nothing was shared.</p>`);
          const redirectUri = q.get("redirect_uri") ?? "";
          // Never send the browser anywhere the app did not register exactly.
          if (q.getAll("redirect_uri").length !== 1 || !client.redirectUris.includes(redirectUri)) {
            return sendOAuthPage(res, 400, "Wrong return address", `<h1>Wrong return address</h1><p class="err">The return address in this request is not one that ${escapeHtml(client.name)} registered. Nothing was shared.</p>`);
          }
          const state = q.get("state") ?? undefined;
          const fail = (error: string, description: string) => redirectBack(res, redirectUri, { error, error_description: description, state });
          for (const key of new Set(q.keys())) if (q.getAll(key).length > 1) return fail("invalid_request", `${key} was given more than once`);
          if (q.get("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
          const codeChallenge = q.get("code_challenge") ?? "";
          if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) return fail("invalid_request", "code_challenge (PKCE, S256) is needed");
          if (q.get("code_challenge_method") !== "S256") return fail("invalid_request", "code_challenge_method must be S256");
          const askedResource = q.get("resource") ?? undefined;
          if (askedResource !== undefined && !resources.has(askedResource)) return fail("invalid_target", `resource must be ${base}/mcp`);
          if (approvalClosed()) return localOnly();
          // The grant is bound to this address, so a token made here is not taken under another name.
          const resource = askedResource ?? `${base}/mcp`;
          const at = now();
          for (const [key, value] of pendingConsents) if (value.expires <= at) pendingConsents.delete(key);
          if (pendingConsents.size >= 200) pendingConsents.delete(pendingConsents.keys().next().value!);
          const csrf = randomBytes(24).toString("base64url");
          pendingConsents.set(csrf, { clientId: client.id, redirectUri, codeChallenge, resource, ...(state !== undefined ? { state } : {}), expires: at + CONSENT_TTL_MS });
          return sendConsentPage(client.name, redirectUri, csrf, 200, "");
        }
        if (method === "POST") {
          if (approvalClosed()) return localOnly();
          if (!/^application\/x-www-form-urlencoded\b/i.test(String(req.headers["content-type"] ?? ""))) throw new HttpError(400, "send the form as application/x-www-form-urlencoded");
          const form = new URLSearchParams((await readBytes(req, 8_192)).toString("utf8"));
          const csrf = form.get("csrf") ?? "";
          const wantsJson = /application\/json/i.test(String(req.headers.accept ?? ""));
          const pending = pendingConsents.get(csrf);
          if (!pending || pending.expires <= now()) {
            pendingConsents.delete(csrf);
            return sendOAuthPage(res, 400, "Request expired", `<h1>This request has expired</h1><p class="err">Start again from the app. Nothing was shared.</p>`);
          }
          // A form posted from another site is refused even with a good CSRF token.
          const origin = req.headers.origin;
          if (origin !== undefined && origin !== "null" && origin !== base) {
            return sendOAuthPage(res, 403, "Refused", `<h1>Refused</h1><p class="err">This form was sent from another site.</p>`);
          }
          const client = oauth.getClient(pending.clientId);
          if (!client) {
            pendingConsents.delete(csrf);
            return sendOAuthPage(res, 400, "Unknown app", `<h1>Unknown app</h1><p class="err">This app was removed. Nothing was shared.</p>`);
          }
          const decision = form.get("decision");
          if (decision === "deny") {
            pendingConsents.delete(csrf);
            return redirectBack(res, pending.redirectUri, { error: "access_denied", error_description: "the admin did not allow this app", state: pending.state }, wantsJson);
          }
          if (decision !== "approve") throw new HttpError(400, "decision must be approve or deny");
          try {
            requireAdmin(req, form.get("admin_token") ?? "");
          } catch (error) {
            if (error instanceof HttpError && error.status === 401) return sendConsentPage(client.name, pending.redirectUri, csrf, 401, "That admin token was not accepted.");
            if (error instanceof HttpError) return sendOAuthPage(res, error.status, "Not allowed", `<h1>Not allowed</h1><p class="err">${escapeHtml(error.message)}</p>`);
            throw error;
          }
          pendingConsents.delete(csrf);
          const code = oauth.createCode({ clientId: pending.clientId, redirectUri: pending.redirectUri, codeChallenge: pending.codeChallenge, codeChallengeMethod: "S256", resource: pending.resource });
          activity?.note("admin", "", `OAuth app "${client.name}" was allowed to use the MCP door`, "info");
          return redirectBack(res, pending.redirectUri, { code, state: pending.state }, wantsJson);
        }
        res.setHeader("allow", "GET, POST");
        throw new HttpError(405, "GET or POST only");
      }

      /** The consent page for one waiting request: who is asking, where it goes back to, Approve or Deny. */
      function sendConsentPage(clientName: string, redirectUri: string, csrf: string, status: number, problem: string): void {
        const target = new URL(redirectUri);
        const inner = `<h1>Allow ${escapeHtml(clientName)}?</h1>
<div class="box"><p><strong>${escapeHtml(clientName)}</strong> asks to use VorteX Axis through the MCP door. If you allow it, it may use every tool that is switched on.</p>
<p class="muted">It goes back to: <strong>${escapeHtml(target.host)}</strong></p></div>
${problem ? `<p class="err">${escapeHtml(problem)}</p>` : ""}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<p id="signed-in" class="muted" hidden>Signed in with the admin token kept in this browser.</p>
<p id="token-row"><label for="admin_token">Admin token</label><br><input id="admin_token" name="admin_token" type="password" autocomplete="current-password"></p>
<p><button class="go" type="submit" name="decision" value="approve">Approve</button><button type="submit" name="decision" value="deny">Deny</button></p>
</form>
<script src="/oauth/consent.js"></script>`;
        sendOAuthPage(res, status, `Allow ${clientName}?`, inner, target.origin);
      }

      if (method !== "POST" || !["/oauth/register", "/oauth/token", "/oauth/revoke"].includes(url.pathname)) {
        if (["/oauth/register", "/oauth/token", "/oauth/revoke"].includes(url.pathname)) {
          res.setHeader("allow", "POST");
          throw new HttpError(405, "POST only");
        }
        throw new HttpError(404, "not found");
      }

      if (url.pathname === "/oauth/register") {
        const address = addressOf(req);
        const recent = (registrations.get(address) ?? []).filter((at) => now() - at < 3_600_000);
        if (recent.length >= REGISTRATIONS_PER_HOUR) {
          registrations.set(address, recent);
          return sendOAuthError(res, 429, "temporarily_unavailable", "too many registrations from this address; try again later");
        }
        let body: unknown;
        try {
          body = await readJson(req);
        } catch (error) {
          if (error instanceof HttpError && error.status === 413) throw error;
          return sendOAuthError(res, 400, "invalid_client_metadata", "the request body is not valid JSON");
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return sendOAuthError(res, 400, "invalid_client_metadata", "send the client metadata as a JSON object");
        const meta = body as Record<string, unknown>;
        // Self-registered clients are always public (PKCE protects the code). RFC 7591 lets the server answer with a different
        // token_endpoint_auth_method than the one asked for; some harnesses (Gemini) ask for client_secret_post or basic and
        // report "automatic registration failed" when refused, so they are told "none" and carry on.
        const grants = meta.grant_types ?? ["authorization_code", "refresh_token"];
        if (!Array.isArray(grants) || grants.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
          return sendOAuthError(res, 400, "invalid_client_metadata", "grant_types may hold only authorization_code and refresh_token");
        }
        const responseTypes = meta.response_types ?? ["code"];
        if (!Array.isArray(responseTypes) || responseTypes.some((t) => t !== "code")) return sendOAuthError(res, 400, "invalid_client_metadata", "response_types may hold only code");
        if (!Array.isArray(meta.redirect_uris)) return sendOAuthError(res, 400, "invalid_redirect_uri", "redirect_uris must be a list");
        const name = typeof meta.client_name === "string" && meta.client_name.trim() ? meta.client_name : "Unnamed client";
        try {
          const { clientId } = oauth.registerClient({ name, redirectUris: meta.redirect_uris as string[] });
          recent.push(now());
          registrations.set(address, recent);
          const client = oauth.getClient(clientId)!;
          activity?.note("admin", "", `OAuth client "${client.name}" registered itself`, "info");
          res.setHeader("cache-control", "no-store");
          return sendJson(res, 201, {
            client_id: clientId,
            client_id_issued_at: Math.floor(now() / 1000),
            client_name: client.name,
            redirect_uris: client.redirectUris,
            token_endpoint_auth_method: "none",
            grant_types: grants,
            response_types: responseTypes,
          });
        } catch (error) {
          if (error instanceof OAuthError) return sendOAuthError(res, oauthStatus(error), error.code, error.message);
          throw error;
        }
      }

      // The token and revocation endpoints take a form (application/x-www-form-urlencoded).
      if (!/^application\/x-www-form-urlencoded\b/i.test(String(req.headers["content-type"] ?? ""))) {
        return sendOAuthError(res, 400, "invalid_request", "send the parameters as application/x-www-form-urlencoded");
      }
      const form = new URLSearchParams((await readBytes(req, 16_384)).toString("utf8"));
      for (const key of new Set(form.keys())) {
        if (form.getAll(key).length > 1) return sendOAuthError(res, 400, "invalid_request", `${key} was given more than once`);
      }
      const param = (key: string) => form.get(key) ?? undefined;

      if (url.pathname === "/oauth/revoke") {
        const token = param("token");
        if (!token) return sendOAuthError(res, 400, "invalid_request", "token is missing");
        // A client with a secret must prove it (RFC 7009 2.1); a public client names itself.
        const revoker = param("client_id");
        if (revoker !== undefined) {
          try {
            const secret = param("client_secret");
            oauth.authenticateClient(revoker, ...(secret ? [secret] : []));
          } catch (error) {
            if (error instanceof OAuthError) return sendOAuthError(res, 401, "invalid_client", error.message);
            throw error;
          }
        }
        // Unknown or someone else's token: still 200, so nothing is learned from the answer (RFC 7009 2.2).
        oauth.revoke(token, revoker);
        res.writeHead(200, { ...SECURITY_HEADERS, "cache-control": "no-store", "content-length": 0 });
        res.end();
        return;
      }

      // POST /oauth/token. Wrong codes, refresh tokens and client secrets count toward the agent-token lockout.
      const tokenAddress = addressOf(req);
      try {
        mcpLock.check(tokenAddress);
      } catch (error) {
        if (error instanceof HttpError) return sendOAuthError(res, 429, "temporarily_unavailable", error.message);
        throw error;
      }
      const grantType = param("grant_type");
      const clientId = param("client_id");
      if (!clientId) return sendOAuthError(res, 400, "invalid_request", "client_id is missing");
      const resource = param("resource");
      if (resource !== undefined && !resources.has(resource)) return sendOAuthError(res, 400, "invalid_target", `resource must be ${base}/mcp`);
      const secret = param("client_secret");
      const clientSecret = secret ? { clientSecret: secret } : {};
      try {
        let tokens;
        if (grantType === "authorization_code") {
          const code = param("code");
          const redirectUri = param("redirect_uri");
          const codeVerifier = param("code_verifier");
          if (!code || !redirectUri || !codeVerifier) return sendOAuthError(res, 400, "invalid_request", "code, redirect_uri and code_verifier are needed");
          tokens = oauth.exchangeCode({ code, clientId, ...clientSecret, redirectUri, codeVerifier, resource: resource ?? null });
        } else if (grantType === "refresh_token") {
          const refreshToken = param("refresh_token");
          if (!refreshToken) return sendOAuthError(res, 400, "invalid_request", "refresh_token is missing");
          tokens = oauth.refresh({ refreshToken, clientId, ...clientSecret, resource: resource ?? null });
        } else {
          return sendOAuthError(res, 400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
        }
        mcpLock.clear(tokenAddress);
        const text = JSON.stringify({ access_token: tokens.accessToken, token_type: tokens.tokenType, expires_in: tokens.expiresIn, refresh_token: tokens.refreshToken });
        res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store", pragma: "no-cache" });
        res.end(text);
        return;
      } catch (error) {
        if (error instanceof OAuthError) {
          if (error.code === "invalid_grant" || error.code === "invalid_client") mcpLock.fail(tokenAddress);
          return sendOAuthError(res, oauthStatus(error), error.code, error.message);
        }
        throw error;
      }
    }

    // The MCP door: an agent harness calling Axis's tools. One POST, one JSON-RPC message (or a batch), one JSON answer.
    if (url.pathname === "/mcp" && mcp && deps.tools) {
      // Under a public name it does not exist unless that was asked for, like the admin side.
      if (isPublic(req) && !config.mcpPublic) throw new HttpError(404, "not found");
      const address = addressOf(req);
      mcpLock.check(address);
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      // An agent token an admin made, or (while OAuth is on) an access token from /oauth/token: either names the holder.
      const agent = deps.tools.authenticate(token);
      const verified = !agent && config.oauthEnabled ? oauth.verifyAccess(token) : null;
      // An OAuth token works only under the address it was granted for (its resource), not under another name.
      const mcpBase = baseUrlOf(req);
      const granted = verified && (verified.resource === null || [`${mcpBase}/mcp`, mcpBase, `${mcpBase}/`].includes(verified.resource)) ? verified : null;
      const holder = agent ? { name: agent.name } : granted ? { name: granted.clientName } : undefined;
      if (!holder) {
        if (token) mcpLock.fail(address);
        res.setHeader(
          "www-authenticate",
          config.oauthEnabled ? `Bearer resource_metadata="${baseUrlOf(req)}/.well-known/oauth-protected-resource"` : "Bearer",
        );
        throw new HttpError(401, "missing or wrong agent token: make one on the VorteX Axis admin page and send it as a Bearer token");
      }
      mcpLock.clear(address);
      // Axis sends nothing unasked, so there is no stream to open and no session to end.
      if (method !== "POST") {
        res.setHeader("allow", "POST");
        throw new HttpError(405, "this MCP server answers POST only");
      }
      let body: unknown;
      try {
        // Room for a picture in base64 (the show tool).
        body = await readJson(req, Math.ceil((SHOW_MAX_BYTES * 4) / 3) + 65_536);
      } catch (error) {
        if (error instanceof HttpError && error.status === 413) throw error;
        return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "the request body is not valid JSON" } });
      }
      const answer = await mcp(body, `MCP: ${holder.name}`);
      if (answer === undefined) {
        res.writeHead(202, SECURITY_HEADERS);
        res.end();
        return;
      }
      return sendJson(res, 200, answer);
    }

    // A client with a volume control of its own, turning itself up or down. It can change nothing else, and only for itself.
    if (method === "POST" && url.pathname === "/v1/volume") {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const client = store.authenticate(String(req.headers["x-axis-client"] ?? ""), token);
      if (!client) throw new HttpError(401, "unknown client or wrong token");
      const body = (await readJson(req)) as { volume?: unknown };
      if (typeof body.volume !== "number" || !Number.isInteger(body.volume) || body.volume < 0 || body.volume > 100) {
        throw new HttpError(400, "volume must be a whole number from 0 to 100");
      }
      const before = store.resolveSettings(client).volume;
      store.patchLayer("device", client.id, { volume: body.volume });
      hub.pushSettings((c) => c.id === client.id);
      if (before !== body.volume) activity?.note("settings", client.id, `${client.name}: volume set to ${body.volume} % on the device itself`);
      return sendJson(res, 200, { volume: body.volume });
    }

    // --- notifications for a browser client whose page is closed ---
    if (parts.length === 3 && parts[0] === "v1" && parts[1] === "push" && deps.push) {
      // The key a browser needs before it can subscribe. It is public.
      if (method === "GET" && parts[2] === "key") return sendJson(res, 200, { key: deps.push.publicKey() });

      // A browser client handing over, or withdrawing, the address its browser can be reached at.
      if (parts[2] === "subscription" && (method === "POST" || method === "DELETE")) {
        const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
        const client = store.authenticate(String(req.headers["x-axis-client"] ?? ""), token);
        if (!client) throw new HttpError(401, "unknown client or wrong token");
        if (method === "DELETE") {
          store.setPushSubscription(client.id, undefined);
          activity?.note("client", client.id, `${client.name} turned notifications off`);
          return sendJson(res, 200, { notifications: false });
        }
        const body = (await readJson(req)) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
        const endpoint = typeof body.endpoint === "string" ? body.endpoint : "";
        const p256dh = typeof body.keys?.p256dh === "string" ? body.keys.p256dh : "";
        const auth = typeof body.keys?.auth === "string" ? body.keys.auth : "";
        let target: URL | undefined;
        try {
          target = new URL(endpoint);
        } catch {
          target = undefined;
        }
        // Axis will post to this address, so it must be a push service on the open web, not something inside the network.
        if (!target || target.protocol !== "https:" || endpoint.length > 2000 || !/^[\w-]{80,100}$/.test(p256dh) || !/^[\w-]{16,32}$/.test(auth)) {
          throw new HttpError(400, "that is not a push subscription");
        }
        const fresh = !deps.push.has(client.id);
        store.setPushSubscription(client.id, { endpoint, p256dh, auth });
        if (fresh) activity?.note("client", client.id, `${client.name} turned notifications on`);
        return sendJson(res, 200, { notifications: true });
      }

      // A browser client asking which questions are waiting for it, on being opened.
      if (method === "GET" && parts[2] === "asks" && deps.delivery) {
        const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
        const client = store.authenticate(String(req.headers["x-axis-client"] ?? ""), token);
        if (!client) throw new HttpError(401, "unknown client or wrong token");
        const gone = deps.delivery.takeMissed(client.id);
        return sendJson(res, 200, {
          asks: deps.delivery.openAsks(client.id),
          // `messages` is the plain list an older page expects; `received` and `missed` say when as well.
          messages: gone.messages.map((m) => m.text),
          received: gone.messages,
          missed: gone.asks,
        });
      }

      // A choice picked from a notification. The one-time token in the notification is what proves the answer is real.
      if (method === "POST" && parts[2] === "answer" && deps.delivery) {
        const body = (await readJson(req)) as { id?: unknown; token?: unknown; choice?: unknown };
        const taken = deps.delivery.answer(String(body.id ?? ""), String(body.token ?? ""), String(body.choice ?? ""));
        if (!taken) throw new HttpError(410, "that question is no longer open");
        return sendJson(res, 200, { answered: true });
      }
    }

    // --- the inbox, for a browser client: what was addressed to everyone or to it ---
    if (parts[0] === "v1" && parts[1] === "inbox" && parts.length <= 3) {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const client = store.authenticate(String(req.headers["x-axis-client"] ?? ""), token);
      if (!client) throw new HttpError(401, "unknown client or wrong token");
      if (client.type !== "web") throw new HttpError(403, "the inbox is for browser clients");
      return sendJson(res, 200, await inboxCall(req, url, method, parts[2], client.id));
    }

    // A device fetching the wake word its settings chose, again with its own token.
    if (method === "GET" && parts.length === 3 && parts[0] === "v1" && parts[1] === "wakewords") {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      if (!store.authenticate(String(req.headers["x-axis-client"] ?? ""), token)) throw new HttpError(401, "unknown client or wrong token");
      const word = deps.wakeWords?.get(parts[2]!);
      if (!word) throw new HttpError(404, "there is no such wake word");
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": word.size, "x-md5": word.md5 });
      createReadStream(deps.wakeWords!.path(word.id)).pipe(res);
      return;
    }

    if (method === "POST" && url.pathname === PAIR_PATH) {
      if (!allowPairAttempt(addressOf(req))) {
        throw new HttpError(429, "too many pairing attempts, wait a minute");
      }
      const body = await readJson(req);
      if (!isPairRequest(body)) throw new HttpError(400, "invalid pairing request");
      const paired = store.pair(body);
      if (!paired) {
        pairingFailed(addressOf(req));
        throw new HttpError(403, "pairing code is wrong, expired or already used");
      }
      const reply: PairResponse = { clientId: paired.client.id, token: paired.token, name: paired.client.name };
      activity?.note("admin", paired.client.id, `${paired.client.name} paired (${paired.client.type})`);
      return sendJson(res, 200, reply);
    }

    if (parts[0] === "admin") {
      // Under a public name the admin side does not exist. It is reached on the local network only.
      if (isPublic(req)) throw new HttpError(404, "not found");
      requireAdmin(req);

      if (method === "POST" && parts.length === 2 && parts[1] === "pairing-codes") {
        return sendJson(res, 201, store.createPairingCode(config.pairingCodeTtlMs));
      }
      if (method === "GET" && parts.length === 2 && parts[1] === "clients") {
        return sendJson(res, 200, {
          clients: store.listClients().map((client) => describeClient(client.id)),
          types: typeSchemas(),
        });
      }
      if (method === "POST" && parts.length === 5 && parts[1] === "clients" && parts[3] === "commands") {
        const { client, session } = requireOnline(parts[2]!);
        const name = parts[4]!;
        const allowed = withBuiltIns(store.getSchema(client.type)).actions.some((a) => a.name === name);
        if (!allowed) throw new HttpError(400, `${client.name} does not offer "${name}"`);
        try {
          return sendJson(res, 200, await hub.command(session, name));
        } catch (error) {
          throw new HttpError(504, (error as Error).message);
        }
      }
      // One kind of edge glow shown on a board for a few seconds, from the admin page's glow preview.
      if (method === "POST" && parts.length === 4 && parts[1] === "clients" && parts[3] === "glow") {
        const { client, session } = requireOnline(parts[2]!);
        const body = (await readJson(req)) as { kind?: unknown; corner?: unknown };
        const kinds = ["waiting", "question", "done", "timer", "find", "listening", "thinking", "speaking", "hands"];
        if (typeof body.kind !== "string" || !kinds.includes(body.kind)) throw new HttpError(400, `kind must be one of ${kinds.join(", ")}`);
        const corner = Number(body.corner);
        if (!Number.isInteger(corner) || corner < 12 || corner > 120) throw new HttpError(400, "corner must be a whole number from 12 to 120");
        // A round board has no corner to turn (no glowCorner setting) but has an edge glow all the same: it says its screen is round.
        const roundScreen = Boolean(session.readings?.screenRound);
        if (!roundScreen && !withBuiltIns(store.getSchema(client.type)).settings.some((s) => s.key === "glowCorner")) {
          throw new HttpError(400, `${client.name} has no edge glow`);
        }
        const ms = body.kind === "timer" ? 10_000 : 5_000;
        try {
          return sendJson(res, 200, { ...(await hub.command(session, "glow.show", { kind: body.kind, corner, ms }, 5000)), ms });
        } catch (error) {
          throw new HttpError(504, (error as Error).message);
        }
      }
      // The battery's looks shown on a board for a while (a made-up percent, charging or not), from the admin page's battery preview.
      if (method === "POST" && parts.length === 4 && parts[1] === "clients" && parts[3] === "battery") {
        const { client, session } = requireOnline(parts[2]!);
        const body = (await readJson(req)) as { percent?: unknown; charging?: unknown; ms?: unknown; off?: unknown };
        if (body.percent !== undefined && (typeof body.percent !== "number" || !Number.isFinite(body.percent) || body.percent < 0 || body.percent > 100)) {
          throw new HttpError(400, "percent must be a number from 0 to 100");
        }
        if (body.charging !== undefined && typeof body.charging !== "boolean") throw new HttpError(400, "charging must be true or false");
        if (body.off !== undefined && typeof body.off !== "boolean") throw new HttpError(400, "off must be true or false");
        if (body.ms !== undefined && (typeof body.ms !== "number" || !Number.isFinite(body.ms))) throw new HttpError(400, "ms must be a number");
        // Only a board with the battery look says so, by its lowBatteryBelow setting.
        if (!withBuiltIns(store.getSchema(client.type)).settings.some((s) => s.key === "lowBatteryBelow")) {
          throw new HttpError(400, `${client.name} has no battery look`);
        }
        const percent = Math.round((body.percent as number | undefined) ?? 12);
        const ms = Math.min(60_000, Math.max(2_000, Math.round((body.ms as number | undefined) ?? 20_000)));
        const args = { percent, charging: (body.charging as boolean | undefined) ?? false, ms, off: (body.off as boolean | undefined) ?? false };
        try {
          return sendJson(res, 200, await hub.command(session, "battery.show", args, 5000));
        } catch (error) {
          throw new HttpError(504, (error as Error).message);
        }
      }
      // A picture put on a device's screen for a while, from its Tools tab: JSON with url, path or base64 and mime.
      if (method === "POST" && parts[1] === "clients" && parts[3] === "show" && deps.shows && (parts.length === 4 || (parts.length === 5 && parts[4] === "clear"))) {
        const client = store.getClient(parts[2]!);
        if (!client) throw new HttpError(404, "no such client");
        if (parts.length === 5) return sendJson(res, 200, deps.shows.clear(client));
        // Base64 makes 4 characters of every 3 bytes, with room for the rest of the body.
        const body = (await readJson(req, Math.ceil((SHOW_MAX_BYTES * 4) / 3) + 16_384)) as Record<string, unknown>;
        let picture;
        try {
          picture = await readPicture(body, deps.pictureSource);
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
        try {
          return sendJson(res, 200, await deps.shows.show(client, picture, { seconds: body.seconds, alt: body.alt, fit: body.fit, by: "admin" }));
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
      }
      // Pictures shown lately (memory only) and Show again.
      if (method === "GET" && parts.length === 2 && parts[1] === "pictures" && deps.shows) {
        return sendJson(res, 200, { pictures: deps.shows.recent() });
      }
      if (method === "POST" && parts.length === 4 && parts[1] === "pictures" && parts[3] === "show" && deps.shows) {
        const kept = deps.shows.again(parts[2]!);
        if (!kept) throw new HttpError(410, "that picture is no longer kept");
        const body = (await readJson(req)) as { client?: unknown; seconds?: unknown };
        const client = store.getClient(typeof body.client === "string" && body.client ? body.client : kept.entry.clientId);
        if (!client) throw new HttpError(404, "no such client");
        try {
          const seconds = body.seconds ?? kept.entry.seconds;
          return sendJson(res, 200, await deps.shows.show(client, kept.picture, { seconds, alt: kept.entry.alt ?? undefined, fit: kept.entry.fit, by: "admin" }));
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
      }
      if (method === "POST" && parts.length === 4 && parts[1] === "clients" && parts[3] === "announce") {
        const { client, session } = requireOnline(parts[2]!);
        const body = (await readJson(req)) as { text?: unknown };
        if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "body must be { text: string }");
        if (!client.capabilities.includes("speaker") && !client.capabilities.includes("screen")) {
          throw new HttpError(400, `${client.name} can neither speak nor show text`);
        }
        try {
          return sendJson(res, 200, await hub.say(session, body.text.trim().slice(0, 1000)));
        } catch (error) {
          throw new HttpError(409, (error as Error).message);
        }
      }
      if (parts.length === 3 && parts[1] === "clients") {
        const id = parts[2]!;
        if (method === "GET") return sendJson(res, 200, describeClient(id));
        if (method === "PATCH") {
          const body = (await readJson(req)) as { name?: unknown; capabilitiesOff?: unknown };
          if (body.capabilitiesOff !== undefined) {
            setCapabilitiesOff(id, body.capabilitiesOff);
            if (body.name === undefined) return sendJson(res, 200, describeClient(id));
          }
          const name = typeof body.name === "string" ? body.name.trim() : "";
          if (!name || name.length > 60) throw new HttpError(400, "name must be 1 to 60 characters");
          const renamed = store.renameClient(id, name);
          if (renamed === "taken") throw new HttpError(409, `another client is already called ${name}`);
          if (!renamed) throw new HttpError(404, "no such client");
          // A connected client keeps its record in its session; the next turn's header uses the new name.
          const session = hub.session(id);
          if (session) session.client = renamed;
          activity?.note("admin", id, `Renamed to ${renamed.name}`);
          return sendJson(res, 200, describeClient(id));
        }
        if (method === "DELETE") {
          const removing = store.getClient(id);
          if (!store.removeClient(id)) throw new HttpError(404, "no such client");
          activity?.note("admin", id, `${removing?.name ?? id} removed`, "warn");
          hub.disconnect(id);
          return sendJson(res, 200, { removed: id });
        }
      }
      if (method === "PATCH" && parts.length === 3 && parts[1] === "types") {
        const type = parts[2]!;
        if (!store.listClients().some((client) => client.type === type)) throw new HttpError(404, "no device of that type is paired");
        const body = (await readJson(req)) as { label?: unknown };
        const label = typeof body.label === "string" ? body.label.trim() : "";
        if (label.length > 60) throw new HttpError(400, "a name can be at most 60 characters");
        // An empty name goes back to showing the type itself.
        store.setMeta(`type_label:${type}`, label || undefined);
        activity?.note("admin", "", label ? `Client type ${type} is now shown as "${label}"` : `Client type ${type} is shown by its own name again`);
        return sendJson(res, 200, { type, label: label || null });
      }
      // Wake words: one model per phrase, chosen per device with the wakeWord setting.
      if (parts[1] === "wakewords" && deps.wakeWords) {
        const words = deps.wakeWords;
        const id = parts[2] ?? "";
        if (method === "GET" && parts.length === 2) {
          // Which online devices each one is in use on, as their settings stand.
          const users = new Map<string, string[]>();
          for (const session of hub.sessions()) {
            if (!session.client.capabilities.includes("mic")) continue;
            const chosen = deps.wakeWordSync?.chosen(session)?.id ?? "built-in";
            users.set(chosen, [...(users.get(chosen) ?? []), session.client.name]);
          }
          return sendJson(res, 200, {
            wakeWords: words.list().map((word) => ({ ...word, usedBy: users.get(word.id) ?? [] })),
            builtInUsedBy: users.get("built-in") ?? [],
          });
        }
        if (method === "POST" && parts.length === 2) {
          try {
            const word = words.save(
              {
                name: url.searchParams.get("name") ?? "",
                cutoff: Number(url.searchParams.get("cutoff") ?? 90),
                window: Number(url.searchParams.get("window") ?? 5),
              },
              await readBytes(req, MAX_WAKE_WORD_BYTES),
            );
            activity?.note("admin", "", `Wake word "${word.name}" stored`);
            deps.wakeWordSync?.tellAll();
            return sendJson(res, 201, word);
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(400, (error as Error).message);
          }
        }
        if (method === "GET" && parts.length === 3) {
          const word = words.get(id);
          if (!word) throw new HttpError(404, "there is no such wake word");
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            "content-type": "application/octet-stream",
            "content-length": word.size,
            "content-disposition": `attachment; filename="${word.id}.tflite"`,
          });
          createReadStream(words.path(word.id)).pipe(res);
          return;
        }
        if (method === "PATCH" && parts.length === 3) {
          const body = (await readJson(req)) as { cutoff?: unknown; window?: unknown };
          try {
            const word = words.tune(id, {
              cutoff: typeof body.cutoff === "number" ? body.cutoff : undefined,
              window: typeof body.window === "number" ? body.window : undefined,
            });
            if (!word) throw new HttpError(404, "there is no such wake word");
            activity?.note("admin", "", `Wake word "${word.name}": cutoff ${word.cutoff} %, window ${word.window}`);
            deps.wakeWordSync?.tellAll();
            return sendJson(res, 200, word);
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(400, (error as Error).message);
          }
        }
        if (method === "DELETE" && parts.length === 3) {
          const word = words.get(id);
          if (!word || !words.remove(id)) throw new HttpError(404, "there is no such wake word");
          activity?.note("admin", "", `Wake word "${word.name}" removed; devices that used it go back to their built-in one`);
          deps.wakeWordSync?.tellAll();
          return sendJson(res, 200, { removed: id });
        }
      }
      // Firmware: the last few builds kept per client type, one of them current, sent to devices over Wi-Fi.
      // The Windows desktop app (experimental), kept in the data folder by scripts/build-desktop.sh.
      // The Windows desktop app (experimental): built on this hub by scripts/build-desktop.sh, or the one the image came with.
      if (parts[1] === "desktop" && method === "GET") {
        const build = deps.desktopApp?.build();
        if (parts.length === 2) {
          if (!build) return sendJson(res, 200, { available: false });
          return sendJson(res, 200, { available: true, size: build.size, version: build.version, builtAt: build.builtAt ?? null });
        }
        if (parts.length === 3 && parts[2] === "app") {
          if (!build) throw new HttpError(404, "the desktop app has not been built on this hub");
          res.writeHead(200, {
            "content-type": "application/vnd.microsoft.portable-executable",
            "content-length": build.size,
            "content-disposition": 'attachment; filename="VortexAxisDesktop.exe"',
          });
          createReadStream(build.file).pipe(res);
          return;
        }
      }
      // The Quest panel client (experimental): built on this hub by scripts/build-quest-client.sh.
      if (parts[1] === "quest" && method === "GET" && parts.length === 2) {
        const build = deps.questApp?.build();
        if (!build) return sendJson(res, 200, { available: false });
        return sendJson(res, 200, { available: true, size: build.size, version: build.version, sha256: build.sha256, builtAt: build.builtAt ?? null });
      }
      if (parts[1] === "firmware") {
        const type = parts[2] ?? "";
        const version = parts[3] ?? "";
        if (method === "GET" && parts.length === 2) {
          const shelves = firmware.shelves();
          return sendJson(res, 200, {
            // The current build of each type, for callers that only want to know what devices get.
            firmware: shelves.map((shelf) => shelf.builds.find((b) => b.version === shelf.current)!),
            shelves,
          });
        }
        // The factory image that goes with a build already uploaded, for the flasher page.
        if (method === "POST" && parts.length === 3 && url.searchParams.get("part") === "factory") {
          try {
            firmware.saveFactory(type, url.searchParams.get("version") ?? "", await readBytes(req, MAX_FIRMWARE_BYTES));
            return sendJson(res, 201, firmware.factory(type) ?? { type, version: url.searchParams.get("version") });
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(400, (error as Error).message);
          }
        }
        if (method === "POST" && parts.length === 3) {
          try {
            const info = firmware.save(type, url.searchParams.get("version") ?? "", await readBytes(req, MAX_FIRMWARE_BYTES));
            activity?.note("admin", "", `Firmware ${info.version} uploaded for ${info.type}; it is now the one devices are sent`);
            return sendJson(res, 201, info);
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(400, (error as Error).message);
          }
        }
        // A copy of a build, for keeping elsewhere or flashing by cable.
        if (method === "GET" && parts.length === 4) {
          const info = firmware.build(type, version);
          if (!info) throw new HttpError(404, "there is no such build");
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            "content-type": "application/octet-stream",
            "content-length": info.size,
            "content-disposition": `attachment; filename="${info.type}-${info.version}.bin"`,
          });
          createReadStream(firmware.path(info.type, info.version)).pipe(res);
          return;
        }
        // Chooses the build devices are sent. Going back to an older one is this, then an update.
        if (method === "PUT" && parts.length === 5 && parts[4] === "current") {
          if (!firmware.setCurrent(type, version)) throw new HttpError(404, "there is no such build");
          activity?.note("admin", "", `Firmware for ${type}: devices are now sent ${version}`);
          return sendJson(res, 200, firmware.shelf(type));
        }
        if (method === "DELETE" && parts.length === 4) {
          if (!firmware.removeBuild(type, version)) throw new HttpError(404, "there is no such build");
          activity?.note("admin", "", `Firmware ${version} for ${type} removed`);
          return sendJson(res, 200, firmware.shelf(type));
        }
        if (method === "DELETE" && parts.length === 3) {
          if (!firmware.remove(type)) throw new HttpError(404, "there is no firmware for that client type");
          activity?.note("admin", "", `All firmware for ${type} removed`);
          return sendJson(res, 200, { removed: type });
        }
      }
      // Sends a browser client a notification whether or not its page is open, to see that notifications reach it.
      if (method === "POST" && parts.length === 4 && parts[1] === "clients" && parts[3] === "notify-test") {
        const client = store.getClient(parts[2]!);
        if (!client) throw new HttpError(404, "no such client");
        if (!deps.push?.has(client.id)) throw new HttpError(409, `${client.name} has not turned notifications on`);
        const outcome = await deps.push.notify(client.id, { title: "Vortex", body: `Test notification for ${client.name}.`, tag: "test" });
        if (outcome === "gone") throw new HttpError(409, `${client.name}'s browser has dropped its subscription. Turn notifications on there again.`);
        if (outcome !== "sent") throw new HttpError(502, "the browser's push service did not take it. The Axis log says why.");
        activity?.note("admin", client.id, `Test notification sent to ${client.name}`);
        return sendJson(res, 200, { sent: client.name });
      }

      // Returns a device to how it was before it was set up, and forgets it here too. Only from the admin page.
      if (method === "POST" && parts.length === 4 && parts[1] === "clients" && parts[3] === "reset") {
        const { client, session } = requireOnline(parts[2]!);
        const body = (await readJson(req)) as { wifi?: unknown };
        const wifi = body.wifi === true;
        let outcome;
        try {
          outcome = await hub.command(session, "reset", { wifi: wifi ? 1 : 0 });
        } catch (error) {
          throw new HttpError(504, (error as Error).message);
        }
        if (!outcome.ok) throw new HttpError(409, `${client.name} cannot reset itself (${outcome.error ?? "refused"}). Its firmware may be too old; remove it here and reset it by cable.`);
        // The device has thrown its token away, so its record here is of no more use.
        store.removeClient(client.id);
        hub.disconnect(client.id);
        activity?.note("admin", client.id, `${client.name} reset (${wifi ? "pairing, settings and Wi-Fi" : "pairing and settings"}) and removed`, "warn");
        return sendJson(res, 200, { reset: client.name, wifi });
      }
      // Moves a device to another address for Axis, keeping its pairing. Only here: agents have no way to send it.
      if (method === "POST" && parts.length === 4 && parts[1] === "clients" && parts[3] === "address") {
        const { client, session } = requireOnline(parts[2]!);
        const body = (await readJson(req)) as { address?: unknown };
        const given = typeof body.address === "string" ? body.address.trim() : "";
        let target: URL;
        try {
          target = new URL(/^https?:\/\//i.test(given) ? given : `http://${given}`);
        } catch {
          throw new HttpError(400, "give an address such as https://axis.example.org or 192.168.1.20:8440");
        }
        if (!given || !["http:", "https:"].includes(target.protocol) || target.username || target.search || target.hash || !["", "/"].includes(target.pathname)) {
          throw new HttpError(400, "give only the address: http or https, a host, and a port if it is not the usual one");
        }
        const url = `${target.protocol}//${target.host}`;
        let outcome;
        try {
          outcome = await hub.command(session, "address", { url });
        } catch (error) {
          throw new HttpError(504, (error as Error).message);
        }
        if (!outcome.ok) throw new HttpError(409, `${client.name} cannot change its address (${outcome.error ?? "refused"}). Its firmware may be too old.`);
        activity?.note("admin", client.id, `${client.name} told to reach Axis at ${url}`);
        return sendJson(res, 202, { client: client.name, address: url });
      }
      if (method === "POST" && parts.length === 4 && parts[1] === "clients" && parts[3] === "update") {
        const { client, session } = requireOnline(parts[2]!);
        if (client.type === MACOS_DESKTOP_TYPE) throw new HttpError(409, `${client.name} is a Mac: its desktop app is updated by hand for now`);
        const app = client.type === DESKTOP_TYPE ? deps.desktopApp : client.type === QUEST_TYPE ? deps.questApp : undefined;
        if (app) {
          try {
            const done = await app.update(session);
            activity?.note("admin", client.id, `${client.name} told to update from ${done.from} to ${done.to}`);
            return sendJson(res, 202, { client: client.name, ...done });
          } catch (error) {
            throw new HttpError(409, `${client.name} did not update: ${(error as Error).message}`);
          }
        }
        const info = firmware.info(client.type);
        if (!info) throw new HttpError(404, `no firmware has been uploaded for ${client.type}`);
        let outcome;
        try {
          outcome = await hub.command(session, "update", updateParams(info));
        } catch (error) {
          throw new HttpError(504, (error as Error).message);
        }
        if (!outcome.ok) {
          throw new HttpError(409, `${client.name} cannot update itself over Wi-Fi (${outcome.error ?? "refused"}). Flash it by cable once.`);
        }
        activity?.note("admin", client.id, `${client.name} told to update from ${client.version} to ${info.version}`);
        return sendJson(res, 202, { client: client.name, from: client.version, to: info.version });
      }
      // Staged rollout of board firmware: one board first, the rest once it is proven (rollout.ts).
      if (parts[1] === "updates" && parts[2] === "rollout" && deps.rollouts) {
        const rollouts = deps.rollouts;
        if (method === "GET" && parts.length === 3) return sendJson(res, 200, { rollout: rollouts.view() ?? null });
        if (method === "POST" && parts.length === 3) {
          const body = (await readJson(req)) as { ids?: unknown };
          if (body.ids !== undefined && (!Array.isArray(body.ids) || !body.ids.every((id) => typeof id === "string"))) {
            throw new HttpError(400, "body must be { ids?: string[] }");
          }
          try {
            const rollout = rollouts.start(body.ids as string[] | undefined);
            return sendJson(res, 202, { rollout });
          } catch (error) {
            throw new HttpError(error instanceof RolloutBusy ? 409 : 400, (error as Error).message);
          }
        }
        if (method === "POST" && parts.length === 4 && parts[3] === "cancel") {
          if (!rollouts.running()) throw new HttpError(409, "no rollout is running");
          return sendJson(res, 200, { rollout: rollouts.cancel() });
        }
      }
      // Says something from the admin page: on one client, in one location, or on every client that can speak.
      if (method === "POST" && parts.length === 2 && parts[1] === "announce" && deps.delivery) {
        const body = (await readJson(req)) as { text?: unknown; client?: unknown; location?: unknown; urgent?: unknown };
        const text = typeof body.text === "string" ? body.text.trim().slice(0, 1000) : "";
        if (!text) throw new HttpError(400, "body must be { text: string, client?: string, location?: string, urgent?: boolean }");
        const urgent = body.urgent === true;
        try {
          if (typeof body.client === "string" && body.client) {
            const client = store.getClient(body.client);
            if (!client) throw new HttpError(404, "no such client");
            const said = await deps.delivery.sayTo(client, text, urgent);
            activity?.note("admin", client.id, `Announcement sent to ${client.name} from the admin page`);
            return sendJson(res, 200, { clients: [said], heard: said.heard });
          }
          const location = typeof body.location === "string" && body.location.trim() ? body.location.trim() : undefined;
          const said = await deps.delivery.sayToAll(location, text, urgent);
          activity?.note("admin", "", `Announcement sent to ${location ? `every device in ${location}` : "every device"} from the admin page (${said.clients.length})`);
          return sendJson(res, 200, said);
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(409, (error as Error).message);
        }
      }
      // Everything as it happens, for as long as the page keeps the request open: turns stage by stage, wake words.
      if (method === "GET" && parts.length === 2 && parts[1] === "live" && deps.live) {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "content-type": "text/event-stream",
          "cache-control": "no-cache, no-transform",
          "x-accel-buffering": "no",
        });
        const write = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        write("snapshot", { at: now(), turns: deps.live.snapshot(), calls: deps.live.calls() });
        const stop = deps.live.subscribe((event) =>
          write(
            event.type,
            event.type === "turn" ? event.turn : event.type === "wake" ? event.wake : event.type === "tool" ? event.call : { at: now(), turns: event.turns, calls: event.calls },
          ),
        );
        // A line now and then keeps proxies from closing a quiet stream.
        const beat = setInterval(() => res.write(": still here\n\n"), 20_000);
        beat.unref();
        res.on("close", () => {
          clearInterval(beat);
          stop();
        });
        return;
      }
      // The system map: devices, the services behind Axis and how they connect. Read-only.
      if (method === "GET" && parts.length === 2 && parts[1] === "map") return sendJson(res, 200, systemMap());
      // What changes on the map, as it happens: devices (readings at most every 5 s each) and turn stages, never words.
      if (method === "GET" && parts.length === 3 && parts[1] === "map" && parts[2] === "stream") {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "content-type": "text/event-stream",
          "cache-control": "no-cache, no-transform",
          "x-accel-buffering": "no",
        });
        const write = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        write("snapshot", systemMap());
        const stop = startMapFeed({
          info: (clientId) => {
            const client = store.getClient(clientId);
            return client ? devices.info(client) : undefined;
          },
          onClientChange: (listener) => hub.onClientChange(listener),
          subscribeLive: deps.live ? (listener) => deps.live!.subscribe(listener) : undefined,
          send: write,
          wakeWindowMs: hub.wakeWindowMs,
          now,
        });
        const beat = setInterval(() => res.write(": still here\n\n"), 20_000);
        beat.unref();
        res.on("close", () => {
          clearInterval(beat);
          stop();
        });
        return;
      }
      // OAuth apps for the MCP door. A client secret is shown once, when made, and never listed.
      if (parts[1] === "oauth") {
        if (method === "GET" && parts.length === 2) {
          const counts = oauth.activeTokenCounts();
          const clients = oauth.listClients().map((c) => ({
            id: c.id,
            name: c.name,
            source: c.source,
            redirectUris: c.redirectUris,
            confidential: c.hasSecret,
            createdAt: c.createdAt,
            lastUsedAt: c.lastUsedAt,
            activeTokens: counts.get(c.id) ?? 0,
          }));
          return sendJson(res, 200, { enabled: config.oauthEnabled, clients });
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "clients") {
          const body = (await readJson(req)) as { name?: unknown; redirect_uris?: unknown; redirectUris?: unknown; confidential?: unknown } | null;
          const uris = body?.redirect_uris ?? body?.redirectUris;
          if (!body || typeof body.name !== "string") throw new HttpError(400, "name is needed");
          if (!Array.isArray(uris) || !uris.every((u) => typeof u === "string")) throw new HttpError(400, "redirect_uris must be a list of addresses");
          if (body.confidential !== undefined && typeof body.confidential !== "boolean") throw new HttpError(400, "confidential must be true or false");
          let made: { clientId: string; clientSecret?: string };
          try {
            made = oauth.registerClient({ name: body.name, redirectUris: uris as string[], source: "admin", withSecret: body.confidential === true });
          } catch (error) {
            if (error instanceof OAuthError) throw new HttpError(400, error.message);
            throw error;
          }
          const client = oauth.getClient(made.clientId)!;
          activity?.note("admin", "", `OAuth app "${client.name}" was added`, "info");
          return sendJson(res, 201, {
            client_id: made.clientId,
            name: client.name,
            redirect_uris: client.redirectUris,
            confidential: client.hasSecret,
            ...(made.clientSecret ? { client_secret: made.clientSecret } : {}),
          });
        }
        if (parts.length >= 4 && parts[2] === "clients") {
          const client = oauth.getClient(parts[3]!);
          if (!client) throw new HttpError(404, "no such OAuth app");
          if (method === "DELETE" && parts.length === 4) {
            oauth.revokeClient(client.id);
            activity?.note("admin", "", `OAuth app "${client.name}" was removed with its tokens`, "info");
            return sendJson(res, 200, { removed: client.id });
          }
          if (method === "POST" && parts.length === 5 && parts[4] === "revoke-tokens") {
            const revoked = oauth.revokeClientTokens(client.id);
            activity?.note("admin", "", `Tokens of OAuth app "${client.name}" were revoked`, "info");
            return sendJson(res, 200, { revoked });
          }
        }
        throw new HttpError(404, "not found");
      }
      // The inbox: every notification, for reading and clearing.
      if (parts[1] === "notifications" && parts.length <= 3) {
        return sendJson(res, 200, await inboxCall(req, url, method, parts[2]));
      }
      // Webhook sources: who may post notices in. Secrets are shown once, when made or rotated, and never listed.
      if (parts[1] === "hooks" && deps.hooks) {
        const hooks = deps.hooks;
        const fail = (error: unknown): never => {
          throw new HttpError(error instanceof HookInputError ? 400 : 500, (error as Error).message);
        };
        if (method === "GET" && parts.length === 2) {
          return sendJson(res, 200, { hooks: hooks.list().map((h) => ({ ...h, path: `/v1/hook/${h.id}` })), settings: hooks.settings() });
        }
        if (method === "PATCH" && parts.length === 2) {
          try {
            return sendJson(res, 200, { settings: hooks.saveSettings(await readJson(req)) });
          } catch (error) {
            return fail(error);
          }
        }
        if (method === "POST" && parts.length === 2) {
          const body = (await readJson(req)) as HookSourceInput;
          try {
            const made = hooks.create(body);
            return sendJson(res, 201, { source: { ...made.source, path: `/v1/hook/${made.source.id}` }, secret: made.secret });
          } catch (error) {
            return fail(error);
          }
        }
        if (parts.length >= 3 && !HOOK_ID.test(parts[2]!)) throw new HttpError(404, "no such source");
        if (method === "PATCH" && parts.length === 3) {
          const body = (await readJson(req)) as HookSourcePatch;
          try {
            if (!hooks.update(parts[2]!, body)) throw new HttpError(404, "no such source");
          } catch (error) {
            if (error instanceof HttpError) throw error;
            return fail(error);
          }
          return sendJson(res, 200, { hooks: hooks.list().map((h) => ({ ...h, path: `/v1/hook/${h.id}` })) });
        }
        if (method === "POST" && parts.length === 4 && parts[3] === "rotate") {
          const secret = hooks.rotate(parts[2]!);
          if (!secret) throw new HttpError(404, "no such source");
          return sendJson(res, 200, { secret });
        }
        if (method === "DELETE" && parts.length === 3) {
          if (!hooks.remove(parts[2]!)) throw new HttpError(404, "no such source");
          return sendJson(res, 200, { removed: parts[2] });
        }
        // A fixed notice through the same path a request takes, minus the credential check: clamp, rate limit and delivery all apply.
        if (method === "POST" && parts.length === 4 && parts[3] === "test") {
          const source = hooks.record(parts[2]!);
          if (!source) throw new HttpError(404, "no such source");
          const payload = Buffer.from(JSON.stringify({ title: "Test notice", body: "Sent from the admin page.", priority: "normal", tag: "test" }));
          const answer = hooks.handle(source, payload, { "content-type": "application/json" });
          sendJson(res, answer.status, answer.body);
          if (answer.deliver) answer.deliver().catch((error) => activity?.note("webhook", source.id, `Webhook notice delivery failed after sending: ${(error as Error).message}`, "bad"));
          return;
        }
      }
      // Agents: the tools they have, and the tokens that let a harness in by MCP.
      if (parts[1] === "mcp" && deps.tools) {
        const access = deps.tools;
        if (method === "GET" && parts.length === 2) {
          return sendJson(res, 200, {
            path: "/mcp",
            public: config.mcpPublic,
            mirrorCards: config.mirrorCards,
            mirrorQuestions: config.mirrorQuestions,
            mirrorApprovals: config.mirrorApprovals,
            desktopBlocked: config.desktopBlocked,
            watch: deps.gateway.status().watch,
            publicHosts: config.publicHosts,
            tokens: access.tokens(),
            tools: access.list().map(({ name, description, enabled, parameters }) => ({ name, description, enabled, parameters })),
          });
        }
        // Tries a tool from the admin page: the same function, and the same on/off guard, an agent's call goes through.
        if (method === "POST" && parts.length === 4 && parts[2] === "tools" && parts[3] === "try" && deps.invoke) {
          const body = (await readJson(req)) as { name?: unknown; arguments?: unknown };
          const tool = access.list().find((t) => t.name === body.name);
          if (!tool) throw new HttpError(404, `there is no tool called "${String(body.name)}"`);
          const given = typeof body.arguments === "object" && body.arguments !== null && !Array.isArray(body.arguments) ? (body.arguments as Record<string, unknown>) : {};
          activity?.note("admin", "", `Tried ${tool.name} from the admin page`);
          const started = now();
          try {
            const result = await deps.invoke(tool.command, given, "Admin page");
            return sendJson(res, 200, { ok: true, ms: now() - started, result: result ?? null });
          } catch (error) {
            // What the tool refused is the answer the person asked for, as an agent would read it.
            return sendJson(res, 200, { ok: false, ms: now() - started, error: (error as Error).message });
          }
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "tokens") {
          const body = (await readJson(req)) as { name?: unknown };
          try {
            return sendJson(res, 201, access.createToken(typeof body.name === "string" ? body.name : ""));
          } catch (error) {
            throw new HttpError(400, (error as Error).message);
          }
        }
        if (method === "DELETE" && parts.length === 4 && parts[2] === "tokens") {
          if (!access.revokeToken(Number(parts[3]))) throw new HttpError(404, "no such token");
          return sendJson(res, 200, { revoked: Number(parts[3]) });
        }
        if (method === "PATCH" && parts.length === 3 && parts[2] === "tools") {
          const body = await readJson(req);
          try {
            access.set(body as Record<string, unknown>);
          } catch (error) {
            throw new HttpError(400, (error as Error).message);
          }
          return sendJson(res, 200, { tools: access.list().map(({ name, enabled }) => ({ name, enabled })) });
        }
      }
      // Makes a backup now and answers when it is done, with how it went.
      if (method === "POST" && parts.length === 2 && parts[1] === "backup" && deps.backup) {
        if (!deps.backup.status().configured) throw new HttpError(409, "no backup folder is set up: set AXIS_BACKUP_PATH in the hub's .env and start Axis again");
        const result = await deps.backup.run();
        if (!result.ok) throw new HttpError(502, `the backup failed: ${result.error}`);
        return sendJson(res, 200, deps.backup.status());
      }
      // A copy of the database to keep somewhere else: made now, as a backup is, whether or not a backup folder is set
      // up. It holds the same keys and token hashes as the hub itself, so it is only handed to the admin token.
      if (method === "GET" && parts.length === 3 && parts[1] === "backup" && parts[2] === "download") {
        if (config.dataDir === ":memory:") throw new HttpError(409, "there is no data folder to copy");
        const dir = mkdtempSync(join(tmpdir(), "axis-download-"));
        const file = join(dir, "axis.sqlite");
        try {
          await store.backupTo(file);
          res.writeHead(200, {
            "content-type": "application/vnd.sqlite3",
            "content-length": statSync(file).size,
            "content-disposition": `attachment; filename="axis-${new Date(now()).toISOString().slice(0, 10)}.sqlite"`,
          });
          await new Promise<void>((resolve) => createReadStream(file).on("close", resolve).pipe(res));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        activity?.note("admin", "", "A copy of the database was downloaded from the admin page");
        return;
      }
      // Forgets, now, every word Axis is holding in memory for the admin page: the live turns and the device sketches.
      if (method === "POST" && parts.length === 3 && parts[1] === "live" && parts[2] === "clear" && deps.live) {
        deps.live.clear();
        hub.forgetScreens(true);
        activity?.note("admin", "", "Live view cleared: the words of recent turns were deleted from memory");
        return sendJson(res, 200, { cleared: true });
      }
      // Wake words devices reported: how sure each was and what came of it, for tuning the cutoff.
      if (method === "GET" && parts.length === 2 && parts[1] === "wakes") {
        const hours = Number(url.searchParams.get("hours") ?? 24 * 7);
        if (!Number.isFinite(hours) || hours <= 0) throw new HttpError(400, "hours must be a positive number");
        const names = new Map(store.listClients().map((c) => [c.id, c.name]));
        return sendJson(res, 200, {
          from: now() - hours * 3_600_000,
          wakes: store.wakesSince(now() - hours * 3_600_000).map((w) => ({ ...w, client: names.get(w.clientId) ?? "removed client" })),
        });
      }
      // What Axis is connected to besides its devices and the agent, and whether each is working.
      if (method === "PATCH" && parts.length === 2 && parts[1] === "integrations") {
        const body = await readJson(req);
        const before = JSON.stringify(config.homeAssistant ?? null);
        try {
          saveHubSettings(store, config, body, String(req.headers.host ?? ""));
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
        deps.applyHubSettings?.({ mqtt: JSON.stringify(config.homeAssistant ?? null) !== before });
        // What changed is named, never its value: one of these is a password.
        activity?.note("admin", "", `Hub settings saved: ${Object.keys(body as object).join(", ") || "nothing"}`);
        return sendJson(res, 200, { settings: publicHubSettings(config) });
      }
      // A short activity on the phone, to check Home Assistant's blueprint passes them on.
      if (method === "POST" && parts.length === 3 && parts[1] === "integrations" && parts[2] === "live-test") {
        if (!deps.homeAssistant?.()?.status().connected) throw new HttpError(409, "Home Assistant's MQTT broker is not connected");
        if (!config.liveActivities) throw new HttpError(409, "live activities are switched off");
        return sendJson(res, 200, (await deps.liveActivities?.test()) ?? { sent: false, phones: [] });
      }
      if (method === "GET" && parts.length === 2 && parts[1] === "integrations") {
        const clients = store.listClients();
        const gw = gateway.status();
        return sendJson(res, 200, {
          homeAssistant: deps.homeAssistant?.()?.status() ?? null,
          liveActivities: deps.liveActivities ? { ...deps.liveActivities.status(), blueprint: "/ha/vortex_axis_live_activities.yaml" } : null,
          settings: publicHubSettings(config),
          notifications: {
            ready: Boolean(deps.push),
            clients: clients.filter((c) => deps.push?.has(c.id)).map((c) => ({ id: c.id, name: c.name, online: hub.isOnline(c.id), waiting: deps.delivery?.waitingFor(c.id) ?? 0 })),
            browsers: clients.filter((c) => c.type === "web").length,
          },
          publicAddress: { hosts: config.publicHosts, trustedProxies: config.trustedProxies },
          backup: deps.backup?.status() ?? null,
          gateway: { url: gw.url ?? null, operator: gw.operator.state, node: gw.node.state },
          timeZone: config.timeZone,
          messageHoldMs: config.messageHoldMs,
          activityDays: config.activityDays,
          dataDir: config.dataDir,
        });
      }
      // What is going on at this moment: timers running, questions waiting, clients mid-turn.
      if (method === "GET" && parts.length === 2 && parts[1] === "now") {
        const nameOf = (id: string) => store.getClient(id)?.name ?? id;
        return sendJson(res, 200, {
          at: now(),
          timers: (deps.timers?.list() ?? []).map((t) => ({
            id: t.id,
            label: t.label,
            clientId: t.clientId,
            client: nameOf(t.clientId),
            seconds: t.seconds,
            dueAt: t.dueAt,
            // What the agent is to do when it is due, when the timer is one of those.
            ...(t.task ? { task: t.task, mayAct: t.mayAct === true } : {}),
          })),
          // Reminders: scheduled (no countdown, the time as words) and missed ones waiting to be dismissed.
          reminders: (deps.reminders?.list() ?? []).map((r) => ({
            id: r.id,
            text: r.text,
            dueAt: r.dueAt ?? null,
            when: r.dueAt !== undefined ? describeWhen(r.dueAt, deps.config.timeZone) : null,
            repeat: r.timeOfDay ? { at: r.timeOfDay, days: r.days ?? "" } : null,
            target: r.everywhere ? "everywhere" : r.clientId ? nameOf(r.clientId) : (r.location ?? null),
            missedAt: r.missedAt ?? null,
            missedCount: r.missedCount,
          })),
          clients: hub.doing().map((c) => ({ ...c, client: nameOf(c.clientId) })),
          // Long work agents have reported on, as the screens show it.
          tasks: (deps.progress?.list() ?? []).filter((t) => !t.notice),
          // Computers an agent is using right now (looking, clicking, typing), with the last thing it did.
          computers: deps.desktops?.inUse() ?? [],
          // The conversation the devices are heard in, when a person pointed them away from the usual one.
          attached: deps.attachment?.current() ?? null,
          // The same work once it is over, kept as long as the rest of the activity.
          tasksEnded: store.tasksEnded(30),
          // Whether Home Assistant says the person is away, which sends finished tasks to their phone.
          away: store.getMeta("away") === "1",
          // The words on each client's screen just now, for the sketch on its page. Never stored.
          screens: hub.showing(),
        });
      }
      if (method === "DELETE" && parts.length === 2 && parts[1] === "attached") {
        return sendJson(res, 200, { detached: deps.attachment?.detach() ?? false });
      }
      if (method === "DELETE" && parts.length === 3 && parts[1] === "tasks") {
        if (!deps.progress?.clear(parts[2]!)) throw new HttpError(404, "no such task");
        return sendJson(res, 200, { cleared: parts[2] });
      }
      if (method === "DELETE" && parts.length === 3 && parts[1] === "timers") {
        const gone = deps.timers?.cancel({ id: Number(parts[2]) }) ?? [];
        if (!gone.length) throw new HttpError(404, "no such timer");
        return sendJson(res, 200, { cancelled: gone[0]!.id });
      }
      if (method === "POST" && parts.length === 3 && parts[1] === "reminders" && parts[2] === "dismiss") {
        const gone = deps.reminders?.dismiss({ all: true }) ?? [];
        return sendJson(res, 200, { dismissed: gone.map((r) => r.id) });
      }
      if (method === "POST" && parts.length === 4 && parts[1] === "reminders" && parts[3] === "dismiss") {
        const gone = deps.reminders?.dismiss({ id: Number(parts[2]) }) ?? [];
        if (!gone.length) throw new HttpError(404, "no such missed reminder");
        return sendJson(res, 200, { dismissed: gone[0]!.id });
      }
      if (method === "DELETE" && parts.length === 3 && parts[1] === "reminders") {
        const gone = deps.reminders?.cancel({ id: Number(parts[2]) }) ?? [];
        if (!gone.length) throw new HttpError(404, "no such reminder");
        return sendJson(res, 200, { cancelled: gone[0]!.id });
      }
      if (method === "GET" && parts.length === 2 && parts[1] === "status") {
        return sendJson(res, 200, {
          version: deps.version ?? "",
          commit: deps.commit ?? "",
          // A different number altogether: how devices and Axis talk, not which release this is.
          protocol: PROTOCOL_VERSION,
          upstream: hub.upstreamStatus(),
          clientsOnline: [...hub.sessions()].length,
          clientsKnown: store.listClients().length,
          startedAt,
          uptimeMs: Date.now() - startedAt,
        });
      }
      // Whether the gateway still offers what Axis leans on. GET reads the last look; POST looks again.
      if (parts[1] === "selfcheck" && parts.length === 2 && deps.selfCheck) {
        if (method === "GET") return sendJson(res, 200, deps.selfCheck.report() ?? (await deps.selfCheck.run()));
        if (method === "POST") return sendJson(res, 200, await deps.selfCheck.run());
      }
      // Realtime voice: whether it can be used, which of the gateway's voices there are, and a try of one.
      if (parts[1] === "talk" && deps.talk) {
        const talk = deps.talk;
        if (method === "GET" && parts.length === 2) {
          const global = store.getLayer("global", "");
          const available = talk.available();
          let providers: Awaited<ReturnType<RealtimeTalk["providers"]>> = [];
          let error: string | undefined;
          if (available) {
            try {
              providers = await talk.providers();
            } catch (problem) {
              error = (problem as Error).message;
            }
          }
          return sendJson(res, 200, {
            available,
            providers,
            ...(error ? { error } : {}),
            mode: global.voiceMode === "realtime" ? "realtime" : "local",
            provider: typeof global.voiceProvider === "string" ? global.voiceProvider : "",
            // Devices that go their own way, whatever is set for all.
            overrides: store.listClients().flatMap((client) => {
              const own = store.getLayer("device", client.id).voiceMode;
              return typeof own === "string" ? [{ id: client.id, name: client.name, mode: own }] : [];
            }),
          });
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "test") {
          if (!talk.available()) throw new HttpError(409, "realtime voice needs an OpenClaw gateway as the agent, connected");
          const body = (await readJson(req)) as { provider?: unknown };
          return sendJson(res, 200, await talk.probe(typeof body?.provider === "string" && body.provider ? body.provider : undefined));
        }
      }
      if (parts[1] === "voices" && deps.voices) {
        const voices = deps.voices;
        const bad = (error: unknown): never => {
          throw error instanceof HttpError ? error : new HttpError(400, (error as Error).message);
        };
        // A recording from the admin page arrives as raw 16-bit mono PCM, its rate in the address.
        const recording = async () => {
          const rate = Number(url.searchParams.get("rate") ?? 16000);
          if (!Number.isInteger(rate) || rate < 8000 || rate > 48000) throw new HttpError(400, "rate must be a sample rate from 8000 to 48000");
          const pcm = await readBytes(req, rate * 2 * 60);
          if (pcm.length < rate) throw new HttpError(400, "a recording needs at least a second of sound");
          return { pcm: pcm.subarray(0, pcm.length - (pcm.length % 2)), format: { encoding: "pcm_s16le" as const, sampleRate: rate, channels: 1 as const } };
        };
        if (method === "GET" && parts.length === 2) {
          const service = services.voiceprint;
          return sendJson(res, 200, {
            settings: voices.settings(),
            defaultGuestNote: DEFAULT_GUEST_NOTE,
            service: { url: loadRuntimeConfig(store, config).voiceprint.url, up: service ? await service.healthy() : false },
            voices: voices.voices().map((voice) => ({ ...voice, list: voices.samples(voice.id) })),
            recent: voices.recent().map((h) => ({ ...h, client: store.getClient(h.clientId)?.name ?? h.clientId })),
          });
        }
        if (method === "PATCH" && parts.length === 2) {
          let saved;
          try {
            saved = voices.saveSettings(await readJson(req));
          } catch (error) {
            bad(error);
          }
          activity?.note("admin", "", "Voice recognition settings saved");
          return sendJson(res, 200, saved);
        }
        if (method === "POST" && parts.length === 2) {
          const body = (await readJson(req)) as { name?: unknown };
          if (typeof body.name !== "string") throw new HttpError(400, "body must be { name }");
          try {
            return sendJson(res, 201, voices.addVoice(body.name));
          } catch (error) {
            bad(error);
          }
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "check") {
          const { pcm, format } = await recording();
          try {
            return sendJson(res, 200, await voices.check(pcm, format));
          } catch (error) {
            bad(error);
          }
        }
        if (method === "DELETE" && parts.length === 4 && parts[2] === "samples") {
          if (!voices.removeSample(Number(parts[3]))) throw new HttpError(404, "no such recording");
          return sendJson(res, 200, { ok: true });
        }
        const voiceId = Number(parts[2]);
        if (parts.length >= 3 && Number.isInteger(voiceId)) {
          if (method === "DELETE" && parts.length === 3) {
            if (!voices.removeVoice(voiceId)) throw new HttpError(404, "no such voice");
            activity?.note("admin", "", "A voice was forgotten");
            return sendJson(res, 200, { ok: true });
          }
          if (method === "POST" && parts.length === 4 && parts[3] === "samples") {
            try {
              if ((req.headers["content-type"] ?? "").startsWith("application/json")) {
                const body = (await readJson(req)) as { turnId?: unknown };
                if (typeof body.turnId !== "string") throw new HttpError(400, "body must be { turnId }");
                return sendJson(res, 201, voices.teachFromTurn(voiceId, body.turnId));
              }
              const { pcm, format } = await recording();
              return sendJson(res, 201, await voices.teach(voiceId, pcm, format));
            } catch (error) {
              bad(error);
            }
          }
        }
      }
      if (parts[1] === "config") {
        if (method === "GET" && parts.length === 2) {
          return sendJson(res, 200, publicRuntimeConfig(loadRuntimeConfig(store, config)));
        }
        if (method === "PATCH" && parts.length === 2) {
          let saved;
          try {
            saved = saveRuntimeConfig(store, config, await readJson(req));
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(400, (error as Error).message);
          }
          deps.reloadServices();
          activity?.note("admin", "", "Speech or agent settings saved");
          return sendJson(res, 200, publicRuntimeConfig(saved));
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "test") {
          return sendJson(res, 200, await testServices(services));
        }
        // Each speech entry's state, in rank order: up, cooling down until when, last error, which one served last.
        if (method === "GET" && parts.length === 3 && parts[2] === "speech-status") {
          return sendJson(res, 200, speechStatus(loadRuntimeConfig(store, config), services));
        }
        // The voices and models of the ElevenLabs account behind the saved key, for the Speech page's pickers.
        // The key stays here; the page only sees the trimmed lists.
        // GET /admin/config/elevenlabs?service=stt|tts[&id=ENTRY][&refresh=1]; without an id, entry #1.
        if (method === "GET" && parts.length === 3 && parts[2] === "elevenlabs") {
          const service = url.searchParams.get("service");
          if (service !== "stt" && service !== "tts") throw new HttpError(400, 'service must be "stt" or "tts"');
          const entries = loadRuntimeConfig(store, config)[service].entries;
          const id = url.searchParams.get("id");
          const entry = id ? entries.find((e) => e.id === id) : entries[0];
          if (!entry) throw new HttpError(404, `no ${service} entry ${id ?? ""}`.trim());
          if (entry.kind !== "elevenlabs") throw new HttpError(400, `${service} is not set to ElevenLabs`);
          try {
            return sendJson(res, 200, await loadCatalog(service, entry, url.searchParams.get("refresh") === "1"));
          } catch (error) {
            if (!(error instanceof CatalogError)) throw error;
            return sendJson(res, error.status, { error: error.message, code: error.code, ...(error.upstream ? { upstreamStatus: error.upstream } : {}) });
          }
        }
        // Tries a chat endpoint as typed, before it is saved. Nothing is stored.
        if (method === "POST" && parts.length === 3 && parts[2] === "test-agent") {
          const typed = (await readJson(req)) as { url?: unknown; model?: unknown; token?: unknown; systemPrompt?: unknown };
          try {
            return sendJson(res, 200, await testChatAgent(loadRuntimeConfig(store, config).agent, typed));
          } catch (error) {
            throw new HttpError(400, (error as Error).message);
          }
        }
      }
      if (parts[1] === "gateway") {
        if (method === "GET" && parts.length === 2) return sendJson(res, 200, gateway.status());
        if (method === "PATCH" && parts.length === 2) {
          const body = (await readJson(req)) as { agentId?: unknown; url?: unknown };
          const isTextOrNull = (v: unknown) => v === undefined || v === null || typeof v === "string";
          if (!isTextOrNull(body.agentId) || !isTextOrNull(body.url)) {
            throw new HttpError(400, "body must be { agentId?: string | null, url?: string | null }");
          }
          if (body.agentId !== undefined && (body.agentId || null) !== (gateway.agentId() ?? null)) {
            gateway.setAgentId((body.agentId as string | null) || undefined);
            activity?.note("admin", "", `Agent set to ${body.agentId || "the gateway default"}`);
          }
          if (body.url !== undefined) {
            try {
              gateway.setUrl((body.url as string | null) || undefined);
            } catch (error) {
              throw new HttpError(400, (error as Error).message);
            }
          }
          return sendJson(res, 200, gateway.status());
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "setup-code") {
          const body = (await readJson(req)) as { code?: unknown; url?: unknown };
          if (typeof body.code !== "string" || (body.url !== undefined && typeof body.url !== "string")) {
            throw new HttpError(400, "body must be { code: string, url?: string }");
          }
          try {
            gateway.applySetupCode(body.code, body.url);
          } catch (error) {
            throw new HttpError(400, (error as Error).message);
          }
          activity?.note("admin", "", "Gateway setup code given");
          return sendJson(res, 202, gateway.status());
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "retry") {
          gateway.retryNow();
          return sendJson(res, 202, gateway.status());
        }
        if (method === "GET" && parts.length === 3 && parts[2] === "agents") {
          // Before pairing there is nobody to ask. An empty list says so without an error.
          const agents = await gateway.listAgents().catch(() => []);
          return sendJson(res, 200, { agents, selected: gateway.agentId() ?? null });
        }
      }
      if (method === "GET" && parts.length === 2 && parts[1] === "activity") {
        if (!activity) throw new HttpError(404, "not found");
        const hours = Number(url.searchParams.get("hours") ?? 24);
        if (!Number.isFinite(hours) || hours <= 0) throw new HttpError(400, "hours must be a positive number");
        const client = url.searchParams.get("client") ?? undefined;
        if (client && !store.getClient(client)) throw new HttpError(404, "no such client");
        return sendJson(res, 200, activity.summary(hours, client));
      }
      if (parts[1] === "profiles") {
        const name = parts[2];
        // Every setting key some known device type or a built-in profile has: what a profile may override.
        const knownKeys = () => {
          const keys = new Set<string>();
          for (const schema of Object.values(typeSchemas())) for (const def of schema.settings) keys.add(def.key);
          for (const def of withBuiltIns(undefined).settings) keys.add(def.key);
          for (const p of Object.values(PROFILES)) for (const key of [...Object.keys(p.set ?? {}), ...Object.keys(p.cap ?? {})]) keys.add(key);
          keys.delete("profile");
          return keys;
        };
        /** Sends settings again to the devices on `profile` (chosen by `on` before a delete, now otherwise). */
        const repush = (on: Set<string>) => {
          store.touchSettings();
          hub.pushSettings((client) => on.has(client.id));
        };
        const onProfile = (profile: string) => new Set(store.listClients().filter((c) => hub.profile(c).profile === profile).map((c) => c.id));
        if (method === "GET" && parts.length === 2) {
          return sendJson(res, 200, { profiles: hub.profiles.list(), keys: [...knownKeys()].sort() });
        }
        if (name && parts.length === 3 && method === "PUT") {
          const parsed = parseProfile(name, await readJson(req), knownKeys());
          if (typeof parsed === "string") throw new HttpError(400, parsed);
          const before = hub.profiles.has(name);
          hub.profiles.put(parsed);
          activity?.note("admin", "", `Profile ${name} ${before ? "changed" : "created"}`);
          repush(onProfile(name));
          return sendJson(res, before ? 200 : 201, { profiles: hub.profiles.list() });
        }
        if (name && parts.length === 3 && method === "DELETE") {
          if (!hub.profiles.has(name)) throw new HttpError(404, "no such profile");
          if (Object.hasOwn(PROFILES, name)) throw new HttpError(400, "a built-in profile cannot be deleted; reset it instead");
          const on = onProfile(name);
          hub.profiles.remove(name);
          activity?.note("admin", "", `Profile ${name} deleted`);
          repush(on);
          return sendJson(res, 200, { profiles: hub.profiles.list() });
        }
        if (name && parts.length === 4 && parts[3] === "reset" && method === "POST") {
          if (!hub.profiles.has(name)) throw new HttpError(404, "no such profile");
          if (!Object.hasOwn(PROFILES, name)) throw new HttpError(400, "only a built-in profile can be reset");
          const on = onProfile(name);
          hub.profiles.reset(name);
          activity?.note("admin", "", `Profile ${name} reset to its default`);
          repush(on);
          return sendJson(res, 200, { profiles: hub.profiles.list() });
        }
      }
      if (parts[1] === "settings") {
        const scope = parts[2];
        if (scope === "global" && parts.length === 3) {
          // The settings Axis itself reads for every client, so a page can show them for everything before any device describes itself.
          if (method === "GET") return sendJson(res, 200, { values: store.getLayer("global", ""), builtIns: withBuiltIns(undefined, wakeIds(), hub.profiles.names()).settings });
          if (method === "PATCH") return sendJson(res, 200, await patchSettings(req, "global", ""));
        }
        if ((scope === "type" || scope === "device") && parts.length === 4) {
          const scopeId = parts[3]!;
          if (method === "GET") return sendJson(res, 200, { values: store.getLayer(scope, scopeId) });
          if (method === "PATCH") return sendJson(res, 200, await patchSettings(req, scope, scopeId));
        }
      }
    }

    throw new HttpError(404, "not found");
  }

  return (req: IncomingMessage, res: ServerResponse): void => {
    route(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof HttpError) sendJson(res, error.status, { error: error.message });
      else sendJson(res, 500, { error: "internal error" });
    });
  };
}
