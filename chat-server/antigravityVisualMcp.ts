/**
 * Loopback Streamable-HTTP MCP server that exposes Arkadia's `show_visual`
 * tool directly to `agy acp` sessions without spawning a child MCP process.
 *
 * Verified live against `agy 1.5.25`: passing
 * `{ type: "http", name: "arkadia", url, headers: [{ name: "Authorization", value: "Bearer <token>" }] }`
 * in `session/new` makes `agy` discover and call `mcp_arkadia_show_visual`.
 */

import { randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  runVisualTool,
  VISUAL_TOOL_DESCRIPTION,
  type PreparedVisual,
} from "./visual.ts";
import {
  VISUAL_HTML_MAX,
  VISUAL_SERVER,
  VISUAL_TITLE_MAX,
  VISUAL_TOOL,
  type VisualReport,
} from "./visualHtml.ts";

export interface VisualChatHandler {
  /** Returns the currently in-flight ACP `toolCallId` for `show_visual`, if any. */
  takeVisualToolUseId(): string | null;
  /** Emits `visual_check` to Arkadia and waits for `visual_report` (or timeout). */
  checkVisual(visual: PreparedVisual): Promise<VisualReport | null>;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("MCP body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export class AntigravityVisualMcp {
  private readonly token = randomBytes(24).toString("hex");
  private readonly handlers = new Map<string, VisualChatHandler>();
  private server: Server | null = null;
  private port = 0;
  private starting: Promise<void> | null = null;

  register(chatId: string, handler: VisualChatHandler): void {
    this.handlers.set(chatId, handler);
  }

  unregister(chatId: string): void {
    this.handlers.delete(chatId);
  }

  async ensureStarted(): Promise<void> {
    if (this.server && this.port > 0) return;
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      const srv = createServer((req, res) => {
        void this.handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            sendJson(res, 500, {
              jsonrpc: "2.0",
              error: { code: -32603, message: String(err) },
            });
          }
        });
      });
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address() as AddressInfo | null;
        this.server = srv;
        this.port = addr?.port ?? 0;
        resolve();
      });
    });
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  /** ACP `mcpServers` entry for `session/new` / `session/load` / `session/resume`. */
  async serverConfig(chatId: string): Promise<Record<string, unknown>> {
    await this.ensureStarted();
    return {
      type: "http",
      name: VISUAL_SERVER,
      url: `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(chatId)}`,
      headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
    };
  }

  close(): void {
    this.handlers.clear();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // Ignore.
      }
      this.server = null;
      this.port = 0;
    }
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    // Reject GET/DELETE SSE stream probes cleanly: Streamable HTTP clients
    // fall back to direct JSON POST responses.
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${this.token}`) {
      res.writeHead(401).end();
      return;
    }
    const urlPath = (req.url ?? "").split("?", 1)[0];
    const match = /^\/mcp\/([^/]+)$/.exec(urlPath);
    if (!match) {
      res.writeHead(404).end();
      return;
    }
    const chatId = decodeURIComponent(match[1]);
    const raw = await readBody(req);
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: "Invalid JSON" },
      });
      return;
    }

    // Notifications carry no `id` and expect 202 Accepted.
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }

    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params =
      msg.params && typeof msg.params === "object"
        ? (msg.params as Record<string, unknown>)
        : {};

    if (method === "initialize" || method === "server/discover") {
      const protocolVersion =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : "2025-03-26";
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: VISUAL_SERVER, version: "1.0.0" },
        },
      });
      return;
    }

    if (method === "tools/list") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: VISUAL_TOOL,
              description: VISUAL_TOOL_DESCRIPTION,
              inputSchema: {
                type: "object",
                properties: {
                  html: {
                    type: "string",
                    minLength: 1,
                    maxLength: VISUAL_HTML_MAX,
                    description: "A complete, self-contained HTML document.",
                  },
                  title: {
                    type: "string",
                    minLength: 1,
                    maxLength: VISUAL_TITLE_MAX,
                    description: "A short title, shown in the card's band.",
                  },
                  wide: {
                    type: "boolean",
                    description:
                      "The pane's full width instead of the messages column.",
                  },
                },
                required: ["html", "title"],
              },
              annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                openWorldHint: false,
              },
            },
          ],
        },
      });
      return;
    }

    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const args =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      if (name !== VISUAL_TOOL) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        });
        return;
      }
      const handler = this.handlers.get(chatId);
      if (!handler) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "Chat closed." }],
            isError: true,
          },
        });
        return;
      }
      const html = typeof args.html === "string" ? args.html : "";
      const title = typeof args.title === "string" ? args.title : "Visuel";
      const wide = args.wide === true;
      if (!html.trim()) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "html must not be empty." }],
            isError: true,
          },
        });
        return;
      }
      const toolUseId = handler.takeVisualToolUseId();
      const result = await runVisualTool(
        { html, title, wide },
        toolUseId,
        (visual) => handler.checkVisual(visual),
      );
      sendJson(res, 200, { jsonrpc: "2.0", id, result });
      return;
    }

    sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
  }
}
