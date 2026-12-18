import { useMemo, type ReactNode } from "react";
import { PaneInputRail } from "@/components/PaneInputRail";
import { isRemote } from "@/lib/paneTransport";
import { PaneMediaContext, paneMediaOf } from "@/lib/peerMedia";
import { useRemoteDictation } from "@/lib/useRemoteDictation";
import { useRemoteImagePaste } from "@/lib/useRemoteImagePaste";
import type { TerminalFont } from "@/types";

/**
 * A terminal pane with its input rail. A pane of the other machine (pc1's on
 * the Mac, the Mac's on pc1) dictates with this machine's microphone
 * (`useRemoteDictation`): its held space and the rail's microphone are this
 * machine's, never the other's. For a local pane this is the plain wrapper
 * it was. Alt+V on such a pane sends this machine's clipboard image over
 * (`useRemoteImagePaste`). The terminal's paths are that machine's
 * (`PaneMediaContext`): its lightbox and hover preview read them there. Not
 * the rail's: its file picker shows this machine's files.
 */
export function TerminalLeaf({
  paneId,
  terminal,
  isActive,
  showRail,
  font,
  useWebGPU,
  onToast,
}: {
  paneId: string;
  terminal: ReactNode;
  /** The active pane of its tab. */
  isActive: boolean;
  showRail: boolean;
  font: TerminalFont;
  useWebGPU: boolean;
  onToast?: (level: "info" | "error", message: string) => void;
}) {
  const dictation = useRemoteDictation(paneId, (message) =>
    onToast?.("error", message),
  );
  const notify = (level: "info" | "error", message: string) =>
    onToast?.(level, message);
  const imagePaste = useRemoteImagePaste(paneId, isActive, notify);
  const media = useMemo(() => paneMediaOf(paneId, isRemote(paneId)), [paneId]);
  return (
    <div
      className="relative h-full w-full"
      // Capture: before the terminal turns the key into bytes.
      onKeyDownCapture={(e) => {
        dictation.onKeyDownCapture(e);
        if (!e.isPropagationStopped()) imagePaste.onKeyDownCapture(e);
      }}
    >
      <PaneMediaContext.Provider value={media}>
        {terminal}
      </PaneMediaContext.Provider>
      {showRail && (
        // Keyed: a pane swapped in place gets a fresh rail, not the previous
        // pane's pending send.
        <PaneInputRail
          key={paneId}
          paneId={paneId}
          font={font}
          useWebGPU={useWebGPU}
          onToast={onToast}
          localVoice={dictation.enabled ? dictation : undefined}
        />
      )}
      {dictation.label && (
        <div className="pointer-events-none absolute bottom-3 left-1/2 z-40 max-w-[80%] -translate-x-1/2 truncate rounded-full bg-black/80 px-3 py-1 text-xs text-white">
          {dictation.label}
        </div>
      )}
    </div>
  );
}
