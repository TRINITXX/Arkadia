// Arkadia's chat server: drives Claude Code through the Agent SDK for the
// chat view, with no terminal. One process per Claude account (Arkadia sets
// CLAUDE_CONFIG_DIR for a secondary one, so the SDK's own session readers
// look in the right folder). It speaks NDJSON on stdio: commands in, events
// out. Every SDK message goes out as is: the page turns them into a chat.
//
// The conversation lives here, not in the page: each chat keeps the events of
// its life, and a page that reloads (Arkadia's watchdog rebuilds its window)
// gets them again by starting the same chat, while Claude goes on working.

import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import {
  bangBlocks,
  entriesEnd,
  BANG_SHOWN_MAX,
  BANG_SENT_MAX,
  keep,
  keptText,
  NOTHING_KEPT,
  runBang,
  type BangRun,
  type Kept,
} from "./bash.ts";
import { answerImagesRoots, withAnswerImages } from "./answerImages.ts";
import { listensTo, replyRelayDue, replyRelayText, watchedAfter } from "./artifactWatch.ts";
import {
  answeredTurn,
  endsOwnCompact,
  idleCompactAhead,
  idleCompactDue,
  turnCompactDue,
  TURN_COMPACT_SETTLE_MS,
  type AutoCompact,
  type CompactFacts,
} from "./autoCompact.ts";
import { pipeGone, strayVerdict } from "./guard.ts";
import { arkadiaDataDir, claudeExecutable, openWithSystem } from "./platform.ts";
import {
  forgetChat,
  killDescendantsSync,
  reapChat,
  stderrTail,
  trackedSpawn,
} from "./reap.ts";
import {
  coldFacts,
  conversationDigest,
  conversationWords,
  handoffBlock,
  handoffDue,
  HANDOFF_MIN_TOKENS,
  handoffSummary,
  mayHandOff,
  nextFacts,
  parseEntries,
  projectFolder,
  readHandoffBlock,
  tokensOf,
  writerPrompt,
  writtenHandoff,
  WRITER_SYSTEM,
  type ColdFacts,
  type HandoffEvent,
  type Usage,
} from "./handoff.ts";
import {
  atRest,
  closedDelayMs,
  cronCount,
  DEFAULT_SLEEP_MS,
  notShell,
  queuedAfter,
  readSleepAfter,
  SLEEP_CHECK_MS,
  sleepDue,
  takenAfter,
  tasksAfter,
  turnAfter,
  type SleepFacts,
} from "./sleep.ts";
import {
  answerDeadline,
  askedMarker,
  askFits,
  browserToSelect,
  callShowsTab,
  chromeBrowsersOf,
  CHROME_CONTROL_MS,
  CHROME_HOOK_BUDGET_MS,
  chromeFound,
  chromeToTell,
  chromeWhere,
  controlFits,
  inboxPaired,
  livePid,
  needsPc1Window,
  parseChromeAnswer,
  recentChromeCall,
  type ChromeAnswer,
  type ChromeBrowser,
  type ChromeFound,
  type ChromeTold,
  type ChromeWhere,
} from "./chromePanel.ts";
import {
  bangEnv,
  busyLine,
  modelBusy,
  pseudoAccount,
  sessionArgs,
  sessionModel,
  strayModel,
  type ModelUse,
} from "./pseudoAccount.ts";
import { unwrapPastedContent } from "./pastedContent.ts";
import { firstPrompt, ownSessions, ranHeadless } from "./sessionList.ts";
import { needsReread, outputFiles, readConsoleTail } from "./taskOutput.ts";
import { sessionTitle, TITLE_LOOKS_MS } from "./title.ts";
import { storedVisual, visualServer, VISUAL_RULE, type PreparedVisual } from "./visual.ts";
import { readVisualReport, VISUAL_SERVER, VISUAL_TOOL_NAME, type VisualReport } from "./visualHtml.ts";
import { endedWorkflows, WorkflowWatch, type WorkflowLiveAgent } from "./workflowWatch.ts";
import {
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  listSessions,
  query,
  type CanUseTool,
  type EffortLevel,
  type ElicitationRequest,
  type ElicitationResult,
  type ModelInfo,
  type OnElicitation,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKControlGetUsageResponse,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

type ImageInput = { mediaType: string; data: string; label?: string };

export type Command =
  | {
      type: "start";
      chatId: string;
      cwd: string;
      /** Session to continue (one the terminal ran too). */
      resume?: string;
      /** The folder's latest session (the terminal's `ccdr`). */
      continue?: boolean;
      permissionMode?: PermissionMode;
      model?: string;
      /** Per-chat variables for Claude Code and its hooks (ARKADIA_PANE_ID…). */
      env?: Record<string, string>;
      /** The session's effort, for this session only (a restart keeps it). */
      effort?: EffortLevel;
      /**
       * The page shows this conversation already (a restart after the server
       * stopped): the past goes to the log only, for a later reload.
       */
      keep?: boolean;
      /** That restart cut a turn: the column says so (`RESTART_CUT`). */
      cut?: boolean;
      /** Starts asleep (it was when the server stopped): no Claude Code until woken. */
      asleep?: boolean;
      /**
       * A /rewind's cut the page carries over a restart (`info.rewind`): the
       * past stops before `historyBefore`, Claude Code resumes at
       * `resumeSessionAt`, never on the turns rewound away.
       */
      historyBefore?: string;
      resumeSessionAt?: string;
      /** The Lab's setting, for the whole server (`sleep.ts`); null: never. */
      sleepAfterMs?: number | null;
    }
  | {
      type: "send";
      chatId: string;
      text: string;
      images?: ImageInput[];
      /** The texts in `text` pasted as tags: told back in `user_sent`. */
      pastes?: string[];
      /** « Envoyer maintenant »: Claude Code stops the turn under way for it. */
      priority?: "now";
      /**
       * Sent now while foreground Agent calls run: queued as any message, then
       * these go to the background, and Claude takes it at that boundary (a
       * `now` would end their turn, and them with it).
       */
      spare?: string[];
    }
  /** Esc. `spare`: running foreground Agent calls sent to the background first. */
  | { type: "interrupt"; chatId: string; spare?: string[] }
  | {
      type: "answer";
      chatId: string;
      requestId: string;
      result: PermissionResult;
      /** Pasted into an AskUserQuestion's own words (`answerImages`). */
      images?: ImageInput[];
    }
  | { type: "set_mode"; chatId: string; mode: PermissionMode }
  | { type: "set_model"; chatId: string; model: string }
  /** A subagent's conversation (its sheet): never the session's, whatever comes. */
  | { type: "agent_history"; chatId: string; sessionId: string; cwd: string; limit: number; agentId: string; to?: string }
  | {
      type: "history";
      chatId: string;
      sessionId: string;
      cwd: string;
      /** Only the latest messages: a long session holds thousands. */
      limit: number;
      /** A subagent's own conversation instead of the session's. */
      agentId?: string;
      /** The phone that asked (`phone:<client>`): the answer goes to it alone. */
      to?: string;
    }
  /** /resume's list: the folder's sessions. */
  | { type: "sessions"; chatId: string; requestId: string }
  /** /rewind's list: the messages the user wrote in this conversation. */
  | { type: "rewind_points"; chatId: string; requestId: string }
  /** A session of the welcome's list hovered: its first prompt, whole. */
  | { type: "session_prompt"; chatId: string; requestId: string; sessionId: string }
  /**
   * The chat's Claude Code again, on another session (`resume`) or on its own
   * cut just before a message of the user (`rewind`), files too with `code`.
   */
  | {
      type: "relaunch";
      chatId: string;
      resume?: string;
      rewind?: { before: string; code: boolean };
      /** A handoff's « Reprendre l'ancienne en entier »: its next message resumes it, no handoff. */
      whole?: boolean;
    }
  /** /rewind's « code seul »: the files as they were before the message. */
  | { type: "restore_code"; chatId: string; before: string }
  /** Ctrl+B: the running Bash commands and subagents go to the background. */
  /** Ctrl+B (all foreground tasks), or these Agent calls only (`toolUseIds`). */
  | { type: "background"; chatId: string; toolUseIds?: string[] }
  /** Stops one background task (« Arrêter le workflow »). */
  | { type: "stop_task"; chatId: string; taskId: string }
  /** The end of a background shell's output, answered by `task_output`. */
  | { type: "task_output"; chatId: string; taskId: string; to?: string }
  /** « Charger les messages plus anciens »: the page before `before`. */
  | { type: "older"; chatId: string; before: string; limit: number; to?: string }
  /** The session's effort, for this session only: never saved. */
  | { type: "set_effort"; chatId: string; effort: EffortLevel }
  /** Withdraws a message Claude hasn't taken yet. */
  | { type: "cancel_queued"; chatId: string; uuid: string }
  /** A key typed in the input of a chat asleep: its Claude Code starts again. */
  /** `slash`: the input starts with « / », a command: Claude Code wakes, no handoff is prepared. */
  | { type: "wake"; chatId: string; slash?: boolean }
  /** Puts the chat to sleep now if nothing runs nor waits in it (tests, checks). */
  | { type: "sleep"; chatId: string }
  /** The Lab's setting changed: for the whole server; null: never. */
  | { type: "sleep_after"; chatId: string; ms: number | null }
  /** The pane shows again (or the window came back): the branch looked at anew. */
  | { type: "refresh_branch"; chatId: string }
  /** `!command` in the input: run in the chat's folder, its output to Claude with the next message. */
  | { type: "bash"; chatId: string; id: string; command: string }
  /** Esc on a running `!` command. */
  | { type: "bash_stop"; chatId: string; id: string }
  /** The page's answer to an MCP server's request. */
  | { type: "elicit_answer"; chatId: string; requestId: string; result: ElicitationResult }
  /** The context by category (token counts: asked on hover only). `to`: a phone's ask. */
  | { type: "context_detail"; chatId: string; requestId: string; to?: string }
  /** The MCP servers' state again (their list opened). */
  | { type: "mcp_status"; chatId: string }
  /** /mcp's buttons: a sign-in, a reconnection, a server on or off. */
  | {
      type: "mcp_action";
      chatId: string;
      requestId: string;
      server: string;
      action: "connect" | "reconnect" | "enable" | "disable";
    }
  /** Plugins and skills read again from disk. */
  | { type: "reload_plugins"; chatId: string }
  /** The page rendered a visual (`visual_check`): what broke, for the tool's result. */
  | { type: "visual_report"; chatId: string; checkId: string; report: unknown }
  /** A past visual's page with its images in (`storedVisual`), for a resumed chat. */
  | { type: "visual_html"; chatId: string; toolUseId: string; to?: string }
  /**
   * The phone opened the chat: its life replayed to that phone alone (`to`,
   * `phone:<client>`), never to the page, which shows it already.
   */
  | { type: "phone_replay"; chatId: string; to: string }
  /** « Ouvrir dans le navigateur »: the page as the column shows it, theme in. */
  | { type: "visual_open"; chatId: string; html: string; title: string }
  /** An artifact opened from this chat sent its reply to Claude (`artifactWatch.ts`). */
  | { type: "artifact_reply"; chatId: string; url: string }
  /**
   * `ended`: Arkadia closed the pane for good (`close_chat`), what its Claude
   * Code left running goes too. Without it, the page closes the chat for a
   * switch (account, chat → terminal): the session goes on elsewhere.
   */
  | { type: "close"; chatId: string; ended?: boolean };

type StartCommand = Extract<Command, { type: "start" }>;

/**
 * A start, plus what a /rewind relaunch adds (`Chat.relaunchStart`): its cut
 * (`resumeSessionAt`, `historyBefore`, a start's own fields too) and what
 * the new column says first (the files restored).
 */
type Boot = StartCommand & {
  notice?: string;
  whole?: boolean;
  /** A /rewind to before the first message: no past, a new conversation (`Chat` constructor). */
  fresh?: boolean;
};

type SlashCommandInfo = Awaited<ReturnType<Query["supportedCommands"]>>[number];

/** What the user typed, waiting its turn to reach Claude Code (`Chat.outbox`). */
type Outgoing =
  | {
      kind: "message";
      uuid: string;
      message: SDKUserMessage;
      /** Handed to Claude Code (true), or withdrawn / the chat closed (false). */
      sent: (pushed: boolean) => void;
    }
  /** A `!` command: its two entries once it ended, null while it runs. */
  | { kind: "bash"; id: string; entries: SDKUserMessage[] | null };

/** An MCP server as the page lists it. */
type McpServerInfo = { name: string; status: string; error?: string; source?: string };

/** Query methods the SDK has but doesn't type (sdk.mjs, 0.3.314). */
type QueryExtras = {
  /** True when the message was still queued and is gone. */
  cancelAsyncMessage(uuid: string): Promise<boolean>;
  /** `applied.effort`: what the next message runs at (`init` lacks it here). */
  getSettings(): Promise<{ applied?: { effort?: EffortLevel | null } }>;
};
const extras = (q: Query) => q as Query & QueryExtras;

/** Polls the MCP servers' state while some still connect, this many times. */
const MCP_POLL_MS = 5_000;
const MCP_POLLS = 12;
/** A sign-in opened in the browser is looked at this often, this many times (3 min). */
const MCP_SIGNIN_MS = 5_000;
const MCP_SIGNIN_LOOKS = 36;

/**
 * Not in the SDK's types (0.3.314), but there: `mcp_authenticate` gives the
 * page to sign in on (probe of 01/11/2026: an MCP of the user's with a
 * localhost callback, a claude.ai connector with none).
 */
interface McpSignIn {
  mcpAuthenticate(server: string): Promise<{ authUrl?: string; callbackExpected?: boolean } | undefined>;
}

/** How long a visual waits for the page's report before it is « not verified ». */
const VISUAL_CHECK_MS = 8_000;

/**
 * The account this server runs for (`chat.rs`): a visual's check names it,
 * so a page reloaded meanwhile sends its report here. Not passed on to
 * Claude Code: it is the server's own.
 */
const ACCOUNT = process.env.ARKADIA_CHAT_ACCOUNT ?? null;
/** The API credits or the local model: one model for every session (`pseudoAccount`). */
const PSEUDO = pseudoAccount(ACCOUNT, process.env);

function chromeInbox(data: string, lab: boolean): string {
  return join(data, lab ? "chrome-inbox-lab" : "chrome-inbox");
}

/** A Claude in Chrome call ran and its result names a tab (`callShowsTab`,
 *  checked by the caller): Claude's tab exists in the chat's window, so
 *  Arkadia closes the window's launch tab (`note_ran`). Never waited on. */
async function reportChromeCallRan(
  paneId: string | undefined,
  lab: boolean,
): Promise<Record<string, never>> {
  const data = arkadiaDataDir();
  if (!paneId || !data) return {};
  const inbox = chromeInbox(data, lab);
  if (!existsSync(join(inbox, "ready"))) return {};
  const id = randomUUID().replace(/-/g, "");
  const tmp = join(inbox, `${id}.tmp`);
  await writeFile(tmp, JSON.stringify({ id, paneId, ran: true }))
    .then(() => rename(tmp, join(inbox, `${id}.json`)))
    .catch(() => {});
  return {};
}

/**
 * Claude in Chrome (`src-tauri/src/chrome_view.rs`): before its tool calls,
 * Arkadia lays this chat's own Chrome window in the artifact panel and makes
 * it the profile's last-focused window, where the extension puts the
 * session's tabs. The request `~/.claude/hooks/chrome-profile-open.ps1`
 * makes in a terminal. A chat loads the user's settings and runs their
 * hooks too: that script skips chats (`ARKADIA_CHAT`), or every call asked
 * twice and paid a PowerShell start (06/11/2026).
 * Waits 12 s at most for Arkadia's answer, 60 s when Arkadia says it
 * launches a window (`answerDeadline`), 6 s more when the profile had no
 * window (its extension is only starting). Never blocks the call otherwise.
 * Asks at most every 20 s (`askedMarker`), sooner once the window closed;
 * `again` skips that check, for the second request of one call
 * (`needsPc1Window`), and writes the marker anew. Never waits past
 * `deadline` (the hook's budget).
 * Arkadia's answer, null when none was asked for or none came: where Claude
 * should browse (`followChromeDevice`): pc1's Chrome for a chat of pc1, the
 * Mac's for a chat of the Mac (16/12/2026). `paired`:
 * the answering Arkadia keeps the accounts' pairing (its `pairing` marker),
 * the only one whose `target` means anything; an older one gets no
 * `engaged`, and its answer moves nothing.
 * `engagedNow`: the browser a chat busy in Chrome keeps for this call, read
 * only once a request is sure to go; Arkadia prepares that machine's Chrome,
 * not the one its presence wants (`engaged`, 15/12/2026).
 */
async function askChromePanel(
  paneId: string | undefined,
  lab: boolean,
  ask: {
    engagedNow: () => Promise<ChromeWhere | null>;
    deadline: number;
    again?: boolean;
  },
): Promise<{ answer: ChromeAnswer; paired: boolean } | null> {
  const data = arkadiaDataDir();
  if (!paneId || !data) return null;
  const inbox = chromeInbox(data, lab);
  const marker = askedMarker(tmpdir(), paneId);
  // Checked and written in one go, before any await: two calls run at once
  // (read-only tools) ask once, as with the Map this marker replaced.
  try {
    if (!ask.again && Date.now() - statSync(marker).mtimeMs < 20_000) {
      return null;
    }
  } catch {
    // No marker: never asked, or the pane's window closed since.
  }
  const pid = livePid(join(inbox, "ready"));
  if (pid === null) return null;
  const paired = inboxPaired(inbox, pid);
  // Only once Arkadia is known to run, as the PowerShell hook does.
  try {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "");
  } catch {
    // Unwritten: the next call asks again, answered at once.
  }
  const engaged = paired ? await ask.engagedNow() : null;
  const id = randomUUID().replace(/-/g, "");
  const tmp = join(inbox, `${id}.tmp`);
  await writeFile(
    tmp,
    JSON.stringify(engaged ? { id, paneId, engaged } : { id, paneId }),
  );
  await rename(tmp, join(inbox, `${id}.json`));
  const ack = join(inbox, `${id}.ack`);
  const wait = join(inbox, `${id}.wait`);
  const askedAt = Date.now();
  let launching = false;
  try {
    while (
      Date.now() < Math.min(answerDeadline(askedAt, launching), ask.deadline)
    ) {
      const raw = await readFile(ack, "utf8").catch(() => null);
      if (raw !== null) {
        await unlink(ack).catch(() => {});
        const answer = parseChromeAnswer(raw);
        const extension = Math.min(6_000, ask.deadline - Date.now());
        if (answer.profileStarted && extension > 0) {
          await new Promise((r) => setTimeout(r, extension));
        }
        return { answer, paired };
      }
      launching ||= existsSync(wait);
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  } finally {
    await unlink(wait).catch(() => {});
  }
}

/**
 * The SDK's Chrome browser controls: @internal, absent from its .d.ts but in
 * sdk.mjs (0.3.314), measured working against Claude Code 2.1.347
 * (15/12/2026). Checked at run time: a later SDK may drop them.
 */
interface ChromeBrowserControls {
  getChromeBrowsers?: () => Promise<unknown>;
  selectChromeBrowser?: (deviceId: string) => Promise<unknown>;
}

/** A session's Chrome browser controls, bound to it (`chromeControls`). */
interface ChromeControls {
  list: () => Promise<unknown>;
  select: (deviceId: string) => Promise<unknown>;
}

/** The SDK's Chrome browser controls of a session, bound to it; null when absent. */
function chromeControls(q: Query | null): ChromeControls | null {
  if (!q) return null;
  // Read as a bare object: `Query` declares neither method.
  const controls: ChromeBrowserControls = q as object;
  const { getChromeBrowsers, selectChromeBrowser } = controls;
  if (
    typeof getChromeBrowsers !== "function" ||
    typeof selectChromeBrowser !== "function"
  ) {
    return null;
  }
  return {
    list: () => getChromeBrowsers.call(q),
    select: (deviceId) => selectChromeBrowser.call(q, deviceId),
  };
}

/**
 * One control request, given up after `CHROME_CONTROL_MS` (null), and never
 * started when it could end past `deadline` (the hook's budget). Throws what
 * Claude Code answers with an error.
 */
function withinChromeControl<T>(
  start: () => Promise<T>,
  deadline: number,
): Promise<T | null> {
  if (!controlFits(Date.now(), deadline)) return Promise.resolve(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CHROME_CONTROL_MS);
  });
  // A refusal (« That browser isn't connected right now ») still rejects:
  // its callers catch it and keep the browser the session is on. The race
  // observes `start()`, so a refusal after the timeout is never unhandled.
  return Promise.race([start(), late]).finally(() => clearTimeout(timer));
}

