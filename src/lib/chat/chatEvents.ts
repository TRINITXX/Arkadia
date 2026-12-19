import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  endedActivity,
  IDLE_CHAT,
  nextActivity,
  type ChatActivity,
} from "@/lib/chat/chatActivity";
import type { ChatCommand, ChatEvent } from "@/lib/chat/chatProtocol";
import { desktopTakesBack, SERVER_GONE } from "@/lib/chat/phoneChat";
import {
  getPeerState,
  isRemote,
  paneInvoke,
  peerLinkReady,
  subscribePeerEvent,
  subscribePeerState,
} from "@/lib/paneTransport";

/**
 * The page's link to the chat servers (`chat.rs`): one `chat-event` listener
 * for the page's whole life, dispatching each line to its chat. Chats come
 * and go, the listener stays, so it never leaks one per chat, and a chat
 * waits for it before starting: none of its first events can be missed.
 *
 * The chats of the other machine (`paneTransport`, a remote pane) are built
 * from the same events, which come through the peer link (`peer-event`) into
 * the same `dispatch`, and their commands go the same way. The two machines'
 * servers never mix: a remote chat never counts in `liveServers`, a remote
 * `server_exit` only ends remote chats.
 */

type Listener = (event: ChatEvent) => void;

export { SERVER_GONE } from "@/lib/chat/phoneChat";

const byChat = new Map<string, Set<Listener>>();
const onExit = new Set<(account: string) => void>();
const onRemoteExit = new Set<(account: string) => void>();
let ready: Promise<void> | null = null;

// Pure, in its own module: the iPhone app folds them too (`phoneChatFeel`).
export {
  IDLE_CHAT,
  nextActivity,
  type ChatActivity,
} from "@/lib/chat/chatActivity";

const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && a.every((t, i) => t === b[i]);
const sameActivity = (a: ChatActivity, b: ChatActivity) =>
  a.busy === b.busy &&
  a.pending === b.pending &&
  !!a.rewound === !!b.rewound &&
  sameIds(a.tasks, b.tasks) &&
  sameIds(a.shells, b.shells) &&
  sameIds(a.bangs, b.bangs) &&
  sameIds(a.held, b.held);

const activity = new Map<string, ChatActivity>();
const onActivity = new Set<(chatId: string) => void>();
/** Each chat's account key (`chat.rs`), to clear its chats when its server stops. */
const accountOf = new Map<string, string>();
/**
 * Accounts whose server runs now, as far as this page knows: a start went
 * there, no exit since. Rust starts a server for any command: a command for
 * the whole server (the sleep delay) goes to these only.
 */
const liveServers = new Set<string>();
/** The same for the other machine's servers (`liveServers` stays this one's). */
const remoteServers = new Set<string>();
/** Chats replaying their life after a reattach: their activity isn't current yet. */
const replaying = new Set<string>();
/**
 * Chats whose message or answer waits for the local model (`chatHolds`),
 * as the page holds it (`chatLive`): no event says it, and an `attached` or
 * a `closed` resetting the activity leaves it alone.
 */
const waitingForModel = new Set<string>();

/** The activity as the chat's events made it. */
const heardActivity = (chatId: string): ChatActivity =>
  activity.get(chatId) ?? IDLE_CHAT;

/**
 * The chat's activity, a message held for the local model included
 * (`waitsForModel`): every guard that reads it (`chatBusyReason`,
 * `chatTurnHolds`) waits for it as for a turn.
 */
export function chatActivity(chatId: string): ChatActivity {
  const a = heardActivity(chatId);
  return waitingForModel.has(chatId) ? { ...a, waitsForModel: true } : a;
}

/** `chatLive` says whether something of the chat waits for the local model. */
export function setWaitsForModel(chatId: string, waits: boolean): void {
  if (waitingForModel.has(chatId) === waits) return;
  if (waits) waitingForModel.add(chatId);
  else waitingForModel.delete(chatId);
  notifySoon(chatId);
}

