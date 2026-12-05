import { describe, expect, it } from "vitest";
import {
  bangEnv,
  busyLine,
  CREDITS_MODEL,
  modelBusy,
  pseudoAccount,
  sessionArgs,
  sessionModel,
  strayModel,
  WAITING_QUIET_MS,
} from "@chat-server/pseudoAccount";
import { AT_REST } from "@chat-server/sleep";

const env = { ANTHROPIC_MODEL: "qwen-local" };
const api = pseudoAccount("api", env);
const local = pseudoAccount("local", env);
const main = pseudoAccount("main", env);

describe("a chat server on the API credits", () => {
  it("runs Opus 5.5 whatever the pane asked, and no Chrome", () => {
    expect(sessionModel(api, "fable")).toBe(CREDITS_MODEL);
    expect(sessionModel(api, undefined)).toBe(CREDITS_MODEL);
    expect(sessionModel(main, "fable")).toBe("fable");
    expect(sessionModel(pseudoAccount(null, {}), undefined)).toBeUndefined();
    expect(sessionArgs(api)).not.toHaveProperty("chrome");
    expect(sessionArgs(pseudoAccount("1e37cada", env))).toHaveProperty(
      "chrome",
      null,
    );
    expect(sessionArgs(api)).toHaveProperty("thinking-display", "summarized");
  });

  it("brings a session switched off Opus 5.5 back to it, on the credits only", () => {
    expect(strayModel(api, "claude-fable-5-2")).toBe(CREDITS_MODEL);
    expect(strayModel(api, "claude-sonnet-5-5")).toBe(CREDITS_MODEL);
    expect(strayModel(api, CREDITS_MODEL)).toBeNull();
    expect(strayModel(api, `${CREDITS_MODEL}[1m]`)).toBeNull();
    expect(strayModel(main, "claude-fable-5-2")).toBeNull();
  });

  it("never hands the key to a `!` command", () => {
    for (const pseudo of [api, main, local]) {
      expect(
        bangEnv(pseudo, { ANTHROPIC_API_KEY: "sk-ant-x", PATH: "C:/bin" }),
      ).toEqual({ PATH: "C:/bin" });
    }
  });
});

describe("a chat server on the local model", () => {
  it("runs the model Rust named whatever the pane asked, and no Chrome", () => {
    expect(local).toEqual({ kind: "local", model: "qwen-local" });
    expect(sessionModel(local, "fable")).toBe("qwen-local");
    expect(sessionModel(local, undefined)).toBe("qwen-local");
    expect(sessionArgs(local)).not.toHaveProperty("chrome");
    expect(sessionArgs(local)).toHaveProperty("thinking-display", "summarized");
    // No model named: the pane's, which Rust's aliases send to the local one.
    const unnamed = pseudoAccount("local", {});
    expect(unnamed).toEqual({ kind: "local", model: null });
    expect(sessionModel(unnamed, "opus")).toBe("opus");
    expect(sessionArgs(unnamed)).not.toHaveProperty("chrome");
  });

  it("brings a session switched off the local model back to it", () => {
    expect(strayModel(local, "claude-fable-5-2")).toBe("qwen-local");
    expect(strayModel(local, CREDITS_MODEL)).toBe("qwen-local");
    expect(strayModel(local, "qwen-local")).toBeNull();
    expect(strayModel(local, "qwen-local[1m]")).toBeNull();
    expect(strayModel(local, undefined)).toBeNull();
    expect(
      strayModel(pseudoAccount("local", {}), "claude-fable-5-2"),
    ).toBeNull();
  });

  /** What `local_model::claude_env` adds to the local chat server's env. */
  const serverEnv = {
    ANTHROPIC_BASE_URL: "http://127.0.0.1:8086",
    ANTHROPIC_AUTH_TOKEN: "local",
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: "262144",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32768",
    ANTHROPIC_MODEL: "qwen-local",
    ANTHROPIC_SMALL_FAST_MODEL: "qwen-local",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "qwen-local",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "qwen-local",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "qwen-local",
    ANTHROPIC_DEFAULT_FABLE_MODEL: "qwen-local",
    CLAUDE_CODE_SUBAGENT_MODEL: "qwen-local",
  };

  it("leaves a `claude` typed in a `!` command on the subscription", () => {
    const shell = { PATH: "C:/bin", ARKADIA_PANE_ID: "p1" };
    expect(bangEnv(local, { ...serverEnv, ...shell })).toEqual(shell);
    // Elsewhere, the user's own settings stay.
    expect(bangEnv(main, { ...serverEnv, ...shell })).toEqual({
      ...serverEnv,
      ...shell,
    });
  });

  it("holds the model up while a chat works, not while it waits on the user", () => {
    const chat = (facts: Partial<typeof AT_REST>, quietMs = 0) => ({
      facts: { ...AT_REST, ...facts },
      quietMs,
    });
    const long = WAITING_QUIET_MS;
    expect(modelBusy([])).toBe(false);
    expect(modelBusy([chat({}, long)])).toBe(false);
    // A turn (one Claude Code opened by itself too), a task, a message not
    // yet taken, a `!` command, a wakeup: busy, silent or not.
    for (const facts of [
      { turn: true },
      { tasks: 1 },
      { queued: 1 },
      { bangs: 1 },
      { crons: 1 },
    ]) {
      expect(modelBusy([chat({}, long), chat(facts, long)])).toBe(true);
    }
    // A request alone: no turn to hold.
    expect(modelBusy([chat({ requests: 1 })])).toBe(false);
    // A turn that waits on the user: busy while it still speaks.
    const waiting = { turn: true, requests: 1 };
    expect(modelBusy([chat(waiting, long - 1)])).toBe(true);
    expect(modelBusy([chat(waiting, long)])).toBe(false);
    // A background task goes on meanwhile: busy.
    expect(modelBusy([chat({ ...waiting, tasks: 1 }, long)])).toBe(true);
  });

  it("says it on the line Rust reads (`local_model::busy_report`)", () => {
    expect(busyLine(true)).toBe('{"type":"model_busy","busy":true}');
    expect(busyLine(false)).toBe('{"type":"model_busy","busy":false}');
  });
});
