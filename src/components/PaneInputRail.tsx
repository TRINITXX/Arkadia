import { useCallback, useEffect, useRef, useState } from "react";
import { isPaneUnreachable, isRemote, paneInvoke } from "@/lib/paneTransport";
import {
  Check,
  CornerDownLeft,
  Copy,
  Eraser,
  Images,
  MessagesSquare,
  Mic,
  Square,
} from "lucide-react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { FilePicker, prefetchPhotos } from "@/components/FilePicker";
import { measureCellSize } from "@/lib/cellSize";
import { copiedCodeMessage } from "@/lib/codeCopy";
import { waitForDictationEnd } from "@/lib/dictationEnd";
import { getFrame, usePaneFrameSelector } from "@/lib/frameStore";
import { awayMessage, isLinkError, peerFailureText } from "@/lib/hostTabs";
import { focusPaneElement, refocusPaneElement } from "@/lib/paneFocus";
import { quotePathsForPrompt } from "@/lib/pickerPrompt";
import { CLEAR_CHUNK_GAP_MS, clearPromptChunks } from "@/lib/promptClear";
import { isMacOS } from "@/lib/platform";
import { claimEnter } from "@/lib/railEnter";
import { localHost, otherHost } from "@/lib/remoteTabs";
import {
  sendToPaneOwner,
  sourcesOfPaths,
  typePathsInPane,
} from "@/lib/sendToPaneOwner";
import type { RemoteDictation } from "@/lib/useRemoteDictation";
import {
  inputRowIndex,
  isDictating,
  isPromptField,
} from "@/lib/terminalChrome";
import type { TerminalFont } from "@/types";

/**
 * Claude Code's hold-to-talk (`space` → `voice:pushToTalk`) reads a *held* key
 * the only way a PTY can express one: the auto-repeat burst of `0x20`. So
 * "holding" the button = writing a space on a keyboard-repeat cadence, and
 * "releasing" = simply stopping. 40ms (25/s) sits near the fastest a real
 * Windows key repeat goes, well inside any release timeout.
 */
const SPACE_REPEAT_MS = 40;

/** What `useHiddenVoice` answers a stop with no dictation under way. */
const NO_DICTATION = "Aucune dictée en cours";

/** Safety net: never leave a runaway space burst going if the click is forgotten. */
const MAX_TALK_MS = 10 * 60 * 1000;

/** Side of a rail button (Tailwind `size-6`), needed to centre the stack. */
const BUTTON_PX = 24;

/** Gap kept between the stack's top and the pane's top edge. */
const TOP_GAP_PX = 4;

/** How long the copy button holds its ✓ before going back to its icon. */
const COPIED_MS = 1200;

interface PaneInputRailProps {
  paneId: string;
  font: TerminalFont;
  /** The WebGPU terminal pads by 20px, the canvas one by 12 (Tailwind p-3). */
  useWebGPU: boolean;
  onToast?: (level: "info" | "error", message: string) => void;
  /**
   * A pane of the other machine: the microphone button listens with this
   * machine's microphone and types the text into the pane, instead of
   * sending spaces to a Claude Code that only hears its own machine's
   * (`useRemoteDictation`).
   */
  localVoice?: RemoteDictation;
}

/**
 * Six keyboard-free actions for the active pane: show the prompts and replies
 * alone (the display mod hides the rest), pick files from the camera roll or the
 * downloads folder, hold/release space for voice dictation (click to start,
 * click to stop), copy the last code block Claude wrote, erase the typed prompt,
 * and send it (Enter — mid-dictation, once the transcript is in; a typed Enter
 * then goes the same way).
 *
 * Stacked vertically against the right edge rather than laid out in a row, so
 * they cover one column of Claude Code's input box instead of three — a long
 * prompt used to run underneath them and become unreadable. Enter keeps the spot
 * it has always had, level with the `❯` line, and the others climb above it;
 * growing downwards would land on the hint row under the box. In a pane too
 * short for the whole column, the top buttons wrap into a second column to
 * the left rather than climb past the pane's edge, which clips them.
 *
 * Hidden whenever the pane shows no `❯` input line — except while dictating,
 * when Claude Code replaces that line with its recording UI.
 */
