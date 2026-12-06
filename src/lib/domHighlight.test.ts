// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectOccurrences } from "@/lib/domHighlight";

beforeEach(() => {
  // The Highlight API is all `collectOccurrences` asks of the page; the walk
  // and the ranges are the real DOM's.
  vi.stubGlobal("CSS", { highlights: { set() {}, delete() {} } });
  vi.stubGlobal("Highlight", class {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

function row(html: string) {
  const el = document.createElement("div");
  el.innerHTML = html;
  document.body.append(el);
  return [{ index: 0, el }];
}

describe("collectOccurrences", () => {
  it("finds a term whatever the accents and the case of the text", () => {
    const found = collectOccurrences(row("Un Écran noir, un ECRAN bleu"), [
      "ecran",
    ]);
    expect(found.map((o) => o.range.toString())).toEqual(["Écran", "ECRAN"]);
  });

  it("keeps the offsets right after a text that held accents", () => {
    const found = collectOccurrences(row("Où l'Œuvre était, la voiture"), [
      "voiture",
    ]);
    expect(found.map((o) => o.range.toString())).toEqual(["voiture"]);
  });

  it("finds nothing without terms", () => {
    expect(collectOccurrences(row("Écran"), [])).toEqual([]);
  });
});
