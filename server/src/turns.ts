import { scale, type RealtimeTalk } from "./talk.js";
import { stripAudioTags } from "./audiotags.js";
import { doingFor } from "./doing.js";
import type { AudioFormat, ClientMessage, ErrorCode, ScalarMap, ServerMessage } from "@vortex-axis/protocol";
import type { Agent } from "./agent.js";
import { matchChoice, type AskResult } from "./ask.js";
import type { Session } from "./hub.js";
import { SentenceSplitter, type Piece } from "./sentences.js";
import type { SpeechShare, SpeechToText, TextToSpeech } from "./speech.js";
import type { Live } from "./live.js";
import type { Background, Job } from "./background.js";
import type { Pictures } from "./media.js";
import type { AgentMedia } from "./agent.js";
import type { AgentRoute } from "./agent.js";
import { Voiceprints, type Identity, type VoiceprintService } from "./voiceprint.js";
import type { TurnRecord, WakeRecord } from "./store.js";
import { WakeArbiter } from "./wake.js";

/** The upstream services a turn needs. Any of them may be missing. */
export interface Services {
  stt?: SpeechToText | undefined;
  tts?: TextToSpeech | undefined;
  agent?: Agent | undefined;
  /** A realtime voice model that hears and speaks itself, for devices set to `voiceMode: realtime`. */
  talk?: RealtimeTalk | undefined;
  /** Turns a recording into a voiceprint, for telling voices apart. */
  voiceprint?: VoiceprintService | undefined;
  /** The voice that speaks acts on audio tags ([whispers]): they are kept in what it is given and taken out of what is shown. */
  audioTags?: boolean | undefined;
}

/** What the turn logic needs from the hub. */
export interface TurnPort {
  send(session: Session, message: ServerMessage): void;
  sendBinary(session: Session, data: Buffer): void;
  sessions(): Iterable<Session>;
  session(clientId: string): Session | undefined;
  settings(session: Session): ScalarMap;
  /** The profile the client is on (profiles.ts). Silent: nothing is spoken there, replies are shown as text. */
  profile?(client: Session["client"]): { profile: string };
}

export interface TurnOptions {
  services: Services;
  /** How long wake arbitration waits for other clients. */
  wakeWindowMs: number;
  /** How far below the best wake score a louder device may be and still answer, 0 to 0.5; read at each wake. */
  wakeMargin?: () => number;
  /** Longest utterance accepted. Audio past this is dropped. */
  maxUtteranceMs: number;
  /** The same for a recording made while a finger is held down (`trigger: "hold"`). */
  maxHoldUtteranceMs: number;
  /** Extra time allowed for a client to report that playback finished. */
  playbackGraceMs?: number;
  /** Told about every turn once it ends: timings and outcome, never the words. */
  record?: (turn: TurnRecord, session: Session) => void;
  /** Told when several clients heard the wake word at once: who answered, and a line saying how each scored. */
  contested?: (winnerId: string, text: string) => void;
  /** Told when a wake word was put down to another device talking in the same location. */
  wakeIgnored?: (clientId: string, text: string) => void;
  /** Told about every wake word a device reports, with what came of it. */
  wakeSeen?: (wake: Pick<WakeRecord, "clientId" | "score" | "level" | "outcome">) => void;
  /** Plays the device's chime, if it has one, and gives it time to sound. Opens a task's spoken answer. */
  chime?: (session: Session) => Promise<void>;
  /** Shown each turn as it goes, for somebody watching on the admin page. */
  live?: Live | undefined;
  /** Tells voices apart, when switched on: whose voice a spoken turn is in, and where a guest's goes. */
  voices?: Voiceprints | undefined;
  /**
   * Takes over agent runs a device stops waiting for. Without it a turn waits for the agent to the end.
   * `busySessionKey` names the conversation turns go to while the usual one is held by a run.
   */
  background?: Background | undefined;
  busySessionKey?: string | undefined;
  /**
   * Whether a realtime turn whose voice fails before it has said or done anything is answered the
   * local way (speech recognition, the agent, speech synthesis) instead. Read at each turn; on without it.
   */
  realtimeFallback?: () => boolean;
  /** Where a turn notes what an admin may want to know, such as a fallback taken. */
  log?: (line: string) => void;
  /** How long an agent may say nothing new before the device stops waiting and the run is handed over. */
  handoverMs?: number;
  /** Gets the pictures a reply comes with to a screen. */
  pictures?: Pictures | undefined;
}

type TurnMessage = Extract<
  ClientMessage,
  { t: "wake" | "audio.start" | "audio.end" | "text" | "interrupt" | "playback" | "answer" }
>;

/** A question a client has been asked and not yet answered. */
interface PendingAsk {
  askId: string;
  question: string;
  since: number;
  choices: string[];
  resolve: (result: AskResult) => void;
  timer: NodeJS.Timeout;
  /** When to stop waiting, even for somebody who is still talking. */
  hardStop: number;
  /** When it times out, and what it was asked with: for putting it to another client (`moveAsk`). */
  endsAt: number;
  silent?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

interface Capture {
  turnId: string;
  /** What made the client listen, when it is known. */
  startedBy: TurnRecord["startedBy"];
  startedAt: number;
  format: AudioFormat;
  chunks: Buffer[];
  bytes: number;
  maxBytes: number;
}

interface ActiveTurn {
  turnId: string;
  abort: AbortController;
  /** Resolves when the turn is over, however it ended. */
  finished: Promise<void>;
  /** Resolves when the client reports that playback ended. */
  playbackDone?: (() => void) | undefined;
  /** Set once the client confirms it played the audio to the end. */
  heard?: boolean;
  /** Set when the client said it cannot or will not make sound: the rest of the audio is not worth sending or waiting for. */
  silenced?: boolean;
  /**
   * True while the turn waits for the agent's first words. The agent may be
   * busy calling a tool that speaks or asks on this very client, so the client
   * is free for that; the turn carries on when the agent answers.
   */
  thinking?: boolean;
  /** Set when the turn is over. */
  done?: boolean;
  startedAt?: number;
}

/** What a client is doing at this moment, for the admin page. */
export interface ClientNow {
  clientId: string;
  state: "listening" | "thinking" | "speaking" | "asked";
  since: number;
  /** The question and its choices, when `state` is "asked". */
  question?: string;
  choices?: string[];
}

class TurnFailure extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
  }
}

/** Replies that mean "the agent has nothing to say". They are neither shown nor spoken. */
const SILENT_REPLIES = ["NO_REPLY", "HEARTBEAT_OK"];

/** What a turn sent aside is told about the conversation a run holds. */
export function busyNote(busy: { sessionKey: string; title: string; taskId?: string | undefined }): string {
  return [
    `The usual conversation for these devices (${busy.sessionKey}) is busy with a long piece of work, so this turn comes to a conversation of its own. Answer it on its own.`,
    "If asked how that work is going, read that conversation's history with your session tools and say. Do not send messages to it: they would wait until the work is done.",
    busy.taskId
      ? `If asked to stop that work, call the vortex_axis_progress tool with action "clear" and id "${busy.taskId}".`
      : "",
  ].filter(Boolean).join(" ");
}