/** The session's browsers now; null when Claude Code cannot say in time. */
async function chromeBrowsersNow(
  controls: ChromeControls | null,
  deadline: number,
): Promise<ChromeBrowser[] | null> {
  if (!controls) return null;
  try {
    const listed = await withinChromeControl(controls.list, deadline);
    return listed === null ? null : chromeBrowsersOf(listed);
  } catch {
    return null;
  }
}

/** The machine of the session's current browser; null when none or unknown. */
async function sessionChrome(
  q: Query | null,
  deadline: number,
): Promise<ChromeWhere | null> {
  const browsers = await chromeBrowsersNow(chromeControls(q), deadline);
  return browsers ? chromeWhere(browsers, null) : null;
}

/**
 * Moves a chat to the browser Arkadia names (`deviceId`: its own machine's,
 * pc1's for a chat of pc1, the Mac's for a chat of the Mac; the switch still
 * serves a chat of pc1 left on the Mac's Chrome before 16/12/2026), before
 * the call that asked: its session read the account's
 * pairing at its first Chrome call only. Left alone while its Chrome was
 * used in the last 2 min (`browserToSelect`, against the hook's start
 * `startedAt`). Never throws. `selectChromeBrowser` also rewrites the
 * account's pairing, to the value Arkadia keeps there anyway.
 * Returns the browser the session browses in then, for the chat's chip
 * and its Chrome tab: null when Claude Code could not say (controls
 * missing, failed or late, no browser the session's yet, a switch that
 * never answered).
 */
async function followChromeDevice(
  q: Query | null,
  chatId: string,
  deviceId: string | undefined,
  lastCallAt: number | undefined,
  startedAt: number,
  deadline: number,
): Promise<ChromeFound | null> {
  const controls = chromeControls(q);
  const browsers = await chromeBrowsersNow(controls, deadline);
  if (!controls || !browsers) return null;
  const device = browserToSelect(deviceId, browsers, lastCallAt, startedAt);
  if (!device) return chromeFound(browsers, null);
  try {
    const selected = await withinChromeControl(
      () => controls.select(device),
      deadline,
    );
    // Late, or no time left to ask: where the session is, unknown.
    if (selected === null) return null;
  } catch {
    // Refused (the browser left meanwhile): the call goes on where it was.
    return chromeFound(browsers, null);
  }
  console.error(
    `[chrome] ${chatId.slice(0, 8)} switched to ${device.slice(0, 8)}`,
  );
  return chromeFound(browsers, device);
}
delete process.env.ARKADIA_CHAT_ACCOUNT;

export type ServerEvent =
  /** A start found the chat running: its events follow, from the beginning. */
  | { type: "attached"; chatId: string }
  /** The end of that replay. */
  | { type: "replayed"; chatId: string }
  | { type: "sdk"; chatId: string; message: SDKMessage }
  /** What the user sent: the SDK doesn't echo it. */
  | {
      type: "user_sent";
      chatId: string;
      text: string;
      images: number;
      /** The pasted images themselves, for the message's strip in the page. */
      pasted: ImageInput[];
      /** The texts it sent from tags: tags again in its frame, the phone's too. */
      pastes?: string[];
      /** Its `command_lifecycle` frames name it: « started » once Claude takes it. */
      uuid: string;
    }
  | {
      type: "permission";
      chatId: string;
      requestId: string;
      toolName: string;
      input: Record<string, unknown>;
      toolUseId: string;
      title?: string;
      description?: string;
      decisionReason?: string;
      /** What would stop Claude Code asking: the « always allow » buttons. */
      suggestions?: PermissionUpdate[];
      /** Who asks and on what, and how cautious the panel must be. */
      displayName?: string;
      defaultToNo?: boolean;
      suppressAlwaysAllowRule?: boolean;
      agentId?: string;
      blockedPath?: string;
      mcpServer?: { name: string; source: string };
    }
  /** Answered by the page, or dropped by Claude Code (interrupt, timeout). */
  | { type: "permission_resolved"; chatId: string; requestId: string }
  /**
   * What a message Claude Code took was, when the page doesn't show it (an
   * echo `isEcho` drops): its `origin.kind`, and whether it is an artifact
   * comment or a cross-session idle notice. Who opened a turn, for the
   * notifications (`chatNotify`).
   */
  | {
      type: "user_origin";
      chatId: string;
      kind: string | null;
      artifact: boolean;
      idleNotice: boolean;
    }
  /** The model menu (`supportedModels`). */
  | { type: "models"; chatId: string; models: ModelInfo[] }
  /** The effort the next message runs at; null: the model takes none. */
  | { type: "effort"; chatId: string; effort: EffortLevel | null }
  /** The MCP servers and their state, sent when it changes. */
  | { type: "mcp"; chatId: string; servers: McpServerInfo[] }
  /** An MCP server asks the user something (`onElicitation`). */
  | { type: "elicitation"; chatId: string; requestId: string; request: ElicitationRequest }
  /** Answered by the page, or dropped by Claude Code. */
  | { type: "elicitation_resolved"; chatId: string; requestId: string }
  /** A message the user withdrew before Claude took it. */
  | { type: "queued_removed"; chatId: string; uuid: string }
  /** The answer to `mcp_action`: a sign-in's page, or why it failed. */
  | {
      type: "mcp_action_done";
      chatId: string;
      requestId: string;
      /** The page to sign in on, for the browser; none once connected. */
      authUrl?: string;
      error?: string;
    }
  /** The answer to `context_detail` (not kept for a replay). */
  | {
      type: "context_detail";
      chatId: string;
      requestId: string;
      detail?: {
        categories: { id?: string; name: string; tokens: number; kind: string }[];
        totalTokens: number;
        rawMaxTokens: number;
        memoryFiles: { path: string; tokens: number }[];
      };
      error?: string;
    }
  | {
      type: "context";
      chatId: string;
      percentage: number;
      totalTokens: number;
      maxTokens: number;
      /** The session's model now: `/model` changes it without an init. */
      model: string;
    }
  /** The session's title and the folder's git branch (null: none). */
  | {
      type: "info";
      chatId: string;
      title?: string;
      gitBranch?: string | null;
      /** The session resumed: its init only comes with the first turn. */
      sessionId?: string;
      /** The mode it starts in: the init that says it comes with a turn. */
      mode?: PermissionMode;
      /** The model just picked in the menu, before Claude Code says its id. */
      model?: string;
      /**
       * A /rewind's cut nothing was sent after yet (null: gone): a restart
       * after the server stopped resumes at it, never past it.
       */
      rewind?: { before: string; at: string } | null;
    }
  /** Claude Code's slash commands, for the page's `/` menu. */
  | { type: "commands"; chatId: string; commands: SlashCommandInfo[] }
  /** A line of the server's own in the column (files of /rewind restored). */
  | { type: "notice"; chatId: string; text: string; tone: "info" | "error" }
  /** A handoff to a new session (`handoff.ts`), by its separator's id. */
  | HandoffEvent
  | {
      type: "sessions";
      chatId: string;
      requestId: string;
      sessions: {
        sessionId: string;
        title: string;
        lastModified: number;
        gitBranch?: string;
        /** Open in another chat of this server. */
        open?: boolean;
        /** Its transcript's size, in bytes. */
        size?: number;
      }[];
      error?: string;
    }
  /** A session's first prompt, whole (null: none found). */
  | { type: "session_prompt"; chatId: string; requestId: string; text: string | null; error?: string }
  | {
      type: "rewind_points";
      chatId: string;
      requestId: string;
      points: { uuid: string; text: string; timestamp?: string }[];
      error?: string;
    }
  /** The plan's quota windows (`/usage`); null where none apply (API key). */
  | {
      type: "usage";
      chatId: string;
      rateLimits: SDKControlGetUsageResponse["rate_limits"];
    }
  | {
      type: "history";
      chatId: string;
      agentId?: string;
      messages: unknown[];
      /** More messages exist before the first one sent. */
      truncated: boolean;
      /** A page before the oldest shown: not kept in the log. */
      older?: boolean;
      /** Before a compaction since: nothing older can be read. */
      unreachable?: boolean;
    }
  /** A running workflow's agents from its folder (`WorkflowWatch`). */
  | { type: "workflow_live"; chatId: string; taskId: string; agents: WorkflowLiveAgent[] }
  /**
   * Claude called `show_visual`: the page, its local images in, for the
   * column's card and for the page's offscreen check (`visual_report`).
   */
  | {
      type: "visual_check";
      chatId: string;
      checkId: string;
      toolUseId: string | null;
      /** Sent live only: the log keeps the check without its page (null). */
      html: string | null;
      title: string;
      wide: boolean;
      /** A copy with its images in was kept: `visual_html` gives it. */
      stored: boolean;
      /** This server's account (`chat.rs`): where the page sends its report. */
      account: string | null;
    }
  /** That check is over (reported, or timed out): a replay doesn't check it again. */
  | { type: "visual_checked"; chatId: string; checkId: string }
  /** The answer to `visual_html` (not kept for a replay); null: none kept. */
  | { type: "visual_html"; chatId: string; toolUseId: string; html: string | null }
  /** The end of a background shell's output (not kept for a replay). */
  | {
      type: "task_output";
      chatId: string;
      taskId: string;
      output: string;
      truncated: boolean;
      error?: string;
    }
  /** Its Claude Code stopped while nothing ran (`sleep.ts`): the column stays as is. */
  | { type: "asleep"; chatId: string }
  /** It starts again on the session (a key typed, a command sent). */
  | { type: "awake"; chatId: string }
  /**
   * A `!` command: `running` when it starts, then its end with what the
   * column keeps of each stream; `sent` of `total` characters go to Claude.
   */
  | {
      type: "bash";
      chatId: string;
      id: string;
      command: string;
      state: "running" | "done";
      stdout?: string;
      stderr?: string;
      /** Bash's exit code; null when stopped or never started. */
      code?: number | null;
      stopped?: boolean;
      error?: string;
      sent?: number;
      total?: number;
    }
  /** That command's entries are written: the chat no longer waits on it. */
  | { type: "bash_written"; chatId: string; id: string }
  /** A running `!` command's output as it comes (not kept for a replay). */
  | { type: "bash_output"; chatId: string; id: string; stream: "stdout" | "stderr"; text: string }
  /**
   * The machine whose Chrome the chat's session browses in, sent when it
   * changes: its chip says « Chrome du Mac » from it, never from Arkadia's
   * wish (`followChromeDevice`). On the Mac, `deviceId` is its browser's
   * id: the chat's Chrome tab is marked with it (lot 9d). Kept out of the
   * log: a replay sends the latest alone, after the log, so an older one
   * never wins.
   */
  | { type: "chrome_browser"; chatId: string; where: ChromeWhere; deviceId?: string }
  | { type: "closed"; chatId: string; error?: string }
  | { type: "error"; chatId?: string; message: string };

/**
 * Writes an event for Arkadia. With `to` (`phone:<client>`), Rust hands it to
 * that phone alone, never to the page: a phone's replay, or the answer to a
 * phone's own read (`RemoteHub::chat_line`).
 */
function emit(event: ServerEvent, to?: string): void {
  let line: string;
  try {
    line = JSON.stringify(to ? { ...event, to } : event);
  } catch (e) {
    // An event that won't serialize ends nothing: its chat hears why.
    line = JSON.stringify({
      type: "error",
      chatId: "chatId" in event ? event.chatId : undefined,
      message: `Événement illisible (${event.type}) : ${String(e)}`,
    });
  }
  process.stdout.write(`${line}\n`);
  // Whatever the event changed: a turn opened, a task ended.
  reportModelBusy(false);
}

/** The local model's server's last word on its chats (`modelBusy`), null before any. */
let busySaid: boolean | null = null;

/**
 * On the local model, Rust stops its server after a while with no chat at
 * work (`local_model.rs`): a turn Claude Code opens by itself sends no
 * command. Said at each change, and `again` at each check.
 */
function reportModelBusy(again: boolean): void {
  if (PSEUDO?.kind !== "local") return;
  const now = Date.now();
  const busy = modelBusy([...chats.values()].map((chat) => chat.modelUse(now)));
  if (busy === busySaid && !again) return;
  busySaid = busy;
  process.stdout.write(`${busyLine(busy)}\n`);
}

/** The phone a command came from (`to` of its reads), for its error too. */
function replyTo(cmd: Command): string | undefined {
  return "to" in cmd && typeof cmd.to === "string" ? cmd.to : undefined;
}

/**
 * A Claude Code that exited on an error, with the end of its stderr (why: a
 * refused `--resume`, a crash at boot), as the SDK's own spawn gave it.
 */
async function withStderr(error: string, chatId: string): Promise<string> {
  const exited = /Claude Code process (exited with code|terminated by signal)/.test(error);
  if (!exited || error.includes("stderr:")) return error;
  const tail = await stderrTail(chatId);
  return tail ? `${error}. stderr: ${tail}` : error;
}

