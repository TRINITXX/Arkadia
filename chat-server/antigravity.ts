/**
 * Arkadia chat server for Google Antigravity (`agy acp`).
 *
 * Speaks the exact same stdio NDJSON protocol as `chat-server/server.ts`
 * (`src/lib/chat/chatProtocol.ts`), so Arkadia's desktop chat view and iPhone
 * companion work seamlessly while delegating all LLM execution to Google's
 * official `agy acp` harness using the user's existing Google sign-in.
 */

import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { AcpClient, AcpRpcError } from "./acpClient.ts";
import { withAnswerImages } from "./answerImages.ts";
import {
  buildAcpPrompt,
  buildPermissionEvent,
  buildRewindCarryover,
  DEFAULT_ANTIGRAVITY_EFFORT,
  DEFAULT_ANTIGRAVITY_MODE,
  DEFAULT_ANTIGRAVITY_MODEL,
  fromAcpMode,
  HistoryCollector,
  isAcpInteractionQuestion,
  isAcpVisualPermission,
  matchAcpInteractionOption,
  normalizeAcpPath,
  normalizeAcpTool,
  normalizeAcpToolResult,
  parseSessionSettings,
  pathKey,
  pickAcpPermissionOption,
  toAcpMode,
  type AcpAvailableModel,
  type AcpConfigOption,
  type AcpPermissionOption,
  type ArkadiaModelRow,
  type EffortLevel,
  type NormalizedTool,
  type PermissionMode,
  type RewindPoint,
} from "./antigravityMap.ts";
import { AntigravityVisualMcp } from "./antigravityVisualMcp.ts";
import {
  BANG_SENT_MAX,
  BANG_SHOWN_MAX,
  bangBlocks,
  keep,
  keptText,
  NOTHING_KEPT,
  runBang,
  type BangRun,
  type Kept,
} from "./bash.ts";
import { pipeGone, strayVerdict } from "./guard.ts";
import { openWithSystem } from "./platform.ts";
import { killDescendantsSync } from "./reap.ts";
import {
  atRest,
  DEFAULT_SLEEP_MS,
  readSleepAfter,
  SLEEP_CHECK_MS,
  sleepDue,
  type SleepFacts,
} from "./sleep.ts";
import { storedVisual, VISUAL_RULE, type PreparedVisual } from "./visual.ts";
import type { VisualReport } from "./visualHtml.ts";

const LOG_LIMIT = 20_000;
const HISTORY_LIMIT = 400;
const VISUAL_CHECK_MS = 8_000;
const AUTO_COMPACT_TURN_TOKENS = 500_000;
const AUTO_COMPACT_IDLE_TOKENS = 400_000;
const AUTO_COMPACT_TURN_DELAY_MS = 3_000;
const SHUTDOWN_GRACE_MS = 3_000;
const ACCOUNT = process.env.ARKADIA_CHAT_ACCOUNT || "antigravity";
const AGY_BIN = process.env.ARKADIA_AGY_BIN || "agy";

interface StartCommand {
  type: "start";
  chatId: string;
  cwd: string;
  resume?: string;
  continue?: boolean;
  permissionMode?: PermissionMode;
  model?: string;
  effort?: EffortLevel;
  keep?: boolean;
  historyBefore?: string;
  resumeSessionAt?: string;
  cut?: boolean;
  asleep?: boolean;
  sleepAfterMs?: number | null;
  env?: Record<string, string>;
}

interface ImageInput {
  mediaType: string;
  data: string;
  label?: string;
}

type Command =
  | StartCommand
  | {
      type: "send";
      chatId: string;
      text: string;
      images?: ImageInput[];
      pastes?: string[];
      priority?: "now";
      spare?: string[];
    }
  | { type: "interrupt"; chatId: string; spare?: string[] }
  | {
      type: "answer";
      chatId: string;
      requestId: string;
      result: {
        behavior: "allow" | "deny";
        updatedInput?: Record<string, unknown>;
        updatedPermissions?: unknown[];
        message?: string;
        interrupt?: boolean;
      };
      images?: ImageInput[];
    }
  | { type: "set_mode"; chatId: string; mode: PermissionMode }
  | { type: "set_model"; chatId: string; model: string }
  | { type: "set_effort"; chatId: string; effort: EffortLevel }
  | { type: "sessions"; chatId: string; requestId: string }
  | { type: "rewind_points"; chatId: string; requestId: string }
  | {
      type: "relaunch";
      chatId: string;
      resume?: string;
      rewind?: { before: string; code: boolean };
      whole?: boolean;
    }
  | { type: "restore_code"; chatId: string; before: string }
  | {
      type: "older";
      chatId: string;
      before: string;
      limit: number;
      to?: string;
    }
  | { type: "cancel_queued"; chatId: string; uuid: string }
  | { type: "wake"; chatId: string; slash?: boolean }
  | { type: "sleep"; chatId: string }
  | { type: "sleep_after"; chatId: string; ms: number | null }
  | { type: "refresh_branch"; chatId: string }
  | { type: "bash"; chatId: string; id: string; command: string }
  | { type: "bash_stop"; chatId: string; id: string }
  | {
      type: "elicit_answer";
      chatId: string;
      requestId: string;
      result: {
        action: "accept" | "decline" | "cancel";
        content?: Record<string, unknown>;
      };
    }
  | { type: "context_detail"; chatId: string; requestId: string; to?: string }
  | { type: "mcp_status"; chatId: string }
  | {
      type: "mcp_action";
      chatId: string;
      requestId: string;
      server: string;
      action: string;
    }
  | { type: "reload_plugins"; chatId: string }
  | { type: "visual_report"; chatId: string; checkId: string; report: unknown }
  | { type: "visual_html"; chatId: string; toolUseId: string; to?: string }
  | { type: "visual_open"; chatId: string; html: string; title: string }
  | { type: "phone_replay"; chatId: string; to: string }
  | { type: "background"; chatId: string; toolUseIds?: string[] }
  | { type: "stop_task"; chatId: string; taskId: string }
  | { type: "task_output"; chatId: string; taskId: string; to?: string }
  | { type: "artifact_reply"; chatId: string; url: string }
  | {
      type: "history";
      chatId: string;
      sessionId: string;
      cwd: string;
      limit: number;
      to?: string;
    }
  | { type: "agent_history"; chatId: string; agentId?: string; to?: string }
  | { type: "close"; chatId: string; ended?: boolean };

interface QueuedMessage {
  uuid: string;
  text: string;
  images?: ImageInput[];
  pastes?: string[];
  silent?: boolean;
  autoCompact?: "turn" | "idle";
}

interface PendingPermission {
  requestId: string;
  toolCall: Record<string, unknown>;
  options: AcpPermissionOption[];
  isInteraction: boolean;
  resolve: (response: unknown) => void;
}

interface PendingElicitation {
  requestId: string;
  resolve: (response: unknown) => void;
}

interface FileSnapshot {
  /** `null` means the file did not exist before this edit. */
  before: string | null;
}

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};

const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;

function emit(event: Record<string, unknown>, to?: string): void {
  const payload = to ? { ...event, to } : event;
  process.stdout.write(JSON.stringify(payload) + "\n");
}

function replyTo(cmd: Command): string | undefined {
  return "to" in cmd && typeof cmd.to === "string" ? cmd.to : undefined;
}

function gitBranch(cwd: string): Promise<string | null | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["symbolic-ref", "--short", "HEAD"],
      { cwd, windowsHide: true, timeout: 5_000 },
      (error, stdout) => {
        if (!error) resolve(stdout.trim() || null);
        else resolve(error.code === 128 ? null : undefined);
      },
    );
  });
}

async function openVisual(cmd: { html: string; title: string }): Promise<void> {
  const dir = join(tmpdir(), "arkadia-visuals");
  await mkdir(dir, { recursive: true });
  const slug =
    cmd.title
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\w-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "visuel";
  const hash = createHash("sha256").update(cmd.html).digest("hex").slice(0, 8);
  const file = join(dir, `${slug}-${hash}.html`);
  await writeFile(file, cmd.html, "utf8");
  openWithSystem(file);
}

const visualMcp = new AntigravityVisualMcp();
let sleepAfterMs: number | null = DEFAULT_SLEEP_MS;
const chats = new Map<string, AntigravityChat>();
const relaunching = new Map<string, Promise<void>>();

/** Built-in slash commands always offered alongside Antigravity's own. */
const EXTRA_COMMANDS = [
  {
    name: "clear",
    description: "Nouvelle conversation",
    argumentHint: "",
    aliases: ["new"],
    builtin: true,
  },
];

class AntigravityChat {
  readonly chatId: string;
  readonly cwd: string;
  readonly chatEnv: Record<string, string>;
  sessionId: string | null;

  private client: AcpClient | null = null;
  private bootPromise: Promise<void> | null = null;
  private ended = false;
  private silent = false;
  private asleep = false;
  private lastActive = Date.now();
  private lastBranch: string | null | undefined = undefined;

