/**
 * Tells the Rust side which panes this webview shows right now.
 *
 * Every pane streams its full screen at up to 60 Hz; a pane nobody shows is
 * slowed to 2 Hz on the Rust side (`pane_viewers.rs`). Ten busy sessions in
 * hidden tabs otherwise sent ~94 frames of ~116 KB a second to the page, which
 * fell behind until the watchdog reloaded it (measured 24/10/2026).
 *
 * Holders are counted per pane; the whole set is sent once per microtask, so a
 * tab switch that unmounts one pane and mounts another costs a single call.
 */

import { invoke } from "@tauri-apps/api/core";
import {
  getPeerState,
  isRemote,
  peerInvoke,
  subscribePeerState,
  subscribeRemote,
} from "@/lib/paneTransport";

type Send = (panes: string[]) => void;

let send: Send = (panes) => {
  void invoke("set_shown_panes", { panes }).catch(() => {});
};

/**
 * The panes shown that run on the other machine go there as its own
 * `set_shown_panes`, apart from this machine's: each side only knows its
 * panes, and a hidden remote pane stays at 2 Hz on the machine that runs it.
 * Rust keeps the last set while the link is down and sends it again on return.
 */
const sendToOther: Send = (panes) => {
  void peerInvoke("set_shown_panes", { panes }).catch(() => {});
};
let sendRemote: Send = sendToOther;

const holders = new Map<string, number>();
let queued = false;
/** Which side changed since the last send: the other keeps its calls. */
let localDirty = false;
let remoteDirty = false;
/** The other machine was last told a non-empty set (an empty one is then due). */
let remoteHeld = false;

function queueSync(local: boolean, remote: boolean): void {
  localDirty ||= local;
  remoteDirty ||= remote;
  if (queued) return;
  queued = true;
  void Promise.resolve().then(() => {
    queued = false;
    const keys = [...holders.keys()];
    const sendLocal = localDirty;
    const sendOther = remoteDirty;
    localDirty = false;
    remoteDirty = false;
    if (sendLocal) send(keys.filter((k) => !isRemote(k)));
    if (!sendOther) return;
    const remotes = keys.filter(isRemote);
    // Nothing shown there and nothing ever told: no call to a machine that
    // may not even be there.
    if (remotes.length === 0 && !remoteHeld) return;
    remoteHeld = remotes.length > 0;
    sendRemote(remotes);
  });
}

// A shown pane changed side (`markRemote`): both lists differ.
subscribeRemote((paneId) => {
  if (holders.has(paneId)) queueSync(true, true);
});

// The machine is back: tell it again what is shown (Rust does too, and fails
// the call while it is away).
let linked = getPeerState().connected;
subscribePeerState(() => {
  const now = getPeerState().connected;
  if (now && !linked) queueSync(false, true);
  linked = now;
});

const queueSyncFor = (paneId: string) =>
  queueSync(!isRemote(paneId), isRemote(paneId));

/** Marks `paneId` as on screen until the returned function is called. */
export function holdPaneShown(paneId: string): () => void {
  const n = holders.get(paneId) ?? 0;
  holders.set(paneId, n + 1);
  if (n === 0) queueSyncFor(paneId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (holders.get(paneId) ?? 1) - 1;
    if (left > 0) {
      holders.set(paneId, left);
      return;
    }
    holders.delete(paneId);
    queueSyncFor(paneId);
  };
}

/** Test hook: swap the senders and forget every holder. */
export function _resetShownPanesForTests(s: Send, remote?: Send): void {
  holders.clear();
  queued = false;
  localDirty = false;
  remoteDirty = false;
  remoteHeld = false;
  linked = getPeerState().connected;
  send = s;
  sendRemote = remote ?? sendToOther;
}
