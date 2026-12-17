/**
 * Where a pane's commands and events go: to this machine's Rust, or, for a
 * "remote pane" (a pane running on the other machine, merged into this
 * sidebar), through the peer link (`peer_invoke` + `peer_result`, events
 * `peer-event` and `peer-state`; see `docs/protocole-pc1-mac.md`).
 *
 * The page never assumes which machine it runs on: pc1's Rust and the Mac's
 * expose the same `peer_*` commands. Whoever merges the other machine's tabs
 * calls `markRemote(paneId)` for each of its panes before showing them, and
 * `unmarkRemote` when they go. A local pane keeps exactly its Tauri `invoke`.
 */

import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  ChromeMirrorCommand,
  ChromeMirrorEventName,
  PeerCommand,
  PeerEventName,
  PeerEventPayload,
  PeerStatePayload,
} from "@/lib/remoteProtocol";

const remotePanes = new Set<string>();
const remoteListeners = new Set<(paneId: string) => void>();

/** Whether `paneId` runs on the other machine. */
export function isRemote(paneId: string): boolean {
  return remotePanes.has(paneId);
}

/** Routes `paneId` through the peer link from now on, and starts hearing it. */
export function markRemote(paneId: string): void {
  void startPeerLink();
  if (remotePanes.has(paneId)) return;
  remotePanes.add(paneId);
  for (const cb of [...remoteListeners]) cb(paneId);
}

export function unmarkRemote(paneId: string): void {
  if (!remotePanes.delete(paneId)) return;
  for (const cb of [...remoteListeners]) cb(paneId);
}

/** Told whenever a pane becomes or stops being remote (`shownPanes` resorts). */
export function subscribeRemote(cb: (paneId: string) => void): () => void {
  remoteListeners.add(cb);
  return () => remoteListeners.delete(cb);
}

/**
 * Runs `cmd` on the other machine and waits for its answer. `peer_invoke` is
 * issued synchronously, before any await: calls leave in the order they were
 * made (a keystroke never passes the one before). Every call is followed by
 * its `peer_result`, which Rust keeps until it is taken. Errors come back as
 * a rejection, as a local `invoke`'s: « the Mac is not connected », « the
 * Mac did not answer in time » (10 s), a pane outside the registry.
 */
function callPeer<T>(issue: () => Promise<number>): Promise<T> {
  let id: Promise<number>;
  try {
    id = issue();
  } catch (err) {
    return Promise.reject(err);
  }
  return id.then((n) => invoke<T>("peer_result", { id: n }));
}

/** `cmd` on a pane of the other machine (a `PeerCommand`). */
export function peerInvoke<T = unknown>(
  cmd: PeerCommand,
  args: Record<string, unknown>,
): Promise<T> {
  return callPeer<T>(() => invoke<number>("peer_invoke", { cmd, args }));
}

/** pc1's Chrome mirror, called by the Mac on a pane of pc1's (lot 10: the
 *  Mac's link checks it as `client::check_mirror`, pc1 again). */
export function peerMirrorInvoke<T = unknown>(
  cmd: ChromeMirrorCommand,
  args: Record<string, unknown>,
): Promise<T> {
  return callPeer<T>(() => invoke<number>("peer_invoke", { cmd, args }));
}

/** Closes a tab of the other machine (`peer_act`, `closeTab` only). */
export function peerCloseTab(tabId: string): Promise<void> {
  return callPeer<unknown>(() =>
    invoke<number>("peer_act", { action: { kind: "closeTab", tabId } }),
  ).then(() => undefined);
}

/**
 * `cmd` for `paneId`: a local pane gets exactly today's `invoke(cmd, args)`,
 * a remote one goes through the peer link.
 */
export function paneInvoke<T = unknown>(
  paneId: string,
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (isRemote(paneId)) return peerInvoke<T>(cmd as PeerCommand, args ?? {});
  return invoke<T>(cmd, args);
}

/**
 * A `catch` for calls nobody awaits (keys, resize, scroll): a remote pane's
 * failure is expected while its machine is away or slow, and goes unreported;
 * a local pane's error stays what it was, thrown again.
 */
export function quietWhenRemote(paneId: string): (err: unknown) => void {
  return (err) => {
    if (!isRemote(paneId)) throw err;
  };
}