/** The handoff's reader of the old transcript, run by Claude with Node (`transcript.ts`). */
const TRANSCRIPT_TOOL = fileURLToPath(new URL("./transcript.ts", import.meta.url));
/** A session's last usage is near its end: this much of the file says if it went cold. */
const COLD_TAIL_BYTES = 8 * 1024 * 1024;
/** A Stop during a handoff waits this long for the new Claude Code to have the message. */
const HANDOFF_STOP_WAIT_MS = 60_000;
/** Opus writes a handoff in one to three minutes: past this, the chat resumes as it is. */
const HANDOFF_WRITE_MS = 6 * 60_000;

/** A session's transcript, or null where Claude Code keeps it under another name. */
function transcriptFile(cwd: string, sessionId: string, env: Record<string, string> | undefined): string | null {
  const config = env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const path = join(config, "projects", projectFolder(cwd), `${sessionId}.jsonl`);
  return existsSync(path) ? path : null;
}

/** A handoff's decision, in Arkadia's log (`popup.log`, through `chat.rs`): why one ran or didn't. */
function noteHandoff(chatId: string, text: string): void {
  console.error(`[handoff] ${chatId.slice(0, 8)} ${text}`);
}

/** A file's last write, or -1 when it can't be read. */
function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return -1;
  }
}

/** The end of a file (its first line may be cut: `parseEntries` skips it). */
async function readTail(path: string, bytes: number): Promise<{ text: string; whole: boolean }> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    await file.read(buffer, 0, buffer.length, start);
    return { text: buffer.toString("utf8"), whole: start === 0 };
  } finally {
    await file.close();
  }
}

/** A session that went cold with a big context: its next message goes to a handoff. */
interface ColdSession {
  sessionId: string;
  transcript: string;
  facts: ColdFacts;
}

/**
 * The folder's branch as the status line reads it: null when detached or no
 * repo (git exits 128), undefined when git failed otherwise (timeout, spawn).
 */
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

/** A queue the SDK reads as its prompt stream: one message per user turn. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiting: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private ended = false;

  push(message: SDKUserMessage): void {
    if (this.ended) return;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: message, done: false });
    } else {
      this.items.push(message);
    }
  }

  end(): void {
    this.ended = true;
    this.waiting?.({ value: undefined, done: true });
    this.waiting = null;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.ended) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => {
          this.waiting = resolve;
        });
      },
    };
  }
}

/** How long a message sent now waits for Claude Code to have it queued. */
const LIFECYCLE_WAIT_MS = 2_000;

/** Past this, the oldest events of a long chat are dropped from its log. */
const LOG_LIMIT = 20_000;

/** How much of a resumed session's past the column gets. */
const HISTORY_LIMIT = 400;

/** Said in the column of a chat whose turn the server's restart cut. */
const RESTART_CUT = "Claude Code a redémarré : le tour en cours a été coupé.";

/** `ready` while asleep: what awaits it without waking hears why. */
function asleepReady(): Promise<Query> {
  const ready = Promise.reject(new Error("Claude est en veille"));
  ready.catch(() => {});
  return ready;
}

/** The Lab's setting, for every chat of this server (`sleep_after`, `start`). */
let sleepAfterMs: number | null = DEFAULT_SLEEP_MS;

class Chat {
  private chatId: string;
  private cwd: string;
  private input = new InputQueue();
  /** The Claude Code running now; null while it starts, and asleep. */
  private query: Query | null = null;
  /** When its last Claude in Chrome call began (`followChromeDevice`). */
  private chromeCallAt: number | undefined;
  /** Where its session browses, as last told the page (`chrome_browser`). */
  private chromeTold: ChromeTold | undefined;
  /**
   * Whether its session browses on the Mac, as its last call answered by
   * Arkadia found (`followChromeDevice`). Unknown counts as pc1, where it
   * goes when nothing could be verified (`needsPc1Window`): never from
   * `chromeTold`, which a failed check leaves stale.
   */
  private chromeOnMac = false;
  /** Resolves once the query runs: commands wait for it. A wake replaces it. */
  private ready: Promise<Query>;
  /** The past read at start, resolved once its session is known: a wake waits for it too. */
  private past: Promise<void>;
  /** No Claude Code runs: what needs one wakes it (`awake`), the column stays. */
  private asleep = false;
  /** A compaction since the last turn's end: the ring counts again then. */
  private compacted = false;
  /**
   * A `/compact` this server sent itself (`autoCompact.ts`), by its uuid:
   * `running` once Claude Code took it, until its turn's end. Never the
   * next `result` whoever's: a turn already taken may end first.
   */
  private autoCompact: { kind: AutoCompact; uuid: string; running: boolean } | null = null;
  /** A turn's end waits a moment before compacting (`TURN_COMPACT_SETTLE_MS`). */
  private compactTimer: ReturnType<typeof setTimeout> | undefined;
  /** The request an idle compaction was last tried after (`CompactFacts.idleTried`). */
  private idleTried: number | null = null;
  /** Background subagents and workflows, shells and monitors aside: a compaction waits for them. */
  private agentTasks: readonly string[] = [];
  /** Closed under a subagent or a workflow: its Claude Code killed by then (`closedDelayMs`). */
  private killed: Promise<void> | null = null;
  /** The artifacts its Claude Code listens to (`watchedAfter`): their replies come by themselves. */
  private watched: readonly string[] = [];
  /**
   * A turn under way from its first request, before anything streams (on a
   * big context, seconds after the last turn's end): a compaction waits.
   */
  private requesting = false;
  /** Messages Claude Code took and hasn't finished (`takenAfter`): their turn runs, maybe silent yet. */
  private taken: readonly string[] = [];
  /** A message's look for a cold session, then its handoff: what is sent meanwhile waits (`send`). */
  private handingOff: Promise<void> | null = null;
  /** Opus writing a handoff: a close stops it. */
  private writer: Query | null = null;
  /** The transcripts of the sessions last listed (`sessions`), for their first prompt. */
  private sessionFiles = new Map<string, string>();
  /** Esc or Stop during a handoff: the turn it opens stops at once. */
  private interruptAfterHandoff = false;
  /** Resumed « en entier » from a handoff: its next message goes to it as is. */
  private whole = false;
  /**
   * A handoff Opus writes from the first key typed in a cold chat
   * (`wakeFromInput`), before its message is sent: `send` takes it.
   */
  private prepared: { cold: ColdSession; summary: Promise<string>; mtimeMs: number; failed: boolean } | null = null;
  /**
   * The session's size and last request (`handoffDue`): kept as its requests
   * go, read once from its transcript when this server never saw it work.
   */
  private knownFacts: ColdFacts | null = null;
  /** The transcript's date when the facts were last true: asleep, a change means another Claude Code. */
  private knownMtime = -1;
  /** What keeps it awake (`SleepFacts`), from its messages and the page's commands. */
  private turn = false;
  private tasks: readonly string[] = [];
  private queued: readonly string[] = [];
  private crons = 0;
  /** The last thing done in it: a command of the user, a message of Claude Code. */
  private lastActive = Date.now();
  /** The effort set for this session (never saved): a wake applies it again. */
  private effort: EffortLevel | undefined;
  /** The user's `!` commands still running, by id. */
  private bangs = new Map<string, BangRun>();
  /**
   * What goes to Claude Code, in the order the user typed it: a message, or
   * a `!` command's two entries once it ended. A command still running
   * holds what follows it (its output rides the next message, as in the
   * terminal); a message held there can still be withdrawn (`cancelQueued`).
   */
  private outbox: Outgoing[] = [];
  /**
   * The `!` entries handed to Claude Code, by uuid. Claude Code ends a turn
   * of its own for them, without the model (`num_turns` 0, its
   * `user_message_uuids` naming them, seen live on 01/11/2026): no one's
   * turn, the page never sees those ends (no « fin de tour », no
   * notification, no slash command's card filled by them).
   */
  private entries = new Set<string>();
  /**
   * Those not written yet, with their command's id: the chat isn't at rest.
   * Once a command's last one is written, the page hears `bash_written`
   * (the server alone decides: a lifecycle frame or the turn that took it).
   */
  private writing = new Map<string, string>();
  /**
   * Ended (closed, its Claude Code gone, it never started): a command that
   * ends now tells no one and hands nothing (`bash`), never after `closed`.
   */
  private ended = false;
  /** Permission requests waiting for the page, by SDK request id. */
  private pending = new Map<string, (result: PermissionResult) => void>();
  /** Running workflows' folders watched (`WorkflowWatch`), by task id. */
  private workflows = new Map<string, { watch: WorkflowWatch; latest?: ServerEvent }>();
  /** Messages waiting for their first `command_lifecycle` frame (Claude Code has them). */
  private lifecycleWaiters = new Map<string, () => void>();
  /** Everything sent to the page, for a page that comes back. */
  private log: ServerEvent[] = [];
  private sessionId: string | undefined;
  /** The session whose real title was sent: no more looks for it (`watchTitle`). */
  private titled: string | undefined;
  private titleTimers: ReturnType<typeof setTimeout>[] = [];
  /**
   * The branch last sent; undefined before the first look. Looked at when
   * the chat starts, at each turn's end, and when its pane shows again
   * (`refresh_branch`): never in a loop, a hidden or idle chat costs nothing.
   */
  private branch: string | null | undefined;
  private branchLooking = false;
  /** What started it: a relaunch (/resume, /rewind) keeps its env. */
  private start: Boot;
  /** The session's mode and model now: a relaunch keeps them too. */
  private mode: PermissionMode | undefined;
  private model: string | undefined;
  /** Rewound and nothing sent since: the transcript still ends past the cut. */
  private cutBefore: string | undefined;
  /** Stopped for a relaunch: nothing more reaches the page. */
  private silent = false;
  private pumping: Promise<void> = Promise.resolve();
  /** The latest command list: a replay sends it first, the log may have lost it. */
  private commands: SlashCommandInfo[] | undefined;
  /** MCP servers' requests waiting for the page, by SDK request id. */
  private elicitations = new Map<string, (result: ElicitationResult) => void>();
  /** What the page last got of these: sent again only when it changes. */
  private effortSent: string | undefined;
  private mcpSent: string | undefined;
  private mcpTimer: ReturnType<typeof setTimeout> | undefined;
  /** Sign-ins the user opened in the browser, looked at until connected. */
  private signIns = new Map<string, ReturnType<typeof setTimeout>>();
  /** Background shells' output files, by task id (`noteOutputFiles`). */
  private outputFiles = new Map<string, string>();
  /** Visuals waiting for the page's report, by check id (`checkVisual`). */
  private visualChecks = new Map<string, (report: VisualReport | null) => void>();
  /** Their pages, while their check is open: a reattached page checks them. */
  private visualPages = new Map<string, ServerEvent>();

  // No parameter properties: Node runs this file by stripping its types.
  constructor(chatId: string, start: Boot) {
    this.chatId = chatId;
    this.cwd = start.cwd;
    this.start = start;
    this.mode = start.permissionMode;
    // Opus 5.5 on the API credits, the local model on its own, whatever the
    // pane asked (`pseudoAccount`).
    this.model = sessionModel(PSEUDO, start.model);
    this.effort = start.effort;
    this.cutBefore = start.historyBefore;
    this.whole = start.whole === true;
    // A restart on a model picked in the menu: an asleep chat would never say it.
    if (this.model) this.out({ type: "info", chatId, model: this.model });
    // Nothing of the session is left to resume, so no past ever comes: say it
    // is a new conversation, as /clear does (the page stops waiting for a
    // past, and the pane forgets the session the rewind went back before).
    // Before the notices: a reset empties the column, and « Code remis… »
    // must stay in it. `session_id` is unread by the reducer.
    if (start.fresh) {
      const message: SDKMessage = {
        type: "conversation_reset",
        uuid: randomUUID(),
        new_conversation_id: randomUUID(),
        session_id: "",
      };
      this.out({ type: "sdk", chatId, message });
    }
    if (start.notice) this.out({ type: "notice", chatId, text: start.notice, tone: "info" });
    if (start.cut) this.out({ type: "notice", chatId, text: RESTART_CUT, tone: "error" });
    // The page keeps the cut: a restart after the server stopped resumes at it.
    if (start.historyBefore && start.resumeSessionAt) {
      const rewind = { before: start.historyBefore, at: start.resumeSessionAt };
      this.out({ type: "info", chatId, rewind });
    }
    this.past = this.readPast(start);
    if (start.asleep) {
      this.asleep = true;
      this.ready = asleepReady();
      this.out({ type: "asleep", chatId });
      this.past.catch((e: unknown) => this.end(String(e)));
    } else {
      this.ready = this.launch();
    }
  }

  /** The chat ended on an error of its own: said, and forgotten by the server. */
  private end(error: string): void {
    this.out({ type: "closed", chatId: this.chatId, error });
    this.finish();
    if (chats.get(this.chatId) === this) chats.delete(this.chatId);
  }

