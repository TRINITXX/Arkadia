import { describe, expect, it } from "vitest";
import {
  hostName,
  hostOf,
  isHostUnreachable,
  newSessionsLabel,
} from "@/lib/hostUi";

describe("hostUi", () => {
  it("names a machine for a sentence", () => {
    expect(hostName("pc1")).toBe("pc1");
    expect(hostName("mac")).toBe("le Mac");
    expect(newSessionsLabel("pc1")).toBe("Nouvelles sessions sur pc1");
    expect(newSessionsLabel("mac")).toBe("Nouvelles sessions sur le Mac");
  });

  it("gives a tab without a host the machine the page runs on", () => {
    expect(hostOf(undefined, false)).toBe("pc1");
    expect(hostOf(undefined, true)).toBe("mac");
    expect(hostOf("mac", false)).toBe("mac");
    expect(hostOf("pc1", true)).toBe("pc1");
  });

  it("greys only the other machine's tabs, and only while the link is down", () => {
    // On pc1.
    expect(isHostUnreachable("mac", false, false)).toBe(true);
    expect(isHostUnreachable("mac", true, false)).toBe(false);
    expect(isHostUnreachable(undefined, false, false)).toBe(false);
    expect(isHostUnreachable("pc1", false, false)).toBe(false);
    // On the Mac.
    expect(isHostUnreachable("pc1", false, true)).toBe(true);
    expect(isHostUnreachable("pc1", true, true)).toBe(false);
    expect(isHostUnreachable("mac", false, true)).toBe(false);
  });
});
