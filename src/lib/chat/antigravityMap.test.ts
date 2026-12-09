import { describe, expect, it } from "vitest";
import {
  buildAcpPrompt,
  buildPermissionEvent,
  buildRewindCarryover,
  fromAcpMode,
  HistoryCollector,
  isAcpInteractionQuestion,
  isAcpVisualPermission,
  matchAcpInteractionOption,
  normalizeAcpPath,
  normalizeAcpTool,
  normalizeAcpToolResult,
  parseSessionSettings,
  pathKey,
  pickAcpPermissionOption,
  toAcpMode,
} from "@chat-server/antigravityMap";
import { modelChoices } from "@/lib/chat/chatSdkSettings";

describe("antigravityMap", () => {
  it("maps Arkadia and ACP modes cleanly without bypassPermissions", () => {
    expect(toAcpMode("default")).toBe("default");
    expect(toAcpMode("acceptEdits")).toBe("accept-edits");
    expect(toAcpMode("auto")).toBe("auto");
    expect(toAcpMode("plan")).toBe("plan");
    expect(toAcpMode("bypassPermissions")).toBe("auto");

    expect(fromAcpMode("default")).toBe("default");
    expect(fromAcpMode("accept-edits")).toBe("acceptEdits");
    expect(fromAcpMode("auto")).toBe("auto");
    expect(fromAcpMode("plan")).toBe("plan");
  });

  it("derives exact effort levels per model family and never gets Claude Mythos injected", () => {
    const parsed = parseSessionSettings({
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            {
              value: "gemini-pro-orchestrator-neon",
              name: "Orchestrator (Neon)",
            },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "xhigh",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
        {
          id: "mode",
          category: "mode",
          currentValue: "auto",
        },
      ],
      models: {
        availableModels: [
          { modelId: "gemini-4-neon-low" },
          { modelId: "gemini-4-neon-medium" },
          { modelId: "gemini-4-neon-high" },
          { modelId: "gemini-4-neon-xhigh" },
          { modelId: "gemini-pro-orchestrator-neon" },
          { modelId: "claude-opus-5-5-low" },
          { modelId: "claude-opus-5-5-medium" },
          { modelId: "claude-opus-5-5-high" },
        ],
      },
    });

    expect(parsed.currentModel).toBe("gemini-4-neon");
    expect(parsed.currentEffort).toBe("xhigh");
    expect(parsed.currentMode).toBe("auto");
    expect(
      parsed.models.map((m) => [m.value, m.supportedEffortLevels]),
    ).toEqual([
      ["gemini-4-neon", ["low", "medium", "high", "xhigh"]],
      ["gemini-pro-orchestrator-neon", []],
      ["claude-opus-5-5", ["low", "medium", "high"]],
    ]);

    const choices = modelChoices(parsed.models);
    expect(choices.some((c) => c.value === "claude-mythos-5-2")).toBe(false);
    expect(choices.map((c) => c.value)).toEqual([
      "gemini-4-neon",
      "gemini-pro-orchestrator-neon",
      "claude-opus-5-5",
    ]);
  });

  it("normalizes ACP tool calls and results to Arkadia canonical shapes", () => {
    expect(
      normalizeAcpTool({
        name: "read_file",
        args: { Path: "/C:/Users/Alice/app.ts", StartLine: 10, EndLine: 25 },
      }),
    ).toEqual({
      name: "Read",
      input: { file_path: "C:\\Users\\Alice\\app.ts", offset: 10, limit: 16 },
      isVisual: false,
    });

    expect(
      normalizeAcpTool({
        name: "run_command",
        args: { CommandLine: "pnpm test", toolSummary: "Run tests" },
      }),
    ).toEqual({
      name: "Bash",
      input: { command: "pnpm test", description: "Run tests" },
      isVisual: false,
    });

    expect(
      normalizeAcpTool({
        name: "update_steps",
        args: {
          steps: [
            { title: "Step 1", status: "done" },
            { title: "Step 2", status: "in_progress" },
          ],
        },
      }),
    ).toEqual({
      name: "TodoWrite",
      input: {
        todos: [
          { content: "Step 1", status: "completed" },
          { content: "Step 2", status: "in_progress" },
        ],
      },
      isVisual: false,
    });

    const vis = normalizeAcpTool({
      name: "mcp_arkadia_show_visual",
      args: { title: "Graph", html: "<p>hi</p>", wide: true },
    });
    expect(vis).toEqual({
      name: "mcp__arkadia__show_visual",
      input: { title: "Graph", html: "<p>hi</p>", wide: true },
      isVisual: true,
    });
    expect(isAcpVisualPermission({ name: "mcp_arkadia_show_visual" })).toBe(
      true,
    );

    // Non-zero exit code turns a `completed` run_command into an error.
    const failedBash = normalizeAcpToolResult(
      { status: "completed", rawOutput: { output: "boom", exit_code: 2 } },
      "Bash",
    );
    expect(failedBash.isError).toBe(true);
    expect(failedBash.text).toContain("Error: Exit code 2");
    expect(failedBash.structured).toEqual({ stdout: "boom", stderr: "" });
  });

  it("normalizes Windows ACP paths and keys case-insensitively", () => {
    expect(
      normalizeAcpPath("/C:/Users/TRINITX/Desktop/Claude%20Desktop/Arkadia"),
    ).toBe("C:\\Users\\TRINITX\\Desktop\\Claude Desktop\\Arkadia");
    expect(pathKey("/C:/Users/TRINITX/Desktop/Claude%20Desktop/Arkadia/")).toBe(
      pathKey("C:\\Users\\trinitx\\Desktop\\Claude Desktop\\Arkadia"),
    );
  });

  it("maps permissions and interaction questions cleanly", () => {
    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "always", name: "Always", kind: "allow_always" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ];
    expect(pickAcpPermissionOption(options, { behavior: "allow" })).toEqual({
      outcome: "selected",
      optionId: "allow",
    });
    expect(
      pickAcpPermissionOption(options, {
        behavior: "allow",
        updatedPermissions: [{ type: "addRules" }],
      }),
    ).toEqual({ outcome: "selected", optionId: "always" });
    expect(pickAcpPermissionOption(options, { behavior: "deny" })).toEqual({
      outcome: "selected",
      optionId: "deny",
    });

    // Never an option of the opposite kind.
    const rejectOnly = [
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ];
    expect(pickAcpPermissionOption(rejectOnly, { behavior: "allow" })).toEqual({
      outcome: "cancelled",
    });
    const allowOnly = [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
    ];
    expect(pickAcpPermissionOption(allowOnly, { behavior: "deny" })).toEqual({
      outcome: "cancelled",
    });

    const interaction = {
      toolCallId: "interaction_1",
      title: "Choose target?",
    };
    expect(isAcpInteractionQuestion(interaction)).toBe(true);
    const ev = buildPermissionEvent("c1", "r1", interaction, [
      { optionId: "a", name: "Option A" },
      { optionId: "b", name: "Option B" },
    ]);
    expect(ev.toolName).toBe("AskUserQuestion");
  });

  it("matches a question's answer to its option, a remark aside, never a default", () => {
    const options = [
      { optionId: "a", name: "Option A" },
      { optionId: "b", name: "Option B" },
    ];
    expect(matchAcpInteractionOption(options, "Option B")?.optionId).toBe("b");
    expect(matchAcpInteractionOption(options, "b")?.optionId).toBe("b");
    // `answerOf` puts the user's words after the pick.
    expect(
      matchAcpInteractionOption(options, "Option B (remarque : plutôt demain)")
        ?.optionId,
    ).toBe("b");
    // Free text names no option: the caller cancels, never option A.
    expect(matchAcpInteractionOption(options, "autre chose")).toBeUndefined();
    expect(matchAcpInteractionOption(options, "")).toBeUndefined();
  });

  it("collects replayed session/load updates into history and rewind carryover", () => {
    const collector = new HistoryCollector();
    collector.push({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Hello" },
    });
    collector.push({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Thinking..." },
    });
    collector.push({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      name: "read_file",
      args: { Path: "C:\\a.ts" },
      status: "completed",
      rawOutput: "const x = 1;",
    });
    collector.push({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Done!" },
    });
    collector.push({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Second" },
    });
    collector.push({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Reply 2" },
    });

    const { messages, rewindPoints } = collector.finish();
    expect(rewindPoints).toHaveLength(2);
    expect(rewindPoints.map((p) => p.text)).toEqual(["Hello", "Second"]);

    const { kept, prompt } = buildRewindCarryover(
      messages,
      rewindPoints[1].uuid,
    );
    expect(kept.some((m) => m.uuid === rewindPoints[1].uuid)).toBe(false);
    expect(prompt).toContain("User: Hello");
    expect(prompt).toContain("Assistant: Done!");
    expect(prompt).not.toContain("Second");
  });

  it("builds ACP prompt blocks with images and bash output", () => {
    const blocks = buildAcpPrompt(
      "Look at this",
      [{ mediaType: "image/png", data: "AAAA" }],
      "<bash-input>ls</bash-input>",
    );
    expect(blocks).toEqual([
      { type: "text", text: "<bash-input>ls</bash-input>\n\nLook at this" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);
  });
});