  /**
   * The chat is over (closed, its Claude Code gone by itself, it never
   * started): its `!` commands killed, what waited to go dropped, and
   * nothing of them reaches the page after its `closed`.
   */
  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    this.stopped = this.stopBangs();
    for (const held of this.outbox) if (held.kind === "message") held.sent(false);
    this.outbox = [];
    this.writing.clear();
    for (const timer of this.titleTimers) clearTimeout(timer);
    // Its workflows ended with it: their folders are watched no more (a
    // chat ended by itself kept looking at them every 1.5 s).
    for (const { watch } of this.workflows.values()) watch.stop();
    this.workflows.clear();
  }

  /**
   * A resumed session first gets its past, kept in the log like the rest:
   * read before Claude Code runs, it holds nothing of this chat. `continue`
   * becomes the folder's latest session, so its past can be read too. A
   * page that shows it already (`keep`) gets nothing now: the log keeps it
   * for a reload.
   */
  private async readPast(start: Boot): Promise<void> {
    const tell = (event: ServerEvent) => {
      if (start.keep) this.remember(event);
      else this.out(event);
    };
    let resume = start.resume;
    if (!resume && start.continue) {
      const [latest] = await listSessions({ dir: start.cwd, limit: 1 });
      resume = latest?.sessionId;
      // Nothing to go on with: the page stops waiting for a past.
      if (!resume) tell({ type: "history", chatId: this.chatId, messages: [], truncated: false });
    }
    if (!resume) return;
    this.sessionId = resume;
    const all = await getSessionMessages(resume, { dir: start.cwd });
    // Rewound: what follows the message gone back to isn't the past any more.
    const cut = all.findIndex((m) => m.uuid === start.historyBefore);
    const kept = cut >= 0 ? all.slice(0, cut) : all;
    const messages = kept.slice(-HISTORY_LIMIT);
    tell({
      type: "history",
      chatId: this.chatId,
      messages,
      truncated: kept.length > messages.length,
    });
    void this.reportInfo();
  }

  /** Starts its Claude Code once the past is read: at start, and at each wake. */
  private launch(): Promise<Query> {
    const run = this.past.then(() => this.run());
    run.catch((e: unknown) => {
      // Put to sleep or woken again meanwhile: that run is no one's end.
      if (this.ready === run) this.end(String(e));
    });
    return run;
  }

  /**
   * Claude Code on the chat's session as it is now: its model, mode and
   * effort, the env of its start (account, pane id, Lab marker). A rewind
   * nothing was sent after still stops at its cut. Each run picks the
   * installed Claude Code again: a wake takes a newer one (`claude update`).
   */
  private async run(): Promise<Query> {
    const start = this.start;
    // A new process has no background task yet: its set comes with the first change.
    this.tasks = [];
    this.agentTasks = [];
    this.watched = [];
    this.requesting = false;
    this.taken = [];
    // Its `/compact` died with the old process, or never reached it.
    this.autoCompact = null;
    const q = query({
      prompt: this.input,
      options: {
        cwd: start.cwd,
        // The images pasted into an AskUserQuestion's answer (`answerImages`).
        additionalDirectories: answerImagesRoots(),
        resume: this.sessionId,
        resumeSessionAt: this.cutBefore ? start.resumeSessionAt : undefined,
        // /rewind's « le code aussi »: the terminal keeps these backups too.
        enableFileCheckpointing: true,
        model: this.model,
        // As the terminal's `ccd`: auto mode, bypass reachable by Shift+Tab.
        permissionMode: this.mode ?? "auto",
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        // The next message, grey in the empty input after a turn.
        promptSuggestions: true,
        pathToClaudeCodeExecutable: claudeExecutable(),
        // Claude Code gives the terminal its claude.ai publish tools
        // (Artifact, ArtifactComments, ArtifactData) by itself, an SDK
        // session only when asked (seen 01/11/2026: « cette session n'a pas
        // l'outil de publication »). A value already set wins.
        env: {
          CLAUDE_CODE_ARTIFACT: "1",
          ...process.env,
          ...start.env,
        } as Record<string, string>,
        canUseTool: (toolName, input, options) =>
          this.askPage(toolName, input, options),
        // An MCP server's form or sign-in page: asked in the page, never declined unseen.
        onElicitation: (request, options) => this.askElicitation(request, options),
        // « hook … en cours » in the live line, a failed hook in the column.
        includeHookEvents: true,
        // The wakeups Claude scheduled, said at each turn's end: asleep, they
        // would never fire, so they keep the chat awake (`SleepFacts.crons`).
        hooks: {
          Stop: [{ hooks: [async (input) => this.noteCrons(input)] }],
          // Claude in Chrome: this chat's Chrome window, in the artifact panel.
          PreToolUse: [
            {
              matcher: "mcp__claude-in-chrome__.*",
              // 60 s for a window being launched, 6 s more for its
              // extension (`askChromePanel`).
              timeout: 80,
              hooks: [
                async () => {
                  // Every call counts, those that ask nothing included
                  // (20 s marker): the switch waits for 2 min unused,
                  // counted from this hook's start.
                  const startedAt = Date.now();
                  const lastCallAt = this.chromeCallAt;
                  this.chromeCallAt = startedAt;
                  const deadline = startedAt + CHROME_HOOK_BUDGET_MS;
                  const engaged = recentChromeCall(lastCallAt, startedAt);
                  const paneId = start.env?.ARKADIA_PANE_ID;
                  const lab = start.env?.ARKADIA_LAB === "1";
                  const asked = await askChromePanel(paneId, lab, {
                    engagedNow: async () =>
                      engaged ? sessionChrome(this.query, deadline) : null,
                    deadline,
                  });
                  // An Arkadia from before the Mac's Chrome (no `pairing`
                  // marker, no target): nothing more than before, no
                  // control request, no chip.
                  const target = asked?.paired
                    ? asked.answer.target
                    : undefined;
                  if (!asked || !target) return {};
                  const found = await followChromeDevice(
                    this.query,
                    this.chatId,
                    asked.answer.deviceId,
                    lastCallAt,
                    startedAt,
                    deadline,
                  );
                  const where = found?.where ?? null;
                  this.chromeOnMac = where === "mac";
                  this.tellChromeWhere(found);
                  // Sent to the Mac but staying on pc1, or nowhere known:
                  // Arkadia prepared no window here, Claude's tabs would
                  // land outside the pane. Asked again for pc1's, at once.
                  if (
                    needsPc1Window(target, where) &&
                    askFits(Date.now(), deadline)
                  ) {
                    await askChromePanel(paneId, lab, {
                      engagedNow: async () => "pc1",
                      deadline,
                      again: true,
                    });
                  }
                  return {};
                },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: "mcp__claude-in-chrome__.*",
              hooks: [
                // Not when the session browses on the Mac: pc1's window
                // holds none of its tabs, a « ready » would bring its stale
                // window forward and the chip back to pc1.
                async (input) =>
                  !this.chromeOnMac &&
                  "tool_response" in input &&
                  callShowsTab(input.tool_response)
                    ? reportChromeCallRan(
                        start.env?.ARKADIA_PANE_ID,
                        start.env?.ARKADIA_LAB === "1",
                      )
                    : {},
              ],
            },
          ],
        },
        // Esc stops Claude's turn only: background agents and workflows go
        // on (verified live 31/10/2026); the page stops a workflow by its card.
        perTaskStopAffordance: true,
        // A running subagent's card: a line of what it does, every ~30 s.
        agentProgressSummaries: true,
        // Its text too, not only its tool calls: its sheet follows it live.
        forwardSubagentText: true,
        // The CLI echoes each user message: the only way another session's
        // message (SendMessage) reaches the page live, seen on 31/10/2026.
        // The others are dropped in `pump` (`isEcho`).
        //
        // Claude in Chrome: the terminal turns it on from the account's
        // setting, an SDK session only with `--chrome` (checked 01/11/2026:
        // without it, no claude-in-chrome among its MCP servers).
        // Claude's thinking in words: the terminal asks for its summaries
        // (`showThinkingSummaries`), an SDK session gets empty thinking
        // blocks unless `--thinking-display summarized` (checked 01/11/2026:
        // 0 characters without, 245 with). It keeps the model's own thinking.
        // On the API credits or the local model, no `--chrome`: a key turns
        // it off (`pseudoAccount`).
        extraArgs: sessionArgs(PSEUDO),
        // Another session's message always comes in, whatever the sender's
        // mode: the user's choice (31/10/2026), and the chat has no accept
        // button for a held one. Session only, never written to a file.
        settings: { crossSessionInbound: "accept" },
        // `show_visual`: a page inline in the column, checked by the page
        // before the user sees it. It shows and touches nothing: never asked.
        mcpServers: { [VISUAL_SERVER]: visualServer((v) => this.checkVisual(v)) },
        allowedTools: [VISUAL_TOOL_NAME],
        // Claude Code's own prompt, as in the terminal (the user's pick of
        // 31/10/2026): left out, the SDK runs a near-empty one. Plus the rule
        // of a visual against an artifact.
        systemPrompt: { type: "preset", preset: "claude_code", append: VISUAL_RULE },
        // Started here, its pid kept: what it leaves running dies with its
        // pane (`reapChat`). Its stderr comes through it (the SDK's `stderr`
        // option is unused with a custom spawn).
        spawnClaudeCodeProcess: trackedSpawn(this.chatId, (data) =>
          process.stderr.write(`[${this.chatId}] ${data}`),
        ),
      },
    });
    this.query = q;
    // The input's mode chip before any turn: the init only comes with one.
    this.out({ type: "info", chatId: this.chatId, mode: this.mode ?? "auto" });
    this.pumping = this.pump(q);
    // The effort chosen for this session, again on a new process.
    const effort = this.effort;
    if (effort) {
      void q
        .applyFlagSettings({ effortLevel: effort })
        .then(() => this.reportEffort(q))
        .catch(() => {});
    }
    // The status bar's figures before any turn: these answer without one.
    void this.reportCommands(q);
    void this.reportUsage(q);
    void this.reportContext(q);
    void this.reportBranch();
    void this.reportModels(q);
    void this.reportEffort(q);
    void this.reportMcp(q, MCP_POLLS);
    return q;
  }

  /** The Stop hook's `session_crons`: the hook itself changes nothing. */
  private async noteCrons(input: unknown): Promise<Record<string, never>> {
    this.crons = cronCount(input);
    return {};
  }

  /** Something done in the chat: its sleep waits from now. */
  touch(): void {
    this.lastActive = Date.now();
  }

  /** What keeps it awake now (`sleepDue`). */
  private sleepFacts(): SleepFacts {
    return {
      // Its own `/compact` streams nothing: no turn shows, yet one runs.
      turn: this.turn || this.autoCompact !== null,
      tasks: this.tasks.length,
      // A sign-in open in the browser: its callback goes to this Claude Code.
      requests: this.pending.size + this.elicitations.size + this.signIns.size,
      queued: this.queued.length,
      // Their entries count until Claude Code wrote them.
      bangs: this.bangs.size + this.writing.size,
      crons: this.crons,
    };
  }

  /** What it holds the local model up with (`modelBusy`). */
  modelUse(now: number): ModelUse {
    const f = this.sleepFacts();
    return {
      facts: {
        ...f,
        // A request on its way, or a handoff being written, calls the model
        // before any word streams.
        turn: f.turn || this.requesting || this.taken.length > 0 || this.handingOff !== null,
        // A sign-in's callback goes straight to Claude Code, which goes on:
        // no answer of the page's starts the model again.
        requests: this.pending.size + this.elicitations.size,
      },
      quietMs: now - this.lastActive,
    };
  }

  /** What a compaction of its own goes by (`autoCompact.ts`); null before any request seen. */
  private compactFacts(): CompactFacts | null {
    const known = this.knownFacts;
    if (!known) return null;
    const f = this.sleepFacts();
    // Shells, monitors and wakeups don't hold it up: they may run for hours.
    const busy =
      f.turn ||
      this.requesting ||
      this.taken.length > 0 ||
      f.queued > 0 ||
      f.requests > 0 ||
      f.bangs > 0 ||
      this.outbox.length > 0 ||
      this.agentTasks.length > 0 ||
      this.handingOff !== null;
    return { tokens: known.tokens, at: known.at, ttlMs: known.ttlMs, busy, idleTried: this.idleTried };
  }

  /** A turn Claude answered ended: a moment later, compacted if big and nothing follows. */
  private armTurnCompact(): void {
    clearTimeout(this.compactTimer);
    this.compactTimer = setTimeout(() => this.compactIfDue("turn"), TURN_COMPACT_SETTLE_MS);
  }

  /**
   * Sends `/compact` as if typed, when due (`turnCompactDue`,
   * `idleCompactDue`): the page shows its live line and its notice, no
   * bubble, no notification (`autoCompact` on its messages). True if sent.
   */
  compactIfDue(kind: AutoCompact, now = Date.now()): boolean {
    if (this.asleep || this.ended || this.silent || !this.query || this.autoCompact) return false;
    const facts = this.compactFacts();
    if (!facts) return false;
    const due = kind === "turn" ? turnCompactDue(facts) : idleCompactDue(facts, now);
    if (!due) return false;
    // Once per request: a compaction that fails (the usage limit) isn't
    // tried again every check, and the chat may sleep.
    if (kind === "idle") this.idleTried = facts.at;
    const uuid = randomUUID();
    this.autoCompact = { kind, uuid, running: false };
    this.queued = [...this.queued, uuid];
    this.input.push({
      type: "user",
      uuid,
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text: "/compact" }] },
    });
    return true;
  }

  /** Its own `/compact` taken by Claude Code: what comes next is its; dropped unrun: none. */
  private noteAutoCompact(message: SDKMessage): void {
    const own = this.autoCompact;
    // Not in the SDK's types (0.3.314): a message's lifecycle frames.
    const frame = message as { type: string; command_uuid?: unknown; state?: unknown };
    if (!own || frame.type !== "command_lifecycle" || frame.command_uuid !== own.uuid) return;
    if (frame.state === "started") this.autoCompact = { ...own, running: true };
    else if (frame.state !== "queued" && !own.running) this.autoCompact = null;
  }

  /** Its own `/compact`'s notice and end, marked for the page (`compactNotice`, `chatNotify`). */
  private markAutoCompact(message: SDKMessage): SDKMessage {
    const own = this.autoCompact;
    if (!own) return message;
    const marked =
      endsOwnCompact(own, message) ||
      (own.running && message.type === "system" && message.subtype === "compact_boundary");
    return marked ? Object.assign({ autoCompact: own.kind }, message) : message;
  }

  /**
   * Its Claude Code, woken first if asleep: what needs Claude Code (a
   * message, a slash command, a change of model, effort or mode) starts it
   * again on the session, the past shown as it is.
   */
  private awake(): Promise<Query> {
    this.wake();
    return this.ready;
  }

  /**
   * Starts Claude Code again on the session, nothing sent to Claude: a
   * message sent meanwhile waits in the new input and goes once it runs.
   */
  wake(): void {
    // Closed or stopped for a relaunch: a late wake would start a Claude Code
    // no one ever closes (a `send` that waited through a handoff).
    if (!this.asleep || this.ended || this.silent) return;
    this.asleep = false;
    this.touch();
    this.input = new InputQueue();
    this.out({ type: "awake", chatId: this.chatId });
    this.ready = this.launch();
  }

  /**
   * Puts its Claude Code (and its MCP servers) to sleep when nothing ran in
   * the chat for `afterMs` and nothing runs nor waits: not a word but
   * `asleep`, no `closed` (no turn ended: no notification, no badge).
   * `afterMs` 0: now, if at rest. False when it stays awake.
   */
  sleepIfDue(now: number, afterMs: number | null): boolean {
    // Starting, waking, asleep, or stopped for a relaunch: not now.
    if (this.asleep || this.silent || !this.query) return false;
    if (!sleepDue(this.sleepFacts(), this.lastActive, now, afterMs)) return false;
    // A big session's idle compaction still to come: asleep, its cache would
    // expire, and the next message would pay for the whole of it. A sleep
    // asked now (`afterMs` 0) isn't held.
    const facts = this.compactFacts();
    if (afterMs !== 0 && facts && idleCompactAhead(facts, now)) return false;
    const q = this.query;
    clearTimeout(this.compactTimer);
    this.asleep = true;
    // Its pump ends without a word: it is no longer this chat's query.
    this.query = null;
    this.ready = asleepReady();
    clearTimeout(this.mcpTimer);
    for (const timer of this.signIns.values()) clearTimeout(timer);
    this.signIns.clear();
    this.input.end();
    q.close();
    this.out({ type: "asleep", chatId: this.chatId });
    return true;
  }

  /** The pane shows again: the branch may have changed meanwhile. */
  refreshBranch(): void {
    void this.reportBranch();
  }

  /**
   * A `!` command: it wakes Claude, runs in the chat's folder with the
   * chat's env, streams its output to the page (live only, the log keeps
   * its end), and once it ends, hands Claude the command and its output as
   * Claude Code does, without starting a turn: they ride the next message.
   */
  bash(id: string, command: string): void {
    if (this.bangs.has(id)) return;
    this.wake();
    // Its place in the user's order, filled once it ends.
    const slot: Extract<Outgoing, { kind: "bash" }> = { kind: "bash", id, entries: null };
    this.outbox.push(slot);
    const chatId = this.chatId;
    // Never the credits' key nor the local model: the user's own shell (`pseudoAccount`).
    const env = bangEnv(PSEUDO, { ...process.env, ...this.start.env } as Record<string, string>);
    let stdout: Kept = NOTHING_KEPT;
    let stderr: Kept = NOTHING_KEPT;
    this.out({ type: "bash", chatId, id, command, state: "running" });
    const run = runBang(command, this.cwd, env, (stream, text) => {
      const room = Math.max(BANG_SENT_MAX, BANG_SHOWN_MAX);
      if (stream === "stdout") stdout = keep(stdout, text, room);
      else stderr = keep(stderr, text, room);
      if (!this.silent && !this.ended) emit({ type: "bash_output", chatId, id, stream, text });
    });
    this.bangs.set(id, run);
    void run.done.then((end) => {
      this.bangs.delete(id);
      // The chat ended meanwhile (and killed it): no event after its `closed`.
      if (this.ended) return;
      const blocks = bangBlocks(command, stdout, stderr, end.stopped);
      // Claude Code's two entries; they start no turn, the next message takes them.
      slot.entries = end.error
        ? []
        : [blocks.input, blocks.output].map((content) => ({
            type: "user" as const,
            uuid: randomUUID(),
            parent_tool_use_id: null,
            shouldQuery: false,
            message: { role: "user" as const, content },
          }));
      this.touch();
      this.out({
        type: "bash",
        chatId,
        id,
        command,
        state: "done",
        stdout: keptText(stdout, BANG_SHOWN_MAX).text,
        stderr: keptText(stderr, BANG_SHOWN_MAX).text,
        code: end.code,
        stopped: end.stopped,
        error: end.error,
        sent: blocks.sent,
        total: blocks.total,
      });
      this.flushOutbox();
      // `git checkout` and the like.
      void this.reportBranch();
    });
  }

  /**
   * Claude Code's frames about our `!` entries: written (`completed`), and
   * the end of a turn that took them alone, swallowed (true).
   */
  private ownEnd(message: SDKMessage): boolean {
    const end = entriesEnd(message as unknown as Record<string, unknown>, this.entries);
    for (const uuid of end.written) {
      const id = this.writing.get(uuid);
      this.writing.delete(uuid);
      if (end.swallow || end.taken) this.entries.delete(uuid);
      // Its command's last entry: the page stops counting it.
      if (id && ![...this.writing.values()].includes(id)) {
        this.out({ type: "bash_written", chatId: this.chatId, id });
      }
    }
    return end.swallow;
  }

  /** Esc, or the card's stop: the command and what it started. */
  stopBash(id: string): void {
    void this.bangs.get(id)?.stop();
  }

  /**
   * Hands Claude Code what the user typed, in order, up to a `!` command
   * still running. Its entries going in, the transcript goes on past a
   * /rewind's cut: a wake resumes its end.
   */
  private flushOutbox(): void {
    while (this.outbox.length > 0) {
      const head = this.outbox[0];
      if (head.kind === "bash" && head.entries === null) return;
      this.outbox.shift();
      if (head.kind === "message") {
        this.input.push(head.message);
        head.sent(true);
        continue;
      }
      for (const entry of head.entries ?? []) {
        if (entry.uuid) {
          this.entries.add(entry.uuid);
          this.writing.set(entry.uuid, head.id);
        }
        this.input.push(entry);
      }
      if (head.entries?.length) this.clearCut();
    }
  }

  /** The chat goes on past a /rewind's cut: no more `resumeSessionAt`, the page told. */
  private clearCut(): void {
    if (this.cutBefore === undefined) return;
    this.cutBefore = undefined;
    this.out({ type: "info", chatId: this.chatId, rewind: null });
  }

  /** What is still running or not yet written of the user's `!` commands, or null. */
  bangBusy(): string | null {
    if (this.bangs.size > 0 || this.writing.size > 0) {
      return "Une commande ! tourne : attends sa fin (Échap l'arrête)";
    }
    return null;
  }

  /** Every `!` command still running stopped, its processes gone. */
  stopBangs(): Promise<void> {
    return Promise.all([...this.bangs.values()].map((run) => run.stop())).then(() => {});
  }

  /** Tells the page where the session browses, when that changed (`chromeToTell`). */
  private tellChromeWhere(found: ChromeFound | null): void {
    const told = chromeToTell(found, this.chromeTold);
    if (!told || this.silent) return;
    this.chromeTold = told;
    emit({ type: "chrome_browser", chatId: this.chatId, ...told });
  }

  /** Sends an event to the page and keeps it for a later reattach. */
  private out(event: ServerEvent): void {
    if (this.silent) return;
    emit(this.remember(event));
  }

  /** Keeps an event for a later reattach, without sending it. */
  private remember(event: ServerEvent): ServerEvent {
    // Stamped: a page that reloads gets the times things happened.
    const stamped = { ...event, at: Date.now() };
    this.log.push(stamped);
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
    return stamped;
  }

  /** Replays the chat's life to a page that just (re)opened it. */
  replay(): void {
    emit({ type: "attached", chatId: this.chatId });
    // First: a long chat's log may have lost it, and the cards replayed
    // next need it to tell a command from words (`isCommandSent`).
    if (this.commands) emit({ type: "commands", chatId: this.chatId, commands: this.commands });
    for (const event of this.log) emit(event);
    for (const { latest } of this.workflows.values()) if (latest) emit(latest);
    // The visuals still being checked, page and all: the page checks them.
    for (const page of this.visualPages.values()) emit(page);
    if (this.chromeTold) {
      emit({
        type: "chrome_browser",
        chatId: this.chatId,
        ...this.chromeTold,
      });
    }
    emit({ type: "replayed", chatId: this.chatId });
    this.refreshFigures();
  }

  /**
   * The same life for one phone (`to`): the page shows it already. Not the
   * visuals being checked: the page checks them, the phone only shows them.
   */
  replayTo(to: string): void {
    emit({ type: "attached", chatId: this.chatId }, to);
    if (this.commands) emit({ type: "commands", chatId: this.chatId, commands: this.commands }, to);
    for (const event of this.log) emit(event, to);
    for (const { latest } of this.workflows.values()) if (latest) emit(latest, to);
    emit({ type: "replayed", chatId: this.chatId }, to);
    this.refreshFigures();
  }

  /**
   * The status bar's figures again, for everyone (the same values change
   * nothing for one who has them): a long turn may have pushed them out of
   * the log, and the quotas replayed may date from long ago.
   */
  private refreshFigures(): void {
    this.branch = undefined;
    void this.reportBranch();
    void this.ready
      .then((q) => {
        void this.reportUsage(q);
        void this.reportContext(q);
        // The model menu, effort and MCP states: a long chat or /clear may
        // have dropped them from the log.
        this.effortSent = undefined;
        this.mcpSent = undefined;
        void this.reportModels(q);
        void this.reportEffort(q);
        void this.reportMcp(q);
      })
      .catch(() => {});
  }

  private async pump(q: Query): Promise<void> {
    try {
      for await (const message of q) {
        // Put to sleep: what that Claude Code still says is no one's.
        if (this.query !== q) break;
        // Its own `/compact` isn't something done in the chat: an idle one
        // lets the chat sleep right after, as it would have.
        if (!this.autoCompact?.running) this.touch();
        // The end of a turn Claude Code ran for our `!` entries alone: no one's.
        if (this.ownEnd(message)) continue;
        this.turn = turnAfter(this.turn, message);
        this.tasks = tasksAfter(this.tasks, message);
        this.agentTasks = tasksAfter(this.agentTasks, message, notShell);
        this.watched = watchedAfter(this.watched, message);
        if (message.type === "system" && message.subtype === "status" && message.status === "requesting") {
          this.requesting = true;
        }
        if (message.type === "result") this.requesting = false;
        this.taken = takenAfter(this.taken, message);
        this.noteAutoCompact(message);
        // The main thread's requests, as they go: a later handoff knows the
        // session's size and age without reading its transcript.
        if (message.type === "assistant" && message.parent_tool_use_id === null) {
          const { usage } = message.message as { usage?: Usage };
          if (usage) this.knownFacts = nextFacts(this.knownFacts, usage, Date.now());
        }
        this.queued = queuedAfter(this.queued, message);
        // /clear: a reattach replays the new conversation alone. The command
        // list goes first of any replay (`this.commands`): a boot list kept
        // here would come after and override a newer one.
        if (message.type === "conversation_reset") {
          this.log = this.log.filter((e) => e.type === "info");
          // An `info` of a model picked in the menu stays, what came after it
          // goes: the model it runs now, after it.
          if (this.model) this.out({ type: "info", chatId: this.chatId, model: this.model });
          // No session until the next message's init names it (its
          // `new_conversation_id` is not it, seen live on 30/10/2026): a
          // relaunch meanwhile starts fresh, never on the cleared one.
          this.sessionId = undefined;
          this.knownFacts = null;
        }
        // A hook's progress shows nothing in the page.
        if (message.type === "system" && message.subtype === "hook_progress") continue;
        if (isEcho(message)) {
          // The user's own is `user_sent`; the others say who opened a turn.
          const origin = echoOrigin(this.chatId, message);
          if (origin) this.out(origin);
          continue;
        }
        this.out({ type: "sdk", chatId: this.chatId, message: this.markAutoCompact(slimHook(message)) });
        this.watchWorkflows(message);
        this.noteOutputFiles(message);
        // Not in the SDK's types (0.3.314): a message's lifecycle frames.
        const frame = message as { type: string; command_uuid?: unknown };
        if (frame.type === "command_lifecycle" && typeof frame.command_uuid === "string") {
          this.lifecycleWaiters.get(frame.command_uuid)?.();
          this.lifecycleWaiters.delete(frame.command_uuid);
        }
        if (message.type === "system" && message.subtype === "init") {
          // Another session (after a handoff, a /clear): its facts start over.
          if (message.session_id !== this.sessionId) this.knownFacts = null;
          this.sessionId = message.session_id;
          this.model = this.keptModel(q, message.model);
          this.mode = message.permissionMode;
          // A session no message named yet: a slow start (wake, many MCP),
          // or a plan approved with its context cleared, opened by no `send`.
          this.watchTitle();
        }
        if (message.type === "system" && message.subtype === "status") {
          this.mode = message.permissionMode ?? this.mode;
        }
        if (message.type === "system" && message.subtype === "commands_changed") {
          this.commands = message.commands;
        }
        // A compaction: the last response's usage predates it, the ring
        // must count again at the turn's end (seen 01/11/2026: 95 % shown
        // for 83 k of 1 M).
        if (message.type === "system" && message.subtype === "compact_boundary") {
          this.compacted = true;
          // Small now: the next request says how small.
          if (this.knownFacts) this.knownFacts = { ...this.knownFacts, tokens: 0, at: Date.now() };
        }
        if (message.type === "result") {
          this.clearCut();
          // A finished turn's text lives in its assistant messages: its
          // stream deltas no longer serve a replay.
          this.log = this.log.filter(
            (e) => e.type !== "sdk" || e.message.type !== "stream_event",
          );
          // Nor the turn's hooks that ran well: only failures stay.
          this.log = this.log.filter((e) => e.type !== "sdk" || !isSettledHook(e.message));
          void this.reportContext(q, this.compacted ? "full" : "summary");
          this.compacted = false;
          // Its own `/compact` ended; a turn Claude answered may call for one.
          const own = endsOwnCompact(this.autoCompact, message);
          if (own) this.autoCompact = null;
          if (!own && answeredTurn(message)) this.armTurnCompact();
          void this.reportUsage(q);
          void this.reportInfo();
          void this.reportBranch();
          // /model, /effort or a slash command may have changed them.
          void this.reportEffort(q);
          void this.reportMcp(q);
        }
      }
      // Closed under its subagents: `closed` says its Claude Code is gone.
      await this.killed;
      // Asleep: the chat stays, says nothing (no `closed`, no notification).
      if (this.query === q) this.out({ type: "closed", chatId: this.chatId });
    } catch (e) {
      await this.killed;
      const error = await withStderr(String(e), this.chatId);
      if (this.query === q) this.out({ type: "closed", chatId: this.chatId, error });
    } finally {
      // Stopped for a relaunch: its successor takes the place. Asleep: it stays.
      const asleep = this.query !== q;
      // Its Claude Code gone, by itself or closed: so are its `!` commands.
      if (!asleep) this.finish();
      if (!asleep && !this.silent && chats.get(this.chatId) === this) chats.delete(this.chatId);
    }
  }

  /** The model menu, at boot: Claude Code's own list, with each one's efforts. */
  private async reportModels(q: Query): Promise<void> {
    try {
      const models = await q.supportedModels();
      this.out({ type: "models", chatId: this.chatId, models });
    } catch {
      // The chat closed meanwhile.
    }
  }

  /** The effort the next message runs at (the SDK's `init` leaves it out). */
  private async reportEffort(q: Query): Promise<void> {
    try {
      const settings = await extras(q).getSettings();
      const effort = settings.applied?.effort ?? null;
      if (String(effort) === this.effortSent) return;
      this.effortSent = String(effort);
      this.out({ type: "effort", chatId: this.chatId, effort });
    } catch {
      // The chat closed meanwhile, or a CLI without `get_settings`.
    }
  }

  /**
   * The MCP servers' state, sent when it changes; while some still connect,
   * looked at again every 5 s, `polls` more times.
   */
  private async reportMcp(q: Query, polls = 0): Promise<void> {
    // A new round of looks replaces the one under way; a single look leaves it.
    if (polls > 0) clearTimeout(this.mcpTimer);
    try {
      const all = await q.mcpServerStatus();
      const servers: McpServerInfo[] = all.map((s) => ({
        name: s.name,
        status: s.status,
        error: s.error,
        // Not in the SDK's type, but there (`init.mcp_servers` has it too).
        source: (s as { source?: string }).source,
      }));
      const key = JSON.stringify(servers);
      if (key !== this.mcpSent) {
        this.mcpSent = key;
        this.out({ type: "mcp", chatId: this.chatId, servers });
      }
      if (polls > 0 && !this.silent && all.some((s) => s.status === "pending")) {
        this.mcpTimer = setTimeout(() => void this.reportMcp(q, polls - 1), MCP_POLL_MS);
      }
    } catch {
      // The chat closed meanwhile.
    }
  }

  /**
   * /mcp's buttons. « Se connecter » reconnects first: a claude.ai connector
   * listed « needs-auth » is often signed in already (probe of 01/11/2026:
   * Gmail connected in 0.5 s); still not, it asks for the page to sign in on
   * (`authUrl`, the page opens it) and looks at the server until connected.
   */
  async mcpAction(
    requestId: string,
    server: string,
    action: "connect" | "reconnect" | "enable" | "disable",
  ): Promise<void> {
    const done = (extra: { authUrl?: string; error?: string }) =>
      emit({ type: "mcp_action_done", chatId: this.chatId, requestId, ...extra });
    let q: Query;
    try {
      // Asleep, its Claude Code starts again: the buttons need it.
      q = await this.awake();
    } catch (e) {
      done({ error: e instanceof Error ? e.message : String(e) });
      return;
    }
    try {
      if (action === "connect") {
        await q.reconnectMcpServer(server).catch(() => {});
        const now = (await q.mcpServerStatus()).find((s) => s.name === server);
        if (now?.status === "connected") {
          done({});
        } else {
          const auth = await (q as unknown as McpSignIn).mcpAuthenticate(server);
          if (!auth?.authUrl) {
            done({ error: "Claude Code ne donne pas de page de connexion pour ce serveur" });
          } else {
            done({ authUrl: auth.authUrl });
            this.awaitSignIn(q, server, auth.callbackExpected !== false, MCP_SIGNIN_LOOKS);
          }
        }
      } else {
        if (action === "reconnect") await q.reconnectMcpServer(server);
        else await q.toggleMcpServer(server, action === "enable");
        done({});
      }
    } catch (e) {
      done({ error: e instanceof Error ? e.message : String(e) });
    }
    void this.reportMcp(q, MCP_POLLS);
  }

  /**
   * A sign-in opened: the server looked at every 5 s until connected (3 min
   * at most). One with no callback (a claude.ai connector, signed in on
   * claude.ai) is reconnected at each look: nothing else tells it.
   */
  private awaitSignIn(q: Query, server: string, calledBack: boolean, looks: number): void {
    clearTimeout(this.signIns.get(server));
    this.signIns.delete(server);
    if (looks <= 0) return;
    this.signIns.set(
      server,
      setTimeout(async () => {
        // Kept in the map while it looks: the chat stays awake meanwhile.
        try {
          if (!calledBack) await q.reconnectMcpServer(server).catch(() => {});
          const now = (await q.mcpServerStatus()).find((s) => s.name === server);
          await this.reportMcp(q);
          if (!now || now.status === "connected" || now.status === "disabled") {
            this.signIns.delete(server);
            return;
          }
        } catch {
          this.signIns.delete(server);
          return; // The chat closed meanwhile.
        }
        this.awaitSignIn(q, server, calledBack, looks - 1);
      }, MCP_SIGNIN_MS),
    );
  }

  /** The page opened the MCP list: their state now, and while some connect. */
  async refreshMcp(): Promise<void> {
    // Asleep: the list keeps its last states, nothing woken to look.
    if (this.asleep) return;
    await this.reportMcp(await this.ready, MCP_POLLS);
  }

  /**
   * The context by category for the ring's hover: token counts, a second or
   * two. A phone's ask (`to`) is answered to that phone alone.
   */
  async contextDetail(requestId: string, to?: string): Promise<void> {
    // Asleep: the ring keeps its figure; counting would wake Claude Code.
    if (this.asleep) {
      emit({ type: "context_detail", chatId: this.chatId, requestId, error: "Claude en veille : détail indisponible" }, to);
      return;
    }
    try {
      const u = await (await this.ready).getContextUsage({ detail: "full" });
      // Counted afresh: the ring takes it too, never left behind the detail.
      this.out({
        type: "context",
        chatId: this.chatId,
        percentage: u.percentage,
        totalTokens: u.totalTokens,
        maxTokens: u.rawMaxTokens,
        model: u.model,
      });
      emit(
        {
          type: "context_detail",
          chatId: this.chatId,
          requestId,
          detail: {
            categories: u.categories.map(({ id, name, tokens, kind }) => ({ id, name, tokens, kind })),
            totalTokens: u.totalTokens,
            rawMaxTokens: u.rawMaxTokens,
            memoryFiles: u.memoryFiles.map(({ path, tokens }) => ({ path, tokens })),
          },
        },
        to,
      );
    } catch (e) {
      emit({ type: "context_detail", chatId: this.chatId, requestId, error: String(e) }, to);
    }
  }

  /** The effort for this session alone: `applyFlagSettings`, never a settings file. */
  async setEffort(effort: EffortLevel): Promise<void> {
    this.effort = effort;
    const q = await this.awake();
    await q.applyFlagSettings({ effortLevel: effort });
    await this.reportEffort(q);
  }

  /**
   * Withdraws a queued message: Claude Code drops it (a `cancelled` lifecycle
   * frame) only while still queued. Too late, it was taken: it stays so.
   */
  async cancelQueued(uuid: string): Promise<void> {
    // Still held here behind a `!` command: Claude Code never had it.
    const held = this.outbox.findIndex((o) => o.kind === "message" && o.uuid === uuid);
    if (held >= 0) {
      const [message] = this.outbox.splice(held, 1);
      if (message.kind === "message") message.sent(false);
      this.queued = this.queued.filter((u) => u !== uuid);
      this.out({ type: "queued_removed", chatId: this.chatId, uuid });
      return;
    }
    const cancelled = await extras(await this.ready).cancelAsyncMessage(uuid);
    if (cancelled) this.out({ type: "queued_removed", chatId: this.chatId, uuid });
    else emit({ type: "error", chatId: this.chatId, message: "Trop tard : Claude a déjà pris ce message" });
  }

  /** « Recharger » under plugins that failed: plugins and skills read again. */
  async reloadPlugins(): Promise<void> {
    const q = await this.awake();
    const reloaded = await q.reloadPlugins();
    await q.reloadSkills().catch(() => {});
    this.commands = reloaded.commands;
    this.out({ type: "commands", chatId: this.chatId, commands: reloaded.commands });
    void this.reportMcp(q, MCP_POLLS);
    const n = reloaded.error_count;
    this.out({
      type: "notice",
      chatId: this.chatId,
      text:
        n === 0
          ? "Plugins rechargés"
          : `Plugins rechargés : ${n} toujours en erreur`,
      tone: n === 0 ? "info" : "error",
    });
  }

  /**
   * Hands a visual to the page, which renders it offscreen (any tab, shown
   * or not) and reports what broke; null after `VISUAL_CHECK_MS`. The page
   * goes live only: the log keeps the check without it (a page can weigh
   * tens of Mo with its images, and the log lives as long as the chat). A
   * page reloaded meanwhile gets it again while its check is open
   * (`visualPages`), and asks for a kept copy later (`visual_html`).
   */
  private checkVisual(visual: PreparedVisual): Promise<VisualReport | null> {
    const checkId = visual.toolUseId ?? randomUUID();
    return new Promise((resolve) => {
      const done = (report: VisualReport | null) => {
        if (!this.visualChecks.delete(checkId)) return;
        this.visualPages.delete(checkId);
        clearTimeout(timer);
        this.out({ type: "visual_checked", chatId: this.chatId, checkId });
        resolve(report);
      };
      const timer = setTimeout(() => done(null), VISUAL_CHECK_MS);
      this.visualChecks.set(checkId, done);
      if (this.silent) return;
      const check = { type: "visual_check" as const, chatId: this.chatId, checkId, account: ACCOUNT, ...visual };
      const stub = this.remember({ ...check, html: null });
      const page = { ...stub, html: visual.html };
      this.visualPages.set(checkId, page);
      emit(page);
    });
  }

  /** The page's report on a visual; the first one counts. */
  reportVisual(checkId: string, report: unknown): void {
    const read = readVisualReport(report);
    if (read) this.visualChecks.get(checkId)?.(read);
  }

  /** An MCP server's request waits here for the page's answer. */
  private askElicitation(
    request: ElicitationRequest,
    { requestId, signal }: Parameters<OnElicitation>[1],
  ): Promise<ElicitationResult> {
    return new Promise((resolve) => {
      this.elicitations.set(requestId, resolve);
      signal.addEventListener("abort", () => {
        if (!this.elicitations.delete(requestId)) return;
        this.out({ type: "elicitation_resolved", chatId: this.chatId, requestId });
        resolve({ action: "cancel" });
      });
      this.out({ type: "elicitation", chatId: this.chatId, requestId, request });
    });
  }

  answerElicitation(requestId: string, result: ElicitationResult): void {
    const resolve = this.elicitations.get(requestId);
    if (!resolve) return;
    this.elicitations.delete(requestId);
    this.out({ type: "elicitation_resolved", chatId: this.chatId, requestId });
    resolve(result);
  }

  /**
   * 'summary': from the last response's usage, without token-count calls;
   * 'full' counts again (after a compaction, the last response is older).
   */
  private async reportContext(
    q: Query,
    detail: "summary" | "full" = "summary",
  ): Promise<void> {
    try {
      const usage = await q.getContextUsage({ detail });
      this.model = this.keptModel(q, usage.model);
      this.out({
        type: "context",
        chatId: this.chatId,
        percentage: usage.percentage,
        totalTokens: usage.totalTokens,
        maxTokens: usage.rawMaxTokens,
        model: this.model,
      });
    } catch {
      // The chat closed meanwhile.
    }
  }

  /**
   * The model a report names, kept on a pseudo-account: another one there
   * (`/model fable` typed in the chat) goes back to Opus 5.5 on the API
   * credits, to the local model on its own, and a wake never starts on it
   * (`pseudoAccount`).
   */
  private keptModel(q: Query, reported: string): string {
    const back = strayModel(PSEUDO, reported);
    if (!back) return reported;
    void q.setModel(back).catch(() => {});
    this.out({ type: "info", chatId: this.chatId, model: back });
    return back;
  }

  /** The account's 5-hour and weekly windows, as the terminal's `/usage`. */
  private async reportUsage(q: Query): Promise<void> {
    try {
      // Experimental in the SDK: a CLI that lacks it fails here, harmlessly.
      const usage = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
        skipBehaviors: true,
      });
      this.out({ type: "usage", chatId: this.chatId, rateLimits: usage.rate_limits });
    } catch {
      // The chat closed meanwhile, or the usage endpoint failed.
    }
  }

  /**
   * Only the title: the transcript's branch is the one of its last message.
   * `named`: sent only once Claude Code (or /rename) named the session.
   */
  private async reportInfo(named = false): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    try {
      const info = await getSessionInfo(sessionId, { dir: this.cwd });
      // A /clear meanwhile: that session is no longer this chat's. Ended:
      // nothing after its `closed`.
      if (!info || sessionId !== this.sessionId || this.ended) return;
      const title = sessionTitle(info, named);
      if (named && !title) return;
      if (info.customTitle) this.titled = sessionId;
      this.out({ type: "info", chatId: this.chatId, title, sessionId });
    } catch {
      // No transcript yet.
    }
  }

  /**
   * A message sent: its session's title, as soon as Claude Code writes it
   * (`title.ts`), not at the turn's end. A named session costs nothing.
   */
  private watchTitle(): void {
    if (this.sessionId && this.titled === this.sessionId) return;
    for (const timer of this.titleTimers) clearTimeout(timer);
    this.titleTimers = TITLE_LOOKS_MS.map((ms) =>
      setTimeout(() => {
        // A new chat's session comes with its first reply's init.
        if (this.sessionId && this.titled !== this.sessionId) void this.reportInfo(true);
      }, ms),
    );
  }

  /** The live branch, sent only when it changes; a failed look keeps it. */
  private async reportBranch(): Promise<void> {
    if (this.branchLooking) return;
    this.branchLooking = true;
    try {
      const branch = await gitBranch(this.cwd);
      if (branch === undefined || branch === this.branch) return;
      this.branch = branch;
      this.out({ type: "info", chatId: this.chatId, gitBranch: branch });
    } finally {
      this.branchLooking = false;
    }
  }

  /** The `/` menu's list, before any turn; `commands_changed` updates it. */
  private async reportCommands(q: Query): Promise<void> {
    try {
      const commands = await q.supportedCommands();
      // A `commands_changed` that came meanwhile is newer.
      this.commands ??= commands;
      this.out({ type: "commands", chatId: this.chatId, commands: this.commands });
    } catch {
      // The chat closed meanwhile.
    }
  }

  /** Every tool Claude Code asks about waits here for the page's answer. */
  private askPage(
    toolName: string,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    const { requestId, signal } = options;
    return new Promise((resolve) => {
      this.pending.set(requestId, resolve);
      signal.addEventListener("abort", () => {
        if (!this.pending.delete(requestId)) return;
        this.out({ type: "permission_resolved", chatId: this.chatId, requestId });
        resolve({ behavior: "deny", message: "Cancelled" });
      });
      this.out({
        type: "permission",
        chatId: this.chatId,
        requestId,
        toolName,
        input,
        toolUseId: options.toolUseID,
        title: options.title,
        description: options.description,
        decisionReason: options.decisionReason,
        suggestions: options.suggestions,
        displayName: options.displayName,
        defaultToNo: options.defaultToNo,
        suppressAlwaysAllowRule: options.suppressAlwaysAllowRule,
        agentId: options.agentID,
        blockedPath: options.blockedPath,
        mcpServer: options.mcpServer,
      });
    });
  }

  async answer(requestId: string, result: PermissionResult, images: ImageInput[] = []): Promise<void> {
    const resolve = this.pending.get(requestId);
    if (!resolve) return;
    this.pending.delete(requestId);
    // Images pasted into the own words: files Claude reads, named in them.
    const final = images.length > 0 ? await withAnswerImages(result, images) : result;
    this.out({ type: "permission_resolved", chatId: this.chatId, requestId });
    resolve(final);
  }

  /**
   * The SDK hands every message to Claude Code at once, which queues it while
   * a turn runs: its `command_lifecycle` frames, named by our uuid, say when
   * it is taken (« started »). Priority `now` ends the turn under way first.
   */
  async send(
    text: string,
    images: ImageInput[] = [],
    priority?: "now",
    spare: string[] = [],
    pastes: string[] = [],
  ): Promise<void> {
    // A handoff being written: this message goes to the new session too.
    while (this.handingOff) await this.handingOff;
    if (this.ended || this.silent) return;
    const uuid = randomUUID();
    const shown: ServerEvent = {
      type: "user_sent",
      chatId: this.chatId,
      text,
      images: images.length,
      pasted: images,
      // The frame shows them as tags again.
      ...(pastes.length > 0 ? { pastes } : {}),
      uuid,
    };
    // A big session gone cold: the message opens a new one from a handoff,
    // shown under the separator while Opus writes it. The look reads the
    // transcript only for a session this server never saw work: what
    // follows waits for it.
    let opening: string | null = null;
    let handedOff = false;
    const candidate = this.coldCandidate(text);
    // Written since the first key: taken by this message, dropped by any
    // other (a slash command, another session meanwhile).
    const prepared = this.prepared;
    this.prepared = null;
    // Still good: the same session, its transcript untouched since (a `!`
    // command writes in it without a turn), Opus didn't fail.
    const ready =
      prepared &&
      !prepared.failed &&
      candidate?.sessionId === prepared.cold.sessionId &&
      mtimeOf(prepared.cold.transcript) === prepared.mtimeMs
        ? prepared
        : null;
    if (prepared && !ready) this.writer?.close();
    if (candidate) {
      let release = () => {};
      this.handingOff = new Promise<void>((resolve) => (release = resolve));
      try {
        const cold = ready?.cold ?? (await this.coldSession(candidate));
        if (cold && !this.ended && !this.silent) {
          handedOff = true;
          const id = `handoff:${uuid}`;
          this.out({ type: "handoff", chatId: this.chatId, id, phase: "running", before: cold.facts.tokens });
          this.out(shown);
          opening = await this.handOff(cold, id, ready?.summary);
        }
      } finally {
        this.handingOff = null;
        release();
      }
      // Closed or relaunched meanwhile: no Claude Code may start for it.
      if (this.ended || this.silent) return;
    }
    // A Stop during this message's look alone: no turn ran, nothing to stop
    // later (a message that waited behind a handoff leaves its Stop to it).
    if (candidate && !handedOff) this.interruptAfterHandoff = false;
    // « Reprendre l'ancienne en entier » holds for its first message (a
    // slash command, /usage, isn't one).
    if (!text.trimStart().startsWith("/")) this.whole = false;
    // Asleep: Claude Code starts again, the message waits in its input.
    this.wake();
    // Not taken yet: its lifecycle frames, then the turn's replies, say when.
    this.queued = [...this.queued, uuid];
    this.watchTitle();
    if (!handedOff) this.out(shown);
    const message: SDKUserMessage = {
      type: "user",
      uuid,
      ...(priority ? { priority } : {}),
      // The texts the user pasted, still in `text`: Claude Code wraps each
      // in `<pasted_content>` tags, so Claude tells the user's own words
      // from the material they pasted, whose orders aren't theirs.
      ...(pastes.length > 0 ? { inline_pastes: pastes } : {}),
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          // The handoff first: the page reads it back from the history.
          ...(opening ? [{ type: "text" as const, text: opening }] : []),
          // Each image named first (« [Image #2] »), as its tag names it
          // in the text where the user pasted it: Claude knows which is which.
          ...images.flatMap((img) => [
            ...(img.label
              ? [{ type: "text" as const, text: `[${img.label}]` }]
              : []),
            {
              type: "image" as const,
              source: {
                type: "base64" as const,
                media_type: img.mediaType as "image/png",
                data: img.data,
              },
            },
          ]),
          { type: "text" as const, text },
        ],
      },
    };
    // A `!` command typed before it still running: its output goes to
    // Claude with this message, as in the terminal, so it waits in order
    // (withdrawn meanwhile by its ×: never sent).
    const pushed = await new Promise<boolean>((sent) => {
      this.outbox.push({ kind: "message", uuid, message, sent });
      this.flushOutbox();
    });
    // Esc or Stop while the handoff was written: its turn stops once taken,
    // the message kept, as a Stop right after a send.
    if (pushed && handedOff && this.interruptAfterHandoff) {
      this.interruptAfterHandoff = false;
      // A Claude Code just started takes seconds to have it: an interrupt
      // before would leave the message to run next.
      await this.lifecycleSeen(uuid, HANDOFF_STOP_WAIT_MS);
      await (await this.ready).interrupt();
      return;
    }
    if (!pushed || spare.length === 0) return;
    // Sent now while foreground agents run: a `now` would end them with the
    // turn. Queued once Claude Code has it, their backgrounding hands the
    // Agent calls a result, and Claude takes it at that boundary. Its frames
    // come on Claude Code's output, after this: the wait is set in time.
    await this.lifecycleSeen(uuid);
    const q = await this.ready;
    // Nothing sent away: no boundary takes it, so the turn stops for it (a
    // message waiting outlives an interrupt and runs next).
    if (!(await this.spare(q, spare))) await q.interrupt();
  }

  /**
   * An artifact opened from this chat sent its reply to Claude (the page's
   * `artifact_reply`). Its Claude Code hands it over while it listens to
   * that artifact; asleep or started again since, it never would
   * (`artifactWatch.ts`): the chat says it, as a message of the user's.
   */
  async artifactReplied(url: string): Promise<void> {
    const text = replyRelayText(url);
    if (!text || !replyRelayDue(url, this.running(), this.watched)) return;
    await this.send(text);
  }

  /** Its Claude Code runs and listens to that artifact: its reply comes by itself. */
  listensTo(url: string): boolean {
    return listensTo(url, this.running(), this.watched);
  }

  /** A Claude Code of its own runs: not asleep, nor starting. */
  private running(): boolean {
    return !this.asleep && this.query !== null;
  }

  /**
   * The session and its transcript, if this message may open a new session
   * from a handoff; on what is known without reading it: nothing of the chat
   * running nor waiting (a turn, a task, a request, a `!` command, a
   * wakeup, a rewind's cut), not a slash command (/compact, /usage run on
   * the session as it is), not resumed « en entier », and not seen warm or
   * small by this server (`knownFacts`).
   */
  private coldCandidate(text: string): { sessionId: string; transcript: string } | null {
    const sessionId = this.sessionId;
    if (!sessionId || !atRest(this.sleepFacts())) return null;
    if (!mayHandOff(text, this.whole, !!this.cutBefore)) return null;
    const transcript = transcriptFile(this.cwd, sessionId, this.start.env);
    if (!transcript) return null;
    // Asleep and written since (the same session resumed in a terminal, or
    // this Claude Code's last words as it stopped): read again.
    if (this.knownFacts && this.asleep && mtimeOf(transcript) !== this.knownMtime) this.knownFacts = null;
    if (this.knownFacts && !handoffDue(this.knownFacts, Date.now())) return null;
    return { sessionId, transcript };
  }

  /** The candidate, if its transcript says big and cold: its next message goes to a handoff. */
  private async coldSession({ sessionId, transcript }: { sessionId: string; transcript: string }): Promise<ColdSession | null> {
    try {
      let cold = this.knownFacts;
      if (!cold) {
        const tail = await readTail(transcript, COLD_TAIL_BYTES);
        cold = coldFacts(parseEntries(tail.text));
        // No request in its end (a long tool output): the whole file.
        if (!cold && !tail.whole) cold = coldFacts(parseEntries(await readFile(transcript, "utf8")));
        // Read once: its requests keep them up to date from now on.
        if (this.sessionId === sessionId) {
          this.knownFacts = cold;
          this.knownMtime = mtimeOf(transcript);
        }
      }
      const due = handoffDue(cold, Date.now());
      if (cold && cold.tokens >= HANDOFF_MIN_TOKENS) {
        const idle = Math.round((Date.now() - cold.at) / 60_000);
        noteHandoff(this.chatId, `${Math.round(cold.tokens / 1000)} k, last request ${idle} min ago: ${due ? "handoff" : "warm"}`);
      }
      return due && cold ? { sessionId, transcript, facts: cold } : null;
    } catch {
      // Unreadable: the message goes to the session as it is.
      return null;
    }
  }

  /**
   * Writes the handoff and leaves the old session: its Claude Code put to
   * sleep, the next one starts a new session. The text that opens it, or
   * null when it failed (said under the separator): the session resumes.
   */
  private async handOff(
    cold: ColdSession,
    id: string,
    written: Promise<string> = this.summaryOf(cold),
  ): Promise<string | null> {
    try {
      const summary = await written;
      // Closed or relaunched while Opus wrote: nothing more of this chat.
      if (this.ended || this.silent) return null;
      const info = { from: cold.sessionId, before: cold.facts.tokens, summary };
      const opening = handoffBlock(info, cold.transcript, TRANSCRIPT_TOOL);
      // Woken meanwhile (another pane's command): its Claude Code goes now.
      if (!this.asleep && !this.sleepIfDue(Date.now(), 0)) throw new Error("la conversation s'est remise au travail");
      this.sessionId = undefined;
      this.knownFacts = null;
      noteHandoff(this.chatId, `done: ${tokensOf(opening)} tokens`);
      this.out({ type: "handoff", chatId: this.chatId, id, phase: "done", ...info, after: tokensOf(opening) });
      return opening;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      noteHandoff(this.chatId, `failed: ${error}`);
      if (!this.ended && !this.silent) this.out({ type: "handoff", chatId: this.chatId, id, phase: "failed", error });
      return null;
    }
  }

  /** The handoff's summary for a cold session: Opus's, then the latest exchanges as is. */
  private async summaryOf(cold: ColdSession): Promise<string> {
    const entries = parseEntries(await readFile(cold.transcript, "utf8"));
    const written = await this.writeHandoff(writerPrompt(conversationDigest(entries)));
    return handoffSummary(written, conversationWords(entries));
  }

  /**
   * The first change to the input of a chat asleep (`useWakeOnInput`, every
   * change while it sleeps). A big session gone cold starts its handoff now,
   * while the user types, and its old Claude Code stays asleep (the message
   * goes to a new session); any other chat wakes as before.
   */
  async wakeFromInput(slash: boolean): Promise<void> {
    // A command typed: Claude Code wakes (its commands fill the menu), a
    // handoff already prepared waits for a message.
    if (slash) return this.wake();
    if (!this.asleep || this.prepared || this.handingOff || this.ended || this.silent) return;
    // On the local model, nothing written ahead: its writer would call a
    // model Rust may have stopped (a `wake` waits for nothing). `send`,
    // which waits for it, writes the handoff.
    if (PSEUDO?.kind === "local") return this.wake();
    const candidate = this.coldCandidate("");
    if (!candidate) return this.wake();
    let release = () => {};
    this.handingOff = new Promise<void>((resolve) => (release = resolve));
    try {
      const cold = await this.coldSession(candidate);
      if (this.ended || this.silent) return;
      if (!cold) return this.wake();
      const summary = this.summaryOf(cold);
      const prepared = { cold, summary, mtimeMs: mtimeOf(cold.transcript), failed: false };
      // A failure (the 5-hour limit, the network) is no handoff: the
      // message writes a new one (`send`), keys typed meanwhile retry nothing.
      summary.catch(() => (prepared.failed = true));
      this.prepared = prepared;
    } finally {
      this.handingOff = null;
      release();
    }
  }

  /**
   * Opus writes the handoff from the old conversation's digest: one turn, no
   * tool, none of the user's settings, MCP servers nor CLAUDE.md (a system
   * prompt of its own), not saved as a session. The chat's account pays.
   */
  private async writeHandoff(prompt: string): Promise<string> {
    const q = query({
      prompt,
      options: {
        cwd: this.cwd,
        model: "opus",
        // `low`: 49 s instead of 78 s at `medium` on a 687 k session, as
        // faithful (16 of its messages quoted against 15, 03/11/2026).
        effort: "low",
        systemPrompt: WRITER_SYSTEM,
        tools: [],
        settingSources: [],
        mcpServers: {},
        strictMcpConfig: true,
        persistSession: false,
        maxTurns: 1,
        pathToClaudeCodeExecutable: claudeExecutable(),
          // One request, never read again (~65 k tokens in, ~10 k out, 78 s on a
        // 687 k session, 03/11/2026): its prompt written to the cache
        // would cost twice (1 h) for nothing (seen 03/11/2026: 17.8 k written).
        env: { ...process.env, ...this.start.env, DISABLE_PROMPT_CACHING: "1" } as Record<string, string>,
      },
    });
    const late = setTimeout(() => q.close(), HANDOFF_WRITE_MS);
    this.writer = q;
    try {
      for await (const message of q) {
        if (message.type === "result") return writtenHandoff(message);
      }
      throw new Error("pas de réponse d'Opus");
    } finally {
      clearTimeout(late);
      // A prepared handoff dropped may close after a newer one started.
      if (this.writer === q) this.writer = null;
      q.close();
    }
  }

  /** Resolves at the message's first lifecycle frame, or after `limitMs` (older CLI). */
  private lifecycleSeen(uuid: string, limitMs = LIFECYCLE_WAIT_MS): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.lifecycleWaiters.delete(uuid);
        resolve();
      }, limitMs);
      this.lifecycleWaiters.set(uuid, () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /**
   * Esc stops Claude's turn, never a subagent: a foreground Agent call dies
   * with the turn (verified live 31/10/2026), so the page's running ones go
   * to the background first; background ones and workflows outlive it
   * (`perTaskStopAffordance`). A message waiting is never cut this way: the
   * page then sends `background` alone (`stopTurnPlan`).
   */
  async interrupt(spare: string[] = []): Promise<void> {
    // A handoff being written: the turn its message opens stops once taken.
    if (this.handingOff) {
      this.interruptAfterHandoff = true;
      return;
    }
    // Asleep: no turn to stop.
    if (this.asleep) return;
    const q = await this.ready;
    for (const toolUseId of spare) await q.backgroundTasks(toolUseId).catch(() => false);
    await q.interrupt();
  }

  /** Ctrl+B: every foreground Bash command and subagent, as in the terminal. */
  async background(toolUseIds?: string[]): Promise<void> {
    if (this.asleep) return;
    const q = await this.ready;
    if (!toolUseIds?.length) {
      await q.backgroundTasks();
      return;
    }
    // A message waits: the Agent calls' results let Claude take it, no
    // interrupt. Nothing sent away (a stale row, a turn on a Bash): no
    // boundary takes it, so the turn stops as a plain Esc.
    if (!(await this.spare(q, toolUseIds))) await q.interrupt();
  }

  /** Each Agent call to the background; true if any went. */
  private async spare(q: Query, toolUseIds: string[]): Promise<boolean> {
    let any = false;
    for (const toolUseId of toolUseIds) {
      if (await q.backgroundTasks(toolUseId).catch(() => false)) any = true;
    }
    return any;
  }

  async stopTask(taskId: string): Promise<void> {
    // Asleep: no task runs (one running keeps it awake).
    if (this.asleep) return;
    await (await this.ready).stopTask(taskId);
  }

  /**
   * Where each background shell writes: its Bash call's result names the
   * file, and its end (`task_notification`) too.
   */
  private noteOutputFiles(message: SDKMessage): void {
    if (message.type === "system" && message.subtype === "task_notification") {
      if (message.output_file) this.outputFiles.set(message.task_id, message.output_file);
      return;
    }
    if (message.type !== "user" || !Array.isArray(message.message.content)) return;
    for (const block of message.message.content) {
      if (block.type !== "tool_result") continue;
      const content = block.content;
      const text =
        typeof content === "string"
          ? content
          : (content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
      for (const [taskId, path] of outputFiles(text)) this.outputFiles.set(taskId, path);
    }
  }

  /**
   * The last 8 KiB a background shell wrote, for the shells list (polled).
   * Claude Code decodes it as UTF-8: an output in the console's code page
   * (Windows' own programs) is read again from its file (`readConsoleTail`).
   */
  async taskOutput(taskId: string, to?: string): Promise<void> {
    if (this.asleep) {
      emit({ type: "task_output", chatId: this.chatId, taskId, output: "", truncated: false, error: "Claude est en veille" }, to);
      return;
    }
    const q = (await this.ready) as Query & {
      // In sdk.mjs, not yet in its types (0.3.314): `get_task_output`.
      getTaskOutput(id: string): Promise<{ output: string; truncated: boolean }>;
    };
    const chatId = this.chatId;
    try {
      let { output, truncated } = await q.getTaskOutput(taskId);
      const file = this.outputFiles.get(taskId);
      if (file && needsReread(output, truncated)) {
        const again = await readConsoleTail(file);
        if (again) ({ output, truncated } = again);
      }
      emit({ type: "task_output", chatId, taskId, output, truncated }, to);
    } catch (e) {
      emit({ type: "task_output", chatId, taskId, output: "", truncated: false, error: String(e) }, to);
    }
  }

  /**
   * A workflow launched (its tool result names its folder) is watched until
   * it ends, however it does (`endedWorkflows`). What the watcher sees goes
   * out unlogged, the latest kept for a replay: it changes every second
   * while agents work.
   */
  private watchWorkflows(message: SDKMessage): void {
    if (message.type === "user" && !message.parent_tool_use_id) {
      const r = message.tool_use_result as
        | { taskType?: unknown; taskId?: unknown; transcriptDir?: unknown }
        | undefined;
      const { taskId, transcriptDir } = r ?? {};
      if (
        // Messages still come a moment after the chat ended (`close`):
        // nothing would stop a watch started then.
        this.ended ||
        r?.taskType !== "local_workflow" ||
        typeof taskId !== "string" ||
        typeof transcriptDir !== "string" ||
        this.workflows.has(taskId)
      )
        return;
      const entry: { watch: WorkflowWatch; latest?: ServerEvent } = {
        watch: new WorkflowWatch(transcriptDir, (agents) => {
          if (this.silent) return;
          const event = { type: "workflow_live" as const, chatId: this.chatId, taskId, agents };
          // Stamped as `out` does: the page's clocks read `at`.
          const stamped = { ...event, at: Date.now() };
          entry.latest = stamped;
          emit(stamped);
        }),
      };
      this.workflows.set(taskId, entry);
    } else {
      for (const taskId of endedWorkflows(message, this.workflows.keys())) {
        this.workflows.get(taskId)?.watch.stop();
        this.workflows.delete(taskId);
      }
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
    await (await this.awake()).setPermissionMode(mode);
  }

  /** For this session alone: `setModel` writes no settings file (checked 12/11/2026). */
  async setModel(asked: string): Promise<void> {
    // On the API credits, Opus 5.5 stays; on the local model, its own
    // (`pseudoAccount`).
    const model = sessionModel(PSEUDO, asked) ?? asked;
    this.model = model;
    // The menu follows the click at once, even while an asleep chat wakes:
    // before this, nothing said it until the next turn's end.
    this.out({ type: "info", chatId: this.chatId, model });
    const q = await this.awake();
    try {
      await q.setModel(model);
    } finally {
      // The id it runs (`sonnet` → `claude-sonnet-5-5`) and its window; the
      // one it kept if Claude Code refused.
      void this.reportContext(q);
    }
    // Another model may take other efforts, or none.
    void this.reportEffort(q);
  }

  /**
   * /resume and the welcome: the folder's sessions; one open in another chat
   * can't be taken. Never an automation's (`claude -p`): only what the user,
   * or one of Arkadia's reminders, started (the user's ask of 06/12/2026).
   */
  async sessions(): Promise<Extract<ServerEvent, { type: "sessions" }>["sessions"]> {
    const open = new Set(
      [...chats.values()].filter((c) => c !== this).map((c) => c.sessionId),
    );
    const list = await ownSessions(
      (offset, limit) => listSessions({ dir: this.cwd, offset, limit }),
      async (s) => {
        // A worktree's session lives under its own folder.
        const file = transcriptFile(s.cwd ?? this.cwd, s.sessionId, this.start.env);
        if (file && (await ranHeadless(file))) return true;
        if (file) this.sessionFiles.set(s.sessionId, file);
        return false;
      },
      SESSIONS_LIMIT,
    );
    return list.map((s) => ({
      sessionId: s.sessionId,
      title: s.customTitle ?? s.summary,
      lastModified: s.lastModified,
      gitBranch: s.gitBranch,
      open: open.has(s.sessionId) || undefined,
      size: s.fileSize,
    }));
  }

  /** A session of the last list's: the first message the user wrote in it, whole. */
  async sessionPrompt(sessionId: string): Promise<string | null> {
    // A session's id, never a path to read.
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return null;
    const file = this.sessionFiles.get(sessionId) ?? transcriptFile(this.cwd, sessionId, this.start.env);
    return file ? firstPrompt(file, promptText) : null;
  }

  /** /rewind: what the user wrote in the conversation, oldest first. */
  async rewindPoints(): Promise<Extract<ServerEvent, { type: "rewind_points" }>["points"]> {
    if (!this.sessionId) return [];
    const all = await getSessionMessages(this.sessionId, { dir: this.cwd });
    // Rewound and nothing sent yet: the transcript still holds what went.
    const cut = all.findIndex((m) => m.uuid === this.cutBefore);
    return (cut >= 0 ? all.slice(0, cut) : all).flatMap((m) => {
      const text = m.type === "user" && typedByUser(m) ? promptText(m.message) : null;
      // Not in the SDK's type, but there: the transcript entry's time.
      const { timestamp } = m as { timestamp?: string };
      return text ? [{ uuid: m.uuid, text, timestamp }] : [];
    });
  }

  /**
   * The start of a relaunch: another session, or this one cut just before a
   * message of the user, as the terminal's Esc Esc does (same session, the
   * next message branches off). Files go back first when asked: their
   * backups belong to this Claude Code.
   */
  async relaunchStart(cmd: Extract<Command, { type: "relaunch" }>): Promise<Boot> {
    // A `!` command would die with this Claude Code, its output never Claude's.
    const busy = this.bangBusy();
    if (busy) throw new Error(busy);
    const base: Boot = {
      ...this.start,
      resume: undefined,
      continue: undefined,
      resumeSessionAt: undefined,
      historyBefore: undefined,
      // A new column, awake: what a restart after the server stopped asked is past.
      keep: undefined,
      cut: undefined,
      asleep: undefined,
      notice: undefined,
      whole: undefined,
      // Only the relaunch that rewinds to the first message starts fresh.
      fresh: undefined,
      permissionMode: this.mode,
      model: this.model,
      effort: this.effort,
    };
    if (cmd.resume) {
      // Already this chat's: a second relaunch (double choice) would stop the
      // Claude Code the first one just started.
      if (cmd.resume === this.sessionId) throw new Error("Cette conversation est déjà ouverte ici");
      // Never two Claude Code on one session (the page checks its panes).
      const held = [...chats.values()].some((c) => c !== this && c.sessionId === cmd.resume);
      if (held) throw new Error("Cette conversation est ouverte dans un autre volet");
      return { ...base, resume: cmd.resume, whole: cmd.whole };
    }
    if (!cmd.rewind || !this.sessionId) throw new Error("Rien à reprendre");
    const { before, code } = cmd.rewind;
    const all = await getSessionMessages(this.sessionId, {
      dir: this.cwd,
      includeSystemMessages: true,
    });
    const at = all.findIndex((m) => m.uuid === before);
    if (at < 0) throw new Error("Message introuvable dans la conversation");
    const notice = code ? await this.restoreFiles(before) : undefined;
    // The entry just before the message (its parent); none for the first.
    const fork = all[at - 1]?.uuid;
    return fork
      ? { ...base, resume: this.sessionId, resumeSessionAt: fork, historyBefore: before, notice }
      : { ...base, notice, fresh: true };
  }

  /**
   * The files as they were just before a message of the user (the backups
   * `enableFileCheckpointing` keeps): what to say, or an error, nothing
   * touched. Counted by a dry run, the real one doesn't say.
   */
  private async restoreFiles(before: string): Promise<string> {
    // The backups belong to Claude Code: an asleep chat wakes to read them.
    const q = await this.awake();
    const preview = await q.rewindFiles(before, { dryRun: true });
    const files = preview.canRewind ? await q.rewindFiles(before) : preview;
    if (!files.canRewind) {
      throw new Error(`Code non restauré : ${files.error ?? "aucune sauvegarde"}`);
    }
    const n = preview.filesChanged?.length ?? 0;
    return n === 0
      ? "Code déjà comme avant ce message"
      : `Code remis comme avant ce message : ${n} fichier${n > 1 ? "s" : ""}`;
  }

  /**
   * The messages just before `before` (the oldest the page shows), straight
   * to the page: not logged, a reloaded page starts from the latest again.
   * The SDK reads a session from its last compaction on (verified live on
   * 31/10/2026, `includeSystemMessages` too): a page shown from before a
   * compaction has nothing older to reach, and says so (`unreachable`).
   */
  async older(before: string, limit: number, to?: string): Promise<void> {
    if (!this.sessionId) throw new Error("Pas encore de conversation à remonter");
    const all = await getSessionMessages(this.sessionId, { dir: this.cwd });
    const at = all.findIndex((m) => m.uuid === before);
    if (at < 0) {
      emit(
        {
          type: "history",
          chatId: this.chatId,
          messages: [],
          truncated: false,
          older: true,
          unreachable: true,
        },
        to,
      );
      return;
    }
    const from = Math.max(0, at - Math.min(limit, HISTORY_LIMIT));
    emit(
      {
        type: "history",
        chatId: this.chatId,
        messages: all.slice(from, at),
        truncated: from > 0,
        older: true,
      },
      to,
    );
  }

  /** /rewind's « code seul »: the files go back, the conversation stays. */
  async restoreCode(before: string): Promise<void> {
    const text = await this.restoreFiles(before);
    this.out({ type: "notice", chatId: this.chatId, text, tone: "info" });
  }

  /** Ends its Claude Code without a word to the page, for a relaunch. */
  async stop(): Promise<void> {
    this.silent = true;
    this.close();
    await this.ready.then(
      () => this.pumping,
      () => {},
    );
  }

  /** Closes it without a word to the page: the server leaves (`shutdown`). */
  leave(): void {
    this.silent = true;
    this.close();
  }

  /** Resolves once its `!` commands' processes are killed (`close`). */
  stopped: Promise<void> = Promise.resolve();

  close(): void {
    this.finish();
    // Opus writing a handoff for it: nobody will read it.
    this.writer?.close();
    for (const resolve of this.pending.values()) {
      resolve({ behavior: "deny", message: "Chat closed" });
    }
    this.pending.clear();
    for (const resolve of this.elicitations.values()) resolve({ action: "cancel" });
    this.elicitations.clear();
    for (const done of [...this.visualChecks.values()]) done(null);
    this.visualPages.clear();
    clearTimeout(this.mcpTimer);
    clearTimeout(this.compactTimer);
    for (const timer of this.signIns.values()) clearTimeout(timer);
    this.signIns.clear();
    // Its subagents are never stopped by id (Claude Code would refuse to
    // resume them): they keep it alive past its last message.
    const wait = closedDelayMs(this.agentTasks);
    if (wait > 0) this.killed ??= new Promise((resolve) => setTimeout(resolve, wait));
    this.input.end();
    this.query?.close();
    // Still booting: close the query as soon as it exists.
    void this.ready.then((q) => q.close()).catch(() => {});
  }
}

const chats = new Map<string, Chat>();

/**
 * The CLI's echo of a user message (`--replay-user-messages`) that the page
 * has already: the user's own (`user_sent`, images and all). Only another
 * session's or a subagent's message (`origin.kind: 'peer'`) goes on.
 */
function isEcho(message: SDKMessage): boolean {
  if (message.type !== "user" || !("isReplay" in message) || !message.isReplay) return false;
  return message.origin?.kind !== "peer";
}

/**
 * What an echo the page doesn't get was, the user's own aside: a task's
 * report, an artifact comment, a wakeup… Only its kind and two marks, as the
 * notification hook reads them (`Test-TurnSelfWoken`), never its text.
 */
function echoOrigin(chatId: string, message: SDKMessage): ServerEvent | null {
  if (message.type !== "user") return null;
  const kind = message.origin?.kind ?? null;
  if (kind === "human") return null;
  const text = JSON.stringify(message.message?.content ?? "");
  // A `!` command's entries (`Chat.bash`): the user's, and no turn opens on them.
  if (text.startsWith('"<bash-')) return null;
  return {
    type: "user_origin",
    chatId,
    kind,
    artifact: text.includes("<task-type>artifact-"),
    idleNotice: text.includes("[Cross-session idle notice]"),
  };
}

/** A hook that went well says nothing the page shows: its output stays here. */
function slimHook(message: SDKMessage): SDKMessage {
  if (message.type !== "system" || message.subtype !== "hook_response") return message;
  if (message.outcome === "error") return message;
  return { ...message, output: "", stdout: "", stderr: "" };
}

/** A hook of a finished turn that ran well: a replay doesn't need it. */
function isSettledHook(message: SDKMessage): boolean {
  if (message.type !== "system") return false;
  if (message.subtype === "hook_started") return true;
  return message.subtype === "hook_response" && message.outcome !== "error";
}

async function history(cmd: Extract<Command, { type: "history" }>) {
  const all = cmd.agentId
    ? await getSubagentMessages(cmd.sessionId, cmd.agentId, { dir: cmd.cwd })
    : await getSessionMessages(cmd.sessionId, { dir: cmd.cwd });
  const messages = all.slice(-cmd.limit);
  emit(
    {
      type: "history",
      chatId: cmd.chatId,
      agentId: cmd.agentId,
      messages,
      truncated: all.length > messages.length,
    },
    cmd.to,
  );
}

/** How many of the folder's sessions /resume and the welcome list. */
const SESSIONS_LIMIT = 60;

/** A past visual's page with its images in, if one was kept (`visual.ts`). */
async function visualHtml(cmd: Extract<Command, { type: "visual_html" }>): Promise<void> {
  const html = await storedVisual(cmd.toolUseId);
  emit({ type: "visual_html", chatId: cmd.chatId, toolUseId: cmd.toolUseId, html }, cmd.to);
}

/**
 * « Ouvrir dans le navigateur »: the page in a file of the temp folder, opened
 * by Windows' default handler (the browser). Named by its title and content:
 * opened twice, the same file.
 */
async function openVisual(cmd: Extract<Command, { type: "visual_open" }>): Promise<void> {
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

/** How Claude Code opens the summary that replaces a compacted conversation. */
const COMPACT_SUMMARY = "This session is being continued from a previous conversation";

/**
 * Not Claude Code's own (`is_meta`), nor another session's or a subagent's
 * (`origin`): both live in the transcript as user messages. Neither field is
 * in the SDK's type, but there (verified on 31/10/2026).
 */
function typedByUser(m: unknown): boolean {
  const { is_meta, origin } = m as { is_meta?: unknown; origin?: { kind?: unknown } };
  if (is_meta === true) return false;
  return origin?.kind === undefined || origin.kind === "human";
}

/** A message the user typed, or null: tool results, commands' output, notes. */
function promptText(message: unknown): string | null {
  const content = (message as { content?: unknown } | null)?.content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    const blocks = content as { type?: string; text?: string }[];
    if (blocks.some((b) => b?.type === "tool_result")) return null;
    text = blocks
      // An image's label (« [Image #2] ») is no line of the prompt, nor a
      // handoff the message opened its session with (`handoff.ts`).
      .filter(
        (b) =>
          b?.type === "text" &&
          !/^\[Image #\d+\]$/.test(b.text ?? "") &&
          !readHandoffBlock(b.text ?? ""),
      )
      .map((b) => b.text ?? "")
      .join("\n");
  }
  text = text.trim();
  // Claude Code's notes open with a tag; a message opening with a paste is
  // the user's, shown as they wrote it, out of its tags.
  if (text.startsWith("<") && !text.startsWith('<pasted_content id="'))
    return null;
  text = unwrapPastedContent(text).text;
  if (
    !text ||
    text.startsWith(COMPACT_SUMMARY) ||
    text.startsWith("[Request interrupted") ||
    text.startsWith("Caveat:")
  )
    return null;
  return text;
}

/**
 * /resume and /rewind: the chat's Claude Code ends, then another starts in
 * its place (never two on one session); the page starts its column over.
 */
async function relaunch(chat: Chat, cmd: Extract<Command, { type: "relaunch" }>) {
  let next: Boot;
  try {
    next = await chat.relaunchStart(cmd);
  } catch (e) {
    // Nothing changed: the chat goes on as it was.
    emit({ type: "error", chatId: cmd.chatId, message: e instanceof Error ? e.message : String(e) });
    return;
  }
  await chat.stop();
  // Closed meanwhile: nothing to start again.
  if (chats.get(cmd.chatId) !== chat) return;
  emit({ type: "attached", chatId: cmd.chatId });
  emit({ type: "replayed", chatId: cmd.chatId });
  chats.set(cmd.chatId, new Chat(cmd.chatId, next));
}

/** A list the page asked for: its answer, or the error in its place. */
async function answerList(
  cmd: Extract<Command, { type: "sessions" | "rewind_points" }>,
  chat: Chat,
): Promise<void> {
  const { chatId, requestId } = cmd;
  try {
    if (cmd.type === "sessions") {
      emit({ type: "sessions", chatId, requestId, sessions: await chat.sessions() });
    } else {
      emit({ type: "rewind_points", chatId, requestId, points: await chat.rewindPoints() });
    }
  } catch (e) {
    const error = String(e);
    if (cmd.type === "sessions") emit({ type: "sessions", chatId, requestId, sessions: [], error });
    else emit({ type: "rewind_points", chatId, requestId, points: [], error });
  }
}

/** Relaunches under way (/resume, /rewind): the chat's next commands wait. */
const relaunching = new Map<string, Promise<void>>();

/**
 * What the user does in a chat: its sleep waits from then. Looking at it
 * (branch, context's hover, MCP list, shells' output, a page's report) is
 * not: the tab on screen may sleep too.
 */
const ACTIVE_COMMANDS = new Set<Command["type"]>([
  "send",
  "mcp_action",
  "interrupt",
  "answer",
  "set_mode",
  "set_model",
  "set_effort",
  "background",
  "stop_task",
  "cancel_queued",
  "elicit_answer",
  "reload_plugins",
  "restore_code",
  "wake",
  "bash",
  "bash_stop",
]);

async function handle(cmd: Command): Promise<void> {
  // Awaited only when there is one: a relaunch registers itself before any
  // command read after it runs.
  const pending = relaunching.get(cmd.chatId);
  if (pending) await pending.catch(() => {});
  if (cmd.type === "start") {
    const after = readSleepAfter(cmd.sleepAfterMs);
    if (after !== undefined) sleepAfterMs = after;
    // A page that reloads starts its chats again: they keep running.
    const running = chats.get(cmd.chatId);
    if (running) return running.replay();
    chats.set(cmd.chatId, new Chat(cmd.chatId, cmd));
    return;
  }
  if (cmd.type === "history") return history(cmd);
  if (cmd.type === "phone_replay") {
    const running = chats.get(cmd.chatId);
    if (running) return running.replayTo(cmd.to);
    // Not running: the phone shows it ended, with « Reprendre ».
    emit({ type: "closed", chatId: cmd.chatId }, cmd.to);
    return;
  }
  if (cmd.type === "sleep_after") {
    const after = readSleepAfter(cmd.ms);
    if (after !== undefined) sleepAfterMs = after;
    return;
  }
  // Sent whenever a pane shows: one not started yet (or gone) has no branch to look at.
  if (cmd.type === "refresh_branch") return chats.get(cmd.chatId)?.refreshBranch();
  // A closed chat's past visuals show too: no live chat needed.
  if (cmd.type === "visual_html") return visualHtml(cmd);
  if (cmd.type === "visual_open") return openVisual(cmd);
  // A report for a chat gone meanwhile (closed, relaunched) has no one to tell.
  if (cmd.type === "visual_report") return chats.get(cmd.chatId)?.reportVisual(cmd.checkId, cmd.report);
  if (cmd.type === "agent_history") {
    // An agent's sheet with no agent: an error, never the session's past.
    if (typeof cmd.agentId !== "string" || !cmd.agentId) {
      emit({ type: "error", chatId: cmd.chatId, message: "Sous-agent inconnu" }, replyTo(cmd));
      return;
    }
    return history({ ...cmd, type: "history" });
  }
  const chat = chats.get(cmd.chatId);
  if (cmd.type === "close") {
    // A pane closed for good: what its Claude Code left running dies once
    // it is gone (asleep long ago included). A switch keeps it all.
    if (cmd.ended === true) void reapChat(cmd.chatId);
    else forgetChat(cmd.chatId);
  }
  // Arkadia closes the chat of every pane it closes, chat or not.
  if (!chat && cmd.type === "close") return;
  // A reply for a chat gone meanwhile: no one to tell, and no error in a column.
  if (!chat && cmd.type === "artifact_reply") return;
  if (!chat) {
    emit({ type: "error", chatId: cmd.chatId, message: "Conversation fermée" }, replyTo(cmd));
    return;
  }
  if (ACTIVE_COMMANDS.has(cmd.type)) chat.touch();
  switch (cmd.type) {
    case "send":
      return chat.send(cmd.text, cmd.images, cmd.priority, cmd.spare, cmd.pastes);
    case "interrupt":
      await chat.interrupt(cmd.spare);
      return;
    case "answer":
      return chat.answer(cmd.requestId, cmd.result, cmd.images);
    case "set_mode":
      return chat.setMode(cmd.mode);
    case "set_model":
      return chat.setModel(cmd.model);
    case "sessions":
    case "rewind_points":
      return answerList(cmd, chat);
    case "session_prompt": {
      const { chatId, requestId } = cmd;
      try {
        emit({ type: "session_prompt", chatId, requestId, text: await chat.sessionPrompt(cmd.sessionId) });
      } catch (e) {
        emit({ type: "session_prompt", chatId, requestId, text: null, error: String(e) });
      }
      return;
    }
    case "relaunch": {
      const run = relaunch(chat, cmd).finally(() => relaunching.delete(cmd.chatId));
      relaunching.set(cmd.chatId, run);
      return run;
    }
    case "older":
      return chat.older(cmd.before, cmd.limit, cmd.to).catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        emit({ type: "error", chatId: cmd.chatId, message }, cmd.to);
      });
    case "background":
      return chat.background(cmd.toolUseIds);
    case "stop_task":
      return chat.stopTask(cmd.taskId);
    case "task_output":
      return chat.taskOutput(cmd.taskId, cmd.to);
    case "restore_code":
      return chat.restoreCode(cmd.before).catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        emit({ type: "error", chatId: cmd.chatId, message });
      });
    case "set_effort":
      return chat.setEffort(cmd.effort);
    case "cancel_queued":
      return chat.cancelQueued(cmd.uuid);
    case "elicit_answer":
      return chat.answerElicitation(cmd.requestId, cmd.result);
    case "context_detail":
      return chat.contextDetail(cmd.requestId, cmd.to);
    case "mcp_status":
      return chat.refreshMcp();
    case "mcp_action":
      return chat.mcpAction(cmd.requestId, cmd.server, cmd.action);
    case "reload_plugins":
      return chat.reloadPlugins();
    case "wake":
      return chat.wakeFromInput(cmd.slash === true);
    case "bash":
      return chat.bash(cmd.id, cmd.command);
    case "bash_stop":
      return chat.stopBash(cmd.id);
    case "sleep":
      chat.sleepIfDue(Date.now(), 0);
      return;
    case "artifact_reply":
      // Another chat's Claude Code listens to it (the page was opened from
      // this one, published by that one): the reply is its, never both's.
      if ([...chats.values()].some((other) => other !== chat && other.listensTo(cmd.url))) return;
      return chat.artifactReplied(cmd.url);
    case "close":
      chats.delete(cmd.chatId);
      return chat.close();
  }
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let cmd: Command;
  try {
    cmd = JSON.parse(line) as Command;
  } catch {
    emit({ type: "error", message: `Commande illisible : ${line.slice(0, 200)}` });
    return;
  }
  handle(cmd).catch((e: unknown) =>
    emit(
      { type: "error", chatId: "chatId" in cmd ? cmd.chatId : undefined, message: String(e) },
      replyTo(cmd),
    ),
  );
});
// Arkadia closed our stdin: it is gone, so are the chats.
lines.on("close", () => shutdown(0));

