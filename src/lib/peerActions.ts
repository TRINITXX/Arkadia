/**
 * Actions on the other machine's window over the peer link (`peer_act`),
 * besides `peerCloseTab` (`paneTransport.ts`). Same shape as the phone's
 * (`remoteActions.ts`): the other machine runs them with its own functions
 * (`handleRemoteAction`), as if done on one of its own tabs.
 */

import { invoke } from "@tauri-apps/api/core";
import type { McpAction } from "@/lib/chat/chatSlash";
import type { RewindMode } from "@/lib/chat/useSlashActions";
import { peerFailureText } from "@/lib/hostTabs";
import { hostName } from "@/lib/hostUi";
import { peerCloseTab } from "@/lib/paneTransport";
import type {
  RemoteAction,
  RemoteActionResult,
  SplitPath,
} from "@/lib/remoteActions";
import { localHost, otherHost } from "@/lib/remoteTabs";
import type { Host, PaneTree, SplitDirection } from "@/types";

/** A split's bounds, the drag's own (`PaneTreeView`). */
const MIN_RATIO = 0.05;
const MAX_RATIO = 0.95;

/** Deepest split a ratio action may reach, the link's own limit. */
export const MAX_SPLIT_DEPTH = 8;

/**
 * How long the owner may work on an action before answering anyway: under
 * the link's wait for an answer (`CALL_TIMEOUT`, 10 s, `peer_link.rs`), so
 * a long one (a tab's account, pane after pane) is not read as a failure.
 */
export const PEER_ANSWER_MS = 8_000;

/**
 * The same for chat ⇄ terminal (`chatToggle`): its refusal « Claude n'a pas
 * quitté le terminal » comes about 8.6 s in (the prompt cleared, `/exit`,
 * then `EXIT_TIMEOUT_MS` in `usePaneChats.ts`), past `PEER_ANSWER_MS`, and
 * must still reach the machine or the phone that asked.
 */
export const TOGGLE_ANSWER_MS = 9_000;

/**
 * `work` as the owner answers the other machine: its value when it ends
 * within `ms` (`{ value }`; a failure in time rejects), else null at `ms`,
 * the outcome then given to `late` once it comes (its toast here: the other
 * machine already has its answer).
 */
export function answerInTime<T>(
  work: Promise<T>,
  late: (outcome: PromiseSettledResult<T>) => void,
  ms: number = PEER_ANSWER_MS,
): Promise<{ value: T } | null> {
  return new Promise((resolve, reject) => {
    let answered = false;
    const timer = setTimeout(() => {
      answered = true;
      resolve(null);
    }, ms);
    work.then(
      (value) => {
        if (answered) return late({ status: "fulfilled", value });
        answered = true;
        clearTimeout(timer);
        resolve({ value });
      },
      (reason: unknown) => {
        if (answered) return late({ status: "rejected", reason });
        answered = true;
        clearTimeout(timer);
        reject(reason);
      },
    );
  });
}

/**
 * Sends `action` to the other machine's window. Resolves with what it
 * answered (`RemoteActionResult`), rejects with the link's error (« the Mac
 * is not connected », « the Mac did not answer in time »).
 */
export async function peerAct(action: RemoteAction): Promise<unknown> {
  const id = await invoke<number>("peer_act", { action });
  return invoke("peer_result", { id });
}

/**
 * `peerAct` for this page's own buttons on a tab of the other machine:
 * resolves with its answer (a refusal in `error`, `answeredError`), rejects
 * with the toast's sentence when the link failed (« Bascule impossible : le
 * Mac n'est pas joignable. »). `failure`: what could not be done.
 */
export async function peerRequest(
  action: RemoteAction,
  failure: string,
): Promise<RemoteActionResult> {
  let answer: unknown;
  try {
    answer = await peerAct(action);
  } catch (err) {
    throw new Error(peerFailureText(err, failure, otherHost(localHost())));
  }
  return answer !== null && typeof answer === "object"
    ? (answer as RemoteActionResult)
    : {};
}

/**
 * Asks the other machine to open a tab in `projectId` (a project both have, or
 * its own). `chat`: a chat asleep, as a project opened on the desktop; else a
 * shell. Resolves with what its window answered (`{ tabId }` when it names the
 * tab), rejects with the link's error.
 */
export function peerNewTab(projectId: string, chat: boolean): Promise<unknown> {
  return peerAct({ kind: "newTab", projectId, chat });
}

/**
 * A toolbar button in a new tab of `projectId` on the other machine, by the
 * button's id: it runs its own button of that id (the buttons are common to
 * both machines), never a command sent over the link. The tab opens its
 * Claude as a chat, as this machine's toolbar does.
 */
export function runButtonAction(
  projectId: string,
  buttonId: string,
): RemoteAction {
  return { kind: "runButton", projectId, paneId: null, buttonId, chat: true };
}

/**
 * « Lancer » of reminders on the other machine, by their ids: it claims each
 * one and opens its chat with the prompt of its own reminders folder (common
 * to both machines, by Syncthing).
 */
