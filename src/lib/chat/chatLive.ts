import {
  chatCommand,
  chatEventsReady,
  chatServerAccount,
  SERVER_GONE,
  setWaitsForModel,
  subscribeChat,
  subscribeRemoteServerExit,
  subscribeServerExit,
} from "@/lib/chat/chatEvents";
import {
  getPeerState,
  isRemote,
  subscribePeerState,
} from "@/lib/paneTransport";
import { mergeDrafts, messageDraft } from "@/lib/chat/chatAttachments";
import {
  getDraft,
  putBackInDraft,
  setDraft,
  type ChatDraft,
} from "@/lib/chat/chatDrafts";
import {
  chatHolds,
  heldForModel,
  holdAnswer,
  holdMessage,
  releaseHeld,
  stillHeld,
} from "@/lib/chat/chatHeld";
import type { ChatCommand, ChatEvent } from "@/lib/chat/chatProtocol";
import { mayAutoResume, restartStart } from "@/lib/chat/chatRestart";
import { withdrawnItem } from "@/lib/chat/chatSdkSettings";
import { sleepAfter } from "@/lib/chat/chatSleep";
import {
  cutTurn,
  EMPTY_CHAT,
  reduceChat,
  type ChatItem,
  type ChatState,
} from "@/lib/chat/chatState";
import type { ChatStart } from "@/lib/chat/useChatSession";
import { reportChatUsage } from "@/lib/chat/chatUsageReport";

/**
 * Each chat's conversation, kept page-side across its pane's unmounts (a pane
 * unmounts whenever its project leaves the screen): it goes on hearing its
 * events, so a pane coming back shows it at once and starts nothing. Before
 * this, every return replayed the server's whole log through the reducer.
 * A page reload starts over: the server replays, and the replay builds
 * apart, the shown state swapped once it ends (`attached` … `replayed`).
 */

/**
 * Events come in bursts while Claude streams: they are folded in at most
 * every 16 ms. A timer rather than an animation frame: frames stop while the
 * window is minimized, and a long stream would pile up meanwhile.
 */
const FLUSH_MS = 16;

/** Where the column was: a row of it, how far its top sat above the view. */
export interface ColumnPlace {
  index: number;
  offset: number;
  stuck: boolean;
}

interface LiveChat {
  /** The pane's id too: its draft's key (`chatDrafts`). */
  chatId: string;
  accountId: string | undefined;
  state: ChatState;
  /** Subagent conversations opened from the drawer, by agent id. */
  agents: Record<string, ChatState>;
  /** A reattach's replay, built apart until `replayed`. */
  replay: ChatState | null;
  /** The replay holds a /clear: told once it shows (`subscribeLiveSessions`). */
  replayReset: boolean;
  queue: ChatEvent[];
  timer: ReturnType<typeof setTimeout> | undefined;
  listeners: Set<() => void>;
  off: () => void;
  column: ColumnPlace | null;
  /** How this page started it: a resume after its server stopped starts from it. */
  start: ChatStart | null;
  /** Its automatic resumes lately (`mayAutoResume`). */
  resumes: number[];
  /** Its held messages refused last, as they went back (`putBackRefused`). */
  refused: RefusedRun | null;
  /**
   * Its held messages Rust delivered, their `user_sent` not come yet, in
   * the order sent (key → the draft they give back, null: kept « non
   * envoyé »). An `error` of the chat answers the oldest, its end all
   * (`releaseDelivered`).
   */
  delivered: Map<string, ChatDraft | null>;
}

/**
 * Held messages refused one after the other, back in the input: theirs
 * (`back`, in the order they were sent), what the input held before
 * (`rest`), and the draft they made (`put`).
 */
interface RefusedRun {
  back: ChatDraft;
  rest: ChatDraft;
  put: ChatDraft;
}

const NO_AGENTS: Record<string, ChatState> = {};
const chats = new Map<string, LiveChat>();

/** Told each chat's session as soon as it is known, its pane shown or not. */
const sessionListeners = new Set<
  (chatId: string, sessionId: string | null) => void
>();

/**
 * The pane keeps its chat's session (`PaneChat.resume`) from here, not from
 * its mounted view: a session known while the pane is unmounted must still
 * keep « Reprendre » from starting it a second time (`paneHolding`). Null
 * after /clear: none until the next message, a relaunch starts fresh. Only
 * a /clear says null: a relaunch empties the column for a moment too.
 */
