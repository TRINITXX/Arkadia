import { describe, expect, it } from "vitest";
import { validateButtons } from "@/lib/sharedButtons";
import type { ToolbarButton } from "@/types";

function act(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    kind: "action",
    label: id,
    icon: "play",
    command: `run ${id}`,
    order: 0,
    ...extra,
  };
}

function folder(id: string, children: unknown[], order = 0) {
  return { id, kind: "folder", label: id, icon: "folder", children, order };
}

/** `levels` folders nested one in the other, an action at the bottom. */
function nested(levels: number): unknown[] {
  let list: unknown[] = [act("leaf")];
  for (let i = levels; i > 0; i--) list = [folder(`f${i}`, list)];
  return list;
}

describe("validateButtons", () => {
  it("accepts a tree as the store holds it, folders and prompt modes included", () => {
    const tree = [
      act("a", { submit: true }),
      act("k", { mode: "keys", keys: [27, 91, 90], keysLabel: "Shift+Tab" }),
      folder("f", [act("b"), folder("g", [act("c", { mode: "text" })])], 1),
    ];
    expect(validateButtons(tree)).toEqual(tree);
    expect(validateButtons([])).toEqual([]);
  });

  it("rebuilds each button: unknown fields do not survive", () => {
    const out = validateButtons([
      act("a", { cwd: "/etc", extra: { x: 1 } }),
      { ...folder("f", [act("b")]), open: true },
    ]) as ToolbarButton[];
    expect(Object.keys(out[0]).sort()).toEqual([
      "command",
      "icon",
      "id",
      "kind",
      "label",
      "order",
    ]);
    expect(out[1]).not.toHaveProperty("open");
  });

  it("refuses anything that is not an array of buttons", () => {
    for (const bad of [undefined, null, "x", 3, {}, [null], [3], ["a"], [[]]])
      expect(validateButtons(bad)).toBeUndefined();
  });

  it("refuses an unknown kind and a mistyped or missing field, whole", () => {
    const bad: unknown[] = [
      act("a", { kind: "link" }),
      act("a", { kind: undefined }),
      act("a", { id: 7 }),
      act("a", { id: "" }),
      act("a", { label: 1 }),
      act("a", { icon: null }),
      act("a", { command: ["x"] }),
      act("a", { order: "1" }),
      act("a", { order: Number.NaN }),
      act("a", { submit: "yes" }),
      act("a", { mode: "macro" }),
      act("a", { keys: "esc" }),
      act("a", { keys: [27, "x"] }),
      act("a", { keys: [256] }),
      act("a", { keys: [1.5] }),
      act("a", { keysLabel: 3 }),
      folder("f", "none" as unknown as unknown[]),
      folder("f", [act("b", { command: 4 })]),
      { ...folder("f", []), label: undefined },
    ];
    for (const one of bad) expect(validateButtons([one])).toBeUndefined();
    // One bad button spoils the lot: nothing is half applied.
    expect(
      validateButtons([act("ok"), act("b", { order: "x" })]),
    ).toBeUndefined();
  });

  it("refuses a duplicate id, anywhere in the tree", () => {
    expect(validateButtons([act("a"), act("a")])).toBeUndefined();
    expect(
      validateButtons([act("a"), folder("f", [act("a")])]),
    ).toBeUndefined();
  });

  it("keeps the folder depth the editor allows, and no more", () => {
    // Folders at depths 0, 1 and 2 (`MAX_FOLDER_DEPTH` is 3), actions below.
    expect(validateButtons(nested(3))).toBeDefined();
    expect(validateButtons(nested(4))).toBeUndefined();
  });

  it("refuses a payload far bigger than anyone's buttons", () => {
    const many = Array.from({ length: 501 }, (_, i) => act(`a${i}`));
    expect(validateButtons(many)).toBeUndefined();
    expect(validateButtons(many.slice(0, 500))).toBeDefined();
    expect(
      validateButtons([act("a", { command: "x".repeat(100_001) })]),
    ).toBeUndefined();
  });
});
