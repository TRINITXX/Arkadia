/**
 * Minimal stdio JSON-RPC 2.0 client for Google's official `agy acp` server.
 *
 * Uses the user's existing Google sign-in on this PC (never extracts or
 * copies OAuth tokens), strips inherited Claude/Anthropic variables, and
 * disables CLI auto-update while an ACP session is active.
 */

import {
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { createInterface } from "node:readline";
import { killGroup } from "./bash.ts";

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(err: JsonRpcError) {
    super(err.message);
    this.name = "AcpRpcError";
    this.code = err.code;
    this.data = err.data;
  }
}

export type AcpNotificationHandler = (
  method: string,
  params: Record<string, unknown>,
) => void;
export type AcpRequestHandler = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

export interface AcpClientOptions {
  binary: string;
  cwd: string;
  env?: Record<string, string>;
  onNotification?: AcpNotificationHandler;
  onRequest?: AcpRequestHandler;
  onStderr?: (line: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

/** Variables never forwarded to `agy acp` (Claude session/key markers). */
const SCRUBBED_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CONFIG_DIR",
  "CLAUDECODE",
  "CLAUDE_PID",
  "CHROME_CRASHPAD_PIPE_NAME",
]);

export function buildAcpEnv(
  base: NodeJS.ProcessEnv,
  extra?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (SCRUBBED_KEYS.has(upper) || upper.startsWith("CLAUDE_CODE_")) continue;
    out[k] = v;
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (typeof v === "string") out[k] = v;
    }
  }
  // Same flags as T3 Code: prevent interactive self-update mid-session and keep stdio unbuffered.
  out.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  out.PYTHONUNBUFFERED = "1";
  return out;
}

/**
 * How to start `<binary> acp`. A Windows `.cmd` / `.bat` shim (which
 * `find_agy` accepts) cannot be spawned without a shell since Node 18.20.2 /
 * 20.12.2 (EINVAL, CVE-2024-27980): it runs through cmd.exe, its path
 * quoted whole. A path cmd.exe would still expand (`%`) or that breaks the
 * quoting (`"`, line breaks) is refused.
 */
export function acpLaunch(
  binary: string,
  platform: NodeJS.Platform = process.platform,
  comSpec: string | undefined = process.env.ComSpec,
): { file: string; args: string[]; verbatim: boolean } {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(binary)) {
    return { file: binary, args: ["acp"], verbatim: false };
  }
  if (/["%\r\n]/.test(binary)) {
    throw new Error(`chemin non pris en charge par cmd.exe (${binary})`);
  }
  return {
    file: comSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `""${binary}" acp"`],
    verbatim: true,
  };
}

