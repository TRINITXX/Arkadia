import { describe, expect, it } from "vitest";
import { newTabId } from "@/lib/tabId";

describe("newTabId", () => {
  it("keeps pc1's ids as they were", () => {
    expect(newTabId(false)).toMatch(/^tab-\d+-[a-z0-9]+$/);
  });

  it("prefixes the Mac's ids with mac-", () => {
    expect(newTabId(true)).toMatch(/^mac-tab-\d+-[a-z0-9]+$/);
  });

  it("never repeats an id", () => {
    const ids = new Set(Array.from({ length: 50 }, () => newTabId(true)));
    expect(ids.size).toBe(50);
  });
});