export function subscribeLiveSessions(
  cb: (chatId: string, sessionId: string | null) => void,
): () => void {
  sessionListeners.add(cb);
  return () => sessionListeners.delete(cb);
}

function notify(chat: LiveChat, before?: ChatState, reset = false): void {
  for (const cb of chat.listeners) cb();
  // A message held for the local model counts as a turn for every guard
  // (`chatBusyReason`, `chatTurnHolds`), its pane shown or not; a chat
  // dropped meanwhile says nothing more.
  if (chats.get(chat.chatId) === chat)
    setWaitsForModel(chat.chatId, chatHolds(chat.state));
  const sessionId = chat.state.sessionId;
  const changed = before && sessionId && sessionId !== before.sessionId;
  const cleared = reset && sessionId === null;
  if (!changed && !cleared) return;
  const chatId = [...chats].find(([, c]) => c === chat)?.[0];
  if (chatId) for (const cb of sessionListeners) cb(chatId, sessionId);
}

const isReset = (event: ChatEvent) =>
  event.type === "sdk" && event.message.type === "conversation_reset";

/**
 * Queued messages the phone withdrew (`chatOpen`'s phone, its ×): their
 * text goes back to the phone's input, never to this page's (`chat:uuid`).
 */
const phoneWithdrawals = new Set<string>();

/** The phone withdraws this queued message: this page leaves its text alone. */
export function markPhoneWithdrawal(chatId: string, uuid: string): void {
  phoneWithdrawals.add(`${chatId}:${uuid}`);
}

/** A message withdrawn as the input had it: a command as typed. */
function draftOf(item: Extract<ChatItem, { kind: "user" | "command" }>) {
  if (item.kind === "user")
    return messageDraft(item.text, item.pasted, item.pastes);
  const text = `/${item.name}${item.args ? ` ${item.args}` : ""}`;
  return { text, images: [] };
}

function flush(chat: LiveChat): void {
  chat.timer = undefined;
  const batch = chat.queue;
  chat.queue = [];
  const now = Date.now();
  let state = chat.state;
  let replay = chat.replay;
  let reset = false;
  for (const event of batch) {
    if (event.type === "attached") {
      replay = reduceChat(EMPTY_CHAT, event, now);
      chat.replayReset = false;
      continue;
    }
    if (replay) {
      replay = reduceChat(replay, event, now);
      if (isReset(event)) chat.replayReset = true;
      // The end of the replay, or a server gone meanwhile: shown at once.
      if (event.type === "replayed" || event.type === "closed") {
        state = replay;
        replay = null;
        reset ||= chat.replayReset;
        chat.replayReset = false;
      }
      continue;
    }
    // Withdrawn by its × (never in a replay): back in the input, this
    // page's unless the phone withdrew it.
    const back =
      event.type === "queued_removed" &&
      !phoneWithdrawals.delete(`${chat.chatId}:${event.uuid}`)
        ? withdrawnItem(state.items, event.uuid)
        : null;
    // A held message Rust delivered that its server refused (« Conversation
    // fermée »), or that the chat's end left untaken: given back first.
    if (event.type === "error" || event.type === "closed")
      state = releaseDelivered(chat, state, event.type === "closed");
    state = reduceChat(state, event, now);
    if (isReset(event)) reset = true;
    if (back && !state.items.includes(back))
      putBackInDraft(chat.chatId, draftOf(back));
  }
  chat.replay = replay;
  // Those their `user_sent` took (or a replay replaced) wait for nothing.
  for (const key of chat.delivered.keys())
    if (!stillHeld(state, key)) chat.delivered.delete(key);
  if (state === chat.state) return;
  const before = chat.state;
  chat.state = state;
  if (state.limits !== before.limits)
    reportChatUsage(chat.accountId, before.limits, state.limits);
  notify(chat, before, reset);
}

function push(chat: LiveChat, event: ChatEvent): void {
  if (event.type === "history" && event.agentId) {
    chat.agents = {
      ...chat.agents,
      [event.agentId]: reduceChat(
        EMPTY_CHAT,
        { ...event, agentId: undefined },
        0,
      ),
    };
    notify(chat);
    return;
  }
  chat.queue.push(event);
  chat.timer ??= setTimeout(() => flush(chat), FLUSH_MS);
}

