import { describe, it, expect } from "vitest";
import {
  centeredScrollTop,
  groupPassages,
  holdsAllTerms,
  indexAfterRecount,
  rulerPositions,
  stepIndex,
} from "./usePreviewOccurrences";

describe("centeredScrollTop", () => {
  it("puts the target in the middle of the box", () => {
    expect(
      centeredScrollTop({
        scrollTop: 1000,
        boxTop: 100,
        targetTop: 700,
        targetHeight: 40,
        clientHeight: 400,
      }),
    ).toBe(1000 + 600 - 180);
  });

  it("never goes above the top", () => {
    expect(
      centeredScrollTop({
        scrollTop: 0,
        boxTop: 100,
        targetTop: 120,
        targetHeight: 20,
        clientHeight: 600,
      }),
    ).toBe(0);
  });
});

describe("stepIndex", () => {
  it("moves forward and back", () => {
    expect(stepIndex(1, 1, 5)).toBe(2);
    expect(stepIndex(1, -1, 5)).toBe(0);
  });

  it("loops at both ends", () => {
    expect(stepIndex(4, 1, 5)).toBe(0);
    expect(stepIndex(0, -1, 5)).toBe(4);
  });

  it("stays at zero with no match", () => {
    expect(stepIndex(0, 1, 0)).toBe(0);
  });
});

describe("indexAfterRecount", () => {
  const a = { node: {}, offset: 0 };
  const b = { node: {}, offset: 3 };
  const c = { node: {}, offset: 9 };

  it("follows the match that starts where the current one did", () => {
    // A new match was drawn before the current one: every index shifts.
    expect(indexAfterRecount(b, [a, c, b], 0)).toBe(2);
  });

  it("keeps the same place when the anchor is gone", () => {
    expect(indexAfterRecount(b, [a, c], 1)).toBe(1);
  });

  it("clamps to the last match", () => {
    expect(indexAfterRecount(null, [a, c], 5)).toBe(1);
  });

  it("is zero when nothing is found", () => {
    expect(indexAfterRecount(a, [], 3)).toBe(0);
  });
});

describe("rulerPositions", () => {
  it("returns each top as a share of the content height", () => {
    expect(rulerPositions([0, 250, 1000], 1000)).toEqual([0, 0.25, 1]);
  });

  it("stays within 0..1 and survives an empty column", () => {
    expect(rulerPositions([-5, 2000], 1000)).toEqual([0, 1]);
    expect(rulerPositions([0], 0)).toEqual([0]);
  });
});

describe("holdsAllTerms", () => {
  it("needs every term in the message", () => {
    expect(
      holdsAllTerms("erreur sentry sur la prod", ["sentry", "erreur"]),
    ).toBe(true);
    expect(holdsAllTerms("erreur sur la prod", ["sentry", "erreur"])).toBe(
      false,
    );
  });

  it("holds nothing without terms", () => {
    expect(holdsAllTerms("sentry", [])).toBe(false);
  });
});

describe("groupPassages", () => {
  it("makes one passage per message, however many words it has", () => {
    // Occurrences in reading order, tagged with their message's index.
    expect(groupPassages([2, 2, 2, 5, 7, 7])).toEqual([
      { rowIndex: 2, from: 0, to: 3 },
      { rowIndex: 5, from: 3, to: 4 },
      { rowIndex: 7, from: 4, to: 6 },
    ]);
  });

  it("is empty without an occurrence", () => {
    expect(groupPassages([])).toEqual([]);
  });
});
