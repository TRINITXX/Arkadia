import { describe, expect, it } from "vitest";
import type { ToolItem } from "@/lib/chat/chatGroups";
import { VISUAL_TOOL_NAME } from "@/lib/chat/chatVisual";
import { visualVersions } from "@/lib/chat/visualVersions";

const visual = (
  id: string,
  title: string,
  updates?: string,
  patch: Partial<ToolItem> = {},
): ToolItem => ({
  kind: "tool",
  id,
  name: VISUAL_TOOL_NAME,
  input: { html: "<p>x</p>", title, ...(updates ? { updates } : {}) },
  result: { text: "Shown", isError: false },
  ...patch,
});

const broken = { text: "- Script error", isError: true };

describe("visualVersions", () => {
  it("gives a lone visual version 1, replaced by nothing", () => {
    const v = visualVersions([visual("a", "Seuils")]);
    expect(v.get("a")).toEqual({ version: 1 });
  });

  it("makes an update the next version and marks the old one replaced", () => {
    const v = visualVersions([
      visual("a", "Seuils"),
      visual("b", "Seuils", "Seuils"),
    ]);
    expect(v.get("a")).toEqual({ version: 1, replacedBy: "b" });
    expect(v.get("b")).toEqual({ version: 2 });
  });

  it("lets the update carry another title", () => {
    const v = visualVersions([
      visual("a", "Seuils à 30 000 €"),
      visual("b", "Seuils à 60 000 €", " Seuils à 30 000 € "),
    ]);
    expect(v.get("a")?.replacedBy).toBe("b");
    expect(v.get("b")?.version).toBe(2);
  });

  it("chains versions: a third call replaces the second, not the first", () => {
    const v = visualVersions([
      visual("a", "Seuils"),
      visual("b", "Seuils", "Seuils"),
      visual("c", "Seuils", "Seuils"),
    ]);
    expect(v.get("b")).toEqual({ version: 2, replacedBy: "c" });
    expect(v.get("c")).toEqual({ version: 3 });
  });

  it("replaces the last earlier call of that title", () => {
    const v = visualVersions([
      visual("a", "Seuils"),
      visual("b", "Seuils"),
      visual("c", "Seuils", "Seuils"),
    ]);
    expect(v.get("a")).toEqual({ version: 1 });
    expect(v.get("b")?.replacedBy).toBe("c");
  });

  it("treats an update without a match as a new visual", () => {
    const v = visualVersions([
      visual("a", "Seuils"),
      visual("b", "Taux", "Inconnu"),
    ]);
    expect(v.get("a")).toEqual({ version: 1 });
    expect(v.get("b")).toEqual({ version: 1 });
  });

  it("ignores a broken call: it replaces nothing and is replaced by nothing", () => {
    const v = visualVersions([
      visual("a", "Seuils"),
      visual("b", "Seuils", "Seuils", { result: broken }),
      visual("c", "Seuils", "Seuils"),
    ]);
    expect(v.has("b")).toBe(false);
    expect(v.get("a")).toEqual({ version: 1, replacedBy: "c" });
    expect(v.get("c")).toEqual({ version: 2 });
  });

  it("does not let an update replace a broken call", () => {
    const v = visualVersions([
      visual("a", "Seuils", undefined, { result: broken }),
      visual("b", "Seuils", "Seuils"),
    ]);
    expect(v.get("b")).toEqual({ version: 1 });
  });

  it("lets a call still being checked replace nothing yet", () => {
    const v = visualVersions([
      visual("a", "Seuils"),
      visual("b", "Seuils", "Seuils", { result: undefined }),
    ]);
    expect(v.get("a")).toEqual({ version: 1 });
    expect(v.get("b")).toEqual({ version: 1 });
  });

  it("matches any title the chain carried", () => {
    const v = visualVersions([
      visual("a", "Seuils à 30 000 €"),
      visual("b", "Seuils à 60 000 €", "Seuils à 30 000 €"),
      visual("c", "Seuils à 90 000 €", "Seuils à 30 000 €"),
    ]);
    expect(v.get("b")).toEqual({ version: 2, replacedBy: "c" });
    expect(v.get("c")).toEqual({ version: 3 });
  });

  it("only looks at show_visual calls", () => {
    const other: ToolItem = {
      ...visual("a", "Seuils"),
      name: "Read",
    };
    const v = visualVersions([other, visual("b", "Seuils", "Seuils")]);
    expect(v.has("a")).toBe(false);
    expect(v.get("b")).toEqual({ version: 1 });
  });
});