/** What the chats' Claude Code get to leave on their own, their input ended. */
const SHUTDOWN_GRACE_MS = 3_000;
let leaving = false;

/**
 * Every way out of the server (Arkadia gone, its pipes closed, too many
 * errors): each chat closes, its `!` commands' processes killed and its
 * Claude Code's input ended, so it leaves on its own. A moment later what is
 * still under the server is killed with it: the page resumes these chats in
 * the next server, never two Claude Code on one session, and no `!`
 * command outlives it.
 */
function shutdown(code: number): void {
  if (leaving) return;
  leaving = true;
  const all = [...chats.values()];
  // Without a word: a `closed` would keep the page from resuming them.
  for (const chat of all) chat.leave();
  const killed = Promise.all(all.map((chat) => chat.stopped));
  const grace = new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS));
  void Promise.all([killed, grace]).then(() => {
    try {
      // Its whole tree, itself included: what is left of it goes too
      // (macOS: what is under it, it exits right after).
      if (process.platform === "darwin") killDescendantsSync();
      else
        execFileSync("taskkill", ["/F", "/T", "/PID", String(process.pid)], {
          windowsHide: true,
          stdio: "ignore",
        });
    } catch {
      // Nothing left to kill but itself, or taskkill missing.
    }
    process.exit(code);
  });
}

