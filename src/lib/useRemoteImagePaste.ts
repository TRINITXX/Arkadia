import {
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import {
  isTextEntry,
  remotePasteKeyAction,
  remotePasteStep,
} from "@/lib/keymap";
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

/** The clipboard's text, empty when it holds none or cannot be read. */
async function clipboardText(): Promise<string> {
  try {
    return (await readText()) ?? "";
  } catch {
    return "";
  }
}

/**
 * The image paste keys in a terminal of the other machine (see
 * `remotePasteKeyAction`): Alt+V, the paste shortcut (Ctrl+V, Cmd+V on the
 * Mac), and on the Mac the plain Ctrl+V. Claude Code there pastes the
 * clipboard of the machine it runs on, never this one's: this machine's
 * image is sent over (`pasteClipboardImage`) and its path there typed in
 * instead. What the clipboard holds is only known once read: the key is
 * held back meanwhile, then, with no image, sent again to go its usual way.
 * The paste shortcut reads the text first: with some, the key is sent again
 * at once and the text paste runs unchanged, even while an image is on its
 * way; the image is looked for only when there is none (`remotePasteStep`).
 * Inert for a pane of this machine and in a field of the pane (its search
 * box).
 */
export function useRemoteImagePaste(
  paneId: string,
  isActive: boolean,
  notify: Notify,
) {
  // One image sent at a time: a held key repeats.
  const busyRef = useRef(false);
  const activeRef = useRef(isActive);
  useEffect(() => {
    activeRef.current = isActive;
  }, [isActive]);

  /** Capture-phase key handler, before the terminal turns the key into bytes. */
  const onKeyDownCapture = (e: ReactKeyboardEvent) => {
    if (!isRemote(paneId) || isTextEntry(e.target)) return;
    const action = remotePasteKeyAction(e);
    if (!action) return;
    if (replayed.has(e.nativeEvent)) return;
    e.preventDefault();
    e.stopPropagation();
    const target = e.target;
    const key = e.nativeEvent;
    const repeat = e.repeat;
    const sendImage = () => {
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
    if (action === "image") {
      if (remotePasteStep(action, false, repeat, busyRef.current) === "image")
        sendImage();
      return;
    }
    // A text paste never waits for an image on its way: the text is read
    // first, the lock looked at only when there is none.
    void clipboardText().then((text) => {
      const step = remotePasteStep(
        action,
        text !== "",
        repeat,
        busyRef.current,
      );
      if (step === "replay") replayKey(target, key);
      else if (step === "image") sendImage();
    });
  };

  return { onKeyDownCapture };
}