function open(chatId: string, accountId: string | undefined): LiveChat {
  const known = chats.get(chatId);
  if (known) return known;
  const chat: LiveChat = {
    chatId,
    accountId,
    state: EMPTY_CHAT,
    agents: NO_AGENTS,
    replay: null,
    replayReset: false,
    queue: [],
    timer: undefined,
    listeners: new Set(),
    off: () => {},
    column: null,
    start: null,
    resumes: [],
    refused: null,
    delivered: new Map(),
  };
  const offEvents = subscribeChat(chatId, (event) => push(chat, event));
  // This machine's servers only restart this machine's chats: a remote chat
  // on an account of the same key is not theirs (`isRemote`, read at the
  // exit: a pane is marked before it shows, never twice).
  const offExit = subscribeServerExit((account) => {
    if (!isRemote(chatId) && account === (chat.accountId ?? "main"))
      resumeAfterExit(chat);
  });
  // The other machine's: its chats end, none starts again from here (it is
  // that machine's own to restart, and its Claude Code is not ours to start).
  const offRemoteExit = subscribeRemoteServerExit((account) => {
    // Its server's key is the one its start recorded (the other machine's
    // snapshot names it), not necessarily the account the caller passed.
    const key = chatServerAccount(chatId) ?? chat.accountId ?? "main";
    if (isRemote(chatId) && account === key) endAfterRemoteExit(chat);
  });
  chat.off = () => {
    offEvents();
    offExit();
    offRemoteExit();
    clearTimeout(chat.timer);
  };
  chats.set(chatId, chat);
  return chat;
}

/**
 * Its server stopped (crash, error): the chat starts again on its session
 * at once, no click, its column kept (`restartStart`). What ran is cut and
 * not run again, and the column says a turn was cut. A chat that had ended,
 * one this page never started, or a server that keeps dying
 * (`mayAutoResume`) waits for « Reprendre » as before.
 */
function resumeAfterExit(chat: LiveChat): void {
  foldPending(chat);
  const now = Date.now();
  const verdict = mayAutoResume(chat.resumes, now);
  chat.resumes = verdict.times;
  const start = chat.start;
  if (chat.state.closed || chat.replay || !start || !verdict.ok) {
    push(chat, { type: "closed", chatId: chat.chatId, error: SERVER_GONE });
    return;
  }
  const before = chat.state;
  chat.state = cutTurn(before, now);
  notify(chat, before);
  const chatId = chat.chatId;
  void chatEventsReady()
    .then(() =>
      chatCommand(chat.accountId, {
        type: "start",
        chatId,
        ...restartStart(before, start),
        sleepAfterMs: sleepAfter(),
      }),
    )
    .catch((e: unknown) =>
      push(chat, { type: "closed", chatId, error: String(e) }),
    );
}

/** What came before the server or the link went, folded first: the state as it was. */
function foldPending(chat: LiveChat): void {
  if (chat.timer === undefined) return;
  clearTimeout(chat.timer);
  flush(chat);
}

/** A remote chat's server stopped: its column says so, nothing restarts it. */
function endAfterRemoteExit(chat: LiveChat): void {
  foldPending(chat);
  if (chat.state.closed) return;
  push(chat, {
    type: "closed",
    chatId: chat.chatId,
    error: SERVER_GONE,
  });
}

// The link to the other machine dropped: what its chats were doing can no
// longer be heard, and nothing will end it. Their turns end where they were
// (they come back with the next snapshot, `attached`), the chats stay open.
let linked = getPeerState().connected;
subscribePeerState(() => {
  const now = getPeerState().connected;
  const dropped = linked && !now;
  linked = now;
  if (!dropped) return;
  for (const chat of [...chats.values()]) {
    if (!isRemote(chat.chatId)) continue;
    foldPending(chat);
    // A replay cut short is abandoned: the next `attached` starts another.
    chat.replay = null;
    chat.replayReset = false;
    if (chat.state.closed) continue;
    const before = chat.state;
    chat.state = cutTurn(before, Date.now());
    notify(chat, before);
  }
});

/** The session a chat runs now, as far as this page heard. */
export function liveSessionId(chatId: string): string | null {
  return chats.get(chatId)?.state.sessionId ?? null;
}

