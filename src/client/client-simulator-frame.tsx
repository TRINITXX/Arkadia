import { ExternalLink } from "lucide-react";
import { simulatorFrameView } from "@/client/clientArtifacts";
import { CLIENT_SIMULATOR_URL, simulatorUrl } from "@/lib/artifactTabs";
import { useSimulatorReady } from "@/lib/useSimulatorReady";

/**
 * The Mac's iOS simulator on the Mac page: serve-sim runs on the Mac itself,
 * so the page frames it on `localhost`, over https (`CLIENT_SIMULATOR_URL`:
 * WebKit refuses an http frame in pc1's https page). Framed here, unlike on
 * pc1's desktop (`ArtifactPanel`): Safari has no Tauri, and the Mac shell
 * holds two harmless commands only (`mac_notify`, `mac_set_badge`, for pc1's
 * page in its main window, `mac/src-tauri/capabilities/pc1.json`; whether a
 * frame reaches them under WebKit is not measured). Sandboxed: no popups,
 * no navigating this page. It mounts once serve-sim answers
 * (`useSimulatorReady`, as the desktop's window opens), the frame's `load`
 * proving nothing: browsers fire it on a failed load too. The link under it
 * opens the simulator in the browser when the frame stays blank. Another
 * device named on pc1 (`udid`) loads the frame again on that one.
 */
export function ClientSimulatorFrame({
  attempt,
  udid,
  onOpen,
}: {
  /** Bumped by the reload button: the wait and the frame start over. */
  attempt: number;
  /** The device pc1's tab shows; absent, serve-sim's own. */
  udid: string | undefined;
  onOpen: () => void;
}) {
  const src = simulatorUrl(CLIENT_SIMULATOR_URL, udid);
  const { mountFrame, notice } = simulatorFrameView(
    useSimulatorReady(true, attempt, CLIENT_SIMULATOR_URL),
  );
  return (
    <div className="flex size-full min-h-0 flex-col">
      {mountFrame ? (
        <iframe
          key={`${attempt}:${src}`}
          src={src}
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
