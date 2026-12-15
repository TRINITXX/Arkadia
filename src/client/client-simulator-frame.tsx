import { ExternalLink } from "lucide-react";
import { simulatorFrameView } from "@/client/clientArtifacts";
import { SIMULATOR_URL } from "@/lib/artifactTabs";
import { useSimulatorReady } from "@/lib/useSimulatorReady";

/**
 * The Mac's iOS simulator on the Mac page: serve-sim runs on the Mac itself,
 * so the page frames it on `localhost`. Safe here, unlike on pc1's desktop
 * (`ArtifactPanel`): Safari has no Tauri, and the Mac shell gives its two
 * commands to pc1's page in its main window only
 * (`mac/src-tauri/capabilities/pc1.json`). The frame is sandboxed anyway:
 * no popups, no navigating this page. It mounts once serve-sim answers
 * (`useSimulatorReady`, as the desktop's window opens), the frame's `load`
 * proving nothing: browsers fire it on a failed load too. The link under it
 * opens the simulator in the browser when the frame stays blank.
 */
export function ClientSimulatorFrame({
  attempt,
  onOpen,
}: {
  /** Bumped by the reload button: the wait and the frame start over. */
  attempt: number;
  onOpen: () => void;
}) {
  const { mountFrame, notice } = simulatorFrameView(
    useSimulatorReady(true, attempt),
  );
  return (
    <div className="flex size-full min-h-0 flex-col">
      {mountFrame ? (
        <iframe
          key={attempt}
          src={SIMULATOR_URL}
          title="Simulateur iPhone"
          sandbox="allow-scripts allow-same-origin"
          referrerPolicy="no-referrer"
          className="min-h-0 w-full flex-1 border-0 bg-zinc-950"
        />
      ) : (
        <div className="min-h-0 w-full flex-1 bg-zinc-950" />
      )}
      <div className="flex shrink-0 items-center justify-center gap-2 border-t border-zinc-800 px-3 py-1.5 text-xs">
        {notice === "unreachable" && (
          <span className="text-amber-300">
            {"Le simulateur ne s'affiche pas ici."}
          </span>
        )}
        {notice === "starting" && (
          <span className="text-zinc-500">Démarrage du simulateur…</span>
        )}
        <button
          type="button"
          onClick={onOpen}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-zinc-300 hover:bg-zinc-900 hover:text-zinc-100"
        >
          <ExternalLink size={12} className="shrink-0" />
          {"Ouvrir l'iPhone dans le navigateur"}
        </button>
      </div>
    </div>
  );
}