export function liveChatState(chatId: string): ChatState {
  return chats.get(chatId)?.state ?? EMPTY_CHAT;
}

export function liveChatAgents(chatId: string): Record<string, ChatState> {
  return chats.get(chatId)?.agents ?? NO_AGENTS;
}

export function subscribeLiveChat(chatId: string, cb: () => void): () => void {
  const chat = chats.get(chatId);
  if (!chat) return () => {};
  chat.listeners.add(cb);
  return () => chat.listeners.delete(cb);
}

/**
 * The pane shows its chat: kept and listening from now on. True when it must
 * be started: never started on this page, or ended (a pane coming back to an
 * ended chat starts it again on its session, as it always did).
 */
export function attachLiveChat(
  chatId: string,
  accountId: string | undefined,
): boolean {
  const fresh = !chats.has(chatId);
  const chat = open(chatId, accountId);
  return fresh || chat.state.closed !== null;
}

/**
 * Starts (or starts again) the chat from an empty column. False when the
 * start failed: the column says so (`closed`, folded in a moment later).
 */
export function startLiveChat(
  chatId: string,
  accountId: string | undefined,
  start: ChatStart,
): Promise<boolean> {
  const chat = open(chatId, accountId);
  clearTimeout(chat.timer);
  chat.timer = undefined;
  chat.queue = [];
  chat.replay = null;
  chat.state = EMPTY_CHAT;
  chat.agents = NO_AGENTS;
  chat.column = null;
  chat.start = start;
  notify(chat);
  return chatEventsReady()
    .then(() =>
      chatCommand(accountId, {
        type: "start",
        chatId,
        ...start,
        sleepAfterMs: sleepAfter(),
      }),
    )
    .then(
      () => true,
      (e: unknown) => {
        push(chat, { type: "closed", chatId, error: String(e) });
        return false;
      },
    );
}

/**
 * A chat another device asked for (a phone, the other machine), its pane
 * opened out of sight: started now, as its pane would on mount, since a
 * project not on screen never mounts its panes. Started with the pane
 * patched into a chat, before the snapshot shows it so: the asker's replay
 * (`phone_replay`, never a start) then finds it running instead of ending
 * its column « Conversation arrêtée ». Its pane mounting later, or a phone's
 * `chatOpen`, finds it running (`attachLiveChat` false) and starts nothing.
 * `accountId`: the pane's own, the main account undefined. False when the
 * start failed.
 */
export function startChatOutOfSight(
  chatId: string,
  accountId: string | undefined,
  start: ChatStart,
): Promise<boolean> {
  if (!attachLiveChat(chatId, accountId)) return Promise.resolve(true);
  return startLiveChat(chatId, accountId, start);
}

/** A change of the page's own (an error of a command) on the chat's state. */
export function updateLiveChat(
  chatId: string,
  update: (state: ChatState) => ChatState,
): void {
  const chat = chats.get(chatId);
  if (!chat) return;
  const next = update(chat.state);
  if (next === chat.state) return;
  chat.state = next;
  notify(chat);
}

/** Each held command's own entry (`held:<n>`). */
let heldCount = 0;

/**
 * A held message refused, back in its chat's input. Rust refuses a chat's
 * held messages in the order they were sent (its queue): each goes after
 * those refused just before it, while the input still holds the draft they
 * made, so it reads them in that order; else before what it holds
 * (`putBackInDraft`).
 */
function putBackRefused(chat: LiveChat, back: ChatDraft): void {
  const now = getDraft(chat.chatId);
  const run = chat.refused?.put === now ? chat.refused : null;
  const all = run ? mergeDrafts(run.back, back) : back;
  const rest = run ? run.rest : now;
  const put = mergeDrafts(all, rest);
  setDraft(chat.chatId, put);
  chat.refused = { back: all, rest, put };
}

/**
 * Held messages Rust delivered whose `user_sent` never came: their chat
 * server answered with an error (« Conversation fermée », a chat it no
 * longer has; it answers in order, so the oldest still shown), or the chat
 * ended (`all`). Each is given back as Rust's own refusal (`runHeld`).
 */
