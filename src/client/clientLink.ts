/**
 * The client page's connection to pc1: commands as `invoke`, desktop events
 * as `listen` (src-tauri `remote::client`), and the brain's snapshot. The
 * shim (`tauriShim.ts`) and the bridge sit on it; a view reads `useClientView`.
 */

import { useSyncExternalStore } from "react";
import { TransientError } from "@/lib/bridge";
import type { RemoteAction, RemoteActionResult } from "@/lib/remoteActions";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import {
  createRemoteSocket,
  socketUrl,
  type RemoteSocket,
} from "@/lib/remoteSocket";
import { newlyShown, shownPaneIds } from "@/client/clientTerminals";
import { isSlowCommand, type ShimLink } from "@/client/tauriShim";

/**
 * `connecting` until the first open, `lost` while retrying after a drop,
 * `replaced` once another client page took the session: no retry until this
 * one is used again (brought to the front, clicked).
 */
export type ClientStatus = "connecting" | "open" | "lost" | "replaced";

export interface ClientView {
  status: ClientStatus;
  /** The brain's picture of pc1, once the first one arrived. */
  snapshot: RemoteSnapshot | null;
}

/** A content search reads the whole history: half a minute is common. */
const SLOW_TIMEOUT_MS = 90_000;
/**
 * Any other command: Tauri waits for its answer without limit, and on a slow
 * link a conversation or a terminal search takes well over 20 s.
 */
const RELAY_TIMEOUT_MS = 60_000;

/**
 * Events the server already sends to every socket (`RemoteHub::broadcast_event`):
 * never `listen`ed through the relay, or each handler would fire twice.
 */
const BROADCAST_EVENTS: ReadonlySet<string> = new Set(["agent-state-changed"]);

export interface ClientLink extends ShimLink {
  /** Opens the connection and keeps it up. */
  start(): void;
  getView(): ClientView;
  subscribe(callback: () => void): () => void;
  /** The chat's pane unmounted: its `start` is no longer sent again. */
  releaseChat(chatId: string): void;
  /**
   * An action of the brain (open or close a tab, run a button), on the
   * phone's `action` path: pc1's window runs it and answers. Rejects with
   * the desktop's own message, or a `TransientError` when the link is down.
   */
  act(action: RemoteAction): Promise<RemoteActionResult>;
  /**
   * Whether Alexis is in front of the Mac (`macShell.ts`): sent now, and
   * again with every new socket, which pc1 starts as « Mac away ».
   */
  setPresence(present: boolean): void;
}

/**
 * This page load's id, sent with every socket (`/ws?page=`): pc1 tells this
 * page's own abandoned socket (a handshake that outlived its timeout) from
 * another page, and only tells another page it was replaced.
 */
