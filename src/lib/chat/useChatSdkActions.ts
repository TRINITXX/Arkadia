import { invoke } from "@tauri-apps/api/core";
import { useMemo } from "react";
import { chatCommand, subscribeChat } from "@/lib/chat/chatEvents";
import { heldForModel } from "@/lib/chat/chatHeld";
import { runHeld } from "@/lib/chat/chatLive";
import type { McpAction } from "@/lib/chat/chatSlash";
import { answeredError } from "@/lib/hostTabs";
import { isRemote } from "@/lib/paneTransport";
import {
  authOpensOnOwner,
  chatMcpAction,
  peerRequest,
  signInOpenedOn,
} from "@/lib/peerActions";
import { localHost, otherHost } from "@/lib/remoteTabs";
import type {
  ContextDetail,
  EffortLevel,
  ElicitationAnswer,
} from "@/lib/chat/chatProtocol";

/**
 * What the chat's settings ask of its server: effort, a queued message
 * withdrawn, an MCP request answered, the context's breakdown, the MCP
 * servers' state, plugins reloaded. The breakdown costs token counts: asked
 * on hover, kept `CONTEXT_CACHE_MS`.
 */
export interface ChatSdkActions {
  setEffort: (effort: EffortLevel) => void;
  /** The uuid of a message still « en attente ». */
  removeQueued: (uuid: string) => void;
  answerElicitation: (requestId: string, result: ElicitationAnswer) => void;
  contextDetail: () => Promise<ContextDetail>;
  refreshMcp: () => void;
  /** /mcp's buttons: resolves with the page to sign in on, if one is left. */
  mcpAction: (server: string, action: McpAction) => Promise<string | undefined>;
  reloadPlugins: () => void;
  /** A past visual's page with its images in (`visual_html` into the state). */
  visualHtml?: (toolUseId: string) => void;
  /** « Ouvrir dans le navigateur »: the page as its card shows it. */
  openVisual?: (html: string, title: string) => void;
}

/** A breakdown this recent answers the next hover. */
export const CONTEXT_CACHE_MS = 30_000;

/** The latest breakdown asked, by chat: a pane that remounts keeps it. */
const detailCache = new Map<
  string,
  { at: number; detail: Promise<ContextDetail> }
>();

/** A sign-in's page asked: a reconnection first, a slow server's too. */
const MCP_ACTION_TIMEOUT_MS = 60_000;

/** `getContextUsage` full counts tokens: a few seconds at most. */
const DETAIL_TIMEOUT_MS = 20_000;

export function useChatSdkActions(
  chatId: string,
  accountId: string | undefined,
  onError: (message: string) => void,
  /** A word that is no failure (a sign-in page opened on the other machine). */
  onInfo?: (message: string) => void,
): ChatSdkActions {
  return useMemo(() => {
    const run = (command: Parameters<typeof chatCommand>[1]) => {
      // An MCP request answered while the local model starts: held, its
      // refusal said in the column (`runHeld`).
      if (heldForModel(accountId, command)) {
        void runHeld(chatId, accountId, command);
        return;
      }
      chatCommand(accountId, command).catch((e: unknown) => onError(String(e)));
    };
    const askDetail = () =>
      new Promise<ContextDetail>((resolve, reject) => {
        const requestId = `context:${Date.now()}:${Math.random()}`;
        const done = () => {
          window.clearTimeout(timer);
          off();
        };
        const timer = window.setTimeout(() => {
          done();
          reject(new Error("Le chat ne répond pas"));
        }, DETAIL_TIMEOUT_MS);
        const off = subscribeChat(chatId, (event) => {
          if (event.type !== "context_detail" || event.requestId !== requestId)
            return;
          done();
          if (event.detail) resolve(event.detail);
          else reject(new Error(event.error ?? "Détail indisponible"));
        });
        chatCommand(accountId, {
          type: "context_detail",
          chatId,
          requestId,
        }).catch((e: unknown) => {
          done();
          reject(e instanceof Error ? e : new Error(String(e)));
        });
      });
    return {
      setEffort: (effort) => run({ type: "set_effort", chatId, effort }),
      removeQueued: (uuid) => run({ type: "cancel_queued", chatId, uuid }),
      answerElicitation: (requestId, result) =>
        run({ type: "elicit_answer", chatId, requestId, result }),
      contextDetail: () => {
        const now = Date.now();
        const cached = detailCache.get(chatId);
        if (cached && now - cached.at < CONTEXT_CACHE_MS) return cached.detail;
        const detail = askDetail();
        detailCache.set(chatId, { at: now, detail });
        // A failure is asked again on the next hover.
        detail.catch(() => {
          if (detailCache.get(chatId)?.detail === detail)
            detailCache.delete(chatId);
        });
        return detail;
      },
      refreshMcp: () => run({ type: "mcp_status", chatId }),
      mcpAction: async (server, action) => {
        const authUrl = await mcpAction(chatId, accountId, server, action);
        // A chat of the other machine whose sign-in comes back to a server
        // there: that machine opened the page (`chatMcp`), not this one.
        if (authUrl && isRemote(chatId) && authOpensOnOwner(authUrl)) {
          onInfo?.(signInOpenedOn(otherHost(localHost())));
          return undefined;
        }
        return authUrl;
      },
      reloadPlugins: () => run({ type: "reload_plugins", chatId }),
      visualHtml: (toolUseId) =>
        run({ type: "visual_html", chatId, toolUseId }),
      openVisual: (html, title) => {
        if (!isRemote(chatId))
          return run({ type: "visual_open", chatId, html, title });
        openRemoteVisual(chatId, html, title).catch((e: unknown) =>
          onError(String(e)),
        );
      },
    };
  }, [chatId, accountId, onError, onInfo]);
}