function releaseDelivered(
  chat: LiveChat,
  state: ChatState,
  all: boolean,
): ChatState {
  for (const [key, back] of chat.delivered) {
    chat.delivered.delete(key);
    // Its `user_sent` took it already.
    if (!stillHeld(state, key)) continue;
    state = releaseHeld(state, key, back === null);
    if (back) putBackRefused(chat, back);
    if (!all) break;
  }
  return state;
}

/** As a chat server answers a command for a chat it no longer has. */
const CHAT_ENDED = "Conversation fermée";

/**
 * A command Rust holds while the local model starts (`heldForModel`):
 * `chat_command` answers once the model is up, minutes later, or refuses
 * (Esc, the chat closed, a failed start). Meanwhile a message shows pending
 * in the column, its `user_sent` taking its place, and an answer counts as
 * held (`chatHolds`). Refused, the column says why and the message goes
 * back to this page's input (`putBackRefused`), unless the phone sent it,
 * or Arkadia on its own (`from`, a « continue » after a usage limit): out
 * of reach of the input, or never typed there, it stays « non envoyé » in
 * the column. Delivered, its server may still refuse it, or the chat end
 * before taking it: given back the same way (`releaseDelivered`). Never
 * held for a chat the page knows ended: the model would start for nothing,
 * and the refusal come minutes later. Resolves either way.
 */
export function runHeld(
  chatId: string,
  accountId: string | undefined,
  command: ChatCommand,
  from: "desktop" | "phone" | "auto" = "desktop",
): Promise<void> {
  const key = String(++heldCount);
  const message = command.type === "send" ? command : null;
  // What goes back to the input on a refusal; null: kept in the column.
  const back =
    message && from === "desktop"
      ? messageDraft(
          message.text,
          (message.images ?? []).map(
            (img) => `data:${img.mediaType};base64,${img.data}`,
          ),
          message.pastes,
        )
      : null;
  const ended = chats.get(chatId)?.state.closed != null;
  updateLiveChat(chatId, (s) =>
    message ? holdMessage(s, key, message, Date.now()) : holdAnswer(s, 1),
  );
  const refuse = (why: string) => {
    // Gone meanwhile (its pane closed): its draft went with it (`dropDraft`).
    const chat = chats.get(chatId);
    updateLiveChat(chatId, (s) =>
      reduceChat(
        message ? releaseHeld(s, key, back === null) : holdAnswer(s, -1),
        { type: "error", chatId, message: why },
        Date.now(),
      ),
    );
    if (back && chat) putBackRefused(chat, back);
  };
  if (ended) {
    refuse(CHAT_ENDED);
    return Promise.resolve();
  }
  return chatCommand(accountId, command, from).then(
    () => {
      const chat = chats.get(chatId);
      if (!message || !chat) {
        if (!message) updateLiveChat(chatId, (s) => holdAnswer(s, -1));
        return;
      }
      // Its `user_sent` takes its entry's place, or the server refuses it.
      chat.delivered.set(key, back);
      // Ended while it waited: nothing will take it (its server's word on
      // it may have come first).
      if (chat.state.closed)
        updateLiveChat(chatId, (s) => releaseDelivered(chat, s, true));
    },
    (e: unknown) => refuse(String(e)),
  );
}

/**
 * A command sent from outside the pane's input (a reminder, the phone,
 * Arkadia's own « continue »): a local chat's message or answer goes
 * through `runHeld`, not awaited (its model may take minutes, the phone
 * gives up after 20 s); any other goes to its server at once.
 */
export function runOrHold(
  chatId: string,
  accountId: string | undefined,
  command: ChatCommand,
  from: "desktop" | "phone" | "auto",
): Promise<void> {
  if (!heldForModel(accountId, command))
    return chatCommand(accountId, command, from);
  void runHeld(chatId, accountId, command, from);
  return Promise.resolve();
}

/** The pane closed, or left for the terminal: its chat is forgotten. */
export function dropLiveChat(chatId: string): void {
  const chat = chats.get(chatId);
  if (!chat) return;
  chat.off();
  chats.delete(chatId);
  setWaitsForModel(chatId, false);
}

export function rememberColumn(chatId: string, place: ColumnPlace): void {
  const chat = chats.get(chatId);
  if (chat) chat.column = place;
}

export function recallColumn(chatId: string): ColumnPlace | null {
  return chats.get(chatId)?.column ?? null;
}
