import { sentDefaults } from "./schema.js";
import { DESKTOP_TYPE, DesktopApp, MACOS_DESKTOP_TYPE } from "./desktopapp.js";
import { QUEST_TYPE, QuestApp } from "./questapp.js";
import { titleFrom } from "./background.js";
import { FirmwareStore, updateParams } from "./firmware.js";
import { Rollouts } from "./rollout.js";
import { Devices } from "./deviceinfo.js";
import { importBundledFirmware } from "./bundled.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { CLIENT_SOCKET_PATH } from "@vortex-axis/protocol";
import { Activity } from "./activity.js";
import { BoardInbox } from "./boardinbox.js";
import { Backup } from "./backup.js";
import { NODE_COMMANDS, NODE_TOOLS, createInvokeHandler } from "./commands.js";
import { Timers } from "./timers.js";
import { Reminders } from "./reminders.js";
import { ToolAccess } from "./tools.js";
import { HookSources } from "./hooks.js";
import { AXIS_COMMIT, AXIS_VERSION } from "./version.js";
import { WakeWordStore, WakeWordSync } from "./wakewords.js";
import type { Config } from "./config.js";
import { GatewayClient } from "./gateway/client.js";
import type { LinkOptions } from "./gateway/link.js";
import { Delivery } from "./delivery.js";
import { HomeAssistant } from "./homeassistant.js";
import { applySavedHubSettings } from "./hubconfig.js";
import { Live } from "./live.js";
import { Voiceprints } from "./voiceprint.js";
import { createHttpHandler } from "./http.js";
import { AgentAsks } from "./agentasks.js";
import { AskLight } from "./asklight.js";
import { Desktops } from "./desktop.js";
import { CardMirror } from "./cards.js";
import { RealtimeTalk } from "./talk.js";
import { Attachment } from "./attach.js";
import { SelfCheck } from "./selfcheck.js";
import { Progress } from "./progress.js";
import { Background } from "./background.js";
import { LiveActivities } from "./liveactivity.js";
import { MediaStore, Pictures, type PicturePort } from "./media.js";
import { fitToJpeg } from "./fit.js";
import { Shows, type SourceDeps } from "./show.js";
import { PushService } from "./push.js";
import { canTap, Hub, type Session } from "./hub.js";
import { OAuth } from "./oauth.js";
import { Store } from "./store.js";
import { isSilent, type Services } from "./turns.js";
import { applyRuntimeConfig, loadRuntimeConfig } from "./upstream.js";

export interface App {
  store: Store;
  activity: Activity;
  hub: Hub;
  /** The OpenClaw gateway link. It exists even when another agent answers turns. */
  gateway: GatewayClient;
  timers: Timers;
  reminders: Reminders;
  desktops: Desktops;
  /** Gets agent-started speech to a client by whatever route it has: live, by notification, or kept for later. */
  delivery: Delivery;
  push: PushService;
  /** Copies the data folder to the backup folder on a schedule, when one is set up. */
  backup: Backup;
  /** Long work agents are doing, shown on the screens. */
  progress: Progress;
  /** Which tools agents have, and the tokens that let a harness in by MCP. */
  tools: ToolAccess;
  /** Webhook sources and the rules a posted notification goes through. */
  hooks: HookSources;
  /** What is happening now, for the admin page's Live view: turns, wake words and tool calls. */
  live: Live;
  /** Pictures put on screens by the show tool and the admin page. */
  shows: Shows;
  server: Server;
  /** Port actually bound, useful when the configured port is 0. */
  port: number;
  close(): Promise<void>;
}

export { AXIS_VERSION };

/**
 * Evens out a service's status checks: a service that was up is called down
 * only after two missed checks in a row. One slow answer, such as when this
 * machine is busy, is not the service going away.
 */
