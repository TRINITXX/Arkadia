import type { PermissionMode } from "@/lib/chat/chatProtocol";
import { isLocalModel, LOCAL_MODEL } from "@/lib/pseudoAccounts";

/** A folder's last name: a chat's label before Claude names its session. */
export function folderOf(path: string | null | undefined): string {
  return path?.split(/[\\/]/).filter(Boolean).pop() ?? "";
}

/** Shift+Tab's order, as in the terminal. */
export const MODE_CYCLE: PermissionMode[] = [
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "bypassPermissions",
];

const MODE_LABELS: Record<string, string> = {
  default: "Demande avant d'agir",
  acceptEdits: "Modifs acceptées",
  plan: "Mode plan",
  auto: "Auto",
  bypassPermissions: "Sans garde-fou",
  dontAsk: "Sans question",
};

export function modeLabel(mode: string | null): string {
  return mode ? (MODE_LABELS[mode] ?? mode) : "…";
}

export function nextMode(
  mode: string | null,
  cycle: readonly PermissionMode[] = MODE_CYCLE,
): PermissionMode {
  const list = cycle.length > 0 ? cycle : MODE_CYCLE;
  const i = list.indexOf((mode ?? "default") as PermissionMode);
  return list[(i + 1) % list.length];
}

/**
 * The usual ones, before Claude Code ever listed its own. `alias` is what
 * the menu sends: Claude Code runs the family's latest under it, whatever
 * the label says. Mythos goes by its id (`UNLISTED_MODELS`).
 */
export const MODELS: { id: string; alias: string; label: string }[] = [
  { id: "claude-opus-5-5", alias: "opus", label: "Opus 5.5" },
  { id: "claude-sonnet-5-5", alias: "sonnet", label: "Sonnet 5.5" },
  { id: "claude-haiku-5-5", alias: "haiku", label: "Haiku 5.5" },
  { id: "claude-fable-5-2", alias: "fable", label: "Fable 5.2" },
  { id: "claude-mythos-5-2", alias: "claude-mythos-5-2", label: "Mythos 5.2" },
];

/**
 * "Opus 5.5" for `claude-opus-5-5`, `claude-opus-5-5[1m]` or `opus`;
 * « Flash-Next » for the local model's id.
 */
export function modelLabel(model: string | null): string {
  if (!model) return "…";
  if (isLocalModel(model)) return LOCAL_MODEL.name;
  const base = model.replace(/\[.*\]$/, "");
  const known = MODELS.find((m) => m.id === base || m.alias === base);
  if (known) return known.label;
  // Antigravity models before the server's `models` event arrives (e.g. asleep).
  if (/^gemini-/i.test(base)) {
    return base
      .replace(/^gemini-pro-orchestrator(?:-(.+))?$/i, (_, s) =>
        s
          ? `Orchestrator (${s[0].toUpperCase()}${s.slice(1)})`
          : "Orchestrator",
      )
      .replace(
        /^gemini-([\d.]+)-([a-z]+)$/i,
        (_, v, n) => `Gemini ${v} ${n[0].toUpperCase()}${n.slice(1)}`,
      );
  }
  const family = /(opus|sonnet|haiku|fable|mythos)/i.exec(base)?.[1];
  return family
    ? family[0].toUpperCase() + family.slice(1).toLowerCase()
    : base;
}

/** "1 min 12 s" / "45 s". */
export function elapsedLabel(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60
    ? `${s} s`
    : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

/** "4,2 k" past a thousand. */
export function tokensLabel(n: number): string {
  if (n < 1000) return String(n);
  // « 1 M », never « 1000,0 k » (the user's ask of 01/11/2026).
  if (n < 999_950) return `${(n / 1000).toFixed(1).replace(".", ",")} k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "").replace(".", ",")} M`;
}

/**
 * Time left before an epoch-seconds reset, whole minutes down as the
 * terminal's "2hr 15m": "2 h 15 min", "45 min", "< 1 min"; null once past.
 */
export function resetLabel(epochSeconds: number, now: number): string | null {
  const ms = epochSeconds * 1000 - now;
  if (ms <= 0) return null;
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "< 1 min";
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/** Claude Code's fast mode: on, or paused after a usage limit. */
type FastMode = "on" | "cooldown" | null;

/** Fast mode kept in sight by the session's button: « ↯ rapide », « ↯ en pause ». */
export function fastModeLabel(fast: FastMode): string | null {
  if (!fast) return null;
  return `↯ ${fast === "on" ? "rapide" : "en pause"}`;
}

/** Its line in the session's menu (the model's sheet on the iPhone). */
export function fastModeLine(fast: FastMode): string | null {
  if (!fast) return null;
  return fast === "on"
    ? "↯ Mode rapide activé (/fast pour l'arrêter)"
    : "↯ Mode rapide en pause après une limite d'usage";
}
