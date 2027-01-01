import type { AskResult } from "./ask.js";
import type { Background } from "./background.js";
import type { Pictures } from "./media.js";
import type { WebSocket } from "ws";
import type { Activity } from "./activity.js";
import {
  CAPABILITIES,
  PROTOCOL_VERSION,
  DEFAULT_AUDIO_BUFFER_MS,
  DEFAULT_MAX_FRAME_BYTES,
  encodeServerMessage,
  isSupportedProtocolVersion,
  parseClientMessage,
  type Capability,
  type ClientMessage,
  type ErrorCode,
  type LinkDef,
  type ScalarMap,
  type ServerMessage,
  type Status,
} from "@vortex-axis/protocol";
import type { Live } from "./live.js";
import type { Voiceprints } from "./voiceprint.js";
import { isQuiet, withQuiet } from "./quiet.js";
import { DEFAULT_CHARGE_CURRENT, declaredDefaults, declaredValues, sentDefaults, SERVER_ONLY_KEYS } from "./schema.js";
import { activeProfile, batterySaver, DEFAULT_DOCK_CHARGE_LIMIT, Profiles, withProfile, type ProfileName, type ProfileReason } from "./profiles.js";
import { fresh } from "./deviceinfo.js";
import type { ClientRecord, Store } from "./store.js";
import { TurnManager, type ClientNow, type Services, type TurnPort } from "./turns.js";
import type { SpeechShare } from "./speech.js";

/** WebSocket close codes in the application range. */
const CLOSE_PROTOCOL = 4400;
const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_REPLACED = 4409;
const CLOSE_REMOVED = 4410;

export interface Session {
  client: ClientRecord;
  socket: WebSocket;
  maxFrameBytes: number;
  /** How much speech the client can buffer, in milliseconds. */
  audioBufferMs: number;
  connectedAt: number;
  /** Latest sensor readings the client reported. Not persisted. */
  readings: ScalarMap;
  /** When each reading last arrived, so a reading the client stopped sending can be told apart from a current one. */
  readAt: Record<string, number>;
  /** Where the client's own pages are reachable, from its last `describe`. */
  address?: string | undefined;
  /** Links the client offers, relative to `address`. */
  links: LinkDef[];
}

/** "profile": it was sent its settings under a different profile than before. */
export type ClientChange = "online" | "offline" | "readings" | "profile";

/** What a client answered to a `command`. */
export interface CommandOutcome {
  ok: boolean;
  payload?: ScalarMap | undefined;
  /** A structured answer, when the command has one (`desktop.look`). */
  data?: unknown;
  error?: string | undefined;
}

interface PendingCommand {
  resolve: (outcome: CommandOutcome) => void;
  timer: NodeJS.Timeout;
}

export interface HubOptions {
  store: Store;
  helloTimeoutMs: number;
  /** How often each socket is pinged; one missed answer drops it. 0 or unset: never. */
  pingIntervalMs?: number;
  /** Where connections, service health and turns are recorded for the admin page. */
  activity?: Activity;
  /** Where turns and wake words are shown as they happen, for the admin page's Live view. */
  live?: Live;
  /** Tells voices apart, when switched on. */
  voices?: Voiceprints;
  services?: Services;
  wakeWindowMs?: number;
  /** See TurnOptions.wakeMargin. */
  wakeMargin?: () => number;
  maxUtteranceMs?: number;
  /** See TurnOptions.maxHoldUtteranceMs. */
  maxHoldUtteranceMs?: number;
  playbackGraceMs?: number;
  /** How long the last client spoken to stays the default place to answer. */
  outputHoldMs?: number;
  /** The time zone quiet hours are told in. */
  timeZone?: string;
  /** The battery percent at or below which a device on "auto" goes to power saver (0: never). Read at each check. */
  powerSaverBelow?: () => number;
  /** The charge limit a device on the Dock profile is sent (50 to 100). Read each time settings are made. */
  dockChargeLimit?: () => number;
  /** The most a board's charger draws in mA, sent to every client as `chargeCurrent`. Read each time settings are made. */
  chargeCurrent?: () => number;
  /** Whether a turn whose realtime voice fails before it says anything is answered the local way; read at each turn. */
  realtimeFallback?: () => boolean;
  now?: () => number;
  log?: (line: string) => void;
}

/** A screen that can be tapped: the only place a choice or an approval can be answered by touch. */
export const canTap = (caps: readonly string[]): boolean => caps.includes("screen") && caps.includes("touch");