/**
 * « Ouvrir dans le navigateur » on a visual of the other machine's chat: its
 * card already carries the page, so this machine's own chat server writes
 * and opens it here, where Alexis clicked (the peer link refuses
 * `visual_open`). The one direct `chat_command` for a remote pane: nothing
 * of that chat runs here. It may start this machine's main server
 * (`starts_server`), fine for a click.
 */
export function openRemoteVisual(
  chatId: string,
  html: string,
  title: string,
): Promise<void> {
  return invoke("chat_command", {
    accountId: null,
    command: { type: "visual_open", chatId, html, title },
  });
}

/**
 * /mcp's button for one server: resolves with the page to sign in on, if one
 * is left. Outside a pane too: the phone's /mcp (App's `chatMcp`), whose
 * `from` never hands the chat back to the PC (`chatCommand`).
 */
export function mcpAction(
  chatId: string,
  accountId: string | undefined,
  server: string,
  action: McpAction,
  from: "desktop" | "phone" = "desktop",
): Promise<string | undefined> {
  if (isRemote(chatId)) return peerMcpAction(chatId, server, action);
  return new Promise<string | undefined>((resolve, reject) => {
    const requestId = `mcp:${Date.now()}:${Math.random()}`;
    const done = () => {
      window.clearTimeout(timer);
      off();
    };
    const timer = window.setTimeout(() => {
      done();
      reject(new Error("Le chat ne répond pas"));
    }, MCP_ACTION_TIMEOUT_MS);
    const off = subscribeChat(chatId, (event) => {
      if (event.type !== "mcp_action_done" || event.requestId !== requestId)
        return;
      done();
      if (event.error) reject(new Error(event.error));
      else resolve(event.authUrl);
    });
    chatCommand(
      accountId,
      { type: "mcp_action", chatId, requestId, server, action },
      from,
    ).catch((e: unknown) => {
      done();
      reject(e instanceof Error ? e : new Error(String(e)));
    });
  });
}

/**
 * /mcp's button on a chat of the other machine: run there with its rules
 * (`chatMcp`, `origin: "peer"`). Resolves with the sign-in's page as it
 * answered: that machine already opened it when its callback comes back
 * there (`authOpensOnOwner`), the caller opens any other one here.
 */
async function peerMcpAction(
  chatId: string,
  server: string,
  action: McpAction,
): Promise<string | undefined> {
  const answer = await peerRequest(
    chatMcpAction(chatId, server, action),
    "Action MCP impossible",
  );
  const why = answeredError(answer);
  if (why) throw new Error(why);
  return typeof answer.authUrl === "string" && answer.authUrl !== ""
    ? answer.authUrl
    : undefined;
}
