import type { ChatItem } from "@/lib/chat/chatState";
import { isVisualTool, visualInput, visualPhase } from "@/lib/chat/chatVisual";

/** Where a `show_visual` call stands among the versions of one visual. */
export interface VisualVersion {
  /** 1 for a new visual, the replaced call's + 1 for an update. */
  version: number;
  /** The call that replaced this one (a later `show_visual` with `updates`). */
  replacedBy?: string;
}

/**
 * Each `show_visual` call's version. A call with `updates` = T replaces the
 * last earlier call that nothing replaced yet and whose chain of versions
 * carried the title T (Claude may name any of them); with no such call it is
 * a new visual. Only a shown call replaces: one still checked may end broken,
 * and a broken call (`visualPhase`) replaces nothing and is replaced by
 * nothing, since Claude sends the fixed page with the same `updates`.
 * Calls not in the map are version 1.
 */
export function visualVersions(
  items: readonly ChatItem[],
): Map<string, VisualVersion> {
  const versions = new Map<string, VisualVersion>();
  /** Each call kept, with every title its chain of versions carried. */
  const live: { id: string; titles: string[] }[] = [];
  for (const item of items) {
    if (item.kind !== "tool" || !isVisualTool(item.name)) continue;
    const phase = visualPhase(item);
    if (phase === "broken") continue;
    const { title } = visualInput(item);
    const target =
      phase === "shown" && typeof item.input.updates === "string"
        ? item.input.updates.trim()
        : "";
    let version = 1;
    let titles = [title];
    for (let i = live.length - 1; target && i >= 0; i--) {
      const prev = versions.get(live[i].id);
      if (!live[i].titles.includes(target) || !prev || prev.replacedBy)
        continue;
      versions.set(live[i].id, { ...prev, replacedBy: item.id });
      version = prev.version + 1;
      titles = [...live[i].titles, title];
      break;
    }
    versions.set(item.id, { version });
    live.push({ id: item.id, titles });
  }
  return versions;
}
