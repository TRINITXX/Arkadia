import { useState } from "react";
import { ExternalLink, RotateCw, X } from "lucide-react";
import { ArtifactTabRow } from "@/components/artifact-tab-row";
import { ClientSimulatorFrame } from "@/client/client-simulator-frame";
import type { ClientArtifactsApi } from "@/client/useClientArtifacts";
import { usePanelWidth } from "@/client/usePanelWidth";
import {
  SIMULATOR_URL,
  simulatorPanelWidth,
  simulatorUrl,
} from "@/lib/artifactTabs";
import { openUrl } from "@/lib/bridge";

const iconButton =
  "flex size-7 shrink-0 items-center justify-center rounded text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100";

/** serve-sim's own page on the Mac, on device `udid` (else its own). */
function openSimulator(udid: string | undefined): void {
  void openUrl(simulatorUrl(SIMULATOR_URL, udid)).catch(() => {});
}

/**
 * pc1's artifact panel on the Mac page, with the desktop's look
 * (`ArtifactPanel`). A claude.ai page lives in pc1's own window per
 * account: here it opens in the browser. Chrome and OpenCLI run on pc1:
 * their tabs only say so. The iPhone's simulator runs on the Mac: shown in
 * a frame, kept loaded while its tab is in the panel.
 */
export function ClientArtifactPanel({
  artifacts,
}: {
  artifacts: ClientArtifactsApi;
}) {
  const { items, active, select, openPage, close, closePanel } = artifacts;
  const { width, onResizeStart } = usePanelWidth();
  const [simulatorAttempt, setSimulatorAttempt] = useState(0);
  const showsSimulator = active?.kind === "simulator";
  // The simulator on screen, else the panel's first, kept loaded.
  const simulator = showsSimulator
    ? active
    : items.find((i) => i.kind === "simulator");
  const simulatorUdid = simulator?.udid;
  // As on pc1 (`ArtifactPanel`): narrowed to the device while it shows.
  const fixedWidth = showsSimulator
    ? simulatorPanelWidth(active?.title ?? null)
    : null;

  return (
    <div
      style={{ width: fixedWidth ?? width }}
      className="flex shrink-0 bg-zinc-950"
    >
      {fixedWidth === null ? (
        <div
          onPointerDown={onResizeStart}
          className="w-1.5 shrink-0 cursor-col-resize border-l border-zinc-800 hover:bg-zinc-700"
          title="Glisser pour changer la largeur"
        />
      ) : (
        <div
          className="w-1.5 shrink-0 border-l border-zinc-800"
          title="Largeur ajustée au simulateur"
        />
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-zinc-800 px-2">
          <ArtifactTabRow
            items={items}
            activeKey={active?.key}
            onSelect={select}
            onClose={close}
          />
          {showsSimulator && (
            <>
              <button
                type="button"
                onClick={() => setSimulatorAttempt((n) => n + 1)}
                className={iconButton}
                title="Recharger"
                aria-label="Recharger le simulateur"
              >
                <RotateCw size={14} />
              </button>
              <button
                type="button"
                onClick={() => openSimulator(simulatorUdid)}
                className={iconButton}
                title="Ouvrir dans le navigateur"
                aria-label="Ouvrir le simulateur dans le navigateur"
              >
                <ExternalLink size={14} />
              </button>
            </>
          )}
          {active?.kind === "page" && (
            <button
              type="button"
              onClick={() => openPage(active)}
              className={iconButton}
              title="Ouvrir dans le navigateur"
              aria-label="Ouvrir l'artefact dans le navigateur"
            >
              <ExternalLink size={14} />
            </button>
          )}
          <button
            type="button"
            onClick={closePanel}
            className={iconButton}
            title="Fermer le panneau (sur pc1 aussi)"
            aria-label="Fermer le panneau d'artefacts"
          >
            <X size={14} />
          </button>
        </div>
        <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center text-xs text-zinc-500">
          {simulator && (
            // Hidden, not unmounted, behind another tab: the stream goes on.
            <div className={showsSimulator ? "absolute inset-0" : "hidden"}>
              <ClientSimulatorFrame
                attempt={simulatorAttempt}
                udid={simulatorUdid}
                onOpen={() => openSimulator(simulatorUdid)}
              />
            </div>
          )}
          {active?.kind === "page" && (
            <>
              <p>{"Cet artefact s'affiche sur pc1, pas dans cette page."}</p>
              <button
                type="button"
                onClick={() => openPage(active)}
                className="mt-3 flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:border-zinc-700 hover:bg-zinc-800"
              >
                <ExternalLink size={12} className="shrink-0" />
                Ouvrir dans le navigateur
              </button>
            </>
          )}
          {active?.kind === "chrome" && (
            <p>
              {
                "Chrome tourne sur pc1 : sa fenêtre ne s'affiche pas sur le Mac."
              }
            </p>
          )}
          {active?.kind === "opencli" && (
            <p>
              {
                "La fenêtre d'OpenCLI (X / Reddit) tourne sur pc1 : elle ne s'affiche pas sur le Mac."
              }
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