/**
 * `paneInvoke` for a call nobody awaits (keys, resize, scroll, mouse): a
 * remote pane's failure goes unreported (`quietWhenRemote`), a local pane's
 * rejection stays what it was.
 */
export function paneFire(
  paneId: string,
  cmd: string,
  args?: Record<string, unknown>,
): void {
  void paneInvoke(paneId, cmd, args).catch(quietWhenRemote(paneId));
}

// ─── The other machine's events and link state ───────────────────────────────

type PeerHandler = (payload: unknown) => void;

/** What the page may hear of the other machine: pc1's Chrome mirror events
 *  reach the Mac's page alone (`peer_link::route_event`). */
type HeardEventName = PeerEventName | ChromeMirrorEventName;

const peerHandlers = new Map<HeardEventName, Set<PeerHandler>>();

/**
 * The other machine's events (`peer-event`): `terminal-render` and the
 * `terminal-*` events of the panes this page shows, `chat-event` lines of its
 * chats. Handlers register at load and hear once the link is started
 * (`markRemote`, `startPeerLink`).
 */
export function subscribePeerEvent(
  name: HeardEventName,
  cb: PeerHandler,
): () => void {
  let set = peerHandlers.get(name);
  if (!set) {
    set = new Set();
    peerHandlers.set(name, set);
  }
  set.add(cb);
  return () => {
    const s = peerHandlers.get(name);
    s?.delete(cb);
    if (s?.size === 0) peerHandlers.delete(name);
  };
}

function hearPeerEvent(event: PeerEventPayload): void {
  for (const cb of [...(peerHandlers.get(event.name) ?? [])]) {
    try {
      cb(event.payload);
    } catch (err) {
      console.error("[arkadia] peer event handler failed:", err);
    }
  }
}

let peerState: PeerStatePayload = { connected: false, state: null };
let stateHeard = false;
const stateListeners = new Set<() => void>();

function setPeerState(next: PeerStatePayload): void {
  peerState = next;
  for (const cb of [...stateListeners]) cb();
}

/** The link's state and the other machine's last snapshot (kept while away). */
export function getPeerState(): PeerStatePayload {
  return peerState;
}

export function subscribePeerState(cb: () => void): () => void {
  stateListeners.add(cb);
  return () => stateListeners.delete(cb);
}

export function usePeerState(): PeerStatePayload {
  return useSyncExternalStore(subscribePeerState, getPeerState);
}

/**
 * A remote pane whose machine is away: its tab greys, its calls fail. False
 * for a local pane, whatever the link does.
 */
export function isPaneUnreachable(paneId: string): boolean {
  return isRemote(paneId) && !peerState.connected;
}

export function usePaneUnreachable(paneId: string): boolean {
  return useSyncExternalStore(subscribePeerState, () =>
    isPaneUnreachable(paneId),
  );
}

let linkStarted: Promise<void> | null = null;

/**
 * Listens to `peer-event` and `peer-state` for the page's whole life (once,
 * like the chat servers' `chat-event`: never one listener per pane) and reads
 * the link's state. Idempotent; resolves once the listeners are in place.
 */
export function startPeerLink(): Promise<void> {
  linkStarted ??= Promise.all([
    listen<PeerEventPayload>("peer-event", (e) => hearPeerEvent(e.payload)),
    listen<PeerStatePayload>("peer-state", (e) => {
      stateHeard = true;
      setPeerState(e.payload);
    }),
  ]).then(
    () => {
      // An event heard meanwhile is at least as new as this answer.
      void invoke<PeerStatePayload>("peer_state")
        .then((s) => {
          if (!stateHeard && s) setPeerState(s);
        })
        .catch(() => {});
    },
    (err) => {
      // The next `markRemote` tries again.
      linkStarted = null;
      console.error("[arkadia] peer link not listened to:", err);
    },
  );
  return linkStarted;
}

/** Resolves once the peer link listens, at once while nothing is remote. */
export function peerLinkReady(): Promise<void> {
  return linkStarted ?? Promise.resolve();
}

/**
 * Test hook: forget every remote pane and the link state. Subscribers
 * registered at load (`frameStore`, `shownPanes`, `chatEvents`) stay, as in
 * the page.
 */
export function _resetPaneTransportForTests(): void {
  remotePanes.clear();
  peerState = { connected: false, state: null };
  stateHeard = false;
  linkStarted = null;
}