function pageId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function createClientLink(url?: () => string): ClientLink {
  const page = pageId();
  let view: ClientView = { status: "connecting", snapshot: null };
  const viewSubs = new Set<() => void>();
  // The handlers of each event; `listen` is sent for the first, `unlisten`
  // after the last.
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  // What the server forgets with a socket and the page would not ask again:
  // the panes shown (`Relay::new` clears them, terminal frames stop) and the
  // chats followed (a mounted pane lives on `chat-event`: what came during a
  // drop is lost). Sent again at every open; a chat's `start` becomes a
  // replay to this page, which rebuilds its column (`chatLive`, `attached`).
  let shownPanes: Record<string, unknown> | null = null;
  const chatStarts = new Map<string, Record<string, unknown>>();
  // The Mac's last word on Alexis, null outside the Mac shell.
  let presence: boolean | null = null;

  function setView(next: Partial<ClientView>) {
    view = { ...view, ...next };
    for (const cb of viewSubs) cb();
  }

  function dispatch(name: string, payload: unknown) {
    for (const handler of handlers.get(name) ?? []) handler(payload);
  }

  /** Keeps what `resync` sends again, from the page's own calls. */
  function remember(cmd: string, args: Record<string, unknown>) {
    if (cmd === "set_shown_panes") shownPanes = args;
    if (cmd !== "chat_command") return;
    const command = args.command;
    if (typeof command !== "object" || command === null) return;
    const { type, chatId } = command as Record<string, unknown>;
    if (typeof chatId !== "string") return;
    if (type === "start") chatStarts.set(chatId, args);
    else if (type === "close") chatStarts.delete(chatId);
  }

  function relay(cmd: string, args: Record<string, unknown>) {
    return socket.request(
      (id) => ({ t: "invoke", id, cmd, args }),
      isSlowCommand(cmd) ? SLOW_TIMEOUT_MS : RELAY_TIMEOUT_MS,
    );
  }

  /**
   * Asks pc1 for the screen of panes just shown. The terminal asks at mount,
   * before `set_shown_panes` has reached the server, which drops that frame;
   * and pc1 marks a pane dirty only when none of its windows showed it. The
   * server runs a socket's invokes in order, so this follows the declaration.
   */
  function wakePanes(panes: string[]) {
    for (const sessionId of panes)
      relay("request_render", { sessionId }).catch(() => {});
  }

  function resync() {
    const again: [string, Record<string, unknown>][] = [];
    if (shownPanes) {
      again.push(["set_shown_panes", shownPanes]);
      // The new socket shows nothing yet: every pane needs its screen again.
      for (const sessionId of shownPaneIds(shownPanes))
        again.push(["request_render", { sessionId }]);
    }
    for (const args of chatStarts.values()) again.push(["chat_command", args]);
    for (const [cmd, args] of again)
      relay(cmd, args).catch((e: unknown) =>
        console.warn("[arkadia] resync", cmd, e),
      );
  }

  const socket: RemoteSocket = createRemoteSocket({
    url: url ?? (() => socketUrl(`page=${page}`)),
    onConnecting() {
      // A resume after "replaced": say it is trying, not "opened elsewhere".
      if (view.status === "replaced") setView({ status: "connecting" });
    },
    onOpen(again) {
      setView({ status: "open" });
      // The server forgot this socket's listens with the old one.
      for (const event of handlers.keys())
        if (!BROADCAST_EVENTS.has(event)) socket.send({ t: "listen", event });
      // After the listens: a chat's replay comes as `chat-event`s.
      resync();
      if (presence !== null) socket.send({ t: "presence", present: presence });
      // Back after a drop: what changed meanwhile announced itself while we
      // were away. A bare event makes every open modern view read again.
      if (again) dispatch("agent-state-changed", {});
    },
    onClose() {
      if (view.status === "open") setView({ status: "lost" });
    },
    onMessage(msg) {
      if (msg.t === "state") setView({ snapshot: msg.state });
      else if (msg.t === "event") dispatch(msg.name, msg.payload);
      else if (msg.t === "error") console.warn("[arkadia]", msg.message);
      else if (msg.t === "replaced") {
        // Another client page opened: reconnecting on our own would cut it,
        // and it would cut us back, forever.
        socket.hold();
        setView({ status: "replaced" });
      }
    },
  });

  return {
    start() {
      socket.connect();
      // Back on screen with the socket down: retry now, not at the next
      // backoff. Replaced, the page takes the session back only so, or on a
      // click.
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") socket.resume();
      });
      window.addEventListener("focus", () => socket.resume());
      document.addEventListener("click", () => {
        if (view.status === "replaced") socket.resume();
      });
    },
    getView: () => view,
    subscribe(callback) {
      viewSubs.add(callback);
      return () => viewSubs.delete(callback);
    },
    releaseChat(chatId) {
      chatStarts.delete(chatId);
    },
    async act(action) {
      const result = await socket.request<RemoteActionResult>((id) => ({
        t: "action",
        id,
        action,
      }));
      if (result.error) throw new Error(result.error);
      return result;
    },
    setPresence(present) {
      presence = present;
      socket.send({ t: "presence", present });
    },
    async invoke(cmd, args) {
      // Before `remember`, which replaces what the last call showed.
      const wake =
        cmd === "set_shown_panes" ? newlyShown(shownPanes, args) : [];
      // Before sending: a call the drop failed is still what the page wants.
      remember(cmd, args);
      try {
        const sent = relay(cmd, args);
        wakePanes(wake);
        return await sent;
      } catch (e) {
        // Tauri rejects with the command's own error, a string; a lost
        // connection stays the error views know (`TransientError`).
        if (e instanceof TransientError || !(e instanceof Error)) throw e;
        throw e.message;
      }
    },
    listen(event, handler) {
      // One entry per call: the same function may listen twice.
      const entry = (payload: unknown) => handler(payload);
      let set = handlers.get(event);
      if (!set) {
        handlers.set(event, (set = new Set()));
        if (!BROADCAST_EVENTS.has(event)) socket.send({ t: "listen", event });
      }
      set.add(entry);
      return () => {
        const current = handlers.get(event);
        if (!current?.delete(entry) || current.size > 0) return;
        handlers.delete(event);
        if (!BROADCAST_EVENTS.has(event)) socket.send({ t: "unlisten", event });
      };
    },
  };
}

export function useClientView(link: ClientLink): ClientView {
  return useSyncExternalStore(link.subscribe, link.getView);
}
