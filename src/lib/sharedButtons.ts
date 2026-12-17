import {
  MAX_FOLDER_DEPTH,
  type ActionButton,
  type ToolbarButton,
} from "@/types";

/**
 * Strict check of a button tree received from the other machine (the toolbar's
 * and the prompt bar's buttons are shared: `SHARED_SETTINGS`). The store's own
 * loader repairs what it reads (a missing id becomes a fresh one, a bad field
 * a default); here a payload with anything wrong is refused whole, so a
 * malformed one is never half applied. What comes back is rebuilt field by
 * field: nothing but the known fields survives.
 */

/** More than Alexis will ever have: bounds what a bad peer can make us hold. */
const MAX_BUTTONS = 500;
const MAX_TEXT = 100_000;
const MAX_LABEL = 500;
const MAX_KEYS = 32;

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function text(raw: unknown, max: number): string | undefined {
  return typeof raw === "string" && raw.length <= max ? raw : undefined;
}

function action(x: Record<string, unknown>, id: string): ActionButton | null {
  const label = text(x.label, MAX_LABEL);
  const icon = text(x.icon, MAX_LABEL);
  const command = text(x.command, MAX_TEXT);
  if (label === undefined || icon === undefined || command === undefined)
    return null;
  if (typeof x.order !== "number" || !Number.isFinite(x.order)) return null;
  const out: ActionButton = {
    id,
    kind: "action",
    label,
    icon,
    command,
    order: x.order,
  };
  if (x.submit !== undefined) {
    if (typeof x.submit !== "boolean") return null;
    out.submit = x.submit;
  }
  if (x.mode !== undefined) {
    if (x.mode !== "text" && x.mode !== "keys") return null;
    out.mode = x.mode;
  }
  if (x.keys !== undefined) {
    // Raw PTY bytes of a captured shortcut.
    if (
      !Array.isArray(x.keys) ||
      x.keys.length > MAX_KEYS ||
      !x.keys.every(
        (n) =>
          typeof n === "number" && Number.isInteger(n) && n >= 0 && n < 256,
      )
    )
      return null;
    out.keys = x.keys as number[];
  }
  if (x.keysLabel !== undefined) {
    const keysLabel = text(x.keysLabel, MAX_LABEL);
    if (keysLabel === undefined) return null;
    out.keysLabel = keysLabel;
  }
  return out;
}

/**
 * The tree as the store would hold it, or `undefined` when it is not a valid
 * one: not an array, an unknown kind, a missing or mistyped field, a duplicate
 * id, a folder nested deeper than `MAX_FOLDER_DEPTH` allows, or too big.
 */
export function validateButtons(raw: unknown): ToolbarButton[] | undefined {
  const ids = new Set<string>();
  let count = 0;
  const walk = (list: unknown, depth: number): ToolbarButton[] | null => {
    if (!Array.isArray(list)) return null;
    const out: ToolbarButton[] = [];
    for (const item of list) {
      if (!isRecord(item)) return null;
      count += 1;
      if (count > MAX_BUTTONS) return null;
      const id = text(item.id, MAX_LABEL);
      if (!id || ids.has(id)) return null;
      ids.add(id);
      if (item.kind === "action") {
        const a = action(item, id);
        if (!a) return null;
        out.push(a);
      } else if (item.kind === "folder") {
        // A folder at depth `MAX_FOLDER_DEPTH - 1` cannot hold folders, so
        // none may sit below it.
        if (depth >= MAX_FOLDER_DEPTH) return null;
        const label = text(item.label, MAX_LABEL);
        const icon = text(item.icon, MAX_LABEL);
        if (label === undefined || icon === undefined) return null;
        if (typeof item.order !== "number" || !Number.isFinite(item.order))
          return null;
        const children = walk(item.children, depth + 1);
        if (!children) return null;
        out.push({
          id,
          kind: "folder",
          label,
          icon,
          children,
          order: item.order,
        });
      } else {
        return null;
      }
    }
    return out;
  };
  return walk(raw, 0) ?? undefined;
}