  // Settings.
  private model: string;
  private effort: EffortLevel | null;
  private mode: PermissionMode;
  private configuring = false;
  private models: ArkadiaModelRow[] = [];
  private availableModels: AcpAvailableModel[] = [];
  private commands: {
    name: string;
    description: string;
    argumentHint: string;
    aliases?: string[];
    builtin?: boolean;
  }[] = [];
  private title: string | null = null;

  // Replay log & history.
  private log: Record<string, unknown>[] = [];
  private allHistoryMessages: Record<string, unknown>[] = [];
  private rewindPointsList: RewindPoint[] = [];
  private rewindCarryover = "";

  // Turn & streaming state.
  private working = false;
  private turnAutoCompact: "turn" | "idle" | null = null;
  private currentUserUuid: string | null = null;
  private queue: QueuedMessage[] = [];
  private draining = false;
  private streamMsgId: string | null = null;
  private streamBlockIndex = 0;
  private activeBlockKind: "text" | "thinking" | null = null;
  private streamThinking = "";
  private streamText = "";
  private activeTools = new Map<string, NormalizedTool>();
  private inFlightVisualIds: string[] = [];

  // Context & compaction tracking.
  private contextTokens = 0;
  private contextMax = 1_048_576;
  private idleCompactTried = false;
  private turnCompactTimer: NodeJS.Timeout | null = null;

  // Pending interactions.
  private pendingPermissions = new Map<string, PendingPermission>();
  private pendingElicitations = new Map<string, PendingElicitation>();

  // Visual checks.
  private visualPages = new Map<string, Record<string, unknown>>();
  private visualWaiters = new Map<
    string,
    (report: VisualReport | null) => void
  >();

  // `!` commands.
  private runningBangs = new Map<string, BangRun>();
  private pendingBashBlocks: string[] = [];

  // Per-turn file snapshots for `/rewind` code restore.
  private turnSnapshots = new Map<string, Map<string, FileSnapshot>>();

  private readonly startCmd: StartCommand;
  private resolveStopped!: () => void;
  readonly stopped: Promise<void>;

  constructor(
    chatId: string,
    startCmd: StartCommand,
    initialRewind?: {
      kept: Record<string, unknown>[];
      prompt: string;
      points: RewindPoint[];
    },
  ) {
    this.chatId = chatId;
    this.startCmd = startCmd;
    this.cwd = startCmd.cwd;
    this.chatEnv = startCmd.env ?? {};
    this.sessionId = startCmd.resume ?? null;
    this.model = startCmd.model || DEFAULT_ANTIGRAVITY_MODEL;
    this.effort = startCmd.effort ?? DEFAULT_ANTIGRAVITY_EFFORT;
    this.mode = startCmd.permissionMode ?? DEFAULT_ANTIGRAVITY_MODE;
    this.stopped = new Promise((r) => {
      this.resolveStopped = r;
    });

    visualMcp.register(chatId, {
      takeVisualToolUseId: () => this.inFlightVisualIds.shift() ?? null,
      checkVisual: (visual) => this.checkVisual(visual),
    });

    // Synchronous constructor announcements.
    this.out({ type: "info", chatId, model: this.model, mode: this.mode });
    if (this.effort) this.out({ type: "effort", chatId, effort: this.effort });
    if (startCmd.cut) {
      this.out({
        type: "notice",
        chatId,
        text: "Antigravity a redémarré : le tour en cours a été coupé.",
        tone: "error",
      });
    }

    if (initialRewind) {
      this.allHistoryMessages = initialRewind.kept;
      this.rewindPointsList = initialRewind.points;
      this.rewindCarryover = initialRewind.prompt;
      const tail = initialRewind.kept.slice(-HISTORY_LIMIT);
      this.out({
        type: "history",
        chatId,
        messages: tail,
        truncated: initialRewind.kept.length > tail.length,
      });
    }

    if (startCmd.asleep) {
      this.asleep = true;
      if (this.sessionId) {
        this.remember({ type: "info", chatId, sessionId: this.sessionId });
      }
      this.out({ type: "asleep", chatId });
      return;
    }

    this.bootPromise = this.boot(startCmd).catch((err) => {
      if (this.ended || this.silent) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.finish(msg);
    });
  }

  touch(): void {
    this.lastActive = Date.now();
  }

  private remember(event: Record<string, unknown>): Record<string, unknown> {
    const stamped = { ...event, at: Date.now() };
    this.log.push(stamped);
    if (this.log.length > LOG_LIMIT) {
      this.log.splice(0, this.log.length - LOG_LIMIT);
    }
    return stamped;
  }

  private out(event: Record<string, unknown>): void {
    if (this.silent) return;
    emit(this.remember(event));
  }

  private sleepFacts(): SleepFacts {
    return {
      turn: this.working,
      tasks: 0,
      requests: this.pendingPermissions.size + this.pendingElicitations.size,
      queued: this.queue.length,
      bangs: this.runningBangs.size,
      crons: 0,
    };
  }

  private async boot(cmd: StartCommand, waking = false): Promise<void> {
    const client = new AcpClient({
      binary: AGY_BIN,
      cwd: this.cwd,
      env: this.chatEnv,
      onNotification: (method, params) =>
        this.onAcpNotification(method, params),
      onRequest: (method, params) => this.onAcpRequest(method, params),
      onStderr: (line) => {
        if (line.trim()) process.stderr.write(`[agy ${this.chatId}] ${line}\n`);
      },
      onExit: (code) => {
        if (this.client !== client) return;
        this.client = null;
        if (this.ended || this.silent || this.asleep) return;
        this.finish(
          code === 0
            ? "Session Antigravity terminée"
            : `Antigravity s'est arrêté (code ${code ?? "?"})`,
        );
      },
    });
    this.client = client;
    try {
      await this.openSession(client, cmd, waking);
    } catch (err) {
      // A failed wake leaves no `agy acp` behind (a first boot's failure
      // ends the chat, `finish` closes it).
      if (waking && this.client === client) {
        this.client = null;
        void client.close();
      }
      throw err;
    }
  }