export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: unknown) => void;
      timer?: NodeJS.Timeout;
    }
  >();
  private closed = false;
  private groupSwept = false;
  readonly exited: Promise<void>;

  constructor(opts: AcpClientOptions) {
    // Spawn failures that throw (EINVAL, bad path) get the same clear
    // message as those reported later by the `error` event.
    try {
      const launch = acpLaunch(opts.binary);
      this.child = spawn(launch.file, launch.args, {
        cwd: opts.cwd,
        env: buildAcpEnv(process.env, opts.env),
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        // POSIX: a process group of its own, so close() reaches the whole tree
        // (Windows has `taskkill /T`).
        detached: process.platform !== "win32",
        windowsHide: true,
        windowsVerbatimArguments: launch.verbatim,
      });
    } catch (err) {
      throw new Error(
        `Antigravity (agy acp) introuvable ou impossible à lancer : ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.child.stdin.on("error", () => {
      // Pipe closed while exiting: handled by exit listener.
    });

    const rl = createInterface({ input: this.child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        opts.onStderr?.(`[acp-raw] ${trimmed.slice(0, 300)}`);
        return;
      }
      // Agent -> Client JSON-RPC request (has both `id` and `method`).
      if (msg.id !== undefined && typeof msg.method === "string") {
        const reqId = msg.id;
        const params = (
          msg.params && typeof msg.params === "object" ? msg.params : {}
        ) as Record<string, unknown>;
        const handler = opts.onRequest;
        if (!handler) {
          this.write({
            jsonrpc: "2.0",
            id: reqId,
            error: {
              code: -32601,
              message: `Method not supported: ${msg.method}`,
            },
          });
          return;
        }
        handler(msg.method, params).then(
          (result) => {
            this.write({ jsonrpc: "2.0", id: reqId, result });
          },
          (err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            const code = err instanceof AcpRpcError ? err.code : -32603;
            this.write({ jsonrpc: "2.0", id: reqId, error: { code, message } });
          },
        );
        return;
      }
      // Agent -> Client notification (no `id`, has `method`).
      if (msg.id === undefined && typeof msg.method === "string") {
        const params = (
          msg.params && typeof msg.params === "object" ? msg.params : {}
        ) as Record<string, unknown>;
        opts.onNotification?.(msg.method, params);
        return;
      }
      // Response to our request.
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (p.timer) clearTimeout(p.timer);
        if (msg.error && typeof msg.error === "object") {
          const err = msg.error as Partial<JsonRpcError>;
          p.reject(
            new AcpRpcError({
              code: typeof err.code === "number" ? err.code : -32000,
              message:
                typeof err.message === "string" ? err.message : "ACP error",
              data: err.data,
            }),
          );
        } else {
          p.resolve(msg.result);
        }
      }
    });

    const errRl = createInterface({ input: this.child.stderr });
    errRl.on("line", (line) => opts.onStderr?.(line));

    this.exited = new Promise((resolve) => {
      const done = (
        code: number | null,
        signal: NodeJS.Signals | null,
        err?: Error,
      ) => {
        if (this.closed) return;
        this.closed = true;
        const reason = err
          ? `Antigravity (agy acp) introuvable ou impossible à lancer : ${err.message}`
          : `Antigravity (agy acp) s'est arrêté${code !== null ? ` (code ${code})` : ""}`;
        for (const [, p] of this.pending) {
          if (p.timer) clearTimeout(p.timer);
          p.reject(new Error(reason));
        }
        this.pending.clear();
        opts.onExit?.(code, signal);
        resolve();
      };
      this.child.on("error", (err) => done(null, null, err));
      this.child.on("exit", (code, signal) => done(code, signal));
    });
  }

  get alive(): boolean {
    return !this.closed;
  }

  private write(payload: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(JSON.stringify(payload) + "\n");
    } catch {
      // Closed meanwhile.
    }
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  request<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new Error("Antigravity (agy acp) n'est plus actif"),
      );
    }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const entry: {
        resolve: (value: unknown) => void;
        reject: (err: unknown) => void;
        timer?: NodeJS.Timeout;
      } = {
        resolve: (v) => resolve(v as T),
        reject,
      };
      if (timeoutMs && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Délai dépassé pour ${method} (${timeoutMs} ms)`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /**
   * POSIX: SIGTERM to the child's process group, SIGKILL to what survived (its
   * own children outlive it otherwise). Once: the group's id could be reused
   * later. Nothing on Windows (`taskkill /T` in `close`).
   */
  private async sweepGroup(): Promise<void> {
    const pid = this.child.pid;
    if (process.platform === "win32" || !pid || this.groupSwept) return;
    this.groupSwept = true;
    await killGroup(pid);
  }

  async close(): Promise<void> {
    if (this.closed) {
      await this.sweepGroup();
      return;
    }
    try {
      this.child.stdin.end();
    } catch {
      // Ignore.
    }
    const grace = new Promise<void>((r) => setTimeout(r, 1_500));
    await Promise.race([this.exited, grace]);
    if (process.platform !== "win32") {
      await this.sweepGroup();
    } else if (!this.closed) {
      try {
        if (this.child.pid) {
          execFileSync(
            "taskkill",
            ["/F", "/T", "/PID", String(this.child.pid)],
            {
              windowsHide: true,
              stdio: "ignore",
            },
          );
        } else {
          this.child.kill("SIGKILL");
        }
      } catch {
        try {
          this.child.kill();
        } catch {
          // Already exited.
        }
      }
    }
    if (!this.closed) {
      await Promise.race([
        this.exited,
        new Promise<void>((r) => setTimeout(r, 1_000)),
      ]);
    }
  }
}