export function reminderLaunchAction(ids: readonly string[]): RemoteAction {
  return { kind: "reminderLaunch", ids: [...ids] };
}

/**
 * Closes tabs of the other machine, each through the link. Resolves with how
 * many it did not take (the link down, no answer): a closed one leaves the
 * page by the other machine's next snapshot, not by this call.
 */
export async function closeRemoteTabs(
  tabIds: readonly string[],
): Promise<number> {
  const results = await Promise.allSettled(
    tabIds.map((id) => peerCloseTab(id)),
  );
  return results.filter((r) => r.status === "rejected").length;
}

/** A split's ratio kept within the drag's bounds; null when not a number. */
export function clampRatio(ratio: number): number | null {
  if (!Number.isFinite(ratio)) return null;
  return Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio));
}

/** Whether `path` names a split: 0s and 1s, at most `MAX_SPLIT_DEPTH`. */
export function isSplitPath(path: unknown): path is SplitPath {
  return (
    Array.isArray(path) &&
    path.length <= MAX_SPLIT_DEPTH &&
    path.every((step) => step === 0 || step === 1)
  );
}

/** Whether `path` from the root of `tree` ends on a split, not a leaf. */
export function leadsToSplit(tree: PaneTree, path: SplitPath): boolean {
  let node = tree;
  for (const step of path) {
    if (node.kind !== "split") return false;
    node = step === 0 ? node.first : node.second;
  }
  return node.kind === "split";
}

// ─── Builders: each action as the other machine reads it ─────────

/** Chat ⇄ terminal on one of its panes. */
export function chatToggleAction(paneId: string): RemoteAction {
  return { kind: "chatToggle", paneId };
}

/** A chat's input lock (`PaneChat.keepAccount`). */
export function chatKeepAccountAction(
  paneId: string,
  on: boolean,
): RemoteAction {
  return { kind: "chatKeepAccount", paneId, on };
}

/** Its tab's Claude panes onto `accountId`, null for the main account. */
export function tabAccountAction(
  tabId: string,
  accountId: string | null,
): RemoteAction {
  return { kind: "tabAccount", tabId, accountId };
}

export function splitPaneAction(
  tabId: string,
  paneId: string,
  direction: SplitDirection,
): RemoteAction {
  return { kind: "splitPane", tabId, paneId, direction };
}

export function closePaneAction(tabId: string, paneId: string): RemoteAction {
  return { kind: "closePane", tabId, paneId };
}

/**
 * A split's ratio, clamped to the drag's bounds. Null when `path` names no
 * split or `ratio` is no number: nothing to send.
 */
export function setRatioAction(
  tabId: string,
  path: readonly number[],
  ratio: number,
): RemoteAction | null {
  const clamped = clampRatio(ratio);
  if (clamped === null || !isSplitPath(path)) return null;
  return { kind: "setRatio", tabId, path: [...path], ratio: clamped };
}

/** /resume's list, from the other machine's own sessions. */
export function chatSessionsAction(chatId: string): RemoteAction {
  return { kind: "chatSessions", chatId, origin: "peer" };
}

/** `whole`: a handoff's « Reprendre l'ancienne en entier ». */
export function chatResumeAction(
  chatId: string,
  sessionId: string,
  whole = false,
): RemoteAction {
  return {
    kind: "chatResume",
    chatId,
    paneId: chatId,
    sessionId,
    ...(whole ? { whole: true } : {}),
    origin: "peer",
  };
}

/** /rewind's list: the user's messages to go back before. */
export function chatRewindPointsAction(chatId: string): RemoteAction {
  return { kind: "chatRewindPoints", chatId, origin: "peer" };
}

export function chatRewindAction(
  chatId: string,
  before: string,
  mode: RewindMode,
): RemoteAction {
  return {
    kind: "chatRewind",
    chatId,
    paneId: chatId,
    before,
    mode,
    origin: "peer",
  };
}

export function chatMcpAction(
  chatId: string,
  server: string,
  action: McpAction,
): RemoteAction {
  return {
    kind: "chatMcp",
    chatId,
    paneId: chatId,
    server,
    action,
    origin: "peer",
  };
}

/**
 * Whether a sign-in page (`chatMcp`'s `authUrl`) opens on the machine that
 * runs the chat: its `redirect_uri` comes back to a local server there
 * (`localhost`, `127.0.0.1`, `[::1]`), which only that machine's browser
 * reaches. Any other page (no redirect, a hosted one) opens where Alexis
 * clicked.
 */
export function authOpensOnOwner(authUrl: string): boolean {
  let redirect: string | null;
  try {
    redirect = new URL(authUrl).searchParams.get("redirect_uri");
  } catch {
    return false;
  }
  if (!redirect) return false;
  try {
    const host = new URL(redirect).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

/** The toast once a sign-in page opened on `host`, the chat's machine. */
export function signInOpenedOn(host: Host): string {
  return `La page de connexion s'est ouverte sur ${hostName(host)}`;
}