/** Between `attached` and `replayed`: the switch waits, the badge too. */
export function chatReplaying(chatId: string): boolean {
  return replaying.has(chatId);
}

export function subscribeChatActivity(
  cb: (chatId: string) => void,
): () => void {
  onActivity.add(cb);
  return () => onActivity.delete(cb);
}

/**
 * Subscribers hear at most every 16 ms per burst, and nothing while a chat
 * replays (each change would render the whole app): they read the current
 * activity when told, so a change and its undo inside a burst cost nothing.
 */
const NOTIFY_MS = 16;
const dirty = new Set<string>();
let notifyTimer: ReturnType<typeof setTimeout> | undefined;

function notifySoon(chatId: string): void {
  dirty.add(chatId);
  notifyTimer ??= setTimeout(() => {
    notifyTimer = undefined;
    const ids = [...dirty].filter((id) => !replaying.has(id));
    for (const id of ids) dirty.delete(id);
    for (const id of ids) for (const cb of onActivity) cb(id);
  }, NOTIFY_MS);
}

/** A chat's server key on the other machine, from its last snapshot. */
function peerChatAccount(chatId: string): string | undefined {
  const snapshot = getPeerState().state;
  if (!snapshot) return undefined;
  const projects = [
    ...snapshot.active,
    ...snapshot.groups.flatMap((g) => g.projects),
  ];
  for (const project of projects)
    for (const tab of project.tabs)
      for (const pane of tab.panes)
        if (pane.id === chatId && pane.chatAccount !== undefined)
          return pane.chatAccount ?? "main";
  return undefined;
}

function setActivity(chatId: string, next: ChatActivity): void {
  if (sameActivity(next, heardActivity(chatId))) return;
  activity.set(chatId, next);
  notifySoon(chatId);
}

function dispatch(line: string, remote = false): void {
  let event: ChatEvent;
  try {
    event = JSON.parse(line) as ChatEvent;
  } catch {
    return;
  }
  if (event.type === "server_exit") {
    (remote ? remoteServers : liveServers).delete(event.account);
    // Its chats are gone: nothing works nor waits in them any more. Those of
    // the machine it ran on, never the other's on an account of the same key.
    const gone: string[] = [];
    for (const [chatId, account] of accountOf) {
      if (account !== event.account || isRemote(chatId) !== remote) continue;
      replaying.delete(chatId);
      setActivity(chatId, endedActivity(heardActivity(chatId)));
      gone.push(chatId);
    }
    for (const cb of remote ? onRemoteExit : onExit) cb(event.account);
    // Each of them ended: the watch of every chat hears it as its `closed`
    // (a turn cut there is an end to notify, `chatNotify`).
    for (const chatId of gone) {
      const closed: ChatEvent = { type: "closed", chatId, error: SERVER_GONE };
      for (const cb of everyChat) cb(closed);
    }
    return;
  }
  if (!("chatId" in event) || !event.chatId) return;
  const chatId = event.chatId;
  // A line of the other machine only counts for a chat that is its own.
  if (remote && !isRemote(chatId)) return;
  if (event.type === "attached") replaying.add(chatId);
  // A visual's check names its server: a reloaded page reports there, even
  // for a chat it hasn't started again (`chatCommandFor`).
  if (event.type === "visual_check" && event.account)
    accountOf.set(chatId, event.account);
  setActivity(chatId, nextActivity(heardActivity(chatId), event));
  if (event.type === "replayed" || event.type === "closed") {
    replaying.delete(chatId);
    notifySoon(chatId);
  }
  for (const cb of byChat.get(chatId) ?? []) cb(event);
  for (const cb of everyChat) cb(event);
}

// The other machine's chat lines: the payload is the line, as a local one.
subscribePeerEvent("chat-event", (payload) => {
  if (typeof payload === "string") dispatch(payload, true);
});

