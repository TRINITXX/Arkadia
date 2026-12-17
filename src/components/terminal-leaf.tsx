import type { ReactNode } from "react";
import { PaneInputRail } from "@/components/PaneInputRail";
import { useRemoteDictation } from "@/lib/useRemoteDictation";
import type { TerminalFont } from "@/types";

/**
 * A terminal pane with its input rail. A pane of the other machine (pc1's on
 * the Mac, the Mac's on pc1) dictates with this machine's microphone
 * (`useRemoteDictation`): its held space and the rail's microphone are this
 * machine's, never the other's. For a local pane this is the plain wrapper
 * it was.
 */
export function TerminalLeaf({
  paneId,
  terminal,
  showRail,
  font,
  useWebGPU,
  onToast,
}: {
  paneId: string;
  terminal: ReactNode;
  showRail: boolean;
  font: TerminalFont;
  useWebGPU: boolean;
  onToast?: (level: "info" | "error", message: string) => void;
}) {
  const dictation = useRemoteDictation(paneId, (message) =>
    onToast?.("error", message),
  );
  return (
    <div
      className="relative h-full w-full"
      // Capture: before the terminal turns the space into bytes.
      onKeyDownCapture={dictation.onKeyDownCapture}
    >
      {terminal}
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
