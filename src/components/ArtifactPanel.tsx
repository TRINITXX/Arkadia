import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Store } from "@tauri-apps/plugin-store";
import {
  ExternalLink,
  RotateCw,
  Scissors,
  TriangleAlert,
  X,
} from "lucide-react";
import { ArtifactTabRow } from "@/components/artifact-tab-row";
import { MAC_CHROME_TEXT, MacChromeView } from "@/components/mac-chrome-view";
import { Pc1ChromeView } from "@/components/pc1-chrome-view";
import {
  SIMULATOR_URL,
  isChrome,
  isMacChrome,
  isOpenCli,
  isPc1Chrome,
  liveMacChrome,
  MAC_CHROME_NONE,
  isSimulator,
  opencliText,
  parseSimulatorWidths,
  SIMULATOR_WIDTH_MIN,
  simulatorKind,
  simulatorPanelWidth,
  simulatorUnreachableText,
  simulatorUrl,
  type ArtifactItem,
  type SimulatorKind,
} from "@/lib/artifactTabs";
import { openUrl } from "@/lib/bridge";
import { useAnyOverlayOpen } from "@/lib/overlays";
import { isMacOS } from "@/lib/platform";
import { useArtifactSnip } from "@/lib/useArtifactSnip";
import { useSimulatorReady } from "@/lib/useSimulatorReady";

/** Own store file: the main saveState() never rewrites it. */
const STORE_FILE = "artifact-panel.json";
const KEY_WIDTH = "width";
/** The widths dragged while the simulator shows, one per device kind. */
const KEY_SIMULATOR_WIDTHS = "simulatorWidths";
const WIDTH_DEFAULT = 560;
const WIDTH_MIN = 360;
/** Share of the window the panel may take, so the terminals stay usable. */
const WIDTH_MAX_SHARE = 0.7;

function clampWidth(
  w: unknown,
  min: number = WIDTH_MIN,
  windowWidth: number = window.innerWidth,
): number {
  const max = Math.round(windowWidth * WIDTH_MAX_SHARE);
  const wanted =
    typeof w === "number" && Number.isFinite(w) ? w : WIDTH_DEFAULT;
  return Math.max(min, Math.min(max, Math.round(wanted)));
}

/** The panel body in physical pixels: where the native webview is laid. */
function bodyBounds(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  return {
    x: Math.round(r.left * dpr),
    y: Math.round(r.top * dpr),
    width: Math.round(r.width * dpr),
    height: Math.round(r.height * dpr),
  };
}

function placeWebview(el: HTMLElement): void {
  const bounds = bodyBounds(el);
  void invoke("artifact_view_place", { bounds }).catch(() => {});
  // A pane's Chrome window lies on the same body (`chrome_view.rs`).
  void invoke("chrome_view_place", { bounds }).catch(() => {});
}

/** What `chrome_view_show` reports once the window is on the body. */
export interface ChromeShown {
  profile: string;
  steered: boolean;
}

/** The nonce each artifact was last shown with: a newer one reloads its page.
 *  Module-wide, so it outlives the panel leaving with its tab (keys are unique
 *  for the app's lifetime). */
const shownNonce = new Map<string, number>();

/** The address each simulator window was last shown on: another device
 *  named since reloads it on that one. */
const shownSimulator = new Map<string, string>();

interface ArtifactPanelProps {
  /** The artifacts of the active Arkadia tab, one tab of the panel each. */
  items: ArtifactItem[];
  activeKey: string;
  onSelect: (key: string) => void;
  onCloseItem: (key: string) => void;
  /** Closes the panel: the artifact on screen stays loaded, hidden. */
  onCloseAll: () => void;
  /** The panel's width once settled (not on every step of a drag). */
  onWidthChange: (width: number) => void;
  /** A region of the artifact is on the clipboard: paste it in Claude. */
  onSnipped: () => void;
  onSnipFailed: (message: string) => void;
  /** A pane's Chrome window came on the body (its profile, its steering). */
  onChromeShown: (key: string, shown: ChromeShown) => void;
  /** The « X / Reddit » tab OpenCLI's window shows in (`useOpenCliPanel`). */
  opencliOwner: string | null;
}