export function steadyStatus(): (checked: "up" | "down") => "up" | "down" {
  let shown: "up" | "down" | undefined;
  let misses = 0;
  return (checked) => {
    misses = checked === "up" ? 0 : misses + 1;
    if (checked === "up" || shown !== "up" || misses >= 2) shown = checked;
    return shown;
  };
}

export interface StartOptions {
  log?: (line: string) => void;
  /** Stand-ins for upstream clients, for tests. A stand-in is never replaced by saved settings. */
  services?: Services;
  /** Delays for the gateway link, for tests. */
  gatewayTiming?: LinkOptions["timing"];
}

/** Wires the store, the hub and the HTTP server together and starts listening. */
export async function startApp(config: Config, options: StartOptions = {}): Promise<App> {
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const store = new Store(config.dataDir);
  // What an admin saved on the Integrations page wins over the environment, from here on.
  applySavedHubSettings(store, config);
  // A built-in default that is sent to devices changed with this version of Axis: devices that already hold the
  // settings' version number would not ask again, so it moves on.
  const defaults = JSON.stringify(sentDefaults());
  if (store.getMeta("sentDefaults") !== defaults) {
    store.touchSettings();
    store.setMeta("sentDefaults", defaults);
  }
  const activity = new Activity(store, { retentionMs: config.activityDays * 86_400_000 });
  activity.start();

  // The gateway's two links each get an uptime timeline.
  const LINK_NAMES = { operator: "Gateway turn link", node: "Gateway command link" } as const;
  const recordLinks = () => {
    const status = gateway.status();
    for (const key of ["operator", "node"] as const) {
      const state = status[key].state;
      const bad = state === "auth_failed" || state === "unreachable";
      const detail = status[key].error ? `: ${status[key].error}` : "";
      activity.state("service", key, state, `${LINK_NAMES[key]} ${state.replace(/_/g, " ")}${bad ? detail : ""}`, bad ? "bad" : state === "connected" ? "info" : "warn");
    }
  };

  const gateway = new GatewayClient({
    store,
    url: config.gateway.url,
    agentId: config.gateway.agentId,
    sessionKey: config.gateway.sessionKey,
    displayName: config.gateway.displayName,
    version: AXIS_VERSION,
    commands: [...NODE_COMMANDS],
    tools: NODE_TOOLS.filter((tool) => !tool.mcpOnly),
    log,
    onStateChange: () => {
      recordLinks();
      void checkHealth();
    },
    ...(options.gatewayTiming ? { timing: options.gatewayTiming } : {}),
  });

  // One object for the life of the process: the turn logic reads it on every
  // turn, so a settings change takes effect without a restart.
  const services: Services = {};
  // Which of the agent's conversations the devices are heard in: Axis's own, unless a person pointed them at another.
  const homeSession = () => (gateway.agentId() ? `agent:${gateway.agentId()}:${config.gateway.sessionKey}` : undefined);
  const attachment: Attachment = new Attachment({
    source: gateway,
    store,
    // By its whole key when the agent is known, and by its name otherwise: whichever agent it belongs to, it is Axis's own.
    isHome: (key) => key === homeSession() || key === config.gateway.sessionKey || key.endsWith(`:${config.gateway.sessionKey}`),
    // A realtime voice session belongs to one conversation: the next thing said opens one in the new place.
    onChange: () => talk.stop(),
  });
  gateway.setElsewhere(() => attachment.sessionKey());
  // The gateway's realtime voice, for devices set to it. It talks in the same conversation as typed and spoken turns,
  // and only while the agent is an OpenClaw gateway that Axis is connected to.
  const talk = new RealtimeTalk({
    source: gateway,
    available: () => services.agent === gateway && gateway.status().operator.state === "connected",
    sessionKey: () => attachment.current()?.sessionKey ?? homeSession(),
    provider: process.env.AXIS_TALK_PROVIDER || undefined,
    log,
  });
  // Set once: nothing that reloads the other services touches it.
  services.talk = talk;
  const reloadServices = () => {
    applyRuntimeConfig(services, loadRuntimeConfig(store, config), gateway, config.gateway.sessionKey, log);
    Object.assign(services, options.services);
    void checkHealth();
  };

  const live = new Live();
  const voices = new Voiceprints({ store, service: () => services.voiceprint, sessionKey: config.gateway.sessionKey });
  const hub = new Hub({
    store,
    live,
    voices,
    helloTimeoutMs: config.helloTimeoutMs,
    pingIntervalMs: config.pingIntervalMs,
    services,
    wakeWindowMs: config.wakeWindowMs,
    // Read at each wake, so a margin saved on the Wake words page applies at once.
    wakeMargin: () => config.wakeMargin,
    maxUtteranceMs: config.maxUtteranceMs,
    maxHoldUtteranceMs: config.maxHoldUtteranceMs,
    outputHoldMs: config.outputHoldMs,
    timeZone: config.timeZone,
    // Read at each check, so a level saved on the Integrations page applies with the next readings.
    powerSaverBelow: () => config.powerSaverBelow,
    dockChargeLimit: () => config.dockChargeLimit,
    chargeCurrent: () => config.chargeCurrent,
    // Read at each turn, so the switch on the Speech settings applies at once.
    realtimeFallback: () => loadRuntimeConfig(store, config).speech.realtimeFallback,
    activity,
    log,
  });
  const desktopApp = new DesktopApp(config.dataDir, hub, log, config.bundledDir);
  const questApp = new QuestApp(config.dataDir, hub, log, config.bundledDir);
  // Firmware a release image came with, onto the shelves (only when newer than what is there).
  const firmwareStore = new FirmwareStore(config.dataDir);
  importBundledFirmware(config.bundledDir, firmwareStore, log);
  // The same builds the admin page's attention list compares against: the shelf's current one, or the Quest app.
  const devices = new Devices(store, hub, (type) => (type === QUEST_TYPE ? questApp.build()?.version : firmwareStore.info(type)?.version));
  // "Update all" for boards: one first, the rest once it is proven. Computers and headsets update themselves.
  const rollouts = new Rollouts({
    client: (id) => store.getClient(id),
    clientIds: () => store.listClients().map((client) => client.id),
    session: (id) => hub.session(id),
    busy: (id) => hub.doing().some((now) => now.clientId === id),
    target: (type) => (type === QUEST_TYPE || type === DESKTOP_TYPE || type === MACOS_DESKTOP_TYPE ? undefined : firmwareStore.info(type)?.version),
    send: async (id) => {
      const session = hub.session(id);
      const info = session ? firmwareStore.info(session.client.type) : undefined;
      if (!session || !info) throw new Error(session ? "no build is held for it" : "it went offline");
      const outcome = await hub.command(session, "update", updateParams(info));
      if (!outcome.ok) throw new Error(outcome.error ?? "refused");
    },
    note: (subject, text, level) => activity.note("admin", subject === "rollout" ? "" : subject, text, level),
    load: () => store.getMeta("rollout"),
    save: (json) => store.setMeta("rollout", json),
  });
  devices.useAttention((id) => rollouts.attention(id));
  const desktops = new Desktops(hub, store, Date.now, {}, () => config.desktopBlocked);
  const timers = new Timers({
    store,
    hub,
    activity,
    log,
    // A timer's task, when it is due: the agent is given it as a turn of its own, and answers on that device.
    runTask: async (session, timer) => {
      const minutes = Math.max(1, Math.round((Date.now() - timer.createdAt) / 60_000));
      const ago = minutes >= 120 ? `${Math.round(minutes / 60)} hours` : `${minutes} minute${minutes === 1 ? "" : "s"}`;
      const rule = timer.mayAct
        ? "The user allowed this task to click and type on their computer."
        : "Nobody is watching: on the user's computer you may look but not click, type or change anything. If acting is what it takes, say what you found and what you would do.";
      const words =
        `[scheduled task: the user asked for this ${ago} ago and is not asking anything now. ${rule} ` +
        `Do it, then say the result in a sentence or two. If there is nothing worth telling them, answer NO_REPLY.] ${timer.task}`;
      // Without the person's leave, computers are look-only while it runs: also for a while after a long
      // run was handed over to go on in the background.
      const release = timer.mayAct ? () => {} : desktops.holdLookOnly(`the scheduled task "${timers.name(timer)}" was not allowed to act on a computer`);
      let later = false;
      try {
        // What it is called when its answer is spoken: its label, or the start of what was asked.
        later = (await hub.task(session, words, timer.label || titleFrom(timer.task ?? ""))).handedOver;
      } finally {
        if (later) setTimeout(release, 15 * 60_000).unref();
        else release();
      }
    },
  });
  const wakeWords = new WakeWordStore(config.dataDir);
  const wakeWordSync = new WakeWordSync(wakeWords, store, hub);
  // Browsers that allowed notifications are reached through their push service when their page is closed.
  // The push service wants a way to contact the sender: the public address when there is one.
  const push = new PushService(store, config.publicHosts[0] ? `https://${config.publicHosts[0]}` : "mailto:vortex-axis@localhost", log);
  const delivery = new Delivery({
    hub,
    store,
    push,
    holdMs: config.messageHoldMs,
    note: (clientId, text, level) => {
      log(text);
      activity.note("message", clientId, text, level ?? "info");
    },
  });
  // Questions sent as notifications before a restart can no longer be answered: recorded as missed.
  delivery.startup();
  // Permission questions put to a device are kept as ask notifications too; keeping one never loses the answer.
  desktops.recordAsk = (client, question, choices, result) => void delivery.recordAsk(client, question, choices, result, { sourceName: "permission" });
  desktops.onRecordFailure = (client, error) => activity.note("agent", client.id, `A permission answer from ${client.name} could not be recorded: ${error.message}`, "warn");
  // One function carries out every tool call, whichever door it came in by: the OpenClaw node here, MCP in http.ts.
  // A phone is told about a task only while the person is away from the screens: Home Assistant says so.
  const tellPhones = (title: string, body: string, tag: string) => {
    if (!hub.isAway()) return;
    const phone = hub.awayPhone();
    if (phone) push.notify(phone.id, { title, body, tag }).catch(() => undefined);
  };
  // Every phone that is not open on a screen, away or not; how many were sent. For what must not wait for the person to leave.
  const notifyAll = async (title: string, body: string, tag: string): Promise<number> => {
    let sent = 0;
    for (const id of store.pushClientIds()) {
      if (hub.session(id)) continue;
      // Phones only: not any browser that once subscribed.
      const client = store.getClient(id);
      if (!client || !hub.isPhone(client)) continue;
      if ((await push.notify(id, { title, body, tag }).catch(() => "failed")) === "sent") sent++;
    }
    return sent;
  };
  const progress = new Progress(hub, {
    // Sent even when a phone also shows it as a live activity: tapping this notification opens the installed web app,
    // which tapping the activity cannot.
    onBlocked: (task) => tellPhones(`${task.title}: needs you`, task.note || "The agent is waiting for you.", `task-${task.id}`),
    onEnd: (task, ending) => {
      const at = Date.now();
      activity.task({
        at,
        taskId: task.id,
        title: task.title,
        note: task.note,
        ...(task.done !== undefined ? { done: task.done } : {}),
        ...(task.total !== undefined ? { total: task.total } : {}),
        ending,
        startedAt: task.startedAt,
      });
      background.ended(task, ending);
      if (ending !== "done") return;
      const minutes = Math.max(1, Math.round((at - task.startedAt) / 60_000));
      tellPhones(`${task.title} done`, task.note || `Finished in ${minutes} min.`, `task-${task.id}`);
    },
  });
  progress.start();
  // Wall-clock reminders: said wherever the person is when they are due. They are not timers and nothing counts down.
  const reminders = new Reminders({
    store,
    hub,
    delivery,
    progress,
    activity,
    log,
    timeZone: () => config.timeZone,
    tellPhones,
    notifyAll,
    // The stored words go back to the agent later, so they are framed as words to pass on, with no tools,
    // and computers stay look-only for the turn. Never `mayAct`.
    runLine: async (session, reminder, late) => {
      const words =
        `[reminder: the user asked to be reminded of this now and is not asking anything. Say it to them in one short natural sentence and nothing else. ` +
        `Do not use tools. Never answer NO_REPLY.${late ? ` It is ${late} past its time; say so.` : ""}] ${reminder.text.replace(/[\[\]]/g, "")}`;
      const release = desktops.holdLookOnly("a reminder was being said");
      let later = false;
      try {
        const result = await hub.task(session, words, titleFrom(reminder.text), { plain: true });
        later = result.handedOver;
        return result;
      } finally {
        if (later) setTimeout(release, 15 * 60_000).unref();
        else release();
      }
    },
  });
  // Pictures agent replies come with: fetched from the gateway, kept a day, sent to screens that show them.
  const mediaStore = new MediaStore();
  const pictures = new Pictures({
    store: mediaStore,
    port: hub as unknown as PicturePort,
    fetch: () => (services.agent?.fetchMedia ? (media) => services.agent!.fetchMedia!(media) : undefined),
    fit: (bytes, mime, box) => fitToJpeg(bytes, mime, box),
    log,
  });
  hub.usePictures(pictures);
  // Pictures put on a screen by the show tool or the admin page, and where they may come from.
  const shows = new Shows({
    pictures,
    media: mediaStore,
    session: (id) => hub.session(id),
    send: (session, message) => hub.send(session as Session, message),
    thumb: async (bytes, mime) => (await fitToJpeg(bytes, mime, { width: 96, height: 96, quality: 70 })).jpeg,
    note: (id, text) => activity.note("client", id, text),
  });
  const pictureSource: SourceDeps = {
    gatewayHost: () => {
      try {
        const url = gateway.url();
        return url ? new URL(url).hostname.replace(/^\[|\]$/g, "") : undefined;
      } catch {
        return undefined;
      }
    },
    fromGateway: async (path, maxBytes) => {
      const target = await gateway.target().catch(() => undefined);
      return gateway.fetchMedia({ source: path, ...(target ? { sessionKey: target.sessionKey, agentId: target.agentId } : {}) }, maxBytes);
    },
  };
  // A run the device stopped waiting for is followed here, shown as a task, and its answer said when it comes.
  const background: Background = new Background({
    pictures: (clientId, media) => pictures.show(media, { clientId, turnId: `say-${Date.now().toString(36)}`, orAnywhere: true }),
    progress,
    deliver: async (clientId, text) => {
      const meta = { source: "agent" as const, sourceName: "background" };
      try {
        // Away: the closed phone; else the device last spoken to.
        return await delivery.routeNotice({}, text, false, meta);
      } catch (error) {
        // Nobody to say it to now: kept for the device that asked, for when it is back.
        activity.note("agent", clientId, `A long run's answer could not be said now (${(error as Error).message}): kept for the device that asked`);
        const client = store.getClient(clientId);
        if (client) return delivery.sayTo(client, text, false, meta);
      }
    },
    // The agent answering turns stops its own runs.
    abort: async (run) => services.agent?.abortRun?.(run),
    isSilent,
    log,
  });
  if (config.handoverMs > 0) hub.useBackground(background, `${config.gateway.sessionKey}-busy`, config.handoverMs);
  // An OpenClaw agent's own step list reaches the screens with no tool call.
  // What such an agent waits on the person for, a question or an approval, is put to them on a device;
  // or, while Home Assistant says they are away, on a phone that takes notifications.
  const asks: AgentAsks = new AgentAsks({
    source: gateway,
    questions: () => config.mirrorQuestions,
    approvals: () => config.mirrorApprovals,
    listening: () => gateway.status().watch?.missing.includes("operator.questions") === false,
    onChange: (sessionKey) => cards.refresh(sessionKey),
    onWaiting: () => askLight.refresh(),
    log,
    note: (text) => activity.note("agent", "", text, "info"),
    route: {
      ask: async ({ question, choices, timeoutMs, silent, signal }) => {
        // The same Away choice as every notice (Delivery.awayPhone); a question also needs choices to offer there.
        const where = hub.pickDestination({}, true);
        const phone = "push" in where ? where.push : undefined;
        if (phone && delivery.canAskByNotification(phone, choices)) {
          return delivery.askByNotification(phone, question, choices, timeoutMs, { source: "ask", sourceName: "agent-ask" });
        }
        let session;
        try {
          session = hub.pickOutput({});
        } catch {
          return undefined;
        }
        const caps = session.client.capabilities;
        if (!caps.includes("mic") && !(choices.length && canTap(caps))) return undefined;
        // A choice to tap needs a tappable screen; without one an approval cannot be given here at all.
        if (silent && !canTap(caps)) return undefined;
        const result = await hub.ask(session, question, choices, timeoutMs, { silent, signal });
        // Kept as an ask notification; not being able to keep it must not lose the answer.
        try {
          delivery.recordAsk(session.client, question, choices, result, { sourceName: "agent-ask" });
        } catch (error) {
          activity.note("agent", session.client.id, `The answer from ${session.client.name} could not be recorded: ${(error as Error).message}`, "warn");
        }
        return result;
      },
    },
  });
  // Screens glow blue while a question waits for the person somewhere they are not showing it.
  const askLight: AskLight = new AskLight(hub, () => asks.unshown());
  const cards: CardMirror = new CardMirror({ source: gateway, progress, enabled: () => config.mirrorCards, waitingOn: (sessionKey) => asks.waitingOn(sessionKey), log });
  cards.start();
  // Whether the gateway still offers what all of the above lean on: asked whenever the link comes up.
  const selfCheck = new SelfCheck({
    source: gateway,
    connected: () => services.agent === gateway && gateway.status().operator.state === "connected",
    features: {
      cards: () => config.mirrorCards,
      questions: () => config.mirrorQuestions,
      approvals: () => config.mirrorApprovals,
      realtime: () => store.getLayer("global", "").voiceMode === "realtime" || store.listClients().some((client) => store.getLayer("device", client.id).voiceMode === "realtime"),
      toolIcons: () => store.getLayer("global", "").toolIcons !== "off",
    },
    sessionKey: () => (gateway.agentId() ? `agent:${gateway.agentId()}:${config.gateway.sessionKey}` : undefined),
    log,
    onChange: (check, was) =>
      activity.note("service", "openclaw", check.state === "problem" ? `${check.label} stopped working: ${check.detail}` : `${check.label} is working again`, check.state === "problem" ? "bad" : "info"),
  });
  let checkTimer: NodeJS.Timeout | undefined;
  gateway.onEvent((event) => {
    // The operator link has just come up: a moment for it to settle, then look.
    if (event !== "watch.connected") return;
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => void selfCheck.run().catch(() => undefined), 1500);
    checkTimer.unref();
  });
  /** The scopes Axis asks the gateway for beyond its own turns, by what is switched on. */
  const watchGateway = () =>
    gateway.watch([...(config.mirrorQuestions ? ["operator.questions"] : []), ...(config.mirrorApprovals ? ["operator.approvals"] : [])]);
  const tools = new ToolAccess(store, activity);
  const hooks = new HookSources(store, activity, {
    knownLocation: (name) => store.listClients().some((client) => String(hub.effectiveSettings(client).location ?? "").toLowerCase() === name.toLowerCase()),
    route: (target, text, urgent, meta) => delivery.routeNotice(target, text, urgent, meta),
    reachable: (client) => Boolean(hub.session(client.id)) || Boolean(push?.has(client.id)),
    agent: () => services.agent,
    sessionKey: config.gateway.sessionKey,
  });
  // Every call shows on the Live page, a refused one too, so what an agent says it did can be checked.
  const invoke = live.recordTools(
    tools.guard(
      createInvokeHandler({ hub, store, devices, timers, reminders, timeZone: () => config.timeZone, delivery, shows, pictureSource, progress, attachment, desktops, activity, pairingCodeTtlMs: config.pairingCodeTtlMs, version: AXIS_VERSION, startedAt, hookAgentBusy: () => hooks.agentBusy(), inboxOnBoards: (target) => boardInbox.show(target) }),
    ),
    (command) => (command === "system.notify" ? "vortex_axis_say (notify)" : (NODE_TOOLS.find((t) => t.command === command)?.name ?? command)),
  );
  gateway.onInvokeCommand(invoke);

  // A service that is not configured counts as down, so clients can say so.
  const sttStatus = steadyStatus();
  const ttsStatus = steadyStatus();
  async function checkHealth(): Promise<void> {
    const check = (service: { healthy(): Promise<boolean> } | undefined) =>
      service ? service.healthy().then((ok) => (ok ? "up" : "down") as "up" | "down") : Promise.resolve("down" as const);
    const [openclaw, stt, tts] = await Promise.all([check(services.agent), check(services.stt), check(services.tts)]);
    hub.setUpstream({ openclaw, stt: services.stt ? sttStatus(stt) : stt, tts: services.tts ? ttsStatus(tts) : tts });
  }
  applyRuntimeConfig(services, loadRuntimeConfig(store, config), gateway, config.gateway.sessionKey, log);
  Object.assign(services, options.services);

  let homeAssistant: HomeAssistant | undefined;
  // Tasks and timers on phones, by way of Home Assistant; only with its link set up and the switch on.
  const liveActivities = new LiveActivities({
    store,
    enabled: () => config.liveActivities && Boolean(config.homeAssistant),
    publish: (message) => homeAssistant?.publishLive(message) ?? false,
    tasks: () => progress.list().filter((t) => !t.notice),
    timers: () => timers.list(),
    reminders: () => reminders.live(),
    timeZone: () => config.timeZone,
    url: () => (config.publicHosts[0] ? `https://${config.publicHosts[0]}/` : undefined),
    log,
  });
  const syncLive = () => {
    try {
      liveActivities.sync();
    } catch (error) {
      log(`live activities: ${(error as Error).message}`);
    }
  };
  progress.onChange(syncLive);
  timers.onChange(syncLive);
  reminders.onChange(syncLive);
  const startHomeAssistant = () => {
    homeAssistant?.stop();
    homeAssistant = config.homeAssistant
      ? new HomeAssistant({ ...config.homeAssistant, hub, store, delivery, version: AXIS_VERSION, onLiveAck: (payload) => liveActivities.acknowledged(payload), log })
      : undefined;
    homeAssistant?.start();
  };
  startHomeAssistant();
  const boardInbox = new BoardInbox(hub, store, { note: (kind, subject, text, level) => activity.note(kind, subject, text, level) });
  boardInbox.start();
  hub.onInboxAct((session, id, act) => boardInbox.act(session, id, act));
  hub.onGesture((session, gesture) => homeAssistant?.gesture(session.client.id, gesture));
  // A swipe down on a device puts away the tasks that are finished, on every screen.
  hub.onGesture((session, gesture) => {
    if (gesture !== "swipe_down") return;
    const gone = progress.clearDone();
    if (gone) activity.note("task", session.client.id, `${gone} finished task${gone === 1 ? "" : "s"} put away with a swipe on ${session.client.name}`);
  });

  let sentDockLimit = config.dockChargeLimit;
  let sentChargeCurrent = config.chargeCurrent;
  /** Carries a change made on the Integrations page, already written into `config`, to the parts that use it. */
  const applyHubSettings = (changed: { mqtt: boolean }) => {
    hub.setTimeZone(config.timeZone);
    reminders.rezone();
    hub.checkProfiles();
    // A new Dock charge limit goes to the devices on Dock at once.
    if (config.dockChargeLimit !== sentDockLimit) {
      sentDockLimit = config.dockChargeLimit;
      store.touchSettings();
      hub.pushSettings((client) => hub.profile(client).profile === "dock");
    }
    // A new charge current goes to every device at once.
    if (config.chargeCurrent !== sentChargeCurrent) {
      sentChargeCurrent = config.chargeCurrent;
      store.touchSettings();
      hub.pushSettings();
    }
    activity.setRetention(config.activityDays * 86_400_000);
    delivery.setHoldMs(config.messageHoldMs);
    if (changed.mqtt) startHomeAssistant();
    syncLive();
    watchGateway();
  };

  // OAuth for the MCP door; expired codes and tokens are purged on the timer below.
  const oauth = new OAuth(store);

  // Words kept in memory for the admin page are deleted when their time is up, not only hidden.
  const forgetTimer = setInterval(() => {
    live.forgetOldWords();
    oauth.purge();
    hub.forgetScreens();
    delivery.prune();
  }, 60_000);
  forgetTimer.unref();

  // Quiet hours begin and end on the clock, not on an edit, so somebody has to look.
  const quietTimer = setInterval(() => hub.checkQuiet(), 60_000);
  quietTimer.unref();
  hub.onConnect(() => hub.checkQuiet());
  const stopDesktopUpdates = desktopApp.start();
  const stopQuestUpdates = questApp.start();

  const backup = new Backup({ store, config, activity, log });
  backup.start();

  let healthTimer: NodeJS.Timeout | undefined;
  if (config.healthIntervalMs > 0) {
    void checkHealth();
    healthTimer = setInterval(() => void checkHealth(), config.healthIntervalMs);
    healthTimer.unref();
  }

  const server = createServer(
    createHttpHandler({ oauth, shows, pictureSource, desktopApp, questApp, rollouts, devices, desktops, mediaStore, liveActivities, voices, attachment, selfCheck, talk, config, store, hub, gateway, activity, live, homeAssistant: () => homeAssistant, applyHubSettings, backup, tools, hooks, invoke, progress, timers, reminders, wakeWords, wakeWordSync, push, delivery, services, reloadServices, version: AXIS_VERSION, commit: AXIS_COMMIT, startedAt }),
  );
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://axis").pathname;
    if (path !== CLIENT_SOCKET_PATH) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => hub.accept(ws, String(req.headers["user-agent"] ?? "")));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  gateway.start();
  watchGateway();
  timers.start();
  reminders.start();
  liveActivities.start();
  recordLinks();

  return {
    store,
    hooks,
    activity,
    hub,
    gateway,
    timers,
    reminders,
    desktops,
    delivery,
    push,
    backup,
    progress,
    tools,
    live,
    shows,
    server,
    port,
    async close() {
      rollouts.close();
      backup.stop();
      progress.stop();
      boardInbox.stop();
      liveActivities.stop();
      cards.stop();
      clearTimeout(checkTimer);
      talk.stop();
      asks.stop();
      if (healthTimer) clearInterval(healthTimer);
      clearInterval(quietTimer);
      clearInterval(forgetTimer);
      stopDesktopUpdates();
      stopQuestUpdates();
      homeAssistant?.stop();
      timers.stop();
      reminders.stop();
      gateway.stop();
      hub.closeAll();
      sockets.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      activity.stop();
      store.close();
    },
  };
}