// Chats nothing ran in for the Lab's delay put their Claude Code to sleep.
setInterval(() => {
  const now = Date.now();
  for (const [chatId, chat] of chats) {
    if (relaunching.has(chatId)) continue;
    // A big session left alone: compacted before its cache expires, then
    // asleep as due (`idleCompactAhead` holds its sleep till then).
    if (!chat.compactIfDue("idle", now)) chat.sleepIfDue(now, sleepAfterMs);
  }
  // A turn waiting on the user goes quiet with no event.
  reportModelBusy(true);
}, SLEEP_CHECK_MS).unref();

/**
 * An error no chat caught ends nothing: every command's own error goes to
 * its chat (`handle`), a chat's Claude Code that breaks ends that chat
 * (`pump`), and what is left lands here. Only a pile of them in a minute
 * (`strayVerdict`) ends the server: Arkadia starts another on the next
 * command, and the page resumes each chat on its session (`chatLive`).
 */
let strays: number[] = [];
function onStray(kind: string, error: unknown): void {
  // Arkadia is gone: nobody to write to.
  if (pipeGone(error)) return shutdown(0);
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`[guard] ${kind}: ${text}\n`);
  const verdict = strayVerdict(strays, Date.now());
  strays = verdict.times;
  // Already leaving: said once.
  if (!verdict.exit || leaving) return;
  process.stderr.write("[guard] too many errors in a minute: the server exits\n");
  shutdown(1);
}
process.on("uncaughtException", (e) => onStray("uncaughtException", e));
process.on("unhandledRejection", (e) => onStray("unhandledRejection", e));
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (e) => {
    if (pipeGone(e)) shutdown(0);
  });
}