  private async openSession(
    client: AcpClient,
    cmd: StartCommand,
    waking: boolean,
  ): Promise<void> {
    const init = await client.request<Record<string, unknown>>(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "arkadia", version: "0.1.0" },
      },
      30_000,
    );

    if (this.ended || this.client !== client) return;

    const mcpServer = await visualMcp.serverConfig(this.chatId);
    const agMeta = rec(rec(init.agentCapabilities)._meta).antigravity;
    const supportsAppend = rec(rec(agMeta).systemPrompt).append === true;
    const sessionMeta = supportsAppend
      ? { antigravity: { systemPrompt: { append: VISUAL_RULE } } }
      : undefined;

    // Resolve `--continue` via `session/list` for this cwd.
    let targetSessionId = this.sessionId;
    if (!targetSessionId && cmd.continue && !waking) {
      try {
        const listed = await client.request<{
          sessions?: Record<string, unknown>[];
        }>("session/list", { cwd: this.cwd }, 15_000);
        const want = pathKey(this.cwd);
        const match = (listed.sessions ?? []).find(
          (s) => pathKey(str(s.cwd)) === want,
        );
        if (match && str(match.sessionId)) {
          targetSessionId = str(match.sessionId)!;
          this.title = str(match.title) ?? this.title;
        } else {
          this.out({
            type: "history",
            chatId: this.chatId,
            messages: [],
            truncated: false,
          });
        }
      } catch {
        this.out({
          type: "history",
          chatId: this.chatId,
          messages: [],
          truncated: false,
        });
      }
    }

    let sessionResp: Record<string, unknown>;
    if (targetSessionId) {
      if (waking || cmd.keep) {
        // Silent resume: page already displays the history.
        sessionResp = await client
          .request<Record<string, unknown>>(
            "session/resume",
            {
              sessionId: targetSessionId,
              cwd: this.cwd,
              mcpServers: [mcpServer],
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            },
            30_000,
          )
          .catch(async () => {
            // Fallback to load if resume rejected. Load replays the whole
            // history: collect it and drop it, the page already shows it
            // (streamed, it would come back as live messages).
            this.historyCollector = new HistoryCollector();
            try {
              return await client.request<Record<string, unknown>>(
                "session/load",
                {
                  sessionId: targetSessionId,
                  cwd: this.cwd,
                  mcpServers: [mcpServer],
                  ...(sessionMeta ? { _meta: sessionMeta } : {}),
                },
                30_000,
              );
            } finally {
              this.historyCollector = null;
            }
          });
        this.sessionId = str(sessionResp.sessionId) ?? targetSessionId;
        this.remember({
          type: "info",
          chatId: this.chatId,
          sessionId: this.sessionId,
        });
      } else {
        // Load with history replay into `HistoryCollector`.
        const collector = new HistoryCollector();
        this.historyCollector = collector;
        try {
          sessionResp = await client.request<Record<string, unknown>>(
            "session/load",
            {
              sessionId: targetSessionId,
              cwd: this.cwd,
              mcpServers: [mcpServer],
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            },
            45_000,
          );
        } finally {
          this.historyCollector = null;
        }
        this.sessionId = str(sessionResp.sessionId) ?? targetSessionId;
        const { messages, rewindPoints } = collector.finish();
        const sliced = cmd.historyBefore
          ? buildRewindCarryover(messages, cmd.historyBefore)
          : { kept: messages, prompt: "" };
        this.allHistoryMessages = sliced.kept;
        this.rewindPointsList = cmd.historyBefore
          ? rewindPoints.filter((p) =>
              sliced.kept.some((m) => m.uuid === p.uuid),
            )
          : rewindPoints;
        if (cmd.historyBefore) this.rewindCarryover = sliced.prompt;
        const tail = sliced.kept.slice(-HISTORY_LIMIT);
        this.out({
          type: "history",
          chatId: this.chatId,
          messages: tail,
          truncated: sliced.kept.length > tail.length,
        });
        this.out({
          type: "info",
          chatId: this.chatId,
          sessionId: this.sessionId,
          ...(this.title ? { title: this.title } : {}),
        });
      }
    } else {
      sessionResp = await client.request<Record<string, unknown>>(
        "session/new",
        {
          cwd: this.cwd,
          mcpServers: [mcpServer],
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        },
        30_000,
      );
      this.sessionId = str(sessionResp.sessionId) ?? null;
    }

    if (this.ended || this.client !== client || !this.sessionId) return;

    // Parse initial models/effort/mode from session response.
    const rawModels = rec(sessionResp.models);
    if (Array.isArray(rawModels.availableModels)) {
      this.availableModels = rawModels.availableModels as AcpAvailableModel[];
    }
    this.applyParsedSettings(sessionResp, false);

    // Apply desired model, effort (`xhigh` by default), and mode (`auto` by default).
    await this.applyDesiredConfig(client, this.sessionId);

    // Emit initial `sdk` system/init + models + effort + info + commands + gitBranch.
    this.out({
      type: "sdk",
      chatId: this.chatId,
      message: {
        type: "system",
        subtype: "init",
        session_id: this.sessionId,
        model: this.model,
        permissionMode: this.mode,
        slash_commands: this.commands.map((c) => c.name),
      },
    });
    if (this.models.length > 0) {
      this.out({ type: "models", chatId: this.chatId, models: this.models });
    }
    this.out({ type: "effort", chatId: this.chatId, effort: this.effort });
    this.out({
      type: "info",
      chatId: this.chatId,
      sessionId: this.sessionId,
      model: this.model,
      mode: this.mode,
      ...(this.title ? { title: this.title } : {}),
    });
    this.emitCommands();
    void this.refreshBranch();
  }

  private historyCollector: HistoryCollector | null = null;

  private applyParsedSettings(
    payload: Record<string, unknown>,
    emitUpdates: boolean,
  ): void {
    const parsed = parseSessionSettings({
      configOptions: Array.isArray(payload.configOptions)
        ? (payload.configOptions as AcpConfigOption[])
        : undefined,
      models:
        this.availableModels.length > 0
          ? { availableModels: this.availableModels }
          : (payload.models as
              | { availableModels?: AcpAvailableModel[] }
              | undefined),
      modes: payload.modes as { currentModeId?: string } | undefined,
    });
    if (parsed.models.length > 0) {
      this.models = parsed.models;
      if (emitUpdates) {
        this.out({ type: "models", chatId: this.chatId, models: this.models });
      }
    }
    if (emitUpdates) {
      if (parsed.currentModel && parsed.currentModel !== this.model) {
        this.model = parsed.currentModel;
        this.out({ type: "info", chatId: this.chatId, model: this.model });
      }
      if (parsed.currentEffort !== this.effort) {
        this.effort = parsed.currentEffort;
        this.out({ type: "effort", chatId: this.chatId, effort: this.effort });
      }
      if (parsed.currentMode && parsed.currentMode !== this.mode) {
        this.mode = parsed.currentMode;
        this.emitModeStatus(this.mode);
      }
    }
  }

  private async applyDesiredConfig(
    client: AcpClient,
    sessionId: string,
  ): Promise<void> {
    this.configuring = true;
    const wantModel = this.model;
    const wantEffort = this.effort;
    const wantMode = this.mode;
    try {
      // 1. Model (if available in catalog).
      const knownModel = this.models.find((m) => m.value === wantModel);
      if (knownModel) {
        try {
          const res = await client.request<Record<string, unknown>>(
            "session/set_config_option",
            { sessionId, configId: "model", value: knownModel.value },
            15_000,
          );
          this.applyParsedSettings(res, false);
          this.model = knownModel.value;
        } catch {
          // Keep whatever model ACP chose.
        }
      } else if (this.models.length > 0) {
        this.model = this.models[0].value;
      }

      // 2. Thought level (effort): apply if supported by the chosen model.
      const activeModel = this.models.find((m) => m.value === this.model);
      const supported = activeModel?.supportedEffortLevels ?? [];
      if (supported.length > 0) {
        const targetEffort =
          wantEffort && supported.includes(wantEffort)
            ? wantEffort
            : supported.includes(DEFAULT_ANTIGRAVITY_EFFORT)
              ? DEFAULT_ANTIGRAVITY_EFFORT
              : supported[supported.length - 1];
        try {
          const res = await client.request<Record<string, unknown>>(
            "session/set_config_option",
            { sessionId, configId: "thought_level", value: targetEffort },
            15_000,
          );
          this.applyParsedSettings(res, false);
          this.effort = targetEffort;
        } catch {
          // Ignore if runtime rejected thought_level.
        }
      } else {
        this.effort = null;
      }

      // 3. Mode (`auto` by default).
      try {
        await client.request(
          "session/set_mode",
          { sessionId, modeId: toAcpMode(wantMode) },
          15_000,
        );
        this.mode = wantMode;
      } catch {
        this.mode = "default";
      }
    } finally {
      this.configuring = false;
    }
  }

  private emitModeStatus(mode: PermissionMode): void {
    this.out({
      type: "sdk",
      chatId: this.chatId,
      message: {
        type: "system",
        subtype: "status",
        status: null,
        permissionMode: mode,
      },
    });
  }

  private emitCommands(): void {
    const seen = new Set(this.commands.map((c) => c.name));
    const merged = [
      ...EXTRA_COMMANDS.filter((c) => !seen.has(c.name)),
      ...this.commands,
    ];
    this.out({ type: "commands", chatId: this.chatId, commands: merged });
  }

  private async ensureAwake(): Promise<AcpClient> {
    if (this.ended) throw new Error("Conversation fermée");
    if (this.asleep) {
      this.asleep = false;
      this.out({ type: "awake", chatId: this.chatId });
      this.bootPromise = this.wake();
    }
    if (this.bootPromise) await this.settleBoot(this.bootPromise);
    // A first boot that failed ended the chat: no boot again.
    if (this.ended) throw new Error("Conversation fermée");
    if (!this.client || !this.client.alive) {
      this.bootPromise = this.wake();
      await this.settleBoot(this.bootPromise);
    }
    if (!this.client) throw new Error("Serveur Antigravity indisponible");
    return this.client;
  }

  /**
   * A silent boot (wake, dead client). On failure `boot` closes its
   * half-started `agy acp` and the error goes to this send only: the
   * next one boots again.
   */
  private wake(): Promise<void> {
    return this.boot(this.startCmd, true);
  }

  /** Awaits a boot, never leaving it cached once settled (failed included). */
  private async settleBoot(boot: Promise<void>): Promise<void> {
    try {
      await boot;
    } finally {
      if (this.bootPromise === boot) this.bootPromise = null;
    }
  }

  // ─── ACP Notifications & Requests ───────────────────────────────

  private onAcpNotification(
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (this.ended || this.silent) return;
    if (method !== "session/update") return;
    const update = rec(params.update);
    const kind = str(update.sessionUpdate);
    if (!kind) return;

    // During `session/load`, collect history instead of live streaming.
    if (this.historyCollector) {
      if (kind === "session_info_update" && str(update.title)) {
        this.title = str(update.title)!;
      } else if (kind === "available_commands_update") {
        this.handleCommandsUpdate(update);
      } else if (kind === "usage_update") {
        this.handleUsageUpdate(update);
      } else {
        this.historyCollector.push(update);
      }
      return;
    }

    switch (kind) {
      case "available_commands_update":
        this.handleCommandsUpdate(update);
        this.emitCommands();
        return;

      case "session_info_update": {
        const title = str(update.title)?.trim();
        if (title && title !== this.title) {
          this.title = title;
          this.out({ type: "info", chatId: this.chatId, title });
          this.out({
            type: "sdk",
            chatId: this.chatId,
            message: {
              type: "system",
              subtype: "session_title_changed",
              title,
            },
          });
        }
        return;
      }

      case "config_option_update":
        if (!this.configuring) this.applyParsedSettings(update, true);
        return;

      case "current_mode_update": {
        const m = str(update.currentModeId);
        if (m && !this.configuring) {
          this.mode = fromAcpMode(m);
          this.emitModeStatus(this.mode);
        }
        return;
      }

      case "usage_update":
        this.handleUsageUpdate(update);
        return;

      case "agent_thought_chunk": {
        if (this.turnAutoCompact) return;
        const content = rec(update.content);
        if (
          content.type === "text" &&
          typeof content.text === "string" &&
          content.text
        ) {
          this.pushStreamDelta("thinking", content.text);
        }
        return;
      }

      case "agent_message_chunk": {
        if (this.turnAutoCompact) return;
        const content = rec(update.content);
        if (
          content.type === "text" &&
          typeof content.text === "string" &&
          content.text
        ) {
          this.pushStreamDelta("text", content.text);
        }
        return;
      }

      case "tool_call":
      case "tool_call_update":
        this.handleToolUpdate(update);
        return;
    }
  }

  private handleCommandsUpdate(update: Record<string, unknown>): void {
    const raw = Array.isArray(update.availableCommands)
      ? update.availableCommands
      : [];
    const list: typeof this.commands = [];
    for (const item of raw) {
      const o = rec(item);
      const name = str(o.name)?.replace(/^\//, "");
      if (!name) continue;
      const inputHint = str(rec(o.input).hint) ?? "";
      list.push({
        name,
        description: str(o.description) ?? "",
        argumentHint: inputHint,
      });
    }
    this.commands = list;
  }

  private handleUsageUpdate(update: Record<string, unknown>): void {
    const used = typeof update.used === "number" ? update.used : null;
    const size =
      typeof update.size === "number" && update.size > 0
        ? update.size
        : this.contextMax;
    if (used === null) return;
    this.contextTokens = used;
    this.contextMax = size;
    const percentage = Math.min(100, Math.round((used / size) * 100));
    this.out({
      type: "context",
      chatId: this.chatId,
      percentage,
      totalTokens: used,
      maxTokens: size,
      model: this.model,
    });
  }

  private pushStreamDelta(kind: "text" | "thinking", delta: string): void {
    // Switching between thinking and text: start a new block index on the same api_message_id.
    if (this.activeBlockKind !== kind) {
      if (!this.streamMsgId) {
        this.streamMsgId = `ag-msg-${randomUUID()}`;
        this.streamBlockIndex = 0;
      } else if (this.activeBlockKind !== null) {
        this.streamBlockIndex += 1;
      }
      this.activeBlockKind = kind;
      this.out({
        type: "sdk",
        chatId: this.chatId,
        message: {
          type: "stream_event",
          uuid: `ag-ev-${randomUUID()}`,
          api_message_id: this.streamMsgId,
          parent_tool_use_id: null,
          event: {
            type: "content_block_start",
            index: this.streamBlockIndex,
            content_block:
              kind === "thinking"
                ? { type: "thinking", thinking: "" }
                : { type: "text", text: "" },
          },
        },
      });
    }

    if (kind === "thinking") this.streamThinking += delta;
    else this.streamText += delta;

    this.out({
      type: "sdk",
      chatId: this.chatId,
      message: {
        type: "stream_event",
        uuid: `ag-ev-${randomUUID()}`,
        api_message_id: this.streamMsgId,
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: this.streamBlockIndex,
          delta:
            kind === "thinking"
              ? { type: "thinking_delta", thinking: delta }
              : { type: "text_delta", text: delta },
        },
      },
    });
  }

  /**
   * Commits any open streaming thinking/text into a final `sdk/assistant` message
   * sharing the exact `message.id === streamMsgId` so `chatState.ts` replaces
   * the live stream in place without duplicating it, and survives stream purge.
   */
  private flushStreamBlocks(): void {
    const content: Record<string, unknown>[] = [];
    if (this.streamThinking) {
      content.push({ type: "thinking", thinking: this.streamThinking });
    }
    if (this.streamText) {
      content.push({ type: "text", text: this.streamText });
    }
    const msgId = this.streamMsgId ?? `ag-msg-${randomUUID()}`;
    this.streamMsgId = null;
    this.streamBlockIndex = 0;
    this.activeBlockKind = null;
    this.streamThinking = "";
    this.streamText = "";

    if (content.length === 0) return;
    const msg = {
      type: "assistant",
      uuid: msgId,
      timestamp: new Date().toISOString(),
      parent_tool_use_id: null,
      message: {
        id: msgId,
        role: "assistant",
        model: this.model,
        content,
      },
    };
    this.allHistoryMessages.push(msg);
    this.out({ type: "sdk", chatId: this.chatId, message: msg });
  }

  private handleToolUpdate(update: Record<string, unknown>): void {
    const id = str(update.toolCallId);
    if (!id) return;
    const status = str(update.status);
    const norm = normalizeAcpTool(update);
    const known = this.activeTools.get(id);

    if (!known) {
      // Flush text/thinking before the tool card so order is preserved.
      this.flushStreamBlocks();
      this.activeTools.set(id, norm);

      if (norm.isVisual) {
        this.inFlightVisualIds.push(id);
      }

      // Snapshot file before edit/write for `/rewind` code restore.
      if (
        (norm.name === "Edit" ||
          norm.name === "MultiEdit" ||
          norm.name === "Write") &&
        typeof norm.input.file_path === "string" &&
        norm.input.file_path
      ) {
        void this.captureFileSnapshot(norm.input.file_path);
      }

      if (!this.turnAutoCompact) {
        const msg = {
          type: "assistant",
          uuid: `ag-tu-${id}`,
          timestamp: new Date().toISOString(),
          parent_tool_use_id: null,
          message: {
            id: `ag-tu-${id}`,
            role: "assistant",
            model: this.model,
            content: [
              { type: "tool_use", id, name: norm.name, input: norm.input },
            ],
          },
        };
        this.allHistoryMessages.push(msg);
        this.out({ type: "sdk", chatId: this.chatId, message: msg });
      }
    } else if (
      Object.keys(norm.input).length > Object.keys(known.input).length
    ) {
      // Update tool input if ACP filled richer args on a follow-up frame.
      this.activeTools.set(id, norm);
      if (!this.turnAutoCompact) {
        this.out({
          type: "sdk",
          chatId: this.chatId,
          message: {
            type: "assistant",
            uuid: `ag-tu-${id}`,
            timestamp: new Date().toISOString(),
            parent_tool_use_id: null,
            message: {
              id: `ag-tu-${id}`,
              role: "assistant",
              model: this.model,
              content: [
                { type: "tool_use", id, name: norm.name, input: norm.input },
              ],
            },
          },
        });
      }
    }

    if (
      status === "completed" ||
      status === "failed" ||
      status === "cancelled"
    ) {
      const tool = this.activeTools.get(id) ?? norm;
      this.activeTools.delete(id);
      if (tool.isVisual) {
        const idx = this.inFlightVisualIds.indexOf(id);
        if (idx >= 0) this.inFlightVisualIds.splice(idx, 1);
      }
      if (!this.turnAutoCompact) {
        const res = normalizeAcpToolResult(update, tool.name);
        const msg = {
          type: "user",
          uuid: `ag-tr-${id}`,
          timestamp: new Date().toISOString(),
          parent_tool_use_id: null,
          ...(res.structured ? { tool_use_result: res.structured } : {}),
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                content: res.text,
                is_error: res.isError,
              },
            ],
          },
        };
        this.allHistoryMessages.push(msg);
        this.out({ type: "sdk", chatId: this.chatId, message: msg });
      }
    }
  }

  private async captureFileSnapshot(filePath: string): Promise<void> {
    const turnKey = this.currentUserUuid;
    if (!turnKey) return;
    let map = this.turnSnapshots.get(turnKey);
    if (!map) {
      map = new Map();
      this.turnSnapshots.set(turnKey, map);
    }
    const key = normalizeAcpPath(filePath);
    if (map.has(key)) return;
    try {
      const before = await readFile(key, "utf8");
      map.set(key, { before });
    } catch {
      map.set(key, { before: null });
    }
  }

  private async onAcpRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (method === "session/request_permission") {
      const toolCall = rec(params.toolCall);
      const options = (Array.isArray(params.options) ? params.options : [])
        .map((o) => rec(o))
        .filter((o) => typeof o.optionId === "string")
        .map((o) => ({
          optionId: o.optionId as string,
          name: str(o.name),
          kind: str(o.kind),
        }));

      // Auto-approve our own `show_visual` MCP tool silently.
      if (isAcpVisualPermission(toolCall)) {
        // Never fall back to a reject option: none to allow means cancelled.
        const allow =
          options.find((o) => o.kind === "allow_always") ??
          options.find((o) => o.kind === "allow_once");
        return {
          outcome: allow
            ? { outcome: "selected", optionId: allow.optionId }
            : { outcome: "cancelled" },
        };
      }

      const requestId = `ag-perm-${randomUUID()}`;
      const isInteraction = isAcpInteractionQuestion(toolCall);
      const event = buildPermissionEvent(
        this.chatId,
        requestId,
        toolCall,
        options,
      );
      this.out(event);

      return new Promise((resolve) => {
        this.pendingPermissions.set(requestId, {
          requestId,
          toolCall,
          options,
          isInteraction,
          resolve,
        });
      });
    }

    if (method === "elicitation/create") {
      const requestId = `ag-elicit-${randomUUID()}`;
      const mode = params.mode === "url" ? "url" : "form";
      this.out({
        type: "elicitation",
        chatId: this.chatId,
        requestId,
        request: {
          serverName: str(params.serverName) ?? "Antigravity",
          message: str(params.message) ?? "",
          mode,
          ...(str(params.url) ? { url: str(params.url) } : {}),
          ...(str(params.elicitationId)
            ? { elicitationId: str(params.elicitationId) }
            : {}),
          ...(params.requestedSchema
            ? { requestedSchema: params.requestedSchema }
            : {}),
          ...(str(params.title) ? { title: str(params.title) } : {}),
        },
      });
      return new Promise((resolve) => {
        this.pendingElicitations.set(requestId, { requestId, resolve });
      });
    }

    throw new AcpRpcError({
      code: -32601,
      message: `Unsupported client method: ${method}`,
    });
  }

  // ─── Commands from Arkadia Page ─────────────────────────────────

  async send(
    text: string,
    images?: ImageInput[],
    priority?: "now",
    pastes?: string[],
  ): Promise<void> {
    if (this.ended) return;
    this.cancelTurnCompactTimer();

    // Handle `/clear` and `/new` locally by opening a fresh ACP session.
    const trimmed = text.trim();
    if (
      (trimmed === "/clear" || trimmed === "/new") &&
      (!images || images.length === 0)
    ) {
      await this.resetConversation();
      return;
    }

    const uuid = `ag-u-${randomUUID()}`;
    this.out({
      type: "user_sent",
      chatId: this.chatId,
      text,
      images: images?.length ?? 0,
      ...(images?.length
        ? {
            pasted: images.map((i) => ({
              mediaType: i.mediaType,
              data: i.data,
            })),
          }
        : {}),
      ...(pastes?.length ? { pastes } : {}),
      uuid,
    });

    const msg: QueuedMessage = { uuid, text, images, pastes };

    if (this.working) {
      if (priority === "now") {
        // Put at the front of the queue and interrupt the current turn.
        this.queue.unshift(msg);
        this.out({
          type: "sdk",
          chatId: this.chatId,
          message: {
            type: "command_lifecycle",
            command_uuid: uuid,
            state: "queued",
          },
        });
        await this.interrupt();
        return;
      }
      this.queue.push(msg);
      this.out({
        type: "sdk",
        chatId: this.chatId,
        message: {
          type: "command_lifecycle",
          command_uuid: uuid,
          state: "queued",
        },
      });
      return;
    }

    this.queue.push(msg);
    void this.drainQueue();
  }

  private async drainQueue(): Promise<void> {
    if (this.draining || this.ended) return;
    this.draining = true;
    try {
      while (this.queue.length > 0 && !this.ended) {
        const next = this.queue.shift()!;
        await this.runTurn(next);
      }
    } finally {
      this.draining = false;
    }
  }

  private async runTurn(msg: QueuedMessage): Promise<void> {
    if (this.ended) return;
    this.working = true;
    this.turnAutoCompact = msg.autoCompact ?? null;
    this.idleCompactTried = false;
    const startedAt = Date.now();

    if (!msg.silent) {
      this.currentUserUuid = msg.uuid;
      this.allHistoryMessages.push({
        type: "user",
        uuid: msg.uuid,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: msg.text },
      });
      this.rewindPointsList.push({
        uuid: msg.uuid,
        text: msg.text,
        timestamp: new Date().toISOString(),
      });
      this.out({
        type: "sdk",
        chatId: this.chatId,
        message: {
          type: "command_lifecycle",
          command_uuid: msg.uuid,
          state: "started",
        },
      });
      this.out({
        type: "sdk",
        chatId: this.chatId,
        message: { type: "system", subtype: "status", status: "requesting" },
      });
    }

    try {
      const client = await this.ensureAwake();
      if (!this.sessionId)
        throw new Error("Session Antigravity non initialisée");

      let bashPrefix = "";
      if (!msg.silent && this.pendingBashBlocks.length > 0) {
        bashPrefix = this.pendingBashBlocks.splice(0).join("\n\n");
      }
      let effectiveText = msg.text;
      if (!msg.silent && this.rewindCarryover) {
        effectiveText = `${this.rewindCarryover}\n\n${effectiveText}`;
        this.rewindCarryover = "";
      }

      const prompt = buildAcpPrompt(
        effectiveText,
        msg.images,
        bashPrefix || undefined,
      );
      const preTokens = this.contextTokens;
      const result = await client.request<Record<string, unknown>>(
        "session/prompt",
        {
          sessionId: this.sessionId,
          prompt,
        },
      );

      this.flushStreamBlocks();

      const stopReason = str(result.stopReason) ?? "end_turn";
      const usage = rec(result.usage);
      const outTokens =
        typeof usage.outputTokens === "number" ? usage.outputTokens : 0;
      if (!msg.silent && outTokens > 0) {
        this.out({
          type: "sdk",
          chatId: this.chatId,
          message: {
            type: "stream_event",
            uuid: `ag-tok-${randomUUID()}`,
            api_message_id: `ag-turn-${msg.uuid}`,
            parent_tool_use_id: null,
            event: {
              type: "message_delta",
              usage: { output_tokens: outTokens },
            },
          },
        });
      }

      if (msg.autoCompact) {
        this.out({
          type: "sdk",
          chatId: this.chatId,
          message: {
            type: "system",
            subtype: "compact_boundary",
            uuid: `ag-cmp-${randomUUID()}`,
            autoCompact: msg.autoCompact,
            compact_metadata: {
              trigger: "auto",
              pre_tokens: preTokens,
              post_tokens: this.contextTokens,
            },
          },
        });
      } else {
        const cancelled = stopReason === "cancelled";
        this.out({
          type: "sdk",
          chatId: this.chatId,
          message: {
            type: "result",
            uuid: `ag-res-${randomUUID()}`,
            parent_tool_use_id: null,
            subtype: "success",
            is_error: false,
            duration_ms: Date.now() - startedAt,
            num_turns: 1,
            ...(cancelled ? { terminal_reason: "aborted_streaming" } : {}),
          },
        });
      }
    } catch (err) {
      this.flushStreamBlocks();
      const message = err instanceof Error ? err.message : String(err);
      if (!msg.autoCompact) {
        this.out({
          type: "sdk",
          chatId: this.chatId,
          message: {
            type: "result",
            uuid: `ag-err-${randomUUID()}`,
            parent_tool_use_id: null,
            subtype: "error_during_execution",
            is_error: true,
            duration_ms: Date.now() - startedAt,
            num_turns: 1,
            errors: [message],
          },
        });
      }
    } finally {
      this.working = false;
      this.turnAutoCompact = null;
      this.activeTools.clear();
      this.inFlightVisualIds = [];
      // Purge transient stream deltas from replay log (as `server.ts` does).
      this.log = this.log.filter(
        (e) => !(e.type === "sdk" && rec(e.message).type === "stream_event"),
      );
      if (!msg.silent) {
        void this.refreshBranch();
        this.scheduleTurnCompactIfDue();
      }
    }
  }

  private scheduleTurnCompactIfDue(): void {
    this.cancelTurnCompactTimer();
    if (this.contextTokens < AUTO_COMPACT_TURN_TOKENS) return;
    this.turnCompactTimer = setTimeout(() => {
      this.turnCompactTimer = null;
      if (this.ended || this.asleep || !atRest(this.sleepFacts())) return;
      if (this.contextTokens < AUTO_COMPACT_TURN_TOKENS) return;
      this.queue.push({
        uuid: `ag-cmp-${randomUUID()}`,
        text: "/compact",
        silent: true,
        autoCompact: "turn",
      });
      void this.drainQueue();
    }, AUTO_COMPACT_TURN_DELAY_MS);
  }

  private cancelTurnCompactTimer(): void {
    if (this.turnCompactTimer) {
      clearTimeout(this.turnCompactTimer);
      this.turnCompactTimer = null;
    }
  }

  private async resetConversation(): Promise<void> {
    if (this.working) await this.interrupt();
    const client = await this.ensureAwake();
    const oldSessionId = this.sessionId;
    if (oldSessionId) {
      await client
        .request("session/close", { sessionId: oldSessionId }, 5_000)
        .catch(() => {});
    }
    this.log = [];
    this.allHistoryMessages = [];
    this.rewindPointsList = [];
    this.rewindCarryover = "";
    this.turnSnapshots.clear();
    this.title = null;
    this.contextTokens = 0;

    const mcpServer = await visualMcp.serverConfig(this.chatId);
    const resp = await client.request<Record<string, unknown>>(
      "session/new",
      {
        cwd: this.cwd,
        mcpServers: [mcpServer],
        _meta: { antigravity: { systemPrompt: { append: VISUAL_RULE } } },
      },
      30_000,
    );
    this.sessionId = str(resp.sessionId) ?? null;
    if (this.sessionId) await this.applyDesiredConfig(client, this.sessionId);

    this.out({
      type: "sdk",
      chatId: this.chatId,
      message: { type: "conversation_reset", uuid: `ag-rst-${randomUUID()}` },
    });
    if (this.sessionId) {
      this.out({
        type: "sdk",
        chatId: this.chatId,
        message: {
          type: "system",
          subtype: "init",
          session_id: this.sessionId,
          model: this.model,
          permissionMode: this.mode,
          slash_commands: this.commands.map((c) => c.name),
        },
      });
      this.out({
        type: "info",
        chatId: this.chatId,
        sessionId: this.sessionId,
        model: this.model,
        mode: this.mode,
      });
    }
    if (this.models.length > 0) {
      this.out({ type: "models", chatId: this.chatId, models: this.models });
    }
    this.out({ type: "effort", chatId: this.chatId, effort: this.effort });
  }

  async interrupt(): Promise<void> {
    // Reject any waiting permission/elicitation so `session/prompt` unblocks cleanly.
    for (const [id, p] of this.pendingPermissions) {
      p.resolve({ outcome: { outcome: "cancelled" } });
      this.out({
        type: "permission_resolved",
        chatId: this.chatId,
        requestId: id,
      });
    }
    this.pendingPermissions.clear();
    for (const [id, e] of this.pendingElicitations) {
      e.resolve({ action: "cancel" });
      this.out({
        type: "elicitation_resolved",
        chatId: this.chatId,
        requestId: id,
      });
    }
    this.pendingElicitations.clear();

    if (this.client?.alive && this.sessionId) {
      this.client.notify("session/cancel", { sessionId: this.sessionId });
    }
  }

  async answer(
    requestId: string,
    result: {
      behavior: "allow" | "deny";
      updatedInput?: Record<string, unknown>;
      updatedPermissions?: unknown[];
      message?: string;
    },
    images?: ImageInput[],
  ): Promise<void> {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return;
    this.pendingPermissions.delete(requestId);
    this.out({ type: "permission_resolved", chatId: this.chatId, requestId });

    const finalResult = images?.length
      ? await withAnswerImages(result, images)
      : result;

    if (pending.isInteraction) {
      if (finalResult.behavior !== "allow") {
        pending.resolve({ outcome: { outcome: "cancelled" } });
        return;
      }
      const answers = rec(rec(finalResult.updatedInput).answers);
      const firstVal = Object.values(answers)[0];
      const chosenLabel = typeof firstVal === "string" ? firstVal : "";
      // An answer that names no option cancels: never option A in its place.
      const match = matchAcpInteractionOption(pending.options, chosenLabel);
      pending.resolve({
        outcome: match
          ? { outcome: "selected", optionId: match.optionId }
          : { outcome: "cancelled" },
      });
      return;
    }

    const outcome = pickAcpPermissionOption(pending.options, finalResult);
    pending.resolve({ outcome });
  }

  answerElicitation(
    requestId: string,
    result: {
      action: "accept" | "decline" | "cancel";
      content?: Record<string, unknown>;
    },
  ): void {
    const pending = this.pendingElicitations.get(requestId);
    if (!pending) return;
    this.pendingElicitations.delete(requestId);
    this.out({ type: "elicitation_resolved", chatId: this.chatId, requestId });
    pending.resolve(result);
  }

  async setModel(model: string): Promise<void> {
    this.model = model;
    // Reflect click immediately in the menu before ACP answers.
    this.out({ type: "info", chatId: this.chatId, model });
    const client = await this.ensureAwake();
    if (!this.sessionId) return;
    try {
      const res = await client.request<Record<string, unknown>>(
        "session/set_config_option",
        { sessionId: this.sessionId, configId: "model", value: model },
        15_000,
      );
      this.applyParsedSettings(res, true);
    } catch (err) {
      this.out({
        type: "notice",
        chatId: this.chatId,
        text: `Impossible de changer de modèle : ${err instanceof Error ? err.message : String(err)}`,
        tone: "error",
      });
    }
  }

  async setEffort(effort: EffortLevel): Promise<void> {
    this.effort = effort;
    this.out({ type: "effort", chatId: this.chatId, effort });
    const client = await this.ensureAwake();
    if (!this.sessionId) return;
    try {
      const res = await client.request<Record<string, unknown>>(
        "session/set_config_option",
        { sessionId: this.sessionId, configId: "thought_level", value: effort },
        15_000,
      );
      this.applyParsedSettings(res, true);
    } catch (err) {
      this.out({
        type: "notice",
        chatId: this.chatId,
        text: `Impossible de changer l'effort : ${err instanceof Error ? err.message : String(err)}`,
        tone: "error",
      });
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
    const mapped = fromAcpMode(toAcpMode(mode));
    this.mode = mapped;
    // `info.mode` is ignored after init; emit `system/status` so the page updates immediately.
    this.emitModeStatus(mapped);
    const client = await this.ensureAwake();
    if (!this.sessionId) return;
    try {
      await client.request(
        "session/set_mode",
        { sessionId: this.sessionId, modeId: toAcpMode(mapped) },
        15_000,
      );
    } catch (err) {
      this.out({
        type: "notice",
        chatId: this.chatId,
        text: `Impossible de changer de mode : ${err instanceof Error ? err.message : String(err)}`,
        tone: "error",
      });
    }
  }

  cancelQueued(uuid: string): void {
    const idx = this.queue.findIndex((q) => q.uuid === uuid);
    if (idx < 0) return;
    this.queue.splice(idx, 1);
    this.out({
      type: "sdk",
      chatId: this.chatId,
      message: {
        type: "command_lifecycle",
        command_uuid: uuid,
        state: "cancelled",
      },
    });
    this.out({ type: "queued_removed", chatId: this.chatId, uuid });
  }

  async sessions(): Promise<
    {
      sessionId: string;
      title: string;
      lastModified: number;
      gitBranch?: string;
      open?: boolean;
    }[]
  > {
    const client = await this.ensureAwake();
    const res = await client.request<{ sessions?: Record<string, unknown>[] }>(
      "session/list",
      { cwd: this.cwd },
      15_000,
    );
    const want = pathKey(this.cwd);
    const openIds = new Set(
      [...chats.values()]
        .filter((c) => c !== this && c.sessionId)
        .map((c) => c.sessionId!),
    );
    const out: {
      sessionId: string;
      title: string;
      lastModified: number;
      gitBranch?: string;
      open?: boolean;
    }[] = [];
    for (const raw of res.sessions ?? []) {
      const sid = str(raw.sessionId);
      if (!sid) continue;
      if (pathKey(str(raw.cwd)) !== want) continue;
      const updated = Date.parse(str(raw.updatedAt) ?? "");
      out.push({
        sessionId: sid,
        title: str(raw.title)?.trim() || sid.slice(0, 8),
        lastModified: Number.isNaN(updated) ? Date.now() : updated,
        ...(openIds.has(sid) ? { open: true } : {}),
      });
    }
    return out;
  }

  rewindPoints(): RewindPoint[] {
    return [...this.rewindPointsList];
  }

  async restoreCode(beforeUuid: string): Promise<number> {
    const idx = this.rewindPointsList.findIndex((p) => p.uuid === beforeUuid);
    if (idx < 0) return 0;
    const toUndo = this.rewindPointsList.slice(idx).reverse();
    let restored = 0;
    for (const point of toUndo) {
      const snaps = this.turnSnapshots.get(point.uuid);
      if (!snaps) continue;
      for (const [filePath, snap] of snaps) {
        if (snap.before === null) {
          await unlink(filePath).catch(() => {});
        } else {
          await mkdir(dirname(filePath), { recursive: true }).catch(() => {});
          await writeFile(filePath, snap.before, "utf8");
        }
        restored += 1;
      }
      this.turnSnapshots.delete(point.uuid);
    }
    return restored;
  }

  buildRewindState(beforeUuid: string): {
    kept: Record<string, unknown>[];
    prompt: string;
    points: RewindPoint[];
  } {
    const { kept, prompt } = buildRewindCarryover(
      this.allHistoryMessages,
      beforeUuid,
    );
    const idx = this.rewindPointsList.findIndex((p) => p.uuid === beforeUuid);
    const points =
      idx >= 0
        ? this.rewindPointsList.slice(0, idx)
        : [...this.rewindPointsList];
    return { kept, prompt, points };
  }

  older(beforeUuid: string, limit: number, to?: string): void {
    const idx = this.allHistoryMessages.findIndex((m) => m.uuid === beforeUuid);
    if (idx <= 0) {
      emit(
        {
          type: "history",
          chatId: this.chatId,
          messages: [],
          truncated: false,
          older: true,
          unreachable: idx < 0,
        },
        to,
      );
      return;
    }
    const start = Math.max(0, idx - Math.max(1, limit));
    emit(
      {
        type: "history",
        chatId: this.chatId,
        messages: this.allHistoryMessages.slice(start, idx),
        truncated: start > 0,
        older: true,
      },
      to,
    );
  }

  contextDetail(requestId: string, to?: string): void {
    const used = this.contextTokens;
    const max = this.contextMax;
    const free = Math.max(0, max - used);
    emit(
      {
        type: "context_detail",
        chatId: this.chatId,
        requestId,
        detail: {
          categories: [
            {
              id: "messages",
              name: "Contexte utilisé",
              tokens: used,
              kind: "used",
            },
            { id: "free_space", name: "Libre", tokens: free, kind: "free" },
          ],
          totalTokens: used,
          rawMaxTokens: max,
          memoryFiles: [],
        },
      },
      to,
    );
  }

  // ─── `!` Commands ───────────────────────────────────────────────

  bash(id: string, command: string): void {
    if (this.ended) return;
    this.out({
      type: "bash",
      chatId: this.chatId,
      id,
      command,
      state: "running",
    });
    let stdoutKept: Kept = NOTHING_KEPT;
    let stderrKept: Kept = NOTHING_KEPT;
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    const run = runBang(command, this.cwd, env, (stream, text) => {
      if (stream === "stdout")
        stdoutKept = keep(stdoutKept, text, BANG_SHOWN_MAX);
      else stderrKept = keep(stderrKept, text, BANG_SHOWN_MAX);
      if (!this.silent) {
        emit({ type: "bash_output", chatId: this.chatId, id, stream, text });
      }
    });
    this.runningBangs.set(id, run);
    void run.done.then((end) => {
      this.runningBangs.delete(id);
      const out = keptText(stdoutKept, BANG_SHOWN_MAX);
      const err = keptText(stderrKept, BANG_SHOWN_MAX);
      const blocks = bangBlocks(
        command,
        stdoutKept,
        stderrKept,
        end.stopped,
        BANG_SENT_MAX,
      );
      const sent = blocks.sent;
      const total = blocks.total;
      this.out({
        type: "bash",
        chatId: this.chatId,
        id,
        command,
        state: "done",
        stdout: out.text,
        stderr: err.text,
        code: end.code,
        stopped: end.stopped,
        ...(end.error ? { error: end.error } : {}),
        sent,
        total,
      });
      if (!end.stopped && !end.error) {
        this.pendingBashBlocks.push(blocks.input, blocks.output);
      }
      this.out({ type: "bash_written", chatId: this.chatId, id });
    });
  }

  stopBash(id: string): void {
    const run = this.runningBangs.get(id);
    if (run) void run.stop();
  }

  // ─── Visuals (`show_visual`) ────────────────────────────────────

  private checkVisual(visual: PreparedVisual): Promise<VisualReport | null> {
    const checkId = visual.toolUseId ?? randomUUID();
    const base = {
      type: "visual_check",
      chatId: this.chatId,
      checkId,
      toolUseId: visual.toolUseId,
      title: visual.title,
      wide: visual.wide,
      stored: visual.stored,
      account: ACCOUNT,
    };
    // Log stub without HTML; send full HTML live and keep it for reloads.
    this.remember({ ...base, html: null });
    const full = { ...base, html: visual.html };
    this.visualPages.set(checkId, full);
    if (!this.silent) emit(full);

    return new Promise((resolve) => {
      const done = (report: VisualReport | null) => {
        clearTimeout(timer);
        this.visualWaiters.delete(checkId);
        this.visualPages.delete(checkId);
        this.out({ type: "visual_checked", chatId: this.chatId, checkId });
        resolve(report);
      };
      const timer = setTimeout(() => done(null), VISUAL_CHECK_MS);
      this.visualWaiters.set(checkId, done);
    });
  }

  reportVisual(checkId: string, report: unknown): void {
    const waiter = this.visualWaiters.get(checkId);
    if (waiter) waiter(report as VisualReport);
  }

  // ─── Sleep & Wake ───────────────────────────────────────────────

  wakeFromInput(): void {
    if (!this.asleep || this.ended) return;
    // A failed wake goes back to sleep, as a failed send keeps the chat:
    // the next keystroke or message boots again.
    void this.ensureAwake().catch((err) => {
      if (this.ended || this.silent) return;
      this.asleep = true;
      this.out({ type: "asleep", chatId: this.chatId });
      this.out({
        type: "notice",
        chatId: this.chatId,
        text: `Réveil d'Antigravity impossible : ${err instanceof Error ? err.message : String(err)}`,
        tone: "error",
      });
    });
  }

  compactIfDue(now: number): boolean {
    if (this.ended || this.asleep || this.idleCompactTried) return false;
    if (this.contextTokens < AUTO_COMPACT_IDLE_TOKENS) return false;
    if (!atRest(this.sleepFacts())) return false;
    if (sleepAfterMs === null || now - this.lastActive < sleepAfterMs * 0.9)
      return false;
    this.idleCompactTried = true;
    this.queue.push({
      uuid: `ag-cmp-${randomUUID()}`,
      text: "/compact",
      silent: true,
      autoCompact: "idle",
    });
    void this.drainQueue();
    return true;
  }

  sleepIfDue(now: number, afterMs: number | null): void {
    if (this.ended || this.asleep) return;
    if (!sleepDue(this.sleepFacts(), this.lastActive, now, afterMs)) return;
    this.asleep = true;
    this.cancelTurnCompactTimer();
    const client = this.client;
    this.client = null;
    if (client) void client.close();
    this.out({ type: "asleep", chatId: this.chatId });
  }

  async refreshBranch(): Promise<void> {
    if (this.ended) return;
    const branch = await gitBranch(this.cwd);
    if (this.ended || branch === undefined || branch === this.lastBranch)
      return;
    this.lastBranch = branch;
    this.out({ type: "info", chatId: this.chatId, gitBranch: branch });
  }

  // ─── Replay (Reload & iPhone) ───────────────────────────────────

  replay(): void {
    this.replayTo(undefined);
  }

  replayTo(to: string | undefined): void {
    emit({ type: "attached", chatId: this.chatId }, to);
    if (this.commands.length > 0) {
      const seen = new Set(this.commands.map((c) => c.name));
      emit(
        {
          type: "commands",
          chatId: this.chatId,
          commands: [
            ...EXTRA_COMMANDS.filter((c) => !seen.has(c.name)),
            ...this.commands,
          ],
        },
        to,
      );
    }
    for (const ev of this.log) emit(ev, to);
    if (!to) {
      for (const page of this.visualPages.values()) emit(page);
    }
    emit({ type: "replayed", chatId: this.chatId }, to);
    if (!to) void this.refreshBranch();
  }

  // ─── Shutdown / Close ───────────────────────────────────────────

  private finish(error?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.cancelTurnCompactTimer();
    visualMcp.unregister(this.chatId);
    for (const run of this.runningBangs.values()) void run.stop();
    this.runningBangs.clear();
    for (const [, p] of this.pendingPermissions) {
      p.resolve({ outcome: { outcome: "cancelled" } });
    }
    this.pendingPermissions.clear();
    for (const [, e] of this.pendingElicitations) {
      e.resolve({ action: "cancel" });
    }
    this.pendingElicitations.clear();
    for (const [, done] of this.visualWaiters) done(null);
    this.visualWaiters.clear();
    this.visualPages.clear();
    const client = this.client;
    this.client = null;
    if (!this.silent) {
      emit({
        type: "closed",
        chatId: this.chatId,
        ...(error ? { error } : {}),
      });
      // Ended, forgotten (as server.ts): a later `start` makes a fresh chat,
      // `phone_replay` says closed. Stopped for a relaunch (`silent`): its
      // successor takes the place.
      if (chats.get(this.chatId) === this) chats.delete(this.chatId);
    }
    const closing = client ? client.close() : Promise.resolve();
    void closing.finally(() => this.resolveStopped());
  }

  async stop(): Promise<void> {
    this.silent = true;
    this.finish();
    await this.stopped;
  }

  leave(): void {
    this.silent = true;
    this.finish();
  }

  close(): void {
    this.finish();
  }

  nextBootFor(cmd: { resume?: string }): StartCommand {
    return {
      ...this.startCmd,
      resume: cmd.resume,
      continue: false,
      keep: false,
      cut: false,
      asleep: false,
      historyBefore: undefined,
      resumeSessionAt: undefined,
      model: this.model,
      effort: this.effort ?? undefined,
      permissionMode: this.mode,
    };
  }
}

