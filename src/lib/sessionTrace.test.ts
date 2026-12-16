import { describe, expect, it } from "vitest";
import { chatTrace } from "./sessionTrace";

describe("chatTrace", () => {
  it("names a terminal pane", () => {
    expect(chatTrace(undefined)).toBe("terminal");
  });

  it("names the session a chat resumes, asleep or not", () => {
    expect(chatTrace({ cwd: "C:\\p", resume: "s-1" })).toBe("chat resume=s-1");
    expect(chatTrace({ cwd: "C:\\p", resume: "s-1", asleep: true })).toBe(
      "chat resume=s-1",
    );
  });

  it("tells an asleep chat from a new one and a continued one", () => {
    expect(chatTrace({ cwd: "C:\\p", asleep: true })).toBe("chat asleep");
    expect(chatTrace({ cwd: "C:\\p" })).toBe("chat new");
    expect(chatTrace({ cwd: "C:\\p", continue: true })).toBe("chat continue");
  });
});