/** True while `text` could still turn out to be a silent reply, or is a complete one. Empty text counts. */
function mayBeSilent(text: string): boolean {
  const word = text.trim().toUpperCase();
  return SILENT_REPLIES.some((silent) => silent.startsWith(word));
}

export function isSilent(text: string): boolean {
  const word = text.trim().toUpperCase();
  return word === "" || SILENT_REPLIES.includes(word);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Sends speech to one client: cuts it into frames the client can receive and
 * holds back so the client is never sent more audio than it can buffer.
 */
/** How loud a realtime voice is played, in percent of how it arrives, unless a setting says otherwise. */
const REALTIME_VOLUME = 70;

class Speaker {
  private carry: Buffer = Buffer.alloc(0);
  private startedAt = 0;
  private sentMs = 0;
  /** Samples of near-silence at the end of what was sent so far. */
  private quietTail = 0;
  started = false;

  constructor(
    private readonly port: TurnPort,
    private readonly session: Session,
    private readonly turnId: string,
    private readonly format: AudioFormat,
    private readonly signal: AbortSignal,
    /** True once the client has said it is making no sound; frames are then dropped instead of paced out. */
    private readonly silenced: () => boolean = () => false,
  ) {}

  private get bytesPerMs(): number {
    return (this.format.sampleRate * this.format.channels * 2) / 1000;
  }

  /** Audio sent but not yet due to have been played, in milliseconds. */
  aheadMs(): number {
    return this.started ? Math.max(0, this.sentMs - (Date.now() - this.startedAt)) : 0;
  }

  async write(chunk: Buffer): Promise<void> {
    if (!this.started) {
      this.started = true;
      this.startedAt = Date.now();
      this.port.send(this.session, { t: "speak.start", turnId: this.turnId, format: this.format });
      this.port.send(this.session, { t: "turn", turnId: this.turnId, state: "speaking" });
    }
    const frameBytes = Math.max(2, this.session.maxFrameBytes - (this.session.maxFrameBytes % 2));
    let data = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    while (data.length >= frameBytes) {
      await this.sendFrame(data.subarray(0, frameBytes));
      if (this.signal.aborted) return;
      data = data.subarray(frameBytes);
    }
    this.carry = Buffer.from(data);
  }

  /**
   * Sends what is left of a sentence without waiting for a full frame, so its
   * last sound is not held back until the next sentence arrives. A stray half
   * sample is kept for the next write.
   */
  async flush(): Promise<void> {
    const even = this.carry.length - (this.carry.length % 2);
    const rest = this.carry.subarray(0, even);
    this.carry = Buffer.from(this.carry.subarray(even));
    if (rest.length && !this.signal.aborted) await this.sendFrame(rest);
  }

  /**
   * Silence until the end of what was sent is `ms` quiet. Speech engines differ in how much
   * silence they leave at the end of a clip, so only the difference is added: the pause comes
   * out the same whichever engine is used.
   */
  async pause(ms: number): Promise<void> {
    await this.flush();
    const tailMs = (this.quietTail * 2) / this.bytesPerMs;
    const missing = Math.round(ms - tailMs);
    if (missing <= 0 || this.signal.aborted) return;
    const bytes = Math.round(missing * this.bytesPerMs);
    await this.write(Buffer.alloc(bytes - (bytes % 2)));
    await this.flush();
  }

  private async sendFrame(frame: Buffer): Promise<void> {
    if (this.silenced()) return;
    // A device that has played everything it was sent has nothing in hand, however long ago that was.
    // Without this, a gap in the sound counted as room in its buffer, and what came after the gap was
    // sent all at once: more than the device could hold, so it dropped pieces and the speech raced.
    const behind = Date.now() - this.startedAt - this.sentMs;
    if (behind > 0) this.startedAt += behind;
    const over = this.aheadMs() - this.session.audioBufferMs;
    if (over > 0) await sleep(over, this.signal);
    if (this.signal.aborted) return;
    this.port.sendBinary(this.session, frame);
    this.sentMs += frame.length / this.bytesPerMs;
    this.measureTail(frame);
  }

  /** Below about -44 dBFS counts as quiet. */
  private measureTail(frame: Buffer): void {
    const samples = frame.length >> 1;
    let quiet = 0;
    while (quiet < samples && Math.abs(frame.readInt16LE((samples - 1 - quiet) * 2)) < QUIET_SAMPLE) quiet++;
    this.quietTail = quiet === samples ? this.quietTail + quiet : quiet;
  }
}

const QUIET_SAMPLE = 200;

/** The pause after a piece, as a share of the sentence pause. */
const PAUSE_SHARE: Record<Piece["end"], number> = { sentence: 1, clause: 0.5, paragraph: 1.5, none: 0.25 };

/** One sentence being synthesized: its audio arrives here as the speech service sends it. */
interface SynthJob {
  piece: Piece;
  started: boolean;
  chunks: Buffer[];
  done: boolean;
  failed: boolean;
  error?: unknown;
}

/**
 * Speaks a reply sentence by sentence. The next sentence is synthesized while the one before
 * is still playing, up to one sentence ahead, so it is ready when the last ends. Only one
 * synthesis runs at a time: a small speech server shares its processor between requests, and
 * a second one would delay the first sentence's first sound. Between sentences a deliberate
 * pause goes in, so the rhythm is the same whether the speech service is quick or slow.
 */
class SpeechQueue {
  private readonly jobs: SynthJob[] = [];
  private playing = 0;
  private closed = false;
  private loop: Promise<void> | undefined;
  private notify = () => {};
  private changed = new Promise<void>((resolve) => (this.notify = resolve));
  /** Set when synthesis failed; the turn stops with it. */
  failure: unknown;
  failed = false;

  constructor(
    private readonly speaker: Speaker,
    private readonly tts: TextToSpeech,
    private readonly options: {
      voice: string | undefined;
      signal: AbortSignal;
      /** Base pause after a sentence, in milliseconds. */
      pauseMs: number;
      /** Called as a piece starts to play, to show its text. */
      onPiece: (piece: Piece) => void;
      /** Called with the first audio of the reply. */
      onFirstAudio: () => void;
      /** Sentences synthesized ahead of the one playing. */
      lookahead?: number;
    },
  ) {}

  /** Queues a piece. Never waits: the text keeps flowing while earlier pieces play. */
  add(piece: Piece): void {
    this.jobs.push({ piece, started: false, chunks: [], done: false, failed: false });
    this.startDue();
    this.wake();
    this.loop ??= this.run().catch((error: unknown) => {
      this.failed = true;
      this.failure = error;
    });
  }

  /** No more pieces. Resolves once everything has been sent, or throws what failed. */
  async finish(): Promise<void> {
    this.closed = true;
    this.wake();
    await this.loop;
    if (this.failed) throw this.failure;
  }

  private wake(): void {
    this.notify();
  }

  private async next(): Promise<void> {
    await this.changed;
    // A new promise before anything is checked again, so a change that lands now is not missed.
    this.changed = new Promise<void>((resolve) => (this.notify = resolve));
  }

  /** Starts the next synthesis that is due, if none is running. */
  private startDue(): void {
    const last = Math.min(this.jobs.length - 1, this.playing + (this.options.lookahead ?? 1));
    for (let i = this.playing; i <= last; i++) {
      const job = this.jobs[i]!;
      if (job.started && !job.done) return; // one at a time
      if (!job.started) return this.synthesize(job);
    }
  }

  private synthesize(job: SynthJob): void {
    job.started = true;
    void (async () => {
      try {
        for await (const chunk of this.tts.synthesize(job.piece.text, { voice: this.options.voice }, this.options.signal)) {
          job.chunks.push(chunk);
          this.wake();
        }
      } catch (error) {
        job.failed = true;
        job.error = error;
      } finally {
        job.done = true;
        // The speech service is free again: the next sentence can start.
        if (!this.options.signal.aborted) this.startDue();
        this.wake();
      }
    })();
  }

  private async run(): Promise<void> {
    const { signal } = this.options;
    for (let i = 0; ; i++) {
      while (i >= this.jobs.length) {
        if (this.closed || signal.aborted) return;
        await this.next();
      }
      this.playing = i;
      this.startDue();
      const job = this.jobs[i]!;
      // The pause belongs between sentences: none before the first, none after the last.
      if (i > 0) await this.speaker.pause(this.options.pauseMs * PAUSE_SHARE[this.jobs[i - 1]!.piece.end]);
      if (signal.aborted) return;
      this.options.onPiece(job.piece);
      let read = 0;
      for (;;) {
        if (signal.aborted) return;
        if (read < job.chunks.length) {
          this.options.onFirstAudio();
          await this.speaker.write(job.chunks[read++]!);
          continue;
        }
        if (job.failed) throw job.error;
        if (job.done) break;
        await this.next();
      }
      await this.speaker.flush();
      job.chunks = [];
    }
  }
}

/** Runs wake arbitration and voice and text turns for every connected client. */
export class TurnManager {
  private readonly captures = new Map<string, Capture>();
  private readonly active = new Map<string, ActiveTurn>();
  private readonly wake: WakeArbiter;
  private readonly services: Services;
  private readonly playbackGraceMs: number;
  private lastInput: { clientId: string; at: number } | undefined;
  private sayCount = 0;
  private readonly asks = new Map<string, PendingAsk>();
  private askCount = 0;
  private readonly askListeners: (() => void)[] = [];

  /** Called whenever a question opens or closes on any client. */
  onAsksChange(listener: () => void): void {
    this.askListeners.push(listener);
  }

  /** The clients with a question open right now. */
  askingClients(): string[] {
    return [...this.asks.keys()];
  }

  /** Hands long agent runs to `background` from now on, sending turns to `busySessionKey` while one holds the usual conversation. */
  readonly useBackground: (background: Background, busySessionKey: string, handoverMs?: number) => void;

  /** Shows the pictures replies come with, from now on. */
  usePictures(pictures: Pictures): void {
    this.options.pictures = pictures;
  }

  constructor(private readonly port: TurnPort, private readonly options: TurnOptions) {
    this.useBackground = (background, busySessionKey, handoverMs) => {
      this.options.background = background;
      this.options.busySessionKey = busySessionKey;
      if (handoverMs !== undefined) this.options.handoverMs = handoverMs;
    };
    this.services = options.services;
    this.playbackGraceMs = options.playbackGraceMs ?? 5000;
    this.wake = new WakeArbiter({
      windowMs: options.wakeWindowMs,
      ...(options.wakeMargin ? { margin: options.wakeMargin } : {}),
      listeners: () => [...port.sessions()].filter((s) => s.client.capabilities.includes("mic")).length,
      decide: (report, granted) => {
        const session = port.session(report.clientId);
        if (session) port.send(session, { t: "wake.result", wakeId: report.wakeId, granted });
        options.wakeSeen?.({ clientId: report.clientId, score: report.score, level: report.level, outcome: granted ? "answered" : "stood_down" });
      },
      contested: (reports, winner, decision) => {
        const percent = (n: number) => `${Math.round(n * 100)}%`;
        const say = (r: (typeof reports)[number]) =>
          `${port.session(r.clientId)?.client.name ?? r.clientId} (score ${percent(r.score)}, loudness ${percent(r.level)})`;
        const rest = reports.filter((r) => r !== winner).map(say).join(", ");
        const how = decision.byLoudness
          ? ` (chosen by loudness among ${decision.candidates} within ${Math.round(decision.margin * 100)} points of the best score)`
          : "";
        options.contested?.(winner.clientId, `Wake word heard by ${reports.length} devices: ${say(winner)} answered${how}; stood down: ${rest}`);
      },
    });
  }

  handle(session: Session, message: TurnMessage): void {
    const id = session.client.id;
    switch (message.t) {
      case "wake": {
        if (!this.requireMic(session)) return;
        // A device talking nearby is the likeliest thing to have said the wake word: its own microphone
        // is told to ignore it, but the next device along hears it as clearly as it would a person.
        const talking = this.speakingNear(session);
        if (talking) {
          this.port.send(session, { t: "wake.result", wakeId: message.wakeId, granted: false });
          this.options.wakeIgnored?.(id, `Wake word on ${session.client.name} ignored: ${talking.client.name} is speaking in the same location`);
          this.options.wakeSeen?.({ clientId: id, score: message.score, level: message.level, outcome: "ignored" });
          return;
        }
        this.wake.report({ clientId: id, wakeId: message.wakeId, score: message.score, level: message.level });
        return;
      }

      case "audio.start": {
        if (!this.requireMic(session)) return;
        this.lastInput = { clientId: id, at: Date.now() };
        if (message.wakeId !== undefined && !this.wake.consume(id, message.wakeId)) {
          this.port.send(session, { t: "error", code: "busy", message: "that wake was not granted" });
          return;
        }
        // A finger held down takes over a recording the device opened by itself: the same turn, said again as a
        // "hold". What has arrived is kept; only the limits change.
        const running = this.captures.get(id);
        if (running && running.turnId === message.turnId && message.trigger === "hold") {
          running.startedBy = "hold";
          running.maxBytes = Math.floor((this.options.maxHoldUtteranceMs * running.format.sampleRate * 2) / 1000);
          const asking = this.asks.get(id);
          if (asking) asking.hardStop = Math.max(asking.hardStop, Date.now() + this.options.maxHoldUtteranceMs + 30_000);
          this.options.live?.words(id, message.turnId, { startedBy: "hold" });
          return;
        }
        // An answer to a question asked mid-turn must not cancel the turn that is waiting for it.
        if (!this.asks.has(id)) this.cancelActive(session, true);
        const bytesPerMs = (message.format.sampleRate * 2) / 1000;
        // An older client does not say what made it listen; a wake word is still known by its id.
        const startedBy = message.trigger ?? (message.wakeId !== undefined ? "wake" : undefined);
        this.captures.set(id, {
          turnId: message.turnId,
          startedBy,
          format: message.format,
          chunks: [],
          startedAt: Date.now(),
          bytes: 0,
          maxBytes: Math.floor((startedBy === "hold" ? this.options.maxHoldUtteranceMs : this.options.maxUtteranceMs) * bytesPerMs),
        });
        // A question waits a little past its time for somebody still answering; a held answer can be much longer.
        const asked = this.asks.get(id);
        if (asked && startedBy === "hold") asked.hardStop = Math.max(asked.hardStop, Date.now() + this.options.maxHoldUtteranceMs + 30_000);
        this.port.send(session, { t: "turn", turnId: message.turnId, state: "listening" });
        this.options.live?.stage(session.client, message.turnId, "voice", "listening");
        if (startedBy) this.options.live?.words(id, message.turnId, { startedBy });
        return;
      }

      case "audio.end": {
        const capture = this.captures.get(id);
        if (!capture || capture.turnId !== message.turnId) return;
        this.captures.delete(id);
        if (message.reason === "cancel" || capture.bytes === 0) {
          this.port.send(session, { t: "turn", turnId: capture.turnId, state: "idle" });
          this.options.live?.end(id, capture.turnId);
          return;
        }
        void this.run(session, capture.turnId, { pcm: Buffer.concat(capture.chunks), format: capture.format, startedBy: capture.startedBy });
        return;
      }

      case "answer": {
        const pending = this.asks.get(id);
        if (!pending || pending.askId !== message.askId || !pending.choices.includes(message.choice)) return;
        this.lastInput = { clientId: id, at: Date.now() };
        // A recording opened for the same question is no longer wanted.
        const capture = this.captures.get(id);
        if (capture) {
          this.captures.delete(id);
          this.port.send(session, { t: "turn", turnId: capture.turnId, state: "idle" });
          this.options.live?.end(id, capture.turnId);
        }
        this.endAsk(session, { answer: message.choice, how: "tap" });
        return;
      }

      case "text":
        this.lastInput = { clientId: id, at: Date.now() };
        this.captures.delete(id);
        if (this.asks.has(id)) {
          // Typed while a question is open: that is the answer, not something for the agent.
          this.endAsk(session, this.answerFrom(id, message.text, "typed"));
          this.port.send(session, { t: "turn", turnId: message.turnId, state: "idle" });
          return;
        }
        this.cancelActive(session, true);
        void this.run(session, message.turnId, { text: message.text });
        return;

      case "interrupt": {
        const capture = this.captures.get(id);
        if (capture && (message.turnId === undefined || message.turnId === capture.turnId)) {
          this.captures.delete(id);
          this.port.send(session, { t: "turn", turnId: capture.turnId, state: "idle" });
          this.options.live?.end(id, capture.turnId);
        }
        const turn = this.active.get(id);
        if (turn && (message.turnId === undefined || message.turnId === turn.turnId)) {
          this.cancelActive(session, false);
        }
        return;
      }

      case "playback": {
        const turn = this.active.get(id);
        if (!turn || turn.turnId !== message.turnId) return;
        if (message.state === "stopped") this.cancelActive(session, false);
        else if (message.state === "finished") {
          turn.heard = true;
          turn.playbackDone?.();
        } else if (message.state === "blocked") {
          // The client cannot make sound, or is muted. There is nothing to wait for.
          turn.silenced = true;
          turn.playbackDone?.();
        }
        return;
      }
    }
  }

  /** A binary frame from a client: microphone audio for its open capture. */
  handleAudio(session: Session, data: Buffer): void {
    const capture = this.captures.get(session.client.id);
    if (!capture || capture.bytes >= capture.maxBytes) return;
    const room = capture.maxBytes - capture.bytes;
    const chunk = data.length > room ? data.subarray(0, room - (room % 2)) : data;
    capture.chunks.push(Buffer.from(chunk));
    capture.bytes += chunk.length;
  }

  /** The client that most recently gave input, if that was within `withinMs`. */
  recentInput(withinMs: number): string | undefined {
    if (!this.lastInput || Date.now() - this.lastInput.at > withinMs) return undefined;
    return this.lastInput.clientId;
  }

  /** What each client is in the middle of. A client doing nothing is not listed. */
  /**
   * Another client that is speaking aloud in the same location as this one, if any.
   * Clients with no location set are never matched: nothing says they share a room.
   */
  private speakingNear(session: Session): Session | undefined {
    const place = (s: Session) => String(this.port.settings(s).location ?? "").trim().toLowerCase();
    const here = place(session);
    if (!here) return undefined;
    for (const [clientId, turn] of this.active) {
      if (clientId === session.client.id || turn.thinking || turn.done || this.captures.has(clientId)) continue;
      const other = this.port.session(clientId);
      if (other && other.client.capabilities.includes("speaker") && place(other) === here) return other;
    }
    return undefined;
  }

  now(): ClientNow[] {
    const list: ClientNow[] = [];
    for (const [clientId, ask] of this.asks) {
      list.push({ clientId, state: "asked", since: ask.since, question: ask.question, choices: ask.choices });
    }
    for (const [clientId, capture] of this.captures) {
      if (!this.asks.has(clientId)) list.push({ clientId, state: "listening", since: capture.startedAt });
    }
    for (const [clientId, turn] of this.active) {
      if (this.asks.has(clientId) || this.captures.has(clientId)) continue;
      list.push({ clientId, state: turn.thinking ? "thinking" : "speaking", since: turn.startedAt ?? Date.now() });
    }
    return list;
  }

  /**
   * True while the client is recording, speaking a reply or has been asked
   * something. A turn that is only waiting for the agent does not count: an
   * agent that asks a question in the middle of its own turn must not be told
   * the client is busy with that turn.
   */
  busy(session: Session): boolean {
    const id = session.client.id;
    const turn = this.active.get(id);
    return this.captures.has(id) || this.asks.has(id) || Boolean(turn && !turn.thinking);
  }

  /**
   * Puts a question to the person at a client and waits for the answer. The
   * question is spoken first (and shown). Then the client offers the choices
   * and listens: a choice picked on the screen, something said or something
   * typed all answer it. Resolves with `answer: null` when what was said
   * matched no choice, or nobody answered within `timeoutMs`. With `silent`
   * the question is shown and not spoken. `signal` takes the question back,
   * for one that has been answered somewhere else in the meantime.
   */
  async ask(session: Session, question: string, choices: string[], timeoutMs: number, options: { silent?: boolean; signal?: AbortSignal } = {}): Promise<AskResult> {
    const id = session.client.id;
    const caps = session.client.capabilities;
    // Somebody who cannot see the choices has to hear them.
    const spoken =
      choices.length && !caps.includes("screen") ? `${question} ${choices.join(", ")}?` : question;
    await this.say(session, spoken, options.silent ? { silent: true } : {});
    if (options.signal?.aborted) return { answer: null };
    if (this.port.session(id) !== session) throw new Error(`${session.client.name} disconnected`);
    if (this.busy(session)) throw new Error(`${session.client.name} is busy with a conversation`);

    const askId = `ask-${++this.askCount}`;
    return new Promise<AskResult>((resolve) => {
      const expire = () => {
        const pending = this.asks.get(id);
        if (!pending || pending.askId !== askId) return;
        // Somebody in the middle of answering is given the time to finish.
        if ((this.captures.has(id) || this.active.has(id)) && Date.now() < pending.hardStop) {
          pending.timer = setTimeout(expire, 1000);
          return;
        }
        this.endAsk(session, { answer: null, timedOut: true });
      };
      this.asks.set(id, {
        askId,
        question,
        since: Date.now(),
        choices,
        resolve,
        timer: setTimeout(expire, timeoutMs),
        hardStop: Date.now() + timeoutMs + 30_000,
        endsAt: Date.now() + timeoutMs,
        silent: options.silent,
        signal: options.signal,
      });
      for (const listener of this.askListeners) listener();
      this.port.send(session, { t: "ask", askId, question: question.slice(0, 500), choices, timeoutMs });
      options.signal?.addEventListener("abort", () => {
        if (this.asks.get(id)?.askId === askId) this.endAsk(session, { answer: null });
      }, { once: true });
    });
  }

  /** Reads an answer out of what a person said or typed. */
  private answerFrom(clientId: string, said: string, how: "voice" | "typed"): AskResult {
    const choices = this.asks.get(clientId)?.choices ?? [];
    return { answer: matchChoice(said, choices) ?? null, said: said.slice(0, 2000), how };
  }

  /**
   * Takes the question open on `session` off it (`ask.end`), as when its screen has been switched off, and puts it
   * to the client `pick` gives for the time it had left; whoever asked gets the answer from there. With nowhere
   * else it ends unanswered.
   */
  moveAsk(session: Session, pick: (choices: number, silent: boolean) => Session | undefined): void {
    const id = session.client.id;
    const pending = this.asks.get(id);
    if (!pending) return;
    const elsewhere = pick(pending.choices.length, Boolean(pending.silent));
    this.asks.delete(id);
    clearTimeout(pending.timer);
    for (const listener of this.askListeners) listener();
    this.port.send(session, { t: "ask.end", askId: pending.askId });
    if (!elsewhere) {
      pending.resolve({ answer: null });
      return;
    }
    const left = Math.max(5_000, pending.endsAt - Date.now());
    this.ask(elsewhere, pending.question, pending.choices, left, {
      ...(pending.silent ? { silent: true } : {}),
      ...(pending.signal ? { signal: pending.signal } : {}),
    }).then(
      pending.resolve,
      () => pending.resolve({ answer: null }),
    );
  }

  private endAsk(session: Session, result: AskResult, tellClient = true): void {
    const id = session.client.id;
    const pending = this.asks.get(id);
    if (!pending) return;
    this.asks.delete(id);
    clearTimeout(pending.timer);
    for (const listener of this.askListeners) listener();
    if (tellClient) this.port.send(session, { t: "ask.end", askId: pending.askId });
    pending.resolve(result);
  }

  /**
   * Says something the agent started, with no input from the client. Waits up
   * to `waitMs` behind a live conversation, then resolves once the client has
   * played or shown it. `heard` is true only when the client confirmed that it
   * played the audio to the end.
   */
  async say(session: Session, text: string, options: { silent?: boolean; share?: SpeechShare } = {}, waitMs = 20_000): Promise<{ heard: boolean }> {
    const deadline = Date.now() + waitMs;
    while (this.busy(session)) {
      if (Date.now() > deadline) throw new Error(`${session.client.name} is busy with a conversation`);
      await Promise.race([this.active.get(session.client.id)?.finished, new Promise((r) => setTimeout(r, 250))]);
    }
    const outcome = { heard: false };
    const failure = await this.run(session, `say-${++this.sayCount}`, { say: text, ...(options.silent ? { silent: true } : {}), ...(options.share ? { share: options.share } : {}) }, outcome);
    if (failure) throw new Error(failure);
    return outcome;
  }

  /**
   * Starts a turn nobody is asking for just now: something the person asked earlier to have done later (a
   * timer's task). The words go to the agent as a typed turn would, and its answer is spoken on `session`.
   * Waits for a conversation on that device to end first. Resolves when the turn has ended, saying whether
   * the agent's run was handed over to go on in the background.
   */
  async task(session: Session, text: string, title: string, waitMs = 120_000, options: { plain?: boolean } = {}): Promise<{ handedOver: boolean; heard: boolean; silent: boolean; text?: string }> {
    const deadline = Date.now() + waitMs;
    while (this.busy(session) || this.active.has(session.client.id)) {
      if (Date.now() > deadline) throw new Error(`${session.client.name} is busy with a conversation`);
      await Promise.race([this.active.get(session.client.id)?.finished, new Promise((r) => setTimeout(r, 250))]);
    }
    const turnId = `task-${++this.sayCount}`;
    const outcome: { heard: boolean; silent?: boolean; text?: string } = { heard: false };
    const failure = await this.run(session, turnId, { text, title, ...(options.plain ? { plain: true } : {}) }, outcome);
    if (failure && failure !== "interrupted") throw new Error(failure);
    return { handedOver: this.lastHandedOver === turnId, heard: outcome.heard, silent: Boolean(outcome.silent), ...(outcome.text ? { text: outcome.text } : {}) };
  }
  /** The last turn whose run was handed over to the background. */
  private lastHandedOver: string | undefined;

  /** Forgets a client that disconnected. */
  drop(session: Session): void {
    const id = session.client.id;
    const capture = this.captures.get(id);
    if (capture) this.options.live?.end(id, capture.turnId);
    this.captures.delete(id);
    this.active.get(id)?.abort.abort();
    this.active.delete(id);
    this.endAsk(session, { answer: null }, false);
    this.wake.forget(id);
  }

  stop(): void {
    this.wake.stop();
    for (const turn of this.active.values()) turn.abort.abort();
    this.active.clear();
    this.captures.clear();
  }

  private requireMic(session: Session): boolean {
    if (session.client.capabilities.includes("mic")) return true;
    this.port.send(session, { t: "error", code: "not_supported", message: "this client has no mic capability" });
    return false;
  }

  /**
   * Ends the client's running turn. `tellClient` is set when Axis started the
   * cancellation, so the client knows to stop playing and drop buffered audio.
   */
  private cancelActive(session: Session, tellClient: boolean): void {
    const turn = this.active.get(session.client.id);
    if (!turn) return;
    this.active.delete(session.client.id);
    turn.abort.abort();
    turn.playbackDone?.();
    if (tellClient) this.port.send(session, { t: "stop", turnId: turn.turnId });
    this.port.send(session, { t: "turn", turnId: turn.turnId, state: "idle" });
  }

  /** The conversation a turn would go to, when a run holds it: the run Axis followed there, or one the gateway reports. */
  private async busyTarget(agent: Agent): Promise<{ sessionKey: string; title: string; taskId?: string | undefined } | undefined> {
    const target = await agent.target!();
    if (!target) return undefined;
    const ours = this.options.background?.runningIn(target.sessionKey);
    if (ours) return { sessionKey: target.sessionKey, title: ours.title, taskId: ours.taskId };
    const run = await agent.activeRun!(target.sessionKey);
    return run.active ? { sessionKey: target.sessionKey, title: run.title ?? "another request" } : undefined;
  }

  private header(session: Session, identity?: Identity, busy?: { sessionKey: string; title: string }): string {
    const settings = this.port.settings(session);
    const location = typeof settings.location === "string" && settings.location ? settings.location : "unknown";
    const { name, type, capabilities } = session.client;
    const voice = Voiceprints.label(identity);
    const held = busy ? `, busy: ${busy.sessionKey} is working on "${busy.title.replace(/"/g, "'")}"` : "";
    const profile = this.port.profile?.(session.client).profile;
    const mode = profile === "silent" ? ", profile: silent (nothing is spoken here: answer in short text, it is shown on the screen)" : profile && profile !== "normal" ? `, profile: ${profile}` : "";
    return `[from: ${name}, type: ${type}, location: ${location}, can: ${capabilities.join("+") || "nothing"}${voice ? `, ${voice}` : ""}${held}${mode}]`;
  }

  /** Runs one turn. Resolves with a failure message, or undefined when it went through. */
  private async run(
    session: Session,
    turnId: string,
    input:
      | { pcm: Buffer; format: AudioFormat; startedBy?: TurnRecord["startedBy"] }
      // `title`: a turn Axis started for something asked earlier. Its answer opens with "About <title>:".
      // `plain`: no "About <title>:" and no second chime; the title still names the handover.
      | { text: string; title?: string; plain?: boolean }
      | { say: string; silent?: boolean; share?: SpeechShare },
    outcome?: { heard: boolean; silent?: boolean; text?: string },
  ): Promise<string | undefined> {
    const id = session.client.id;
    // Timings for the activity log, filled in as the turn goes.
    const started = Date.now();
    const record: TurnRecord = {
      at: started,
      clientId: id,
      kind: "say" in input ? "say" : "pcm" in input ? "voice" : "text",
      outcome: "answered",
      totalMs: 0,
      heard: false,
      ...("pcm" in input ? { speechMs: Math.round(input.pcm.length / ((input.format.sampleRate * 2) / 1000)) } : {}),
      ...("pcm" in input && input.startedBy ? { startedBy: input.startedBy } : {}),
    };
    let finish!: () => void;
    const turn: ActiveTurn = {
      turnId,
      startedAt: started,
      abort: new AbortController(),
      finished: new Promise<void>((resolve) => (finish = resolve)),
    };
    // A turn still waiting for its agent stays alive underneath this one and gets the client back afterwards.
    const outer = this.active.get(id);
    this.active.set(id, turn);
    const signal = turn.abort.signal;
    const { stt, agent } = this.services;
    // Something said on several devices at once is made once and played on each (see SpeechShare).
    const tts = "say" in input && input.share && this.services.tts ? input.share.for(this.services.tts) : this.services.tts;
    const caps = session.client.capabilities;
    const hasScreen = caps.includes("screen");
    // A device on the silent profile speaks nothing: its answer is shown as text, never voiced.
    const muted = this.port.profile?.(session.client).profile === "silent";
    const state = (s: "transcribing" | "thinking" | "idle", detail?: string) =>
      this.port.send(session, { t: "turn", turnId, state: s, ...(detail ? { detail } : {}) });
    const live = this.options.live;
    const stage = (name: "transcribing" | "thinking" | "speaking") => live?.stage(session.client, turnId, record.kind, name);

    // Whose voice it is, when voices are told apart: worked out beside speech recognition, and
    // before the realtime voice, which a guest who is sent elsewhere does not get.
    const voices = this.options.voices;
    const checking =
      "pcm" in input && voices?.active() && !this.asks.has(id) ? voices.identify(input.pcm, input.format, { turnId, clientId: id }) : undefined;
    let identity: Identity | undefined;
    const knowVoice = async () => {
      if (!checking || identity) return;
      identity = await checking;
      record.speaker = identity.verdict === "known" ? identity.name : identity.verdict;
      live?.words(id, turnId, { voice: identity });
    };

    try {
      let text = "";
      let realtime = "pcm" in input && this.services.talk?.available() && this.port.settings(session).voiceMode === "realtime" && !this.asks.has(id) && !muted;
      if (realtime && checking) {
        await knowVoice();
        const elsewhere = voices!.routeFor(identity);
        if (elsewhere.route || elsewhere.decline) realtime = false;
      }
      if ("pcm" in input && realtime) {
        // The whole turn is the realtime voice model's. It hears the utterance, answers in its own
        // voice, and hands real work to the agent itself. An open question is still answered the local way.
        const talk = this.services.talk!;
        state("thinking");
        stage("thinking");
        turn.thinking = true;
        const speaker = caps.includes("speaker") ? new Speaker(this.port, session, turnId, talk.format, signal, () => Boolean(turn.silenced)) : undefined;
        let shown = "";
        const provider = this.port.settings(session).voiceProvider;
        const level = this.port.settings(session).realtimeVolume;
        const gain = Math.min(100, Math.max(10, typeof level === "number" ? level : REALTIME_VOLUME)) / 100;
        const odd: { byte?: number | undefined } = {};
        // Whether the voice has done anything the person could notice: past that, a failure is not taken over.
        let noticed = false;
        const conversing = talk.converse(id, input.pcm, input.format, {
          signal,
          provider: typeof provider === "string" && provider ? provider : undefined,
          onHeard: (heard) => {
            if (hasScreen) this.port.send(session, { t: "transcript", turnId, text: heard.slice(0, 4000) });
            live?.words(id, turnId, { heard });
          },
          onText: (said) => {
            // Only what is new is sent on, as the pieces of a spoken reply are.
            if (!said.startsWith(shown) || said.length <= shown.length) return;
            noticed = true;
            const piece = said.slice(shown.length);
            shown = said;
            if (hasScreen) this.port.send(session, { t: "reply.text", turnId, text: piece, final: false });
          },
          // Real work goes to the agent Axis always asks, in the same conversation, and its tools show on the face as ever.
          consult: async (work, consultSignal) => {
            // The agent is at work for this turn: asking it again the local way could do the work twice.
            noticed = true;
            if (!agent) throw new Error("the agent is not set up");
            let doing: string | undefined;
            const onTool = (tool: string) => {
              const kind = doingFor(tool);
              if (!kind || kind === doing || !hasScreen) return;
              doing = kind;
              this.port.send(session, { t: "turn", turnId, state: "thinking", doing: kind });
            };
            // An OpenClaw gateway runs the work itself and keeps it out of the chat, where what was said and
            // answered already stands as the voice's transcript. Any other agent is simply asked.
            const source =
              agent.consult && work.sessionKey
                ? agent.consult({ sessionKey: work.sessionKey, relaySessionId: work.relaySessionId, callId: work.callId, args: work.args }, consultSignal, onTool)
                : agent.reply(`${this.header(session, identity)}\n${work.question}`, consultSignal, onTool);
            let answer = "";
            for await (const piece of source) answer += piece;
            // The realtime voice is not the one tags are meant for.
            return this.services.audioTags ? stripAudioTags(answer) : answer;
          },
          onAudio: async (chunk) => {
            noticed = true;
            if (turn.thinking) {
              turn.thinking = false;
              stage("speaking");
              record.firstAudioMs ??= Date.now() - started;
            }
            // The model's voice is sent on as it comes, turned down to sit beside the local one.
            await speaker?.write(scale(chunk, gain, odd));
          },
        });
        let result: Awaited<typeof conversing> | undefined;
        try {
          result = await conversing;
        } catch (error) {
          // The realtime voice could not be reached, or failed before a sound or a word of its answer:
          // when allowed, this one turn is answered the local way. The device's voice mode stays as it is.
          const fallback = this.options.realtimeFallback?.() ?? true;
          if (signal.aborted || noticed || !fallback || !stt || !tts) throw error;
          this.options.log?.(`realtime voice failed for ${session.client.name} before answering (${(error as Error).message}); this turn is answered by local speech`);
          turn.thinking = false;
        }
        if (result) {
          if (signal.aborted) return "interrupted";
          if (!result.answered) {
            record.outcome = "no_speech";
            state("idle", "no speech heard");
            return undefined;
          }
          live?.words(id, turnId, { said: result.said });
          await speaker?.flush();
          if (hasScreen) this.port.send(session, { t: "reply.text", turnId, text: result.said.slice(0, 16000), final: true });
          if (speaker?.started) {
            this.port.send(session, { t: "speak.end", turnId });
            if (!turn.silenced) await Promise.race([new Promise<void>((resolve) => (turn.playbackDone = resolve)), sleep(speaker.aheadMs() + this.playbackGraceMs, signal)]);
            if (signal.aborted) return "interrupted";
          }
          state("idle");
          return undefined;
        }
        // The realtime voice failed before answering: on to local speech below.
      }
      if ("say" in input) {
        // Nothing to transcribe and nobody to ask: the words are already here.
      } else if ("pcm" in input) {
        if (!stt) throw new TurnFailure("upstream_down", "speech recognition is not set up");
        state("transcribing");
        stage("transcribing");
        const sttStarted = Date.now();
        text = await stt.transcribe(input.pcm, input.format, signal);
        record.sttMs = Date.now() - sttStarted;
        if (signal.aborted) return "interrupted";
        if (!text) {
          record.outcome = "no_speech";
          state("idle", "no speech heard");
          return undefined;
        }
        if (hasScreen) this.port.send(session, { t: "transcript", turnId, text: text.slice(0, 4000) });
        live?.words(id, turnId, { heard: text });
        await knowVoice();
        if (this.asks.has(id)) {
          // Said while a question is open: that is the answer, not something for the agent.
          this.endAsk(session, this.answerFrom(id, text, "voice"));
          state("idle");
          return undefined;
        }
      } else {
        text = input.text;
      }

      let source: AsyncIterable<string>;
      // Set for a turn that asks the agent: what it takes to hand the run over if it goes on too long.
      let handover: { question: string; release: () => void; run?: { runId: string; sessionKey: string }; job?: Job } | undefined;
      // Pictures the reply comes with, shown once its text is.
      const media: AgentMedia[] = [];
      const elsewhere = voices?.routeFor(identity) ?? {};
      const said = "say" in input ? input.say : elsewhere.decline;
      if (said !== undefined) {
        // Words already known: something to say for an agent, or the line a guest is turned away with.
        source = (async function* (words: string) {
          yield words;
        })(said);
      } else {
        if (!agent) throw new TurnFailure("upstream_down", "the agent is not set up");
        state("thinking");
        stage("thinking");
        if ("text" in input) live?.words(id, turnId, { heard: text });
        turn.thinking = true;
        // The tools the agent picks up on the way show as an icon on the face, by kind.
        // A run that is held up (tidying its memory, trying its provider again) shows as a look of its own
        // and comes before any tool; when it is under way again the face goes back to what it showed.
        let doing: string | undefined, held: string | undefined, shown: string | undefined;
        const show = () => {
          const next = held ?? doing ?? "none";
          if (next === (shown ?? "none") || !turn.thinking || signal.aborted || !hasScreen) return;
          shown = next;
          this.port.send(session, { t: "turn", turnId, state: "thinking", doing: next });
        };
        // A conversation in the middle of a run would only queue this behind it (OpenClaw answers one
        // message at a time in a conversation), so meanwhile turns go to one of their own, told what holds the other.
        let route: AgentRoute | undefined = elsewhere.route;
        let busy: { sessionKey: string; title: string; taskId?: string | undefined } | undefined;
        if (!route && this.options.background && this.options.busySessionKey && agent.target && agent.activeRun) {
          busy = await this.busyTarget(agent).catch(() => undefined);
          if (busy) route = { agentId: /^agent:([^:]+):/.exec(busy.sessionKey)?.[1], sessionKey: this.options.busySessionKey, note: busyNote(busy) };
        }
        if (signal.aborted) return "interrupted";
        // The run is followed under its own signal, so it can go on after the device stops waiting for it.
        const run = new AbortController();
        const stopRun = () => run.abort();
        signal.addEventListener("abort", stopRun, { once: true });
        handover = {
          question: "text" in input && input.title ? input.title : text,
          release: () => signal.removeEventListener("abort", stopRun),
        };
        source = agent.reply(
          `${this.header(session, identity, busy)}\n${text}`,
          run.signal,
          (tool) => {
            const kind = doingFor(tool);
            if (!kind) return;
            if (handover?.job) return handover.job.tool(kind);
            doing = kind;
            show();
          },
          (state) => {
            held = state;
            show();
          },
          route,
          (started) => {
            if (handover) handover.run = started;
          },
          (found) => {
            // A run the device stopped waiting for shows its pictures with its answer, from the background.
            if (handover?.job) handover.job.media(found);
            else media.push(...found);
          },
        );
      }

      const speaker =
        // A message for quiet hours is shown and not spoken, and so is everything on a silent device.
        caps.includes("speaker") && tts && !muted && !("silent" in input && input.silent) ? new Speaker(this.port, session, turnId, tts.format, signal, () => Boolean(turn.silenced)) : undefined;
      const settings = this.port.settings(session);
      const voice = typeof settings.voice === "string" && settings.voice ? settings.voice : undefined;
      const pauseMs = typeof settings.sentencePauseMs === "number" ? Math.min(1500, Math.max(0, settings.sentencePauseMs)) : 300;
      const tags = Boolean(this.services.audioTags);
      // With audio tags in use the voice is given them, and everything shown has them taken out.
      const shownText = (text: string) => (tags ? stripAudioTags(text) : text);
      const splitter = new SentenceSplitter(12, 220, tags);
      let full = "";

      const showPiece = (piece: Piece) => {
        stage("speaking");
        const text = shownText(piece.text);
        live?.words(id, turnId, { said: text });
        if (hasScreen) this.port.send(session, { t: "reply.text", turnId, text, final: false });
      };
      // With a speaker, each sentence's text goes out as its audio starts; without, at once.
      const queue =
        speaker && tts
          ? new SpeechQueue(speaker, tts, {
              voice,
              signal,
              pauseMs,
              onPiece: showPiece,
              onFirstAudio: () => (record.firstAudioMs ??= Date.now() - started),
            })
          : undefined;
      const put = (piece: Piece) => {
        if (queue) queue.add(piece);
        else showPiece(piece);
        if (queue?.failed) throw queue.failure;
      };
      // An answer nobody is waiting for says first what it is about, the way a handed-over run's does,
      // so it does not come out of nowhere. Only once there is something to say: a silent reply stays silent.
      const about = "text" in input && input.title && !input.plain ? `About ${input.title}: ` : "";
      let introduced = !about;
      const emit = (piece: Piece) => {
        if (!introduced) {
          introduced = true;
          const opener = new SentenceSplitter();
          for (const first of opener.pushPieces(about)) put(first);
          const rest = opener.flushPiece();
          if (rest) put(rest);
        }
        put(piece);
      };
      // A task's answer that is going to be spoken starts with the device's chime, the way a timer does.
      let chimed = !about || !speaker || !this.options.chime;
      const release = async () => {
        if (!held.length) return;
        if (!chimed) {
          chimed = true;
          await this.options.chime!(session).catch(() => undefined);
        }
        while (held.length) emit(held.shift()!);
      };

      // An agent reply that turns out to be "NO_REPLY" must not be spoken, so nothing goes out
      // while the text so far could still become one. Said words are never held back.
      const fromAgent = said === undefined;
      const held: Piece[] = [];
      const asked = Date.now();
      const reader = source[Symbol.asyncIterator]();
      // The agent may go quiet for a long time (searching, building). After `handoverMs` with nothing new the device
      // says it will report back and is free again, and the rest of the run is followed in the background.
      const handoverMs = fromAgent && handover && this.options.background ? (this.options.handoverMs ?? 45_000) : 0;
      let next = reader.next();
      for (;;) {
        let quiet: NodeJS.Timeout | undefined;
        const step = handoverMs
          ? await Promise.race([next, new Promise<"quiet">((resolve) => (quiet = setTimeout(() => resolve("quiet"), handoverMs)))])
          : await next;
        clearTimeout(quiet);
        if (signal.aborted) return "interrupted";
        if (step === "quiet") {
          handover!.release();
          const job = this.options.background!.start({
            clientId: id,
            question: handover!.question,
            sessionKey: handover!.run?.sessionKey,
            runId: handover!.run?.runId,
            rest: reader,
            pending: next,
          });
          handover!.job = job;
          record.handedOver = true;
          this.lastHandedOver = turnId;
          turn.thinking = false;
          if (this.active.get(id) !== turn) {
            this.active.set(id, turn);
            state("thinking");
          }
          // What the agent said so far is said, then the line that it carries on without the device.
          const line = full.trim() ? " I'm still on it, and I'll tell you when it's done." : "On it. I'll tell you when it's done.";
          full += line;
          for (const piece of splitter.pushPieces(line)) held.push(piece);
          break;
        }
        if (step.done) break;
        next = reader.next();
        const delta = step.value;
        if (fromAgent && delta) record.agentMs ??= Date.now() - asked;
        if (delta.trim() && turn.thinking) {
          turn.thinking = false;
          // The client may have been borrowed for a question meanwhile; say again whose turn it is.
          if (this.active.get(id) !== turn) {
            this.active.set(id, turn);
            state("thinking");
          }
        }
        full += delta;
        for (const piece of splitter.pushPieces(delta)) held.push(piece);
        if (fromAgent && mayBeSilent(full)) continue;
        await release();
        if (signal.aborted) return "interrupted";
      }
      const rest = splitter.flushPiece();
      if (rest) held.push(rest);
      const silent = fromAgent && isSilent(full);
      if (silent) {
        record.outcome = "silent";
        if (outcome) outcome.silent = true;
      } else if (outcome && full.trim()) {
        outcome.text = full.trim();
      }
      if (!silent) await release();
      // Everything queued has been spoken (or the turn was stopped) once this returns.
      await queue?.finish();
      if (signal.aborted) return "interrupted";

      if (hasScreen) {
        // A silent reply leaves the screen empty rather than showing "NO_REPLY".
        this.port.send(session, { t: "reply.text", turnId, text: silent ? "" : shownText(`${about}${full.trim()}`).slice(0, 16000), final: true });
      }
      if (media.length && this.options.pictures) void this.options.pictures.show(media, { clientId: id, turnId });
      if (speaker?.started) {
        this.port.send(session, { t: "speak.end", turnId });
        // The client is still playing what it buffered. Wait for it to say it is done, unless it is playing nothing.
        if (!turn.silenced) await Promise.race([
          new Promise<void>((resolve) => (turn.playbackDone = resolve)),
          sleep(speaker.aheadMs() + this.playbackGraceMs, signal),
        ]);
        if (signal.aborted) return "interrupted";
      } else if (caps.includes("speaker") && !tts) {
        this.port.send(session, { t: "error", code: "upstream_down", message: "speech synthesis is not set up" });
      }
      state("idle");
      return undefined;
    } catch (error) {
      if (signal.aborted) return "interrupted";
      const failure =
        error instanceof TurnFailure
          ? error
          : new TurnFailure("upstream_down", error instanceof Error ? error.message : "turn failed");
      record.outcome = "failed";
      record.error = failure.message.slice(0, 200);
      this.port.send(session, { t: "stop", turnId });
      this.port.send(session, { t: "turn", turnId, state: "error", detail: failure.message.slice(0, 256) });
      this.port.send(session, { t: "error", code: failure.code, message: failure.message.slice(0, 256) });
      return failure.message;
    } finally {
      turn.done = true;
      turn.thinking = false;
      if (this.active.get(id) === turn) {
        if (outer && !outer.done && !outer.abort.signal.aborted) this.active.set(id, outer);
        else this.active.delete(id);
      }
      if (outcome) outcome.heard = Boolean(turn.heard);
      finish();
      if (signal.aborted && record.outcome !== "failed") record.outcome = "interrupted";
      record.heard = Boolean(turn.heard);
      record.totalMs = Date.now() - started;
      live?.end(id, turnId, record);
      try {
        this.options.record?.(record, session);
      } catch {
        // Losing one row of the activity log must never break a conversation.
      }
    }
  }
}