/**
 * The claude.ai artifacts of the active tab, docked beside the terminals.
 * Each page is a separate borderless window (`artifact_view.rs`) laid over
 * the empty body below the tabs; React only reserves that room and reports
 * where it is.
 */
export function ArtifactPanel({
  items,
  activeKey,
  onSelect,
  onCloseItem,
  onCloseAll,
  onWidthChange,
  onSnipped,
  onSnipFailed,
  onChromeShown,
  opencliOwner,
}: ArtifactPanelProps) {
  // The settled widths: the other tabs', and the simulator's per device kind.
  const [width, setWidth] = useState(() => clampWidth(undefined));
  const [simulatorWidths, setSimulatorWidths] = useState<
    Partial<Record<SimulatorKind, number>>
  >({});
  // The width on screen while a drag is going on, else null.
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  // Re-renders the clamp when the window resizes.
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);
  const [error, setError] = useState<string | null>(null);
  // Bumped by the reload button of the simulator tab: its page starts over.
  const [simulatorAttempt, setSimulatorAttempt] = useState(0);
  // Set by that button only: a remount or another panel's attempt is no reload.
  const simulatorReload = useRef(false);
  const simulatorWidthsRef = useRef(simulatorWidths);
  const bodyRef = useRef<HTMLDivElement>(null);
  const hidden = useAnyOverlayOpen();
  const active = items.find((i) => i.key === activeKey) ?? items[0];
  const simulator = useSimulatorReady(isSimulator(active), simulatorAttempt);
  // serve-sim's page on the device the tab shows.
  const simulatorPage = simulatorUrl(SIMULATOR_URL, active?.udid);
  // The simulator on screen: its width is the one dragged for its device
  // kind, else the device's own; the width of the other tabs stays theirs.
  const simulatorTitle = active?.title ?? null;
  const kind = isSimulator(active) ? simulatorKind(simulatorTitle) : null;
  const settledWidth =
    kind === null
      ? clampWidth(width, WIDTH_MIN, windowWidth)
      : clampWidth(
          simulatorWidths[kind] ?? simulatorPanelWidth(simulatorTitle),
          SIMULATOR_WIDTH_MIN,
          windowWidth,
        );
  const shownWidth = dragWidth ?? settledWidth;
  const {
    snipping,
    src: snipSrc,
    region: snipRegion,
    toggle: toggleSnip,
    imageRef: snipImageRef,
    layerHandlers: snipLayerHandlers,
  } = useArtifactSnip(active?.key, onSnipped, onSnipFailed);

  useEffect(() => {
    onWidthChange(settledWidth);
  }, [settledWidth, onWidthChange]);

  // Widths: load once.
  useEffect(() => {
    let alive = true;
    Store.load(STORE_FILE, { autoSave: false, defaults: {} })
      .then(async (s) => ({
        w: await s.get<unknown>(KEY_WIDTH),
        sim: await s.get<unknown>(KEY_SIMULATOR_WIDTHS),
      }))
      .then(({ w, sim }) => {
        if (!alive) return;
        if (w !== undefined) setWidth(clampWidth(w));
        const widths = parseSimulatorWidths(sim);
        simulatorWidthsRef.current = widths;
        setSimulatorWidths(widths);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Put the active artifact on screen once the body is laid out: built the
  // first time, reloaded when Claude published it again, else as it was left.
  const activeItemKey = active?.key;
  const activeNonce = active?.nonce;
  const activeMacDevice = active?.macDevice;
  // macOS: Claude's Chrome of this Mac, live in the body (`mac_chrome`),
  // for the Mac's own sessions. pc1's sessions paired with it (the pairing
  // lot, over the peer link) will come through the same `macDevice`.
  const liveMacDevice = liveMacChrome(active, isMacOS);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el || !active) return;
    setError(null);
    if (isSimulator(active)) {
      // serve-sim's page in an artifact window, never an iframe of this page:
      // a frame of localhost would reach Arkadia's commands (REVIEW.md
      // « Contenu distant »). Shown once serve-sim answers.
      void invoke("chrome_view_hide").catch(() => {});
      if (simulator !== "ready") {
        void invoke("artifact_view_hide_all").catch(() => {});
        return;
      }
      // The reload button, or another device: the stream starts over.
      const last = shownSimulator.get(active.key);
      shownSimulator.set(active.key, simulatorPage);
      const reload =
        simulatorReload.current ||
        (last !== undefined && last !== simulatorPage);
      simulatorReload.current = false;
      let current = true;
      invoke("artifact_view_show", {
        key: active.key,
        url: simulatorPage,
        account: "",
        bounds: bodyBounds(el),
        reload,
        hidden,
      })
        .then(() => {
          if (current && el.isConnected) placeWebview(el);
        })
        .catch((e) => {
          if (current) setError(String(e));
        });
      return () => {
        current = false;
      };
    }
    if (isOpenCli(active)) {
      // OpenCLI's window, laid by Rust only in its owner's tab: no launch.
      void invoke("artifact_view_hide_all").catch(() => {});
      // macOS: filmed in the body instead (`MacChromeView opencli`).
      if (isMacOS) return;
      void invoke("opencli_view_show", {
        key: active.key,
        bounds: bodyBounds(el),
        hidden,
      })
        .then(() => {
          if (el.isConnected) placeWebview(el);
        })
        .catch(() => {});
      return;
    }
    if (isMacChrome(active)) {
      // Claude browses in the Mac's Chrome (lot 9d): pc1 has no window to
      // show, the body says so.
      void invoke("artifact_view_hide_all").catch(() => {});
      void invoke("chrome_view_hide").catch(() => {});
      return;
    }
    if (isMacOS && active.kind === "chrome") {
      // macOS: no Chrome window to lay on the body (`chrome_view` is
      // Windows'): the body says so until a session browses here. A pc1
      // pane's shows pc1's window filmed (`Pc1ChromeView`, lot 10).
      void invoke("artifact_view_hide_all").catch(() => {});
      void invoke("chrome_view_hide").catch(() => {});
      return;
    }
    if (isChrome(active)) {
      // A pane's real Chrome window instead of a page (launched on the
      // first show). The artifact windows step aside.
      void invoke("artifact_view_hide_all").catch(() => {});
      const key = active.key;
      // The launch can take seconds: by then the panel may show another
      // item, or be gone.
      let current = true;
      invoke<ChromeShown>("chrome_view_show", {
        key,
        account: active.accountId,
        bounds: bodyBounds(el),
        hidden,
      })
        .then((shown) => {
          onChromeShown(key, shown);
          if (current && el.isConnected) placeWebview(el);
        })
        .catch((e) => {
          if (current) setError(String(e));
        });
      return () => {
        current = false;
      };
    }
    void invoke("chrome_view_hide").catch(() => {});
    const last = shownNonce.get(active.key);
    shownNonce.set(active.key, active.nonce);
    invoke("artifact_view_show", {
      key: active.key,
      url: active.url,
      account: active.accountId,
      bounds: bodyBounds(el),
      reload: last !== undefined && last !== active.nonce,
      hidden,
    })
      // The panel may have moved while the window was being built.
      .then(() => placeWebview(el))
      .catch((e) => setError(String(e)));
    // Keyed on the artifact and its nonce only: a title change is no reload.
    // The simulator also waits on serve-sim and its reload button, and
    // follows its device; a Chrome tab follows its machine (the Mac's or
    // pc1's window, same key).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeItemKey,
    activeNonce,
    activeMacDevice,
    simulator,
    simulatorAttempt,
    simulatorPage,
  ]);

  // The panel leaves the screen with its tab: the pages hide and stay as
  // they are, for when the tab comes back.
  useEffect(
    () => () => {
      void invoke("artifact_view_hide_all").catch(() => {});
      void invoke("chrome_view_hide").catch(() => {});
    },
    [],
  );

  // Keep the page on the body as the window or the panel resizes, or the
  // window moves to a screen of another scale (no resize fires then).
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const place = () => placeWebview(el);
    const onWindowResize = () => {
      setWidth((w) => clampWidth(w));
      setWindowWidth(window.innerWidth);
      place();
    };
    const observer = new ResizeObserver(place);
    observer.observe(el);
    window.addEventListener("resize", onWindowResize);
    let scaleQuery: MediaQueryList | null = null;
    const onScale = () => {
      place();
      watchScale();
    };
    const watchScale = () => {
      scaleQuery?.removeEventListener("change", onScale);
      scaleQuery = window.matchMedia(
        `(resolution: ${window.devicePixelRatio}dppx)`,
      );
      scaleQuery.addEventListener("change", onScale);
    };
    watchScale();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", onWindowResize);
      scaleQuery?.removeEventListener("change", onScale);
    };
  }, []);

  // Width resize from the left strip. Pointer capture keeps the drag alive
  // when the cursor crosses the artifact window; a lost capture (Alt+Tab
  // mid-drag) ends it like a release.
  const onResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = settledWidth;
    const min = kind === null ? WIDTH_MIN : SIMULATOR_WIDTH_MIN;
    const dragged = kind;
    let latest = startWidth;
    const onMove = (ev: PointerEvent) => {
      latest = clampWidth(startWidth + (startX - ev.clientX), min);
      setDragWidth(latest);
    };
    // A release also loses the capture: the second call finds nothing to do.
    let done = false;
    const onUp = () => {
      if (done) return;
      done = true;
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("lostpointercapture", onUp);
      setDragWidth(null);
      if (latest === startWidth) return;
      let key = KEY_WIDTH;
      let value: unknown = latest;
      if (dragged === null) {
        setWidth(latest);
      } else {
        const next = { ...simulatorWidthsRef.current, [dragged]: latest };
        simulatorWidthsRef.current = next;
        setSimulatorWidths(next);
        key = KEY_SIMULATOR_WIDTHS;
        value = next;
      }
      Store.load(STORE_FILE, { autoSave: false, defaults: {} })
        .then(async (s) => {
          await s.set(key, value);
          await s.save();
        })
        .catch(() => {});
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("lostpointercapture", onUp);
  };

  const iconButton =
    "flex size-7 shrink-0 items-center justify-center rounded text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100";

  return (
    <div style={{ width: shownWidth }} className="flex shrink-0 bg-zinc-950">
      <div
        onPointerDown={onResizeStart}
        className="w-1.5 shrink-0 cursor-col-resize border-l border-zinc-800 hover:bg-zinc-700"
        title="Glisser pour changer la largeur"
      />
      <div className="flex min-w-0 flex-1 flex-col">
        {/* The tabs and the buttons share the top row. */}
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-zinc-800 px-2">
          {snipping ? (
            <span className="min-w-0 flex-1 truncate px-1 text-xs text-zinc-200">
              Trace la zone. Échap pour annuler.
            </span>
          ) : (
            <ArtifactTabRow
              items={items}
              activeKey={active?.key}
              onSelect={onSelect}
              onClose={onCloseItem}
            />
          )}
          {isSimulator(active) && (
            <>
              <button
                type="button"
                onClick={() => {
                  simulatorReload.current = true;
                  setSimulatorAttempt((n) => n + 1);
                }}
                className={iconButton}
                title="Recharger"
                aria-label="Recharger le simulateur"
              >
                <RotateCw size={14} />
              </button>
              <button
                type="button"
                onClick={() => void openUrl(simulatorPage).catch(() => {})}
                className={iconButton}
                title="Ouvrir dans le navigateur"
                aria-label="Ouvrir le simulateur dans le navigateur"
              >
                <ExternalLink size={14} />
              </button>
            </>
          )}
          {!isChrome(active) && !isSimulator(active) && (
            <>
              {/* Region capture is Windows only (no snapshot of the artifact on the Mac). */}
              {!isMacOS && (
                <button
                  type="button"
                  onClick={() => void toggleSnip()}
                  className={
                    snipping
                      ? `${iconButton} bg-[#d4af37] text-zinc-900 hover:bg-[#d4af37] hover:text-zinc-900`
                      : iconButton
                  }
                  title={
                    snipping
                      ? "Annuler la capture"
                      : "Capturer une zone et la coller dans Claude"
                  }
                  aria-label="Capturer une zone de l'artefact"
                  aria-pressed={snipping}
                >
                  <Scissors size={14} />
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  void invoke("artifact_view_reload").catch(() => {})
                }
                className={iconButton}
                title="Recharger"
                aria-label="Recharger l'artefact"
              >
                <RotateCw size={14} />
              </button>
              <button
                type="button"
                // In the Chrome profile of the artifact's account, else the
                // default browser (`chrome_profile.rs`). Once it opened there,
                // the artifact leaves the panel; on a failure it stays.
                onClick={(e) => {
                  // The second click of a double-click would hit the artifact
                  // that came forward after the first one closed.
                  if (!active || e.detail > 1) return;
                  const { key, url, accountId } = active;
                  void invoke("artifact_open_in_browser", {
                    url,
                    account: accountId,
                  })
                    .then(() => onCloseItem(key))
                    .catch(() => {});
                }}
                className={iconButton}
                title="Ouvrir dans le navigateur et fermer ici"
                aria-label="Ouvrir l'artefact dans le navigateur"
              >
                <ExternalLink size={14} />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={onCloseAll}
            className={iconButton}
            title="Fermer le panneau (l'artefact affiché reste chargé)"
            aria-label="Fermer le panneau d'artefacts"
          >
            <X size={14} />
          </button>
        </div>
        {isChrome(active) && !isMacChrome(active) && active?.note && (
          <div className="flex shrink-0 items-center gap-2 border-b border-zinc-800 bg-amber-950/40 px-3 py-1.5 text-xs text-amber-200">
            <TriangleAlert size={13} className="shrink-0" />
            <span className="min-w-0">{active.note}</span>
          </div>
        )}
        <div
          ref={bodyRef}
          className="relative flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs text-zinc-500"
        >
          {isSimulator(active)
            ? error
              ? `Impossible d'afficher le simulateur : ${error}`
              : simulator === "ready"
                ? "Ouverture du simulateur…"
                : simulator === "unreachable"
                  ? simulatorUnreachableText(isMacOS)
                  : "Démarrage du simulateur…"
            : isOpenCli(active)
              ? isMacOS && active?.key === opencliOwner
                ? null
                : opencliText(active?.key ?? "", opencliOwner)
              : isMacChrome(active)
                ? liveMacDevice
                  ? null
                  : MAC_CHROME_TEXT
                : isPc1Chrome(active)
                  ? null
                  : isMacOS && active?.kind === "chrome"
                    ? MAC_CHROME_NONE
                    : isChrome(active)
                      ? error
                        ? `Impossible d'ouvrir Chrome : ${error}`
                        : "Ouverture de Chrome…"
                      : error
                        ? `Impossible d'afficher l'artefact : ${error}`
                        : "Chargement de l'artefact…"}
          {isMacOS && isPc1Chrome(active) && active?.paneId && (
            <div className="absolute inset-0">
              <Pc1ChromeView key={active.key} paneId={active.paneId} />
            </div>
          )}
          {isMacOS && isOpenCli(active) && active?.key === opencliOwner && (
            <div className="absolute inset-0">
              {/* OpenCLI's window, in Claude's Chrome of this Mac. */}
              <MacChromeView
                opencli
                canFind
                key={active.key}
                viewKey={active.key}
                deviceId=""
              />
            </div>
          )}
          {liveMacDevice && active && (
            <div className="absolute inset-0">
              <MacChromeView
                canFind
                key={active.key}
                viewKey={active.key}
                deviceId={liveMacDevice}
              />
            </div>
          )}
          {/* The artifact, frozen while a region is traced over it. */}
          {snipSrc && (
            <div
              {...snipLayerHandlers}
              className="absolute inset-0 cursor-crosshair touch-none select-none"
            >
              <img
                ref={snipImageRef}
                src={snipSrc}
                alt=""
                draggable={false}
                className="pointer-events-none absolute inset-0 size-full"
              />
              {snipRegion && (
                <div
                  className="pointer-events-none absolute"
                  style={{
                    left: `${snipRegion.x * 100}%`,
                    top: `${snipRegion.y * 100}%`,
                    width: `${snipRegion.width * 100}%`,
                    height: `${snipRegion.height * 100}%`,
                    // Dark dashes edged in white: seen on light and dark pages.
                    outline: "2px dashed #18181b",
                    boxShadow:
                      "0 0 0 3px rgba(255,255,255,0.85), inset 0 0 0 1px rgba(255,255,255,0.85)",
                    background: "rgba(212,175,55,0.12)",
                  }}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