/** Tracks which clients are connected and speaks the client protocol to them. */
export class Hub implements TurnPort {
  private readonly online = new Map<string, Session>();
  private readonly turns: TurnManager;
  private readonly outputHoldMs: number;
  private timeZone: string;
  private readonly wasQuiet = new Map<string, boolean>();
  /** Devices the battery rule has on power saver. Memory only: worked out again from the next readings. */
  private readonly saver = new Map<string, boolean>();
  /** The profile each connected client was last sent settings under. */
  private readonly sentProfile = new Map<string, ProfileName>();
  private readonly profileListeners: Array<(session: Session, profile: ProfileName, before: ProfileName) => void> = [];
  private readonly powerSaverBelow: () => number;
  private readonly dockChargeLimit: () => number;
  private readonly chargeCurrent: () => number;
  private readonly screens = new Map<string, { heard: string; said: string; at: number }>();
  private readonly store: Store;
  /** The profiles in the database (profiles.ts). */
  readonly profiles: Profiles;
  private readonly helloTimeoutMs: number;
  private readonly pingIntervalMs: number;
  /** How long Axis waits for other devices to report the same wake word (AXIS_WAKE_WINDOW_MS). */
  readonly wakeWindowMs: number;
  private readonly activity: Activity | undefined;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly pending = new Map<string, PendingCommand>();
  private commandCount = 0;
  /** Commands that timed out recently (key → name and when sent), so an answer that comes too late is logged, not lost silently. */
  private readonly late = new Map<string, { name: string; sentAt: number }>();
  private readonly connectListeners: Array<(session: Session) => void> = [];
  private readonly changeListeners = new Set<(clientId: string, change: ClientChange) => void>();
  private readonly gestureListeners: Array<(session: Session, gesture: string) => void> = [];
  private readonly inboxActListeners: Array<(session: Session, id: number, act: "read" | "dismiss") => void> = [];
  private readonly settingsListeners: Array<() => void> = [];
  private upstream: Status["upstream"] = { openclaw: "unknown", stt: "unknown", tts: "unknown" };

  constructor(options: HubOptions) {
    this.store = options.store;
    this.profiles = new Profiles(options.store);
    this.helloTimeoutMs = options.helloTimeoutMs;
    this.pingIntervalMs = options.pingIntervalMs ?? 0;
    this.wakeWindowMs = options.wakeWindowMs ?? 200;
    this.activity = options.activity;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.outputHoldMs = options.outputHoldMs ?? 10 * 60_000;
    this.timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.powerSaverBelow = options.powerSaverBelow ?? (() => 20);
    this.dockChargeLimit = options.dockChargeLimit ?? (() => DEFAULT_DOCK_CHARGE_LIMIT);
    this.chargeCurrent = options.chargeCurrent ?? (() => DEFAULT_CHARGE_CURRENT);
    this.turns = new TurnManager(this, {
      services: options.services ?? {},
      wakeWindowMs: this.wakeWindowMs,
      ...(options.wakeMargin ? { wakeMargin: options.wakeMargin } : {}),
      maxUtteranceMs: options.maxUtteranceMs ?? 30_000,
      maxHoldUtteranceMs: options.maxHoldUtteranceMs ?? 120_000,
      ...(options.playbackGraceMs === undefined ? {} : { playbackGraceMs: options.playbackGraceMs }),
      record: (turn, session) => this.activity?.turn(turn, session.client.name),
      live: options.live,
      voices: options.voices,
      ...(options.realtimeFallback ? { realtimeFallback: options.realtimeFallback } : {}),
      log: (line) => this.log(line),
      chime: async (session) => {
        if (!this.store.getSchema(session.client.type)?.actions.some((a) => a.name === "chime")) return;
        const chimed = await this.command(session, "chime", undefined, 3000).catch(() => undefined);
        // Speech that starts while the chime is still sounding cuts it off.
        if (chimed?.ok) await new Promise((resolve) => setTimeout(resolve, 900));
      },
      wakeSeen: (seen) => {
        const session = this.online.get(seen.clientId);
        const wake = { ...seen, at: this.now(), word: String((session && this.settings(session).wakeWord) || "built-in") };
        try {
          this.store.addWake(wake);
        } catch {
          // A lost row of history must never get in the way of a wake word.
        }
        options.live?.wake(wake, session?.client.name ?? seen.clientId);
      },
      wakeIgnored: (clientId, text) => {
        this.log(text);
        this.activity?.note("wake", clientId, text);
      },
      contested: (winnerId, text) => {
        this.log(text);
        this.activity?.note("wake", winnerId, text);
      },
    });
  }

  /** Shows the pictures agent replies come with (see media.ts). */
  usePictures(pictures: Pictures): void {
    this.turns.usePictures(pictures);
  }

