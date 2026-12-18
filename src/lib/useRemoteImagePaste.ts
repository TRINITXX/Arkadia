import {
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { isImagePasteKey, isTextEntry } from "@/lib/keymap";
import { isRemote } from "@/lib/paneTransport";
import { refocusPaneElement } from "@/lib/paneFocus";
import { pasteClipboardImage, type Notify } from "@/lib/sendToPaneOwner";

/** Keys sent again after the clipboard held no image: they go their way. */
const replayed = new WeakSet<Event>();

/**
 * `e` again on `target`, for the terminal's own handling (preview hidden,
 * input noted, the rail's Enter, the bytes sent). Dropped if the target
 * left the page meanwhile.
 */
function replayKey(target: EventTarget, e: KeyboardEvent) {
  if (target instanceof Node && !target.isConnected) return;
  const copy = new KeyboardEvent("keydown", {
    key: e.key,
    code: e.code,
    location: e.location,
    altKey: e.altKey,
    ctrlKey: e.ctrlKey,
    metaKey: e.metaKey,
    shiftKey: e.shiftKey,
    repeat: e.repeat,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  replayed.add(copy);
  target.dispatchEvent(copy);
}

/**
 * Alt+V in a terminal of the other machine. Claude Code there pastes the
 * clipboard of the machine it runs on, never this one's: this machine's
 * image is sent over (`pasteClipboardImage`) and its path there typed in
 * instead. Whether the clipboard holds an image is only known once read:
 * the key is held back meanwhile, then, with no image, sent again to go
 * its usual way. Inert for a pane of this machine and in a field of the
 * pane (its search box).
 */
export function useRemoteImagePaste(
  paneId: string,
  isActive: boolean,
  notify: Notify,
) {
  // One paste at a time: a held key repeats.
  const busyRef = useRef(false);
  const activeRef = useRef(isActive);
  useEffect(() => {
    activeRef.current = isActive;
  }, [isActive]);

  /** Capture-phase key handler, before the terminal turns the key into bytes. */
  const onKeyDownCapture = (e: ReactKeyboardEvent) => {
    if (!isRemote(paneId) || !isImagePasteKey(e) || isTextEntry(e.target)) {
      return;
    }
    if (replayed.has(e.nativeEvent)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat || busyRef.current) return;
    const target = e.target;
    const key = e.nativeEvent;
    busyRef.current = true;
    void pasteClipboardImage(paneId, notify)
      .then((sent) => {
        // The send may take minutes: the keyboard comes back only if the
        // user did not go elsewhere meanwhile.
        if (sent) refocusPaneElement(paneId, () => activeRef.current);
        else replayKey(target, key);
      })
      .finally(() => {
        busyRef.current = false;
      });
  };

  return { onKeyDownCapture };
}
