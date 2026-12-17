import { useRef } from "react";
import ReactDOM from "react-dom/client";
import "@/styles/app.css";
import { Pc1ChromeScreen } from "@/components/pc1-chrome-screen";
import {
  CAPTION_HEIGHT_DIP,
  INITIAL_MIRROR_VIEW,
  type MirrorFrame,
  type MirrorView,
} from "@/lib/pc1ChromeView";

/**
 * Dev-only page (not in the build): the « Chrome de pc1 » tab's screen fed
 * with made-up states and a drawn Chrome window (its caption buttons
 * included, to see them covered), for screenshots without the app. No
 * `?v`: every state in a grid; `?v=live`, `?v=connecting`, `?v=paused`,
 * `?v=locked`, `?v=no-window`, `?v=unreachable`: one alone, full page.
 * Clicks and keys go nowhere (logged in the console).
 */
const variant = new URLSearchParams(window.location.search).get("v");

/** The window's size in DIP, as the Mac asked for it, and pc1's scale. */
const DIP = { width: 900, height: 560 };
const SCALE = 1.25;

/** A light Chrome window, drawn in DIP and sized in pixels at `SCALE`. */
function fakeWindow(): MirrorFrame {
  const { width: w, height: h } = DIP;
  const bar = CAPTION_HEIGHT_DIP;
  const button = (i: number) => w - 46 * (3 - i) - 1;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w * SCALE}" height="${h * SCALE}" viewBox="0 0 ${w} ${h}" font-family="Segoe UI, sans-serif">
  <rect width="${w}" height="${h}" fill="#ffffff"/>
  <rect width="${w}" height="${bar}" fill="#dee1e6"/>
  <path d="M8 ${bar} L8 12 Q8 8 12 8 L228 8 Q232 8 232 12 L232 ${bar} Z" fill="#ffffff"/>
  <circle cx="24" cy="24" r="7" fill="#4285f4"/>
  <text x="38" y="28" font-size="12" fill="#3c4043">Tableau de bord - ARIA Solutions</text>
  <text x="246" y="29" font-size="18" fill="#5f6368">+</text>
  <line x1="${button(0) + 18}" y1="20" x2="${button(0) + 28}" y2="20" stroke="#202124"/>
  <rect x="${button(1) + 18}" y="15" width="10" height="10" fill="none" stroke="#202124"/>
  <path d="M${button(2) + 18} 15 l10 10 M${button(2) + 28} 15 l-10 10" stroke="#202124"/>
  <rect y="${bar}" width="${w}" height="40" fill="#ffffff"/>
  <text x="14" y="${bar + 26}" font-size="16" fill="#5f6368">←  →  ⟳</text>
  <rect x="96" y="${bar + 7}" width="${w - 150}" height="26" rx="13" fill="#f1f3f4"/>
  <text x="114" y="${bar + 24}" font-size="12" fill="#202124">vtc-planner.fr/tableau-de-bord</text>
  <rect y="${bar + 40}" width="${w}" height="1" fill="#dadce0"/>
  <rect x="0" y="${bar + 41}" width="200" height="${h - bar - 41}" fill="#f8f9fa"/>
  <text x="20" y="${bar + 80}" font-size="13" fill="#202124">Courses</text>
  <text x="20" y="${bar + 110}" font-size="13" fill="#5f6368">Chauffeurs</text>
  <text x="20" y="${bar + 140}" font-size="13" fill="#5f6368">Factures</text>
  <text x="230" y="${bar + 84}" font-size="22" fill="#202124">Courses du jour</text>
  <rect x="230" y="${bar + 104}" width="${w - 260}" height="60" rx="8" fill="#e8f0fe"/>
  <rect x="230" y="${bar + 176}" width="${w - 260}" height="60" rx="8" fill="#f1f3f4"/>
  <rect x="230" y="${bar + 248}" width="${w - 260}" height="60" rx="8" fill="#f1f3f4"/>
  <rect x="230" y="${bar + 320}" width="${(w - 260) / 2}" height="36" rx="18" fill="#1a73e8"/>
</svg>`;
  return {
    src: `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`,
    width: w * SCALE,
    height: h * SCALE,
  };
}

const frame = fakeWindow();

interface Sample {
  name: string;
  view: MirrorView;
  connected: boolean;
}

const at = (phase: MirrorView["phase"], shown: MirrorFrame | null) => ({
  ...INITIAL_MIRROR_VIEW,
  phase,
  frame: shown,
});

const SAMPLES: Sample[] = [
  { name: "live", view: at("live", frame), connected: true },
  { name: "connecting", view: INITIAL_MIRROR_VIEW, connected: true },
  { name: "paused", view: at("paused-local", frame), connected: true },
  { name: "locked", view: at("locked", frame), connected: true },
  { name: "no-window", view: at("no-window", null), connected: true },
  { name: "unreachable", view: at("live", frame), connected: false },
];

function Screen({
  sample,
  size,
}: {
  sample: Sample;
  size: { width: number; height: number };
}) {
  const areaRef = useRef<HTMLDivElement>(null);
  return (
    <div style={size} className="border border-zinc-800">
      <Pc1ChromeScreen
        areaRef={areaRef}
        areaSize={size}
        asked={DIP}
        view={sample.view}
        connected={sample.connected}
        input={(event) => console.log("input", event)}
        paste={() => console.log("paste")}
        resume={() => console.log("resume")}
      />
    </div>
  );
}

const alone = SAMPLES.find((s) => s.name === variant);

ReactDOM.createRoot(document.getElementById("root")!).render(
  alone ? (
    <div className="p-4">
      <Screen sample={alone} size={{ width: 960, height: 620 }} />
    </div>
  ) : (
    <div className="grid grid-cols-2 gap-6 p-4 text-xs text-zinc-400">
      {SAMPLES.map((sample) => (
        <div key={sample.name} className="flex flex-col gap-1">
          <span>?v={sample.name}</span>
          <Screen sample={sample} size={{ width: 620, height: 400 }} />
        </div>
      ))}
    </div>
  ),
);