  /** Hands agent runs that go on too long to `background` (see turns.ts). */
  useBackground(background: Background, busySessionKey: string, handoverMs?: number): void {
    this.turns.useBackground(background, busySessionKey, handoverMs);
  }

  sessions(): Iterable<Session> {
    return this.online.values();
  }

  settings(session: Session): ScalarMap {
    return this.store.resolveSettings(session.client);
  }

  upstreamStatus(): Status["upstream"] {
    return this.upstream;
  }

  /** Says something an agent started on one client. Resolves when it has been played or shown. */
  say(session: Session, text: string, options: { silent?: boolean; share?: SpeechShare } = {}): Promise<{ heard: boolean }> {
    return this.turns.say(session, text, options);
  }

  /** A turn started by Axis for something the person asked to have done later; see Turns.task. */
  task(session: Session, text: string, title: string, options?: { plain?: boolean }): Promise<{ handedOver: boolean; heard: boolean; silent: boolean; text?: string }> {
    return this.turns.task(session, text, title, undefined, options);
  }

  /** Puts a question to the person at a client. See `TurnManager.ask`. */
  ask(session: Session, question: string, choices: string[], timeoutMs: number, options: { silent?: boolean; signal?: AbortSignal } = {}): Promise<AskResult> {
    return this.turns.ask(session, question, choices, timeoutMs, options);
  }

  /** Called whenever a question opens or closes on any client. */
  onAsksChange(listener: () => void): void {
    this.turns.onAsksChange(listener);
  }

  /** The ids of the clients with a question open right now. */
  askingClients(): string[] {
    return this.turns.askingClients();
  }

  /** What each client is in the middle of, for the admin page. */
  doing(): ClientNow[] {
    return this.turns.now();
  }

  /** Called with every client as it connects, after its `welcome`. */
  /** Called with each touch gesture a client reports and has no use for itself (a hold, a swipe). */
  onGesture(listener: (session: Session, gesture: string) => void): void {
    this.gestureListeners.push(listener);
  }

  /** Called with each tap on a row of the unread list a board shows: mark read or dismiss. */
  onInboxAct(listener: (session: Session, id: number, act: "read" | "dismiss") => void): void {
    this.inboxActListeners.push(listener);
  }

  onConnect(listener: (session: Session) => void): void {
    this.connectListeners.push(listener);
  }