// The link dropped: what the other machine's chats were doing can no longer be
// heard, nothing will end it. They rest (and no longer replay) until its next
// snapshot (`attached` …) tells otherwise.
let linked = getPeerState().connected;
subscribePeerState(() => {
  const now = getPeerState().connected;
  const dropped = linked && !now;
  linked = now;
  if (!dropped) return;
  for (const chatId of accountOf.keys()) {
    if (!isRemote(chatId)) continue;
    replaying.delete(chatId);
    setActivity(chatId, endedActivity(heardActivity(chatId)));
    notifySoon(chatId);
  }
});

/** Resolves once the page listens to the chat servers (and the peer link). */
export function chatEventsReady(): Promise<void> {
  ready ??= listen<string>("chat-event", (e) => dispatch(e.payload)).then(
    () => undefined,
  );
  return ready.then(peerLinkReady);
}

/** Every chat's events, shown or not (the usage limit's watch). */
const everyChat = new Set<Listener>();

export function subscribeEveryChat(cb: Listener): () => void {
  everyChat.add(cb);
  return () => everyChat.delete(cb);
}

export function subscribeChat(chatId: string, cb: Listener): () => void {
  let set = byChat.get(chatId);
  if (!set) {
    set = new Set();
    byChat.set(chatId, set);
  }
  set.add(cb);
  return () => {
    const s = byChat.get(chatId);
    s?.delete(cb);
    if (s?.size === 0) byChat.delete(chatId);
  };
}

/**
 * `account` is the server's key: an account id, or `main`. Only this
 * machine's servers: the other machine's keys may equal them.
 */
export function subscribeServerExit(cb: (account: string) => void): () => void {
  onExit.add(cb);
  return () => onExit.delete(cb);
}

/** The same for the other machine's servers (a remote pane's chats). */
export function subscribeRemoteServerExit(
  cb: (account: string) => void,
): () => void {
  onRemoteExit.add(cb);
  return () => onRemoteExit.delete(cb);
}

/** A closed chat's Claude Code is gone by then: another may take its session. */
const CLOSE_GRACE_MS = 500;

/** Closes a chat and waits for its Claude Code to go. */
export async function closeChat(
  accountId: string | undefined,
  chatId: string,
): Promise<void> {
  await chatCommand(accountId, { type: "close", chatId });
  await new Promise((r) => setTimeout(r, CLOSE_GRACE_MS));
}

/** A forced close waits this long at most for its Claude Code to be gone. */
const FORCED_CLOSE_WAIT_MS = 10_000;

/**
 * Closes a chat at work (a forced account switch): its queued messages are
 * withdrawn first (their text comes back to the input, `queued_removed`),
 * its turn, shells and `!` commands stopped, then it waits for its
 * Claude Code to be gone (`closed`). Closing its input alone lets a turn
 * run on for seconds, the SDK kills it only 7 s later: the new pane would
 * resume the session under a Claude still at work on it.
 *
 * Never a `stop_task` for a subagent or a workflow (`tasks`): they die with
 * their Claude Code, and Claude takes a subagent up again in the resumed
 * session (SendMessage), as after a terminal's switch. Stopped by id, Claude
 * Code records an agent as stopped by the user (`stoppedByUser` in its
 * sidecar) and refuses every later message to it (measured on a subagent,
 * 12/11/2026). Left running, they keep their Claude Code alive for seconds:
 * the server says `closed` once the kit killed it (`closedDelayMs`).
 *
 * `held`: a local chat's message or answer waits for its model
 * (`chatHolds`). Rust queues every other command of the chat behind it, for
 * minutes; `interrupt` alone goes at once and drops it, so it goes first.
 */
