import { useEffect, useRef, type RefObject } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  closeArtifactByKey,
  nameSimulator,
  showSimulator,
  simulatorKey,
  type ArtifactChange,
  type ArtifactsByTab,
} from "@/lib/artifactTabs";
import { subscribeStable } from "@/lib/tauriEvents";
import type { Tab } from "@/types";

/**
 * The Mac's iOS simulator (serve-sim) in an « iPhone » tab of the panel. A
 * Bash command that drives it (`ssh mac … simctl`…) asks for it first, from
 * `~/.claude/hooks/simulator-panel.mjs` through the artifact inbox
 * (`simulator-request`, `artifact_inbox.rs`). A pane's tab comes forward by
 * itself the first time only: closed by the user, it stays closed, as Claude
 * in Chrome's does. The tab shows the device the command names (`udid`), and
 * moves to the next one named; a command that names none keeps it
 * (`nameSimulator`). The pane gone, its tab leaves.
 */
export function useSimulatorPanel(
  tabs: Tab[],
  loaded: boolean,
  tabsRef: RefObject<Tab[]>,
  changeArtifacts: (change: (state: ArtifactsByTab) => ArtifactChange) => void,
): void {
  // Panes whose tab came forward by itself since this page loaded.
  const shownOnce = useRef(new Set<string>());

  useEffect(() => {
    const stop = subscribeStable<{
      paneId: string;
      device?: string | null;
      udid?: string | null;
    }>(listen, "simulator-request", ({ paneId, device, udid }) => {
      const tab = tabsRef.current?.find((t) =>
        Object.prototype.hasOwnProperty.call(t.panes, paneId),
      );
      // Another Arkadia's pane (`tauri dev` shares the folder): its own
      // instance answers.
      if (!tab) return;
      const name = device ?? null;
      const named = udid ?? null;
      if (shownOnce.current.has(paneId)) {
        changeArtifacts((state) => ({
          state: nameSimulator(state, paneId, name, named),
          closed: [],
        }));
        return;
      }
      shownOnce.current.add(paneId);
      changeArtifacts((state) => ({
        state: showSimulator(state, tab.id, paneId, name, named),
        closed: [],
      }));
    });
    return stop;
  }, [tabsRef, changeArtifacts]);

  // Whatever closed a pane, it leaves `tabs`: its tab goes.
  useEffect(() => {
    // Before the saved tabs are back, every pane looks gone.
    if (!loaded || shownOnce.current.size === 0) return;
    const live = new Set(tabs.flatMap((t) => Object.keys(t.panes)));
    for (const paneId of [...shownOnce.current]) {
      if (live.has(paneId)) continue;
      shownOnce.current.delete(paneId);
      changeArtifacts((state) =>
        closeArtifactByKey(state, simulatorKey(paneId)),
      );
    }
  }, [tabs, loaded, changeArtifacts]);
}
