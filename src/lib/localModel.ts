import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { LOCAL_MODEL } from "@/lib/pseudoAccounts";

/**
 * The local model's state as Rust reports it (`local_model.rs`): read once
 * (`local_model_state`), then followed by its `local-model-state` event.
 * Published here so the « Comptes » card, the toolbar's chip and a local
 * chat's lines read the same.
 */

export type LocalModelPhase =
  | "unavailable"
  | "stopped"
  | "starting"
  | "ready"
  | "slow"
  | "error";

export interface LocalModelState {
  state: LocalModelPhase;
  /** Unix ms the current (or failed) start began. */
  startedAt: number | null;
  /** In French: why it is slow, failed or unavailable. */
  message: string | null;
}

/** Rust's event on every change (`local_model::EVENT`). */
const EVENT = "local-model-state";

/** Not read yet: the app has not asked, or is outside Tauri (a preview). */
let model: LocalModelState | null = null;
const listeners = new Set<() => void>();

export function publishLocalModel(next: LocalModelState | null): void {
  if (JSON.stringify(next) === JSON.stringify(model)) return;
  model = next;
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function localModelNow(): LocalModelState | null {
  return model;
}

export function useLocalModel(): LocalModelState | null {
  return useSyncExternalStore(subscribe, localModelNow);
}

/**
 * App: keeps the published state current. The event is listened to first,
 * then the state asked: an answer older than an event heard meanwhile is
 * dropped. Unmounted before `listen` resolves, the listener goes at once
 * (REVIEW.md « Fuite mémoire »).
 */
export function useLocalModelFeed(): void {
  useEffect(() => {
    let alive = true;
    let heard = false;
    let unlisten: (() => void) | undefined;
    void listen<LocalModelState>(EVENT, (e) => {
      if (!alive) return;
      heard = true;
      publishLocalModel(e.payload);
    })
      .then((stop) => {
        if (!alive) {
          stop();
          return;
        }
        unlisten = stop;
        return invoke<LocalModelState>("local_model_state").then((s) => {
          if (alive && !heard) publishLocalModel(s);
        });
      })
      .catch(() => {
        // Outside the app (the preview page), or an older backend.
      });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);
}

/**
 * Stops the server Arkadia started: the next message to a local chat starts
 * it again. Rejects with Rust's word (a server Arkadia did not start, the
 * Lab).
 */
export function stopLocalModel(): Promise<void> {
  return invoke<void>("local_model_stop");
}

/**
 * « Arrêter » of the card or of a local chat's notice: under way while Rust
 * stops it, Rust's refusal kept to be said. Unmounted meanwhile, nothing is
 * set (REVIEW.md « Résultat asynchrone après démontage »).
 */
export function useLocalModelStop(): {
  stop: () => void;
  stopping: boolean;
  failed: string | null;
} {
  const [stopping, setStopping] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const stop = useCallback(() => {
    setStopping(true);
    setFailed(null);
    void stopLocalModel()
      .catch((e: unknown) => {
        if (mounted.current) setFailed(String(e));
      })
      .finally(() => {
        if (mounted.current) setStopping(false);
      });
  }, []);
  return { stop, stopping, failed };
}

/** The server runs, or loads: « Arrêter » has something to stop. */
export function localModelRuns(s: LocalModelState | null): boolean {
  return s?.state === "starting" || s?.state === "ready" || s?.state === "slow";
}

/** Its « État » on the « Comptes » card and in the toolbar's menu. */
export function localModelStateLabel(s: LocalModelState | null): string {
  switch (s?.state) {
    case undefined:
      return "…";
    case "unavailable":
      return s.message ?? "indisponible";
    case "stopped":
      return "en veille, démarre en 1 min environ";
    case "starting":
      return "démarrage…";
    case "ready":
      return "prêt";
    case "slow":
      return "lent : il manquait de la RAM au démarrage";
    case "error":
      return s.message ?? "erreur";
  }
}

/** The local model's tooltip (card, toolbar menu): what it is, where it stands. */
export function localModelTooltip(
  label: string,
  s: LocalModelState | null,
): string {
  return [
    label,
    `${LOCAL_MODEL.fullName}, sur ce PC, sans quota`,
    `État : ${localModelStateLabel(s)}`,
  ].join("\n");
}

/** A local chat's activity line while the model loads. */
export const LOCAL_BOOT_LINE = `Démarrage de ${LOCAL_MODEL.name}… (environ 1 min)`;

/** The foot of a local chat's message held until the model answers (`chatHeld`). */
export const LOCAL_HELD_MARK = `En attente de ${LOCAL_MODEL.name}…`;

/** A local chat's notice while the model runs short of RAM. */
export const LOCAL_SLOW_NOTICE = `${LOCAL_MODEL.name} tourne en mode lent : il manquait de la RAM libre au démarrage. Fermez des onglets, puis arrêtez et relancez le modèle.`;
