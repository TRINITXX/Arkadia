import { Hand, LoaderCircle } from "lucide-react";
import {
  MIRROR_TEXT,
  type MirrorFrame,
  type MirrorOverlay,
} from "@/lib/pc1ChromeView";

/**
 * The word laid over pc1's filmed Chrome (`pc1-chrome-screen.tsx`): the last
 * picture stays, darkened, under it. After someone used pc1, « Reprendre la
 * main » asks pc1 to film again.
 */
export function Pc1ChromeOverlay({
  overlay,
  frame,
  onResume,
}: {
  overlay: Exclude<MirrorOverlay, "none">;
  frame: MirrorFrame | null;
  onResume: () => void;
}) {
  return (
    <div
      className={`absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center text-xs ${
        frame ? "bg-zinc-950/70 text-zinc-300" : "text-zinc-500"
      }`}
    >
      {overlay === "connecting" ? (
        <p className="flex items-center gap-2">
          <LoaderCircle size={14} className="animate-spin" />
          {MIRROR_TEXT.connecting}
        </p>
      ) : (
        <p>{MIRROR_TEXT[overlay]}</p>
      )}
      {overlay === "paused" && (
        <button
          type="button"
          onClick={onResume}
          className="flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:border-zinc-700 hover:bg-zinc-800"
        >
          <Hand size={12} className="shrink-0" />
          Reprendre la main
        </button>
      )}
    </div>
  );
}