async function relaunch(
  chat: AntigravityChat,
  cmd: Extract<Command, { type: "relaunch" }>,
): Promise<void> {
  if (cmd.rewind) {
    let restored = 0;
    if (cmd.rewind.code) {
      restored = await chat.restoreCode(cmd.rewind.before);
    }
    const rewindState = chat.buildRewindState(cmd.rewind.before);
    const nextBoot = chat.nextBootFor({ resume: undefined });
    await chat.stop();
    if (chats.get(cmd.chatId) !== chat) return;
    emit({ type: "attached", chatId: cmd.chatId });
    emit({ type: "replayed", chatId: cmd.chatId });
    const fresh = new AntigravityChat(cmd.chatId, nextBoot, rewindState);
    chats.set(cmd.chatId, fresh);
    if (cmd.rewind.code) {
      emit({
        type: "notice",
        chatId: cmd.chatId,
        text:
          restored > 0
            ? `${restored} fichier${restored > 1 ? "s restaurés" : " restauré"} avant ce message.`
            : "Aucun fichier modifié depuis ce message.",
        tone: "info",
      });
    }
    return;
  }

  const nextBoot = chat.nextBootFor({ resume: cmd.resume });
  await chat.stop();
  if (chats.get(cmd.chatId) !== chat) return;
  emit({ type: "attached", chatId: cmd.chatId });
  emit({ type: "replayed", chatId: cmd.chatId });
  chats.set(cmd.chatId, new AntigravityChat(cmd.chatId, nextBoot));
}

