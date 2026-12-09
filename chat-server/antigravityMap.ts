/**
 * Pure translation layer between Google Antigravity's ACP protocol (`agy acp`)
 * and Arkadia's chat protocol (`src/lib/chat/chatProtocol.ts`).
 *
 * Kept pure (zero process/IO side effects) so Vitest tests cover every
 * mapping directly without spawning `agy`.
 */

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export type PermissionMode =
  | "default"
  | "acceptEdits"
  | "bypassPermissions"
  | "plan"
  | "dontAsk"
  | "auto";

/** Alexis's chosen defaults for Antigravity chats (05/12/2026). */
export const DEFAULT_ANTIGRAVITY_MODEL = "gemini-4-neon";
export const DEFAULT_ANTIGRAVITY_EFFORT: EffortLevel = "xhigh";
export const DEFAULT_ANTIGRAVITY_MODE: PermissionMode = "auto";

const KNOWN_EFFORTS = new Set<EffortLevel>([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export interface AcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: (AcpConfigOptionValue | { options: AcpConfigOptionValue[] })[];
}

export interface AcpAvailableModel {
  modelId: string;
  name?: string;
}

export interface ArkadiaModelRow {
  provider: "antigravity";
  value: string;
  resolvedModel: string;
  displayName: string;
  supportedEffortLevels: EffortLevel[];
  supportsFastMode: false;
}

export interface AcpSessionSettings {
  models: ArkadiaModelRow[];
  currentModel: string | null;
  currentEffort: EffortLevel | null;
  currentMode: PermissionMode | null;
}

/** Map Arkadia permission mode -> `agy acp` `session/set_mode` id. */
export function toAcpMode(mode: string | undefined | null): string {
  switch (mode) {
    case "acceptEdits":
      return "accept-edits";
    case "plan":
      return "plan";
    case "default":
      return "default";
    case "auto":
    case "bypassPermissions":
    case "dontAsk":
    default:
      return "auto";
  }
}

/** Map `agy acp` mode id -> Arkadia `PermissionMode`. */
export function fromAcpMode(modeId: string | undefined | null): PermissionMode {
  switch (modeId) {
    case "accept-edits":
    case "auto_edit":
      return "acceptEdits";
    case "plan":
      return "plan";
    case "default":
      return "default";
    case "auto":
    case "yolo":
    default:
      return "auto";
  }
}

function flattenOptions(
  raw: AcpConfigOption["options"],
): AcpConfigOptionValue[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOptionValue[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    if ("value" in entry && typeof entry.value === "string") {
      out.push(entry);
    } else if ("options" in entry && Array.isArray(entry.options)) {
      for (const sub of entry.options) {
        if (sub && typeof sub.value === "string") out.push(sub);
      }
    }
  }
  return out;
}

function asEffort(v: string | undefined | null): EffortLevel | null {
  if (!v) return null;
  const lower = v.toLowerCase() as EffortLevel;
  return KNOWN_EFFORTS.has(lower) ? lower : null;
}

const EFFORT_ORDER: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * Extracts Arkadia's model picker rows, current model, current effort and
 * current mode from `session/new`, `session/load`, `session/resume`, or
 * `config_option_update`.
 *
 * Uses `availableModels` (e.g. `gemini-4-neon-xhigh`, `claude-opus-5-5-high`)
 * to know the exact `supportedEffortLevels` per model family, so switching
 * from Gemini 4 Neon (low..xhigh) to Claude Opus 5.5 (low..high) or
 * Orchestrator (none) updates the effort slider accurately.
 */
export function parseSessionSettings(payload: {
  configOptions?: AcpConfigOption[];
  models?: { availableModels?: AcpAvailableModel[]; currentModelId?: string };
  modes?: { currentModeId?: string };
}): AcpSessionSettings {
  const opts = Array.isArray(payload.configOptions)
    ? payload.configOptions
    : [];
  const modelOpt = opts.find((o) => o.id === "model" || o.category === "model");
  const thoughtOpt = opts.find(
    (o) => o.id === "thought_level" || o.category === "thought_level",
  );
  const modeOpt = opts.find((o) => o.id === "mode" || o.category === "mode");

  const availableIds = (payload.models?.availableModels ?? [])
    .map((m) => m.modelId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  const currentEffort = asEffort(thoughtOpt?.currentValue);
  const currentThoughtLevels = flattenOptions(thoughtOpt?.options)
    .map((o) => asEffort(o.value))
    .filter((e): e is EffortLevel => e !== null);

  const rawModelOptions = flattenOptions(modelOpt?.options);
  const currentModel = modelOpt?.currentValue ?? null;

  const models: ArkadiaModelRow[] = rawModelOptions.map((opt) => {
    // Derive exact efforts supported by this family from `availableModels`.
    const fromAvailable = new Set<EffortLevel>();
    const prefix = `${opt.value}-`;
    for (const id of availableIds) {
      if (!id.startsWith(prefix)) continue;
      const suffix = asEffort(id.slice(prefix.length));
      if (suffix) fromAvailable.add(suffix);
    }
    let efforts: EffortLevel[];
    if (fromAvailable.size > 0) {
      efforts = EFFORT_ORDER.filter((e) => fromAvailable.has(e));
    } else if (opt.value === currentModel && currentThoughtLevels.length > 0) {
      efforts = EFFORT_ORDER.filter((e) => currentThoughtLevels.includes(e));
    } else {
      efforts = [];
    }
    return {
      provider: "antigravity",
      value: opt.value,
      resolvedModel: opt.value,
      displayName: opt.name?.trim() || opt.value,
      supportedEffortLevels: efforts,
      supportsFastMode: false,
    };
  });

  // Fallback if `configOptions` omitted the model list but `availableModels` had it.
  if (models.length === 0 && payload.models?.availableModels?.length) {
    for (const m of payload.models.availableModels) {
      models.push({
        provider: "antigravity",
        value: m.modelId,
        resolvedModel: m.modelId,
        displayName: m.name?.trim() || m.modelId,
        supportedEffortLevels: [],
        supportsFastMode: false,
      });
    }
  }

  const rawMode = modeOpt?.currentValue ?? payload.modes?.currentModeId ?? null;
  return {
    models,
    currentModel,
    currentEffort,
    currentMode: rawMode ? fromAcpMode(rawMode) : null,
  };
}

/**
 * Strips Windows ACP URI/slash prefixes (`/C:/Users/Foo%20Bar` or
 * `file:///C:/Users/Foo%20Bar`) into a clean Windows path `C:\Users\Foo Bar`.
 */
export function normalizeAcpPath(raw: string | undefined | null): string {
  if (!raw) return "";
  let s = raw.trim();
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = decodeURIComponent(u.pathname);
    } catch {
      // Keep raw.
    }
  } else if (/^\/[a-z]:\//i.test(s)) {
    try {
      s = decodeURIComponent(s);
    } catch {
      // Keep raw if contains literal `%`.
    }
  }
  if (/^\/[a-z]:\//i.test(s)) s = s.slice(1);
  if (/^[a-z]:\//i.test(s)) s = s.replaceAll("/", "\\");
  return s;
}

/** Canonical case-insensitive path key for matching `session/list` `cwd` on Windows. */
export function pathKey(raw: string | undefined | null): string {
  const norm = normalizeAcpPath(raw).replace(/[\\/]+$/, "");
  return /^[a-z]:/i.test(norm) ? norm.toLowerCase() : norm;
}

export interface NormalizedTool {
  /** Arkadia / Claude canonical tool name so cards, icons and diffs light up. */
  name: string;
  /** Input object matching what Arkadia's tool cards read. */
  input: Record<string, unknown>;
  /** Whether this call is our own `show_visual` MCP tool. */
  isVisual: boolean;
}

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};

const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;

/**
 * Normalizes an ACP `tool_call` / `tool_call_update` / `request_permission.toolCall`
 * into Arkadia's canonical tool name and input shape.
 */
export function normalizeAcpTool(
  toolCall: Record<string, unknown>,
): NormalizedTool {
  const rawName = str(toolCall.name) ?? "";
  const title = str(toolCall.title) ?? "";
  const kind = str(toolCall.kind) ?? "";
  const args = rec(toolCall.rawInput ?? toolCall.args);
  const locations = Array.isArray(toolCall.locations) ? toolCall.locations : [];
  const firstLoc = normalizeAcpPath(str(rec(locations[0]).path));

  // Our own `show_visual` MCP server (`mcp_arkadia_show_visual` or proxied `call_mcp_tool`).
  if (
    rawName === "mcp_arkadia_show_visual" ||
    /^Run mcp_arkadia_show_visual\??$/i.test(title) ||
    (rawName === "call_mcp_tool" &&
      str(args.ServerName) === "arkadia" &&
      str(args.ToolName) === "show_visual")
  ) {
    const inner = rawName === "call_mcp_tool" ? rec(args.Arguments) : args;
    return {
      name: "mcp__arkadia__show_visual",
      input: {
        html: str(inner.html) ?? "",
        title: str(inner.title) ?? "Visuel",
        ...(inner.wide === true ? { wide: true } : {}),
      },
      isVisual: true,
    };
  }

  // `update_steps` checklist -> Claude's `TodoWrite` (renders Arkadia's task bar).
  if (rawName === "update_steps" || title === "Run update_steps") {
    const rawSteps = Array.isArray(args.steps) ? args.steps : [];
    const todos = rawSteps
      .map((s) => {
        const o = rec(s);
        const content = str(o.title);
        if (!content) return null;
        const st = str(o.status);
        const status =
          st === "done" || st === "completed"
            ? "completed"
            : st === "in_progress"
              ? "in_progress"
              : "pending";
        return { content, status };
      })
      .filter((x): x is { content: string; status: string } => x !== null);
    return { name: "TodoWrite", input: { todos }, isVisual: false };
  }

  // File read.
  if (rawName === "read_file" || rawName === "view_file" || kind === "read") {
    const filePath = normalizeAcpPath(
      str(args.Path) ??
        str(args.AbsolutePath) ??
        str(args.file_path) ??
        str(args.path) ??
        firstLoc,
    );
    return {
      name: "Read",
      input: {
        file_path: filePath,
        ...(typeof args.StartLine === "number"
          ? { offset: args.StartLine }
          : {}),
        ...(typeof args.EndLine === "number" &&
        typeof args.StartLine === "number"
          ? { limit: Math.max(1, args.EndLine - args.StartLine + 1) }
          : {}),
      },
      isVisual: false,
    };
  }

  // File write.
  if (rawName === "write_file" || rawName === "write_to_file") {
    const filePath = normalizeAcpPath(
      str(args.Path) ?? str(args.TargetFile) ?? str(args.file_path) ?? firstLoc,
    );
    return {
      name: "Write",
      input: {
        file_path: filePath,
        content:
          str(args.Content) ?? str(args.CodeContent) ?? str(args.content) ?? "",
      },
      isVisual: false,
    };
  }

  // File edit (single or multi).
  if (
    rawName === "edit_file" ||
    rawName === "replace_file_content" ||
    rawName === "multi_replace_file_content" ||
    kind === "edit"
  ) {
    const filePath = normalizeAcpPath(
      str(args.Path) ?? str(args.TargetFile) ?? str(args.file_path) ?? firstLoc,
    );
    if (Array.isArray(args.Edits) && args.Edits.length > 0) {
      const edits = args.Edits.map((e) => {
        const o = rec(e);
        return {
          old_string:
            str(o.Target) ?? str(o.TargetContent) ?? str(o.old_string) ?? "",
          new_string:
            str(o.Replacement) ??
            str(o.ReplacementContent) ??
            str(o.new_string) ??
            "",
        };
      });
      if (edits.length === 1) {
        return {
          name: "Edit",
          input: { file_path: filePath, ...edits[0] },
          isVisual: false,
        };
      }
      return {
        name: "MultiEdit",
        input: { file_path: filePath, edits },
        isVisual: false,
      };
    }
    if (
      Array.isArray(args.ReplacementChunks) &&
      args.ReplacementChunks.length > 0
    ) {
      const edits = args.ReplacementChunks.map((e) => {
        const o = rec(e);
        return {
          old_string: str(o.TargetContent) ?? "",
          new_string: str(o.ReplacementContent) ?? "",
        };
      });
      return edits.length === 1
        ? {
            name: "Edit",
            input: { file_path: filePath, ...edits[0] },
            isVisual: false,
          }
        : {
            name: "MultiEdit",
            input: { file_path: filePath, edits },
            isVisual: false,
          };
    }
    const oldStr =
      str(args.Target) ?? str(args.TargetContent) ?? str(args.old_string);
    const newStr =
      str(args.Replacement) ??
      str(args.ReplacementContent) ??
      str(args.new_string);
    if (oldStr !== undefined || newStr !== undefined) {
      return {
        name: "Edit",
        input: {
          file_path: filePath,
          old_string: oldStr ?? "",
          new_string: newStr ?? "",
        },
        isVisual: false,
      };
    }
    // Extract diff content if ACP sent it in `content: [{ type: "diff", oldText, newText }]`.
    const content = Array.isArray(toolCall.content) ? toolCall.content : [];
    const diff = content.find((c) => rec(c).type === "diff");
    if (diff) {
      const d = rec(diff);
      return {
        name: d.oldText !== undefined ? "Edit" : "Write",
        input:
          d.oldText !== undefined
            ? {
                file_path: normalizeAcpPath(str(d.path) ?? filePath),
                old_string: str(d.oldText) ?? "",
                new_string: str(d.newText) ?? "",
              }
            : {
                file_path: normalizeAcpPath(str(d.path) ?? filePath),
                content: str(d.newText) ?? "",
              },
        isVisual: false,
      };
    }
    return {
      name: "Edit",
      input: { file_path: filePath, ...args },
      isVisual: false,
    };
  }

  // Shell command execution.
  if (rawName === "run_command" || kind === "execute") {
    const command =
      str(args.CommandLine) ??
      str(args.command_line) ??
      str(args.commandLine) ??
      str(args.command) ??
      title;
    const description = str(args.toolSummary) ?? str(args.description);
    return {
      name: "Bash",
      input: {
        command,
        ...(description ? { description } : {}),
      },
      isVisual: false,
    };
  }

  // Search / glob / directory listing.
  if (rawName === "grep_search" || rawName === "ripgrep") {
    return {
      name: "Grep",
      input: {
        pattern: str(args.Query) ?? str(args.pattern) ?? "",
        ...(str(args.SearchPath)
          ? { path: normalizeAcpPath(str(args.SearchPath)) }
          : {}),
      },
      isVisual: false,
    };
  }
  if (rawName === "find_by_name" || rawName === "glob") {
    return {
      name: "Glob",
      input: {
        pattern: str(args.Pattern) ?? str(args.pattern) ?? "",
        ...(str(args.SearchDirectory)
          ? { path: normalizeAcpPath(str(args.SearchDirectory)) }
          : {}),
      },
      isVisual: false,
    };
  }
  if (rawName === "list_dir") {
    return {
      name: "LS",
      input: {
        path: normalizeAcpPath(
          str(args.DirectoryPath) ?? str(args.path) ?? firstLoc,
        ),
      },
      isVisual: false,
    };
  }

  // Web search / fetch.
  if (rawName === "search_web") {
    return {
      name: "WebSearch",
      input: { query: str(args.query) ?? str(args.Query) ?? "" },
      isVisual: false,
    };
  }
  if (rawName === "read_url_content" || rawName === "fetch_url") {
    return {
      name: "WebFetch",
      input: { url: str(args.Url) ?? str(args.url) ?? "" },
      isVisual: false,
    };
  }

  // Subagent invocation.
  if (rawName === "invoke_subagent" || rawName === "start_subagent") {
    return {
      name: "Agent",
      input: {
        description: str(args.Role) ?? str(args.description) ?? "Sous-agent",
        subagent_type: str(args.TypeName) ?? "subagent",
        prompt: str(args.Prompt) ?? str(args.prompt) ?? "",
      },
      isVisual: false,
    };
  }

  // Generic MCP or other Antigravity tool.
  const fallbackName = rawName || title || "tool";
  return { name: fallbackName, input: args, isVisual: false };
}

export interface NormalizedToolResult {
  text: string;
  isError: boolean;
  /** Optional structured `tool_use_result` for rich Arkadia cards (e.g. Bash stdout/stderr). */
  structured?: Record<string, unknown>;
}

/** Extracts text, error flag and structured payload from a finished ACP `tool_call_update`. */
export function normalizeAcpToolResult(
  toolCall: Record<string, unknown>,
  canonicalName: string,
): NormalizedToolResult {
  const status = str(toolCall.status);
  const rawOutput = toolCall.rawOutput;
  const content = Array.isArray(toolCall.content) ? toolCall.content : [];

  const textParts: string[] = [];
  for (const c of content) {
    const o = rec(c);
    if (o.type === "content") {
      const inner = rec(o.content);
      if (inner.type === "text" && typeof inner.text === "string")
        textParts.push(inner.text);
    } else if (o.type === "text" && typeof o.text === "string") {
      textParts.push(o.text);
    }
  }

  let isError = status === "failed" || status === "cancelled";

  if (canonicalName === "Bash") {
    const outObj = rec(rawOutput);
    const exitCode =
      typeof outObj.exit_code === "number"
        ? outObj.exit_code
        : typeof outObj.exitCode === "number"
          ? outObj.exitCode
          : undefined;
    // agy reports run_command as `completed` even with non-zero exit code.
    if (exitCode !== undefined && exitCode !== 0) isError = true;
    const rawText =
      str(outObj.output) ??
      str(outObj.combinedOutput) ??
      str(outObj.combined_output) ??
      (typeof rawOutput === "string" ? rawOutput : undefined) ??
      textParts.join("\n");
    const text =
      isError &&
      exitCode !== undefined &&
      !rawText.startsWith("Error: Exit code")
        ? `Error: Exit code ${exitCode}\n${rawText}`
        : rawText;
    return {
      text,
      isError,
      structured: { stdout: rawText, stderr: "" },
    };
  }

  if (textParts.length > 0) {
    return { text: textParts.join("\n"), isError };
  }
  if (typeof rawOutput === "string") {
    return { text: rawOutput, isError };
  }
  if (rawOutput && typeof rawOutput === "object") {
    const outObj = rec(rawOutput);
    if (typeof outObj.error === "string") {
      return { text: outObj.error, isError: true };
    }
    if (typeof outObj.output === "string") {
      return { text: outObj.output, isError };
    }
    const keys = Object.keys(outObj);
    if (keys.length === 0) return { text: isError ? "Échec" : "OK", isError };
    return { text: JSON.stringify(outObj, null, 2), isError };
  }
  return { text: isError ? "Échec" : "", isError };
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

/** True when `agy acp` asks a choice question via `session/request_permission`. */
export function isAcpInteractionQuestion(
  toolCall: Record<string, unknown>,
): boolean {
  const id = str(toolCall.toolCallId) ?? "";
  return id.startsWith("interaction_");
}

/**
 * The option an AskUserQuestion answer names: its label (as
 * `buildPermissionEvent` shows it) or its id, a remark the sheet appends
 * (`answerOf`: `B (remarque : …)`) set aside. Free text naming no option
 * gives `undefined`: the caller cancels, never picks an option for it.
 */
export function matchAcpInteractionOption(
  options: readonly AcpPermissionOption[],
  answer: string,
): AcpPermissionOption | undefined {
  const named = (label: string) =>
    label
      ? (options.find((o) => o.optionId === label) ??
        options.find((o) => (o.name?.trim() || o.optionId) === label))
      : undefined;
  const remark = answer.indexOf(" (remarque :");
  return (
    named(answer.trim()) ??
    (remark >= 0 ? named(answer.slice(0, remark).trim()) : undefined)
  );
}

/** True when an ACP permission request is for our own `show_visual` tool. */
export function isAcpVisualPermission(
  toolCall: Record<string, unknown>,
): boolean {
  return normalizeAcpTool(toolCall).isVisual;
}

/**
 * Picks the ACP `optionId` matching an Arkadia `PermissionResult`
 * (`allow` with optional `updatedPermissions`, or `deny`). Never an option
 * of the opposite kind: with no allow_* (or reject_*) option, cancelled.
 */
export function pickAcpPermissionOption(
  options: readonly AcpPermissionOption[],
  result: { behavior: "allow" | "deny"; updatedPermissions?: unknown[] },
): { outcome: "selected"; optionId: string } | { outcome: "cancelled" } {
  if (result.behavior === "allow") {
    const wantsAlways =
      Array.isArray(result.updatedPermissions) &&
      result.updatedPermissions.length > 0;
    const chosen = wantsAlways
      ? (options.find((o) => o.kind === "allow_always") ??
        options.find((o) => o.kind === "allow_once"))
      : (options.find((o) => o.kind === "allow_once") ??
        options.find((o) => o.kind === "allow_always"));
    return chosen
      ? { outcome: "selected", optionId: chosen.optionId }
      : { outcome: "cancelled" };
  }
  const reject =
    options.find((o) => o.kind === "reject_once") ??
    options.find((o) => o.kind === "reject_always");
  return reject
    ? { outcome: "selected", optionId: reject.optionId }
    : { outcome: "cancelled" };
}

/**
 * Builds an Arkadia `permission` event from an ACP `session/request_permission`.
 * Translates `interaction_*` requests into `AskUserQuestion` so Arkadia renders
 * its native choice sheet.
 */
export function buildPermissionEvent(
  chatId: string,
  requestId: string,
  toolCall: Record<string, unknown>,
  options: readonly AcpPermissionOption[],
): Record<string, unknown> {
  const toolUseId = str(toolCall.toolCallId) ?? requestId;
  if (isAcpInteractionQuestion(toolCall)) {
    const question = str(toolCall.title)?.trim() || "Choisissez une option :";
    return {
      type: "permission",
      chatId,
      requestId,
      toolName: "AskUserQuestion",
      toolUseId,
      input: {
        questions: [
          {
            question,
            header: "Question",
            multiSelect: false,
            options: options.map((o) => ({
              label: o.name?.trim() || o.optionId,
              description: "",
            })),
          },
        ],
      },
    };
  }

  const normalized = normalizeAcpTool(toolCall);
  const hasAlways = options.some((o) => o.kind === "allow_always");
  return {
    type: "permission",
    chatId,
    requestId,
    toolName: normalized.name,
    input: normalized.input,
    toolUseId,
    title: str(toolCall.title),
    suppressAlwaysAllowRule: !hasAlways,
    ...(hasAlways
      ? {
          suggestions: [
            {
              type: "addRules",
              behavior: "allow",
              destination: "session",
              rules: [{ toolName: normalized.name }],
            },
          ],
        }
      : {}),
  };
}

/** Builds the ACP `prompt` block array from text, pasted images, and any pending `!` bash outputs. */
export function buildAcpPrompt(
  text: string,
  images?: readonly { mediaType: string; data: string; label?: string }[],
  bashPrefix?: string,
): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  const fullText = bashPrefix ? `${bashPrefix}\n\n${text}` : text;
  if (fullText) blocks.push({ type: "text", text: fullText });
  for (const img of images ?? []) {
    if (!img?.data || !img?.mediaType) continue;
    blocks.push({
      type: "image",
      data: img.data,
      mimeType: img.mediaType,
    });
  }
  if (blocks.length === 0) blocks.push({ type: "text", text: "" });
  return blocks;
}

/**
 * Reconstructs Arkadia `history` messages and `/rewind` points from the
 * `session/update` notifications replayed by `agy acp` during `session/load`.
 */
export interface RewindPoint {
  uuid: string;
  text: string;
  timestamp?: string;
}

export class HistoryCollector {
  readonly messages: Record<string, unknown>[] = [];
  readonly rewindPoints: RewindPoint[] = [];
  private seq = 0;
  private pendingUserText = "";
  private pendingAssistantBlocks: Record<string, unknown>[] = [];
  private pendingThought = "";
  private pendingText = "";
  private readonly seenTools = new Map<string, NormalizedTool>();

  private nextUuid(prefix: string): string {
    return `ag-${prefix}-${++this.seq}`;
  }

  private flushUser(): void {
    if (!this.pendingUserText) return;
    const text = this.pendingUserText;
    this.pendingUserText = "";
    const uuid = this.nextUuid("u");
    this.messages.push({
      type: "user",
      uuid,
      message: { role: "user", content: text },
    });
    this.rewindPoints.push({ uuid, text });
  }

  private flushAssistantText(): void {
    if (this.pendingThought) {
      this.pendingAssistantBlocks.push({
        type: "thinking",
        thinking: this.pendingThought,
      });
      this.pendingThought = "";
    }
    if (this.pendingText) {
      this.pendingAssistantBlocks.push({
        type: "text",
        text: this.pendingText,
      });
      this.pendingText = "";
    }
  }

  private flushAssistant(): void {
    this.flushAssistantText();
    if (this.pendingAssistantBlocks.length === 0) return;
    const content = this.pendingAssistantBlocks;
    this.pendingAssistantBlocks = [];
    const uuid = this.nextUuid("a");
    this.messages.push({
      type: "assistant",
      uuid,
      message: { id: uuid, role: "assistant", content },
    });
  }

  push(update: Record<string, unknown>): void {
    const kind = str(update.sessionUpdate);
    if (kind === "user_message_chunk") {
      this.flushAssistant();
      const content = rec(update.content);
      if (content.type === "text" && typeof content.text === "string") {
        this.pendingUserText += content.text;
      }
      return;
    }
    if (kind === "agent_thought_chunk") {
      this.flushUser();
      if (this.pendingText) this.flushAssistantText();
      const content = rec(update.content);
      if (content.type === "text" && typeof content.text === "string") {
        this.pendingThought += content.text;
      }
      return;
    }
    if (kind === "agent_message_chunk") {
      this.flushUser();
      if (this.pendingThought) {
        this.pendingAssistantBlocks.push({
          type: "thinking",
          thinking: this.pendingThought,
        });
        this.pendingThought = "";
      }
      const content = rec(update.content);
      if (content.type === "text" && typeof content.text === "string") {
        this.pendingText += content.text;
      }
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      this.flushUser();
      const id = str(update.toolCallId);
      if (!id) return;
      const status = str(update.status);
      if (!this.seenTools.has(id)) {
        const norm = normalizeAcpTool(update);
        this.seenTools.set(id, norm);
        this.flushAssistantText();
        this.pendingAssistantBlocks.push({
          type: "tool_use",
          id,
          name: norm.name,
          input: norm.input,
        });
      }
      if (
        status === "completed" ||
        status === "failed" ||
        status === "cancelled"
      ) {
        this.flushAssistant();
        const norm = this.seenTools.get(id) ?? normalizeAcpTool(update);
        const res = normalizeAcpToolResult(update, norm.name);
        this.messages.push({
          type: "user",
          uuid: this.nextUuid("tr"),
          ...(res.structured ? { tool_use_result: res.structured } : {}),
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                content: res.text,
                is_error: res.isError,
              },
            ],
          },
        });
      }
    }
  }

  finish(): {
    messages: Record<string, unknown>[];
    rewindPoints: RewindPoint[];
  } {
    this.flushUser();
    this.flushAssistant();
    return { messages: this.messages, rewindPoints: this.rewindPoints };
  }
}

/**
 * Slices a collected history right before `beforeUuid` and builds a compact
 * context-carryover prompt so a fresh Antigravity session resumes from that
 * exact point (same strategy as T3 Code's "Edit from here").
 */
export function buildRewindCarryover(
  messages: readonly Record<string, unknown>[],
  beforeUuid: string,
): { kept: Record<string, unknown>[]; prompt: string } {
  const idx = messages.findIndex((m) => m.uuid === beforeUuid);
  const kept = idx >= 0 ? messages.slice(0, idx) : [...messages];
  const lines: string[] = [];
  for (const m of kept) {
    const msg = rec(m.message);
    if (m.type === "user" && typeof msg.content === "string") {
      lines.push(`User: ${msg.content}`);
    } else if (m.type === "assistant" && Array.isArray(msg.content)) {
      const texts = msg.content
        .map((b) => rec(b))
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string);
      if (texts.length > 0) lines.push(`Assistant: ${texts.join("\n")}`);
    }
  }
  const transcript = lines.join("\n\n").slice(-60_000);
  const prompt = transcript
    ? `We are continuing a conversation rewound to an earlier point. Here is the conversation up to that point:\n\n${transcript}\n\n---\nNow respond to the user's new message below.`
    : "";
  return { kept, prompt };
}
