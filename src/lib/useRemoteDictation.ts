import {
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { getFrame } from "@/lib/frameStore";
import { isRemote, paneFire, subscribeRemote } from "@/lib/paneTransport";
import { localHost } from "@/lib/remoteTabs";
import {
  DEL,
  dictationLabel,
  isPlainSpace,
  spaceStep,
  typeIntoPane,
} from "@/lib/remoteDictation";
import { isPromptField } from "@/lib/terminalChrome";
import {
  useHiddenVoice,
  type DictationEnd,
  type VoiceStatus,
} from "@/lib/useHiddenVoice";

const subscribeRemoteChange = (onChange: () => void) =>
  subscribeRemote(() => onChange());

/**
 * Whether `paneId` runs on the other machine: this machine's microphone then
 * dictates (a pc1 pane on the Mac, a Mac pane on pc1).
 */
export function dictatesHere(paneId: string): boolean {
  return isRemote(paneId);
}

/**
 * Whether a key goes to a field inside the pane (the search box a terminal
 * opens on Ctrl+F, any input, text area or editable element): a space held
 * there is the field's, never a dictation.
 */
export function typesInField(target: EventTarget | null): boolean {
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  return (
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT"
  );
}

export interface RemoteDictation {
  /** The pane is the other machine's: the dictation is this hook's. */
  enabled: boolean;
  status: VoiceStatus;
  /** The pane's badge while this machine dictates into it, or null. */
  label: string | null;
  /** Capture-phase key handler, before the terminal turns the key into bytes. */
  onKeyDownCapture: (e: ReactKeyboardEvent) => void;
  /** The rail's microphone: starts a dictation, or ends the one under way. */
  toggle: () => void;
  /** Ends the dictation and resolves once its text is typed into the pane. */
  finish: () => Promise<DictationEnd>;
}

/**
 * Dictation into a pane of the other machine with this one's microphone
 * (`remoteDictation.ts`): pc1's panes on the Mac, the Mac's on pc1. Inert
 * for a pane of this machine: it keeps its spaces, which Claude Code in the
 * pane hears with its own microphone.
 */
export function useRemoteDictation(
  paneId: string,
  say: (message: string) => void,
): RemoteDictation {
  const enabled = useSyncExternalStore(subscribeRemoteChange, () =>
    dictatesHere(paneId),
  );
  const sayRef = useRef(say);
  useEffect(() => {
    sayRef.current = say;
  }, [say]);
  // The text still being typed: a send waits for it.
  const typingRef = useRef<Promise<void>>(Promise.resolve());
  const onText = useCallback(
    (text: string) => {
      typingRef.current = typingRef.current.then(() =>
        typeIntoPane(paneId, text).catch((e: unknown) =>
          sayRef.current(e instanceof Error ? e.message : String(e)),
        ),
      );
    },
    [paneId],
  );
  const voice = useHiddenVoice(onText);
  const { status, error, clearError, start, stop } = voice;
  const statusRef = useRef(status);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  useEffect(() => {
    if (!error) return;
    sayRef.current(error);
    clearError();
  }, [error, clearError]);

  // The space bar is down and its hold is this hook's.
  const holdingRef = useRef(false);
  const release = useCallback(() => {
    if (!holdingRef.current) return;
    holdingRef.current = false;
    // Still starting: the stop cancels the start (`useHiddenVoice`).
    void stop();
  }, [stop]);

  // Released elsewhere (focus moved, window left): the dictation still ends.
  useEffect(() => {
    if (!enabled) return;
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") release();
    };
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", release);
    };
  }, [enabled, release]);

  const onKeyDownCapture = (e: ReactKeyboardEvent) => {
    if (!dictatesHere(paneId) || typesInField(e.target)) return;
    // A dictation is under way that this hold did not start (the rail's, or
    // the last hold's transcription): its repeats never reach the other
    // machine, whose Claude Code would start listening to its own
    // microphone after five.
    if (!holdingRef.current && statusRef.current !== "idle") {
      if (isPlainSpace(e) && e.repeat) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    const step = spaceStep({
      active: true,
      plainSpace: isPlainSpace(e),
      repeat: e.repeat,
      promptField: isPromptField(getFrame(paneId)),
      holding: holdingRef.current,
    });
    if (step === "pass") return;
    e.preventDefault();
    e.stopPropagation();
    if (step !== "start") return;
    holdingRef.current = true;
    // The first press typed a space: a hold types none.
    paneFire(paneId, "send_input", { sessionId: paneId, bytes: [DEL] });
    void start();
  };

  const toggle = () => {
    if (statusRef.current === "idle") void start();
    else void stop();
  };

  const finish = async (): Promise<DictationEnd> => {
    // The hold, if any, ends with its key (`release`): its repeats stay ours.
    const end = await stop();
    await typingRef.current;
    return end;
  };

  return {
    enabled,
    status,
    label: dictationLabel(status, voice.interim, localHost()),
    onKeyDownCapture,
    toggle,
    finish,
  };
}