const ACTIVE_COMMANDS = new Set<Command["type"]>([
  "send",
  "interrupt",
  "answer",
  "set_mode",
  "set_model",
  "set_effort",
  "cancel_queued",
  "elicit_answer",
  "restore_code",
  "wake",
  "bash",
  "bash_stop",
]);

async function handle(cmd: Command): Promise<void> {
  const pending = relaunching.get(cmd.chatId);
  if (pending) await pending.catch(() => {});

  if (cmd.type === "start") {
    const after = readSleepAfter(cmd.sleepAfterMs);
    if (after !== undefined) sleepAfterMs = after;
    const running = chats.get(cmd.chatId);
    if (running) return running.replay();
    chats.set(cmd.chatId, new AntigravityChat(cmd.chatId, cmd));
    return;
  }

  if (cmd.type === "phone_replay") {
    const running = chats.get(cmd.chatId);
    if (running) return running.replayTo(cmd.to);
    emit({ type: "closed", chatId: cmd.chatId }, cmd.to);
    return;
  }

  if (cmd.type === "sleep_after") {
    const after = readSleepAfter(cmd.ms);
    if (after !== undefined) sleepAfterMs = after;
    return;
  }

  if (cmd.type === "refresh_branch") {
    return chats.get(cmd.chatId)?.refreshBranch();
  }

  if (cmd.type === "visual_html") {
    const html = await storedVisual(cmd.toolUseId);
    emit(
      {
        type: "visual_html",
        chatId: cmd.chatId,
        toolUseId: cmd.toolUseId,
        html,
      },
      cmd.to,
    );
    return;
  }

  if (cmd.type === "visual_open") {
    return openVisual(cmd);
  }

  if (cmd.type === "visual_report") {
    chats.get(cmd.chatId)?.reportVisual(cmd.checkId, cmd.report);
    return;
  }

  if (cmd.type === "agent_history") {
    emit(
      {
        type: "error",
        chatId: cmd.chatId,
        message: "Historique de sous-agent indisponible",
      },
      replyTo(cmd),
    );
    return;
  }

  const chat = chats.get(cmd.chatId);
  if (!chat && (cmd.type === "close" || cmd.type === "artifact_reply")) return;
  if (!chat) {
    emit(
      { type: "error", chatId: cmd.chatId, message: "Conversation fermée" },
      replyTo(cmd),
    );
    return;
  }

  if (ACTIVE_COMMANDS.has(cmd.type)) chat.touch();

  switch (cmd.type) {
    case "send":
      return chat.send(cmd.text, cmd.images, cmd.priority, cmd.pastes);
    case "interrupt":
      return chat.interrupt();
    case "answer":
      return chat.answer(cmd.requestId, cmd.result, cmd.images);
    case "set_mode":
      return chat.setMode(cmd.mode);
    case "set_model":
      return chat.setModel(cmd.model);
    case "set_effort":
      return chat.setEffort(cmd.effort);
    case "sessions": {
      try {
        emit({
          type: "sessions",
          chatId: cmd.chatId,
          requestId: cmd.requestId,
          sessions: await chat.sessions(),
        });
      } catch (e) {
        emit({
          type: "sessions",
          chatId: cmd.chatId,
          requestId: cmd.requestId,
          sessions: [],
          error: String(e),
        });
      }
      return;
    }
    case "rewind_points":
      emit({
        type: "rewind_points",
        chatId: cmd.chatId,
        requestId: cmd.requestId,
        points: chat.rewindPoints(),
      });
      return;
    case "relaunch": {
      const run = relaunch(chat, cmd).finally(() =>
        relaunching.delete(cmd.chatId),
      );
      relaunching.set(cmd.chatId, run);
      return run;
    }
    case "restore_code": {
      const n = await chat.restoreCode(cmd.before);
      emit({
        type: "notice",
        chatId: cmd.chatId,
        text:
          n > 0
            ? `${n} fichier${n > 1 ? "s restaurés" : " restauré"}.`
            : "Aucun fichier modifié depuis ce message.",
        tone: "info",
      });
      return;
    }
    case "older":
      chat.older(cmd.before, cmd.limit, cmd.to);
      return;
    case "cancel_queued":
      chat.cancelQueued(cmd.uuid);
      return;
    case "elicit_answer":
      chat.answerElicitation(cmd.requestId, cmd.result);
      return;
    case "context_detail":
      chat.contextDetail(cmd.requestId, cmd.to);
      return;
    case "wake":
      chat.wakeFromInput();
      return;
    case "bash":
      chat.bash(cmd.id, cmd.command);
      return;
    case "bash_stop":
      chat.stopBash(cmd.id);
      return;
    case "sleep":
      chat.sleepIfDue(Date.now(), 0);
      return;
    case "mcp_status":
      emit({ type: "mcp", chatId: cmd.chatId, servers: [] });
      return;
    case "mcp_action":
      emit({
        type: "mcp_action_done",
        chatId: cmd.chatId,
        requestId: cmd.requestId,
        error:
          "Les serveurs MCP d'Antigravity se configurent dans ~/.gemini/config/mcp_config.json",
      });
      return;
    case "close":
      chats.delete(cmd.chatId);
      chat.close();
      return;
    default:
      return;
  }
}

