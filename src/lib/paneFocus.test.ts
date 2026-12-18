import { describe, expect, it } from "vitest";
import { terminalMayRefocus } from "@/lib/paneFocus";

const body = {};

describe("terminalMayRefocus", () => {
  it("lets the pane take the keyboard back when nothing else has it", () => {
    const pane = { isConnected: true };
    expect(terminalMayRefocus(pane, body, body)).toBe(true);
    expect(terminalMayRefocus(pane, null, body)).toBe(true);
    expect(terminalMayRefocus(pane, pane, body)).toBe(true);
  });

  it("keeps the keyboard where the user went meanwhile", () => {
    const pane = { isConnected: true };
    // Typing in a local chat while the file went to the other machine.
    expect(terminalMayRefocus(pane, { tag: "textarea" }, body)).toBe(false);
    // The pane's own search box: Enter there is « next hit », not a prompt.
    expect(terminalMayRefocus(pane, { tag: "input" }, body)).toBe(false);
  });

  it("gives nothing to a pane gone from the page", () => {
    expect(terminalMayRefocus({ isConnected: false }, body, body)).toBe(false);
    expect(terminalMayRefocus(null, body, body)).toBe(false);
  });
});