export function PaneInputRail({
  paneId,
  font,
  useWebGPU,
  onToast,
  localVoice,
}: PaneInputRailProps) {
  const rowIdx = usePaneFrameSelector(paneId, inputRowIndex);
  const canClear = usePaneFrameSelector(paneId, isPromptField);
  const [spacesFlowing, setSpacesFlowing] = useState(false);
  // This machine's microphone listens (or transcribes) for this pane.
  const localTalking = localVoice !== undefined && localVoice.status !== "idle";
  const talking = spacesFlowing || localTalking;
  // Send was clicked mid-dictation: Enter waits for the transcript.
  const [sending, setSending] = useState(false);
  const [picking, setPicking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [onlyMessages, setOnlyMessages] = useState(false);
  const railRef = useRef<HTMLDivElement>(null);
  // Interval writing the repeated spaces + the runaway stop, so both survive
  // re-renders and get cleared on unmount / pane change.
  const repeatRef = useRef(0);
  const capRef = useRef(0);
  // Timer resetting the copy button's ✓.
  const copiedRef = useRef(0);
  // A burst of erase keys is on its way: a second click would interleave its
  // writes and could merge them into one read Claude Code takes for a paste.
  const clearingRef = useRef(false);
  // A second Enter would land mid-transcription and send half the prompt.
  const sendingRef = useRef(false);
  // This machine's dictation as the handlers (Enter, send) last saw it.
  const localVoiceRef = useRef(localVoice);
  useEffect(() => {
    localVoiceRef.current = localVoice;
  }, [localVoice]);

  // A failed call's toast: the other machine's pane, the link down, says it
  // is unreachable, not the link's English error.
  const fail = useCallback(
    (action: string, e: unknown) =>
      onToast?.(
        "error",
        isRemote(paneId)
          ? peerFailureText(
              e,
              action,
              otherHost(localHost()),
              isPaneUnreachable(paneId),
            )
          : String(e),
      ),
    [paneId, onToast],
  );

  const send = useCallback(
    (bytes: number[]) => {
      void paneInvoke(paneId, "send_input", { sessionId: paneId, bytes }).catch(
        (e) => fail("Envoi impossible", e),
      );
    },
    [paneId, fail],
  );

  useEffect(() => () => window.clearTimeout(copiedRef.current), []);

  // The pane's flag lives in its file, which the mod reads: read back on each
  // pane switch and remount, so the button never contradicts the transcript.
  useEffect(() => {
    let isCurrent = true;
    void paneInvoke<boolean>(paneId, "messages_only_get", { paneId })
      .then((on) => {
        if (isCurrent) setOnlyMessages(on);
      })
      .catch(() => {});
    return () => {
      isCurrent = false;
    };
  }, [paneId]);

  const toggleOnlyMessages = () => {
    const on = !onlyMessages;
    setOnlyMessages(on);
    void paneInvoke(paneId, "messages_only_set", { paneId, on }).catch((e) => {
      setOnlyMessages(!on);
      fail("Affichage inchangé", e);
    });
  };

  /**
   * Copies the last fenced code block of this pane's conversation — the modern
   * view's per-fence copy button, without opening the view. The toast echoes
   * the block's first line: the block itself is off-screen, so that line is the
   * only way to tell it grabbed the right one.
   */
  const copyLastCode = useCallback(async () => {
    let code: string | null;
    try {
      code = await paneInvoke<string | null>(paneId, "read_last_code_block", {
        paneId,
      });
    } catch (e) {
      // The other machine's pane, the link down: say so, not « no Claude ».
      onToast?.(
        "error",
        isRemote(paneId) && (isPaneUnreachable(paneId) || isLinkError(e))
          ? awayMessage("Copie impossible", otherHost(localHost()))
          : "Aucune conversation Claude dans cet onglet",
      );
      return;
    }
    if (!code) {
      onToast?.("error", "Aucun bloc de code récent dans cette conversation");
      return;
    }
    try {
      await navigator.clipboard.writeText(code);
    } catch (e) {
      onToast?.("error", `Copie impossible : ${String(e)}`);
      return;
    }
    onToast?.("info", copiedCodeMessage(code));
    setCopied(true);
    window.clearTimeout(copiedRef.current);
    copiedRef.current = window.setTimeout(() => setCopied(false), COPIED_MS);
  }, [paneId, onToast]);

  /**
   * Empties Claude Code's prompt. Writes go one at a time, awaited and spaced,
   * so they reach Claude Code in order and as separate reads. Runs to the end
   * even if the rail unmounts meanwhile: it acts on the pane, not on React
   * state. The first failed write (pane closed) stops it.
   */
  const clearPrompt = useCallback(async () => {
    if (clearingRef.current) return;
    clearingRef.current = true;
    try {
      const chunks = clearPromptChunks();
      for (const [i, bytes] of chunks.entries()) {
        if (i > 0) {
          await new Promise((r) => window.setTimeout(r, CLEAR_CHUNK_GAP_MS));
        }
        await paneInvoke(paneId, "send_input", { sessionId: paneId, bytes });
      }
    } catch (e) {
      fail("Effacement impossible", e);
    } finally {
      clearingRef.current = false;
    }
  }, [paneId, fail]);

  const stopTalking = useCallback(() => {
    window.clearInterval(repeatRef.current);
    window.clearTimeout(capRef.current);
    repeatRef.current = 0;
    capRef.current = 0;
    setSpacesFlowing(false);
  }, []);

  // A pane switch (or the rail unmounting) must never leave spaces flowing.
  useEffect(() => stopTalking, [stopTalking, paneId]);

  /**
   * Sends the prompt (Enter). Mid-dictation, first releases the space key, then
   * holds Enter until Claude Code has written the transcript into the prompt:
   * sent earlier, it would go out without it. Like `clearPrompt`, the wait acts
   * on the pane and finishes even if the rail unmounts meanwhile.
   */
  const submit = useCallback(async () => {
    if (sendingRef.current) return;
    const local = localVoiceRef.current;
    if (local && local.status !== "idle") {
      // This machine's microphone: its text is typed into the pane before
      // Enter.
      sendingRef.current = true;
      setSending(true);
      const end = await local.finish();
      sendingRef.current = false;
      setSending(false);
      if (!end.ok) {
        // The hook tells a failed transcription itself; a dictation still
        // starting is cancelled without a word.
        if (end.error === NO_DICTATION) {
          onToast?.("error", "La dictée démarrait encore : message non envoyé");
        }
        return;
      }
      send([0x0d]);
      return;
    }
    // Spaces were flowing: wait even if this frame shows no voice status yet.
    const wasTalking = repeatRef.current !== 0;
    stopTalking();
    if (wasTalking || isDictating(getFrame(paneId))) {
      sendingRef.current = true;
      setSending(true);
      const ended = await waitForDictationEnd(paneId);
      sendingRef.current = false;
      setSending(false);
      if (!ended) {
        // A closed pane has no frame left: nothing to tell.
        if (getFrame(paneId)) {
          onToast?.(
            "error",
            "La dictée ne se termine pas : message non envoyé",
          );
        }
        return;
      }
    }
    send([0x0d]);
  }, [paneId, onToast, send, stopTalking]);

  // A typed Enter while this rail dictates, or waits to send, goes the send
  // button's way. A dictation held on the real space bar is left alone.
  useEffect(
    () =>
      claimEnter(paneId, () => {
        const mine =
          repeatRef.current !== 0 ||
          sendingRef.current ||
          (localVoiceRef.current?.status ?? "idle") !== "idle";
        if (mine) void submit();
        return mine;
      }),
    [paneId, submit],
  );

  const closePicker = useCallback(() => {
    setPicking(false);
    focusPaneElement(paneId);
  }, [paneId]);

  // Click anywhere outside the rail dismisses the picker. The test covers the
  // whole rail, not just the panel, so clicking the picker's own button while it
  // is open doesn't close it here and reopen it on the click that follows.
  useEffect(() => {
    if (!picking) return;
    const onDown = (e: MouseEvent) => {
      if (!railRef.current?.contains(e.target as Node)) closePicker();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [picking, closePicker]);

  // The Finder dialog, or a file on its way to the other machine, may outlive
  // the rail (pane closed or replaced).
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const insertFiles = useCallback(
    (paths: string[]) => {
      closePicker();
      if (isRemote(paneId)) {
        // A file of this machine means nothing to the other one's Claude: it
        // goes over, and its path there is what the prompt gets.
        void (async () => {
          const notify = (level: "info" | "error", message: string) =>
            onToast?.(level, message);
          const sent = await sendToPaneOwner(
            paneId,
            sourcesOfPaths(paths),
            notify,
          );
          // The pane went meanwhile: nothing to type into.
          if (sent.length === 0 || !isRemote(paneId)) return;
          try {
            await typePathsInPane(paneId, sent, notify);
          } catch (e) {
            if (mountedRef.current) fail("Envoi impossible", e);
          }
          // The send may take minutes: the keyboard comes back only while
          // the rail is still there (its pane the active one) and the user
          // did not go elsewhere meanwhile.
          refocusPaneElement(paneId, () => mountedRef.current);
        })();
        return;
      }
      // pc1 runs pwsh and the Mac zsh.
      const text = quotePathsForPrompt(paths, isMacOS ? "posix" : "pwsh");
      if (text) send(Array.from(new TextEncoder().encode(text)));
    },
    [paneId, onToast, send, fail, closePicker],
  );

  // The Mac has no photo roll or downloads folder to list: the button opens
  // Finder's own dialog and inserts what was chosen the way the picker does.
  const pickWithFinder = useCallback(async () => {
    let chosen: string[] | null;
    try {
      chosen = await openFileDialog({ multiple: true, directory: false });
    } catch (e) {
      if (mountedRef.current) onToast?.("error", `Finder : ${String(e)}`);
      return;
    }
    if (!mountedRef.current) return;
    if (chosen && chosen.length > 0) insertFiles(chosen);
    else focusPaneElement(paneId);
  }, [insertFiles, onToast, paneId]);

  // Last known input row. While dictating, Claude Code may replace the `❯` line
  // with its recording UI — the buttons then hold their spot instead of
  // vanishing, so the one that stops the dictation stays reachable.
  const [lastRow, setLastRow] = useState(-1);
  useEffect(() => {
    if (rowIdx >= 0) setLastRow(rowIdx);
  }, [rowIdx]);

  const toggleTalking = () => {
    if (localVoice) {
      localVoice.toggle();
      return;
    }
    if (talking) {
      stopTalking();
      return;
    }
    setSpacesFlowing(true);
    send([0x20]);
    repeatRef.current = window.setInterval(() => send([0x20]), SPACE_REPEAT_MS);
    capRef.current = window.setTimeout(stopTalking, MAX_TALK_MS);
  };

  // While dictating, sending or picking, hold the last known spot rather than
  // vanishing mid-interaction on a frame that momentarily has no `❯`.
  const row =
    rowIdx >= 0 ? rowIdx : talking || sending || picking ? lastRow : -1;
  if (row < 0) return null;

  const { height: cellH } = measureCellSize(font.family, font.size);
  const pad = useWebGPU ? 20 : 12;
  const stackBottom = (cellH - BUTTON_PX) / 2;
  // Height between the pane's top edge and the stack's bottom: past it the
  // column wraps (`flex-wrap-reverse` keeps Enter's column on the right).
  const stackRoom = pad + (row + 1) * cellH - stackBottom - TOP_GAP_PX;
  // The picker sits on the `❯` row's top edge, so the prompt stays readable.
  const pickerBottom = cellH - stackBottom;

  return (
    <div
      ref={railRef}
      className="pointer-events-none absolute right-1 z-40"
      style={{ top: pad + row * cellH, height: cellH }}
      // Keep the terminal focused: the click acts on it, it must not steal it.
      // (The picker panel stops this from reaching here — it wants the focus.)
      onMouseDown={(e) => e.preventDefault()}
    >
      {/* `flex-col-reverse` renders the first child at the bottom, so Enter keeps
          the spot it has always had, level with the `❯` line, and the others
          climb above it. The offset centres that bottom button on the row rather
          than letting it hang below. Read top to bottom, the order is the one the
          row used to have left to right, « Messages seuls » added on top and
          « Effacer » slipped in just above Enter. */}
      <div
        className="absolute right-0 flex flex-col-reverse flex-wrap-reverse items-center gap-1"
        style={{ bottom: stackBottom, maxHeight: stackRoom }}
      >
        {picking && (
          <FilePicker
            onInsert={insertFiles}
            onClose={closePicker}
            bottom={pickerBottom}
            maxHeight={stackRoom - pickerBottom}
          />
        )}
        <button
          type="button"
          onClick={() => void submit()}
          title={
            sending
              ? "Envoi dès la fin de la dictée…"
              : "Envoyer le message (Entrée)"
          }
          aria-label="Envoyer le message"
          aria-busy={sending}
          className={`pointer-events-auto flex size-6 items-center justify-center rounded transition-colors ${
            sending
              ? "animate-pulse bg-[rgba(34,197,94,0.28)] text-green-200"
              : "bg-[rgba(34,197,94,0.10)] text-zinc-400 hover:bg-[rgba(34,197,94,0.20)] hover:text-zinc-100"
          }`}
        >
          <CornerDownLeft size={12} />
        </button>
        <button
          type="button"
          onClick={() => void clearPrompt()}
          // Off while the `❯` line isn't the text field (transcript, selector):
          // there the same keys toggle views and scroll.
          disabled={!canClear}
          title="Effacer tout le message en cours d'écriture"
          aria-label="Effacer le message"
          className="pointer-events-auto flex size-6 items-center justify-center rounded bg-[rgba(148,163,184,0.10)] text-zinc-400 transition-colors enabled:hover:bg-[rgba(148,163,184,0.20)] enabled:hover:text-zinc-100 disabled:opacity-40"
        >
          <Eraser size={12} />
        </button>
        <button
          type="button"
          onClick={() => void copyLastCode()}
          title="Copier le dernier bloc de code de Claude"
          aria-label="Copier le dernier bloc de code"
          className={`pointer-events-auto flex size-6 items-center justify-center rounded transition-colors ${
            copied
              ? "bg-[rgba(245,158,11,0.28)] text-amber-200"
              : "bg-[rgba(245,158,11,0.10)] text-zinc-400 hover:bg-[rgba(245,158,11,0.20)] hover:text-zinc-100"
          }`}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
        <button
          type="button"
          onClick={toggleTalking}
          title={
            talking
              ? "Arrêter la dictée (relâche espace)"
              : "Dicter (maintient espace)"
          }
          aria-label={talking ? "Arrêter la dictée" : "Dicter"}
          aria-pressed={talking}
          className={`pointer-events-auto flex size-6 items-center justify-center rounded transition-colors ${
            talking
              ? "bg-[rgba(239,68,68,0.25)] text-red-300 hover:bg-[rgba(239,68,68,0.35)]"
              : "bg-[rgba(168,85,247,0.10)] text-zinc-400 hover:bg-[rgba(168,85,247,0.20)] hover:text-zinc-100"
          }`}
        >
          {talking ? (
            <Square size={11} fill="currentColor" />
          ) : (
            <Mic size={12} />
          )}
        </button>
        <button
          type="button"
          onClick={() =>
            isMacOS
              ? void pickWithFinder()
              : picking
                ? closePicker()
                : setPicking(true)
          }
          // Warm the listing and its thumbnails while the pointer travels, so the
          // panel usually has something to paint the moment it opens.
          onMouseEnter={isMacOS ? undefined : prefetchPhotos}
          title={
            isMacOS
              ? "Insérer des fichiers"
              : "Insérer des fichiers (photos, téléchargements)"
          }
          aria-label="Insérer des fichiers"
          aria-pressed={picking}
          className={`pointer-events-auto flex size-6 items-center justify-center rounded transition-colors ${
            picking
              ? "bg-[rgba(56,189,248,0.28)] text-sky-200"
              : "bg-[rgba(56,189,248,0.10)] text-zinc-400 hover:bg-[rgba(56,189,248,0.20)] hover:text-zinc-100"
          }`}
        >
          <Images size={12} />
        </button>
        <button
          type="button"
          onClick={toggleOnlyMessages}
          title={
            onlyMessages ? "Tout afficher" : "Messages seuls (cache les outils)"
          }
          aria-label={onlyMessages ? "Tout afficher" : "Messages seuls"}
          aria-pressed={onlyMessages}
          className={`pointer-events-auto flex size-6 items-center justify-center rounded transition-colors ${
            onlyMessages
              ? "bg-[rgba(244,63,94,0.28)] text-rose-200"
              : "bg-[rgba(244,63,94,0.10)] text-zinc-400 hover:bg-[rgba(244,63,94,0.20)] hover:text-zinc-100"
          }`}
        >
          <MessagesSquare size={12} />
        </button>
      </div>
    </div>
  );
}