// ─── Main Loop & Watchdogs ──────────────────────────────────────────

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let cmd: Command;
  try {
    cmd = JSON.parse(line) as Command;
  } catch {
    emit({
      type: "error",
      message: `Commande illisible : ${line.slice(0, 200)}`,
    });
    return;
  }
  handle(cmd).catch((e: unknown) =>
    emit(
      {
        type: "error",
        chatId: "chatId" in cmd ? cmd.chatId : undefined,
        message: String(e),
      },
      replyTo(cmd),
    ),
  );
});
lines.on("close", () => shutdown(0));

let leaving = false;
function shutdown(code: number): void {
  if (leaving) return;
  leaving = true;
  visualMcp.close();
  const all = [...chats.values()];
  for (const chat of all) chat.leave();
  const killed = Promise.all(all.map((chat) => chat.stopped));
  const grace = new Promise((resolve) =>
    setTimeout(resolve, SHUTDOWN_GRACE_MS),
  );
  void Promise.all([killed, grace]).then(() => {
    try {
      if (process.platform === "win32") {
        execFileSync("taskkill", ["/F", "/T", "/PID", String(process.pid)], {
          windowsHide: true,
          stdio: "ignore",
        });
      } else if (process.platform === "darwin") {
        // What is under it; it exits right after.
        killDescendantsSync();
      }
    } catch {
      // Ignore.
    }
    process.exit(code);
  });
}

setInterval(() => {
  const now = Date.now();
  for (const [chatId, chat] of chats) {
    if (relaunching.has(chatId)) continue;
    if (!chat.compactIfDue(now)) chat.sleepIfDue(now, sleepAfterMs);
  }
}, SLEEP_CHECK_MS).unref();

let strays: number[] = [];
function onStray(kind: string, error: unknown): void {
  if (pipeGone(error)) return shutdown(0);
  const text =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`[antigravity-guard] ${kind}: ${text}\n`);
  const verdict = strayVerdict(strays, Date.now());
  strays = verdict.times;
  if (!verdict.exit || leaving) return;
  process.stderr.write(
    "[antigravity-guard] too many errors in a minute: the server exits\n",
  );
  shutdown(1);
}
process.on("uncaughtException", (e) => onStray("uncaughtException", e));
process.on("unhandledRejection", (e) => onStray("unhandledRejection", e));
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (e) => {
    if (pipeGone(e)) shutdown(0);
  });
}