export async function stopAndCloseChat(
  accountId: string | undefined,
  chatId: string,
  queued: readonly string[],
  held = false,
): Promise<void> {
  const a = chatActivity(chatId);
  const send = (command: ChatCommand) =>
    chatCommand(accountId, command).catch(() => {});
  if (held) await send({ type: "interrupt", chatId });
  for (const uuid of queued)
    await send({ type: "cancel_queued", chatId, uuid });
  await Promise.all([
    send({ type: "interrupt", chatId }),
    ...a.shells.map((taskId) => send({ type: "stop_task", chatId, taskId })),
    ...a.bangs.map((id) => send({ type: "bash_stop", chatId, id })),
  ]);
  const gone = new Promise<void>((resolve) => {
    const done = () => {
      off();
      window.clearTimeout(timer);
      resolve();
    };
    const off = subscribeChat(chatId, (e) => {
      if (e.type === "closed") done();
    });
    const timer = window.setTimeout(done, FORCED_CLOSE_WAIT_MS);
  });
  await send({ type: "close", chatId });
  await gone;
  await new Promise((r) => setTimeout(r, CLOSE_GRACE_MS));
}

/**
 * The accounts whose server runs (`liveServers`), as `chatCommand` takes
 * them: never one that stopped, a command would start it again for nothing.
 */
export function liveServerAccounts(): (string | undefined)[] {
  return [...liveServers].map((key) => (key === "main" ? undefined : key));
}

/**
 * Whether the server that runs `chatId` runs now, as far as this page
 * knows: Rust starts a server for any command, so one for a chat never
 * started here, or whose server stopped, would start a server with no chat.
 */
export function chatServerLive(chatId: string): boolean {
  const account = accountOf.get(chatId);
  const servers = isRemote(chatId) ? remoteServers : liveServers;
  return account !== undefined && servers.has(account);
}

/**
 * The key of the server `chatId` runs on, as its start recorded it: for a
 * remote chat, the account the other machine's snapshot gives it.
 */
export function chatServerAccount(chatId: string): string | undefined {
  return accountOf.get(chatId);
}

/** A command to the server that runs `chatId` (its start named the account). */
export function chatCommandFor(
  chatId: string,
  command: ChatCommand,
): Promise<void> {
  const account = accountOf.get(chatId);
  return chatCommand(account === "main" ? undefined : account, command);
}

export function chatCommand(
  accountId: string | undefined,
  command: ChatCommand,
  /**
   * Who sends it: the user at the PC by default, the phone (`chatCommand`
   * action), or Arkadia on its own (a « continue » after a usage limit).
   */
  from: "desktop" | "phone" | "auto" = "desktop",
): Promise<void> {
  const remote = !!command.chatId && isRemote(command.chatId);
  // The user at the PC: a chat the phone drove goes back to the PC (no more
  // rings on the phone), as a terminal does on a key (`send_input`).
  // (A chat of the other machine isn't on pc1's phone relay: nothing to take back.)
  if (
    !remote &&
    from === "desktop" &&
    command.chatId &&
    desktopTakesBack(command.type)
  )
    void invoke("remote_desktop_chat_input", { pane: command.chatId }).catch(
      () => {},
    );
  if (command.type === "start") {
    // A remote chat runs on the account the other machine's snapshot gives
    // it, the key of its `server_exit`: never the caller's.
    const key = remote
      ? (peerChatAccount(command.chatId) ?? accountId ?? "main")
      : (accountId ?? "main");
    accountOf.set(command.chatId, key);
    (remote ? remoteServers : liveServers).add(key);
    // A new Claude Code (« Reprendre ») starts at rest: nothing of the
    // last one's still counts. A reattach replays from `attached` anyway.
    setActivity(command.chatId, IDLE_CHAT);
  }
  // The other machine runs it on the account its own snapshot gives the
  // chat: the caller's `accountId` is for this machine's servers.
  if (remote)
    return paneInvoke<void>(command.chatId as string, "chat_command", {
      command,
    }).then(() => undefined);
  return invoke("chat_command", { accountId: accountId ?? null, command });
}