  /** Calls `listener` when a client comes online, goes offline or reports readings. Returns how to stop. */
  onClientChange(listener: (clientId: string, change: ClientChange) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private changed(clientId: string, change: ClientChange): void {
    for (const listener of this.changeListeners) listener(clientId, change);
  }

  /** True when the person is away from the screens (Home Assistant says so). */
  isAway(): boolean {
    return this.store.getMeta("away") === "1";
  }

  /** A phone: a client whose browser said it was one (or, before it said so, whose name says phone). */
  isPhone(client: ClientRecord): boolean {
    const known = this.store.getMeta(`phone:${client.id}`);
    return known === undefined ? /phone/i.test(client.name) : known === "1";
  }

  /** The phone named in the global `defaultPhone` setting, if it still exists. */
  private defaultPhone(): ClientRecord | undefined {
    const configured = this.store.getLayer("global", "").defaultPhone;
    return typeof configured === "string" && configured ? this.store.findClient(configured) : undefined;
  }

  /** While away: the default phone if its page is closed and it takes notifications, else the phone with its page closed and push on that was seen most recently. */
  awayPhone(): ClientRecord | undefined {
    const closed = this.store
      .pushClientIds()
      .filter((id) => !this.online.has(id))
      .map((id) => this.store.getClient(id))
      .filter((c): c is ClientRecord => Boolean(c) && this.isPhone(c as ClientRecord));
    const pinned = this.defaultPhone();
    return closed.find((c) => c.id === pinned?.id) ?? closed.sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))[0];
  }

  /**
   * THE ONE ORDER for where output goes when nothing says where. Every notice, announcement, reminder, question and
   * agent-started output uses it; change the order here and nowhere else.
   *   1. A named client or location wins (that client even when offline for a notice; a location needs a device there).
   *   2. The client the person last used within outputHoldMs, if it is online and can output, whether away or not.
   *   3. Not away: the default client if online, then any client that can speak or show text.
   *   4. Away: a phone, the `defaultPhone` setting first (online, else page closed with push on), then any other phone the same way
   *      (the latest seen); with no phone, as 3.
   * `allowPush`: a closed phone may be the answer (a notice or question can be pushed); otherwise a live session is required.
   */
  pickDestination(target: { client?: string | undefined; location?: string | undefined }, allowPush: boolean): { session: Session } | { push: ClientRecord } {
    const canOutput = (s: Session) =>
      s.client.capabilities.includes("speaker") || s.client.capabilities.includes("screen");
    // A client that can speak is preferred over one that can only show text.
    const best = (sessions: Session[]) =>
      sessions.find((s) => s.client.capabilities.includes("speaker")) ?? sessions[0];

    if (target.client) {
      const client = this.store.findClient(target.client);
      if (!client) throw new Error(`there is no client called "${target.client}"`);
      const session = this.online.get(client.id);
      if (!session) throw new Error(`${client.name} is offline`);
      if (!canOutput(session)) throw new Error(`${client.name} can neither speak nor show text`);
      return { session };
    }

    const able = [...this.online.values()].filter(canOutput);
    if (target.location) {
      const location = target.location.toLowerCase();
      const there = able.filter((s) => String(this.settings(s).location ?? "").toLowerCase() === location);
      const session = best(there);
      if (!session) throw new Error(`no client that can speak or show text is online in "${target.location}"`);
      return { session };
    }

    const recent = this.turns.recentInput(this.outputHoldMs);
    const fromRecent = recent ? able.find((s) => s.client.id === recent) : undefined;
    if (fromRecent) return { session: fromRecent };

    if (this.isAway()) {
      const pinned = this.defaultPhone();
      const phoneOnline = able.find((s) => s.client.id === pinned?.id) ?? able.find((s) => this.isPhone(s.client));
      if (phoneOnline) return { session: phoneOnline };
      if (allowPush) {
        const phone = this.awayPhone();
        if (phone) return { push: phone };
      }
    }

    const configured = this.store.getLayer("global", "").defaultClient;
    const preferred = typeof configured === "string" ? this.store.findClient(configured) : undefined;
    const fromDefault = preferred ? able.find((s) => s.client.id === preferred.id) : undefined;
    if (fromDefault) return { session: fromDefault };

    const session = best(able);
    if (!session) throw new Error("no client that can speak or show text is online");
    return { session };
  }

  /** The live session output goes to: pickDestination without a push. */
  pickOutput(target: { client?: string | undefined; location?: string | undefined }): Session {
    return (this.pickDestination(target, false) as { session: Session }).session;
  }

  isOnline(clientId: string): boolean {
    return this.online.has(clientId);
  }

  session(clientId: string): Session | undefined {
    return this.online.get(clientId);
  }

  /** Takes over a freshly accepted socket. The first frame must be `hello`. */
  accept(socket: WebSocket, userAgent?: string): void {
    let session: Session | undefined;

    const helloTimer = setTimeout(() => {
      this.fail(socket, "timeout", "no hello received", CLOSE_PROTOCOL);
    }, this.helloTimeoutMs);

    // A device that loses power or Wi-Fi never closes its socket, and the operating system
    // can take hours to notice. A ping it has not answered by the next one ends the socket.
    let answered = true;
    let silent = false;
    const pingTimer =
      this.pingIntervalMs > 0
        ? setInterval(() => {
            if (!answered) {
              if (session) this.log(`client ${session.client.id} stopped answering pings`);
              silent = true;
              socket.terminate();
              return;
            }
            answered = false;
            socket.ping();
          }, this.pingIntervalMs)
        : undefined;
    socket.on("pong", () => (answered = true));

    socket.on("message", (data, isBinary) => {
      answered = true;
      if (isBinary) {
        if (!session) this.fail(socket, "bad_message", "hello must come first", CLOSE_PROTOCOL);
        else this.turns.handleAudio(session, data as Buffer);
        return;
      }
      const parsed = parseClientMessage(data.toString());
      if (!parsed.ok) {
        if (session) {
          // Logged too: a refused command.result otherwise shows up only as the command timing out.
          console.warn(`client ${session.client.id} (${session.client.name}) sent a message Axis refused (${data.toString().length} chars): ${clip(parsed.error)}`);
          this.send(session, { t: "error", code: "bad_message", message: clip(parsed.error) });
        } else this.fail(socket, "bad_message", parsed.error, CLOSE_PROTOCOL);
        return;
      }
      const message = parsed.message;

      if (!session) {
        clearTimeout(helloTimer);
        if (message.t !== "hello") {
          this.fail(socket, "bad_message", "hello must come first", CLOSE_PROTOCOL);
          return;
        }
        session = this.handleHello(socket, message, userAgent);
        return;
      }
      this.handleMessage(session, message);
    });

    socket.on("close", () => {
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      if (session && this.online.get(session.client.id) === session) {
        this.online.delete(session.client.id);
        this.sentProfile.delete(session.client.id);
        this.turns.drop(session);
        this.abandonCommands(session);
        this.store.touch(session.client.id);
        this.log(`client ${session.client.id} disconnected`);
        const name = session.client.name;
        this.activity?.state(
          "client",
          session.client.id,
          "offline",
          silent ? `${name} stopped answering (lost power or network?)` : `${name} disconnected`,
          silent ? "warn" : "info",
        );
        this.changed(session.client.id, "offline");
      }
    });

    socket.on("error", () => socket.terminate());
  }

  private handleHello(socket: WebSocket, hello: Extract<ClientMessage, { t: "hello" }>, userAgent?: string): Session | undefined {
    if (!isSupportedProtocolVersion(hello.protocol)) {
      this.fail(socket, "unsupported_protocol", `protocol ${hello.protocol} is not supported`, CLOSE_PROTOCOL);
      return undefined;
    }
    const known = this.store.authenticate(hello.clientId, hello.token);
    if (!known) {
      this.fail(socket, "unauthorized", "unknown client or wrong token", CLOSE_UNAUTHORIZED);
      return undefined;
    }

    // The stored record's type wins: a hello's type is not used (a device not yet updated may give an old name, clienttypes.ts).
    this.store.recordHello(known.id, { version: hello.version, capabilities: hello.capabilities });
    const client = this.withProfileCaps(this.store.getClient(known.id)!);

    const previous = this.online.get(client.id);
    if (previous) {
      this.turns.drop(previous);
      this.abandonCommands(previous);
      this.fail(previous.socket, "busy", "replaced by a newer connection", CLOSE_REPLACED);
    }

    const session: Session = {
      client,
      socket,
      maxFrameBytes: hello.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
      audioBufferMs: hello.audioBufferMs ?? DEFAULT_AUDIO_BUFFER_MS,
      connectedAt: this.now(),
      readings: {},
      readAt: {},
      links: [],
    };
    // Which clients are phones is learned from the page's own browser, for the Away route.
    if (userAgent) this.store.setMeta(`phone:${client.id}`, /iPhone|iPod|Android.*Mobile/i.test(userAgent) ? "1" : "0");
    this.online.set(client.id, session);
    this.log(`client ${client.id} (${client.name}) connected`);
    this.activity?.state("client", client.id, "online", `${client.name} connected (${client.type} ${hello.version})`);

    const settingsVersion = this.store.settingsVersion();
    this.send(session, {
      t: "welcome",
      protocol: PROTOCOL_VERSION,
      clientId: client.id,
      serverTime: this.now(),
      settingsVersion,
    });
    if (hello.settingsVersion !== settingsVersion) this.sendSettings(session);
    this.send(session, { t: "status", upstream: this.upstream });
    for (const listener of this.connectListeners) listener(session);
    this.changed(session.client.id, "online");
    return session;
  }

  private handleMessage(session: Session, message: ClientMessage): void {
    switch (message.t) {
      case "hello":
        this.send(session, { t: "error", code: "bad_message", message: "hello was already sent" });
        return;
      case "ping":
        this.send(session, { t: "pong" });
        return;
      case "settings.get":
        if (message.have !== this.store.settingsVersion()) this.sendSettings(session);
        return;
      case "sense":
        session.readings = { ...session.readings, ...message.readings };
        for (const key of Object.keys(message.readings)) session.readAt[key] = this.now();
        this.changed(session.client.id, "readings");
        this.checkProfile(session);
        return;
      case "inbox.act":
        for (const listener of this.inboxActListeners) listener(session, message.id, message.act);
        return;
      case "gesture":
        for (const listener of this.gestureListeners) listener(session, message.gesture);
        return;
      case "describe": {
        const keys = ["volume", "brightness"];
        const before = JSON.stringify(declaredDefaults(this.store.getSchema(session.client.type), keys));
        this.store.saveSchema(session.client.type, {
          settings: message.settings,
          actions: message.actions,
          links: message.links,
        });
        session.address = message.address;
        session.links = message.links;
        // In quiet hours the volume a device is sent may come from what it declares: a new declaration is applied now.
        if (this.quiet(session.client) && JSON.stringify(declaredDefaults(this.store.getSchema(session.client.type), keys)) !== before) this.sendSettings(session);
        return;
      }
      case "command.result": {
        const wait = this.pending.get(`${session.client.id}:${message.id}`);
        if (!wait) {
          const late = this.late.get(`${session.client.id}:${message.id}`);
          if (late) {
            this.late.delete(`${session.client.id}:${message.id}`);
            console.warn(`client ${session.client.id} (${session.client.name}) answered "${late.name}" ${Date.now() - late.sentAt} ms after it was sent, too late (ok ${message.ok}${message.error ? `: ${message.error}` : ""})`);
          }
          return;
        }
        this.pending.delete(`${session.client.id}:${message.id}`);
        clearTimeout(wait.timer);
        wait.resolve({ ok: message.ok, payload: message.payload, ...(message.data !== undefined ? { data: message.data } : {}), error: message.error });
        return;
      }
      case "answer":
      case "wake":
      case "audio.start":
      case "audio.end":
      case "text":
      case "interrupt":
      case "playback":
        this.turns.handle(session, message);
        return;
    }
  }

  /** Asks a client to carry out a command and waits for its answer. Rejects when it does not answer in time. */
  command(session: Session, name: string, params?: ScalarMap, timeoutMs = 8000, data?: unknown): Promise<CommandOutcome> {
    const id = `k${++this.commandCount}`;
    const key = `${session.client.id}:${id}`;
    return new Promise((resolve, reject) => {
      const sentAt = Date.now();
      const timer = setTimeout(() => {
        this.pending.delete(key);
        this.late.set(key, { name, sentAt });
        if (this.late.size > 50) this.late.delete(this.late.keys().next().value!);
        reject(new Error(`${session.client.name} did not answer "${name}" in ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(key, { resolve, timer });
      this.send(session, { t: "command", id, name, ...(params ? { params } : {}), ...(data !== undefined ? { data } : {}) });
    });
  }

  /** Forgets commands a client will no longer answer. */
  private abandonCommands(session: Session): void {
    const prefix = `${session.client.id}:`;
    for (const [key, wait] of this.pending) {
      if (!key.startsWith(prefix)) continue;
      clearTimeout(wait.timer);
      this.pending.delete(key);
      wait.resolve({ ok: false, error: `${session.client.name} disconnected` });
    }
  }

  private sendSettings(session: Session): void {
    this.refreshCapabilities(session);
    const { profile } = this.profile(session.client);
    const before = this.sentProfile.get(session.client.id);
    this.sentProfile.set(session.client.id, profile);
    this.send(session, { t: "settings", version: this.store.settingsVersion(), values: this.effectiveSettings(session.client) });
    if (before !== undefined && before !== profile) {
      this.log(`${session.client.name}: profile ${before} -> ${profile}`);
      this.changed(session.client.id, "profile");
      for (const listener of this.profileListeners) listener(session, profile, before);
    }
  }

  /**
   * The values a client is sent now: device setting, then the profile, then quiet hours, which stay the hard cap.
   * The hub's `chargeCurrent` goes to every client as it is, whatever the profile.
   */
  effectiveSettings(client: Pick<ClientRecord, "id" | "type">): ScalarMap {
    const schema = this.store.getSchema(client.type);
    const values = withProfile(this.sentSettings(client), this.profile(client).profile, declaredValues(schema), {
      dockChargeLimit: this.dockChargeLimit(),
    }, this.profiles.table());
    values.chargeCurrent = this.chargeCurrent();
    // The device learns what its profile switches off through the same setting as its own switches (never written to its layer).
    const off = this.profileOff(client);
    if (off.length) {
      const own = String(values.capabilitiesOff ?? "").split(",").map((c) => c.trim());
      values.capabilitiesOff = CAPABILITIES.filter((c) => own.includes(c) || off.includes(c)).join(",");
    }
    return withQuiet(values, Date.now(), this.timeZone, declaredDefaults(schema, ["volume", "brightness"]));
  }

  /** The profile a client is on and why (profiles.ts): its `profile` setting, else the battery rule. */
  profile(client: Pick<ClientRecord, "id" | "type">): { profile: ProfileName; reason: ProfileReason } {
    return activeProfile(this.store.resolveSettings(client).profile, this.saver.get(client.id) ?? false, this.profiles.names());
  }

  /** Calls `listener` after a connected client was sent settings under a different profile than before. */
  onProfileChange(listener: (session: Session, profile: ProfileName, before: ProfileName) => void): void {
    this.profileListeners.push(listener);
  }

  /** Applies the battery rule to one client from its fresh readings; sends its settings again when that changes its profile. */
  private checkProfile(session: Session): void {
    const readings = fresh(session, this.now());
    const battery = typeof readings.battery === "number" ? readings.battery : undefined;
    const charging = readings.charging === undefined || readings.charging === null ? undefined : Boolean(Number(readings.charging));
    const id = session.client.id;
    const was = this.saver.get(id) ?? false;
    const now = batterySaver(was, battery, charging, this.powerSaverBelow());
    if (now === was) return;
    this.saver.set(id, now);
    const note = `${session.client.name}: battery ${battery ?? "unknown"}%${charging ? ", charging" : ""}: power saver ${now ? "on" : "off"} by the battery rule`;
    this.activity?.note("settings", id, note);
    // A manual choice is not changed by the rule: nothing new to send then.
    if (this.profile(session.client).reason !== "manual") {
      this.store.touchSettings();
      this.sendSettings(session);
    }
  }

  /** The battery rule again for every connected client: readings go stale and the threshold can change. */
  checkProfiles(): void {
    for (const session of this.online.values()) this.checkProfile(session);
  }

  /**
   * The settings as a device is sent them, before quiet hours: the shared listening defaults (`sentDefaults`) beneath
   * the stored layers, so every client listens by the same numbers without holding its own.
   */
  sentSettings(client: Pick<ClientRecord, "id" | "type">): ScalarMap {
    const values: ScalarMap = { ...sentDefaults(), ...this.store.resolveSettings(client) };
    // Settings only Axis's own pages read never reach a device, so no firmware or app is told anything new.
    for (const key of SERVER_ONLY_KEYS) delete values[key];
    return values;
  }

  /** True when this client is in its quiet hours right now. */
  quiet(client: Pick<ClientRecord, "id" | "type">): boolean {
    return isQuiet(this.store.resolveSettings(client), Date.now(), this.timeZone);
  }

  /**
   * Notices quiet hours starting or ending for any connected client and sends the settings again,
   * since the volume and brightness a device is sent depend on it. Called once a minute.
   */
  checkQuiet(): void {
    let changed = false;
    for (const session of this.online.values()) {
      const now = this.quiet(session.client);
      if (this.wasQuiet.get(session.client.id) !== now) {
        // The first look at a client is not a change: it was sent the right settings when it connected.
        if (this.wasQuiet.has(session.client.id)) {
          changed = true;
          this.log(`${session.client.name}: quiet hours ${now ? "began" : "ended"}`);
          this.activity?.note("settings", session.client.id, `${session.client.name}: quiet hours ${now ? "began" : "ended"}`);
        }
        this.wasQuiet.set(session.client.id, now);
      }
    }
    if (changed) {
      this.store.touchSettings();
      this.pushSettings();
    }
    this.checkProfiles();
  }

  /**
   * After an admin switched capabilities off or on again for `client` (its record already stored): a live session
   * goes by the new record from now on, the device is sent its settings (`capabilitiesOff`), and a question it can
   * no longer show is put to another client.
   */
  capabilitiesChanged(client: ClientRecord): void {
    const session = this.online.get(client.id);
    if (session) this.adoptCapabilities(session, this.withProfileCaps(client));
    this.pushSettings((c) => c.id === client.id);
  }

  /** The capabilities the active profile switches off for `client` (its name list, whether or not the device reports them). */
  private profileOff(client: Pick<ClientRecord, "id" | "type">): Capability[] {
    const list = this.profiles.table()[this.profile(client).profile]?.capabilitiesOff ?? [];
    return CAPABILITIES.filter((c) => list.includes(c));
  }

  /**
   * The record with the active profile's switches applied: `capabilities` is what the device reports less its own
   * switches less the profile's; `profileOff` is what the profile took away (only what was on); `reported` and `off` stay.
   */
  withProfileCaps(client: ClientRecord): ClientRecord {
    const profileOff = this.profileOff(client).filter((c) => client.capabilities.includes(c));
    return { ...client, capabilities: client.capabilities.filter((c) => !profileOff.includes(c)), profileOff };
  }

  /** Makes a live session go by `client`'s capabilities, moving a question it can no longer answer (see capabilitiesChanged). */
  private adoptCapabilities(session: Session, client: ClientRecord): void {
    const lostScreen = session.client.capabilities.includes("screen") && !client.capabilities.includes("screen");
    // Without touch a question waiting on a tap is moved too, unless a microphone can still answer it.
    const lostTap = canTap(session.client.capabilities) && !canTap(client.capabilities) && !client.capabilities.includes("mic");
    session.client = client;
    if (lostScreen || lostTap) this.turns.moveAsk(session, (choices, silent) => this.answerableElsewhere(session, choices, silent));
  }

  /** Re-reads the stored record and the profile in force; a session whose capabilities differ goes by the new ones. */
  private refreshCapabilities(session: Session): void {
    const stored = this.store.getClient(session.client.id);
    if (!stored) return;
    const next = this.withProfileCaps(stored);
    const now = session.client;
    if (next.capabilities.join() === now.capabilities.join() && (next.profileOff ?? []).join() === (now.profileOff ?? []).join() && next.off.join() === now.off.join()) return;
    this.adoptCapabilities(session, next);
  }

  /**
   * Where a question taken off `from` can be answered: another client by voice or by a tap, else `from` itself by
   * voice. A silent one (an approval) needs a tappable screen.
   */
  private answerableElsewhere(from: Session, choices: number, silent: boolean): Session | undefined {
    const can = (s: Session) =>
      silent ? canTap(s.client.capabilities) : s.client.capabilities.includes("mic") || (choices > 0 && canTap(s.client.capabilities));
    const others = [...this.online.values()].filter((s) => s !== from && can(s));
    return others.find((s) => s.client.capabilities.includes("speaker")) ?? others[0] ?? (!silent && from.client.capabilities.includes("mic") ? from : undefined);
  }

  /** Pushes current settings to every connected client a change could affect. */
  pushSettings(filter?: (client: ClientRecord) => boolean): void {
    for (const session of this.online.values()) {
      if (!filter || filter(session.client)) this.sendSettings(session);
    }
    for (const listener of this.settingsListeners) listener();
  }

  /** Called after settings have gone out to clients, so anything derived from them can follow. */
  onSettingsPushed(listener: () => void): void {
    this.settingsListeners.push(listener);
  }

  /** Records upstream health and tells connected clients when it changes. */
  setUpstream(upstream: Status["upstream"]): void {
    const names = { openclaw: "Agent", stt: "Speech recognition", tts: "Speech synthesis" } as const;
    for (const key of ["openclaw", "stt", "tts"] as const) {
      const state = upstream[key];
      this.activity?.state("service", key, state, `${names[key]} ${state}`, state === "down" ? "bad" : "info");
    }
    const changed = JSON.stringify(upstream) !== JSON.stringify(this.upstream);
    this.upstream = upstream;
    if (!changed) return;
    for (const session of this.online.values()) this.send(session, { t: "status", upstream });
  }

  /** Drops a client's connection, for example after it was removed. */
  disconnect(clientId: string): void {
    const session = this.online.get(clientId);
    if (!session) return;
    this.online.delete(clientId);
    this.turns.drop(session);
    this.abandonCommands(session);
    this.fail(session.socket, "unauthorized", "client was removed", CLOSE_REMOVED);
    this.changed(clientId, "offline");
  }

  closeAll(): void {
    this.turns.stop();
    for (const session of this.online.values()) session.socket.close(1001, "server shutting down");
    this.online.clear();
  }

  send(session: Session, message: ServerMessage): void {
    this.remember(session.client.id, message);
    this.sendTo(session.socket, message);
  }

  /**
   * Keeps the words a client was last sent, so the admin page can show what is on its screen. Held in
   * memory only and dropped when the client goes: nothing said is ever written to disk.
   */
  private remember(clientId: string, message: ServerMessage): void {
    if (message.t === "transcript") this.screens.set(clientId, { heard: message.text, said: "", at: Date.now() });
    else if (message.t === "reply.text") {
      const now = this.screens.get(clientId) ?? { heard: "", said: "", at: 0 };
      // Pieces arrive a sentence at a time; the final message carries the whole reply.
      const said = message.final ? message.text || now.said : `${now.said}${message.text}`;
      this.screens.set(clientId, { heard: now.heard, said: said.slice(0, 2000), at: Date.now() });
    } else if (message.t === "turn" && message.state === "listening") this.screens.delete(clientId);
  }

  /** Changes the clock quiet hours are told by, and looks at once whether that starts or ends any. */
  setTimeZone(timeZone: string): void {
    this.timeZone = timeZone;
    this.checkQuiet();
  }

  /** Deletes the words kept for the admin page's device sketch: those past their minute, or all of them. */
  forgetScreens(all = false): void {
    for (const [clientId, screen] of this.screens) {
      if (all || Date.now() - screen.at >= 60_000) this.screens.delete(clientId);
    }
  }

  /** The words each connected client was sent in the last minute: what it heard and what it was told. */
  showing(): Record<string, { heard: string; said: string; at: number }> {
    const out: Record<string, { heard: string; said: string; at: number }> = {};
    for (const [clientId, screen] of this.screens) {
      if (this.online.has(clientId) && Date.now() - screen.at < 60_000) out[clientId] = screen;
    }
    return out;
  }

  sendBinary(session: Session, data: Buffer): void {
    if (session.socket.readyState !== session.socket.OPEN) return;
    session.socket.send(data, { binary: true });
  }

  private sendTo(socket: WebSocket, message: ServerMessage): void {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(encodeServerMessage(message));
  }

  private fail(socket: WebSocket, code: ErrorCode, message: string, closeCode: number): void {
    this.sendTo(socket, { t: "error", code, message: clip(message), fatal: true });
    socket.close(closeCode, code);
  }
}

function clip(text: string): string {
  return text.length > 256 ? `${text.slice(0, 253)}...` : text;
}
