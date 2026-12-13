/**
 * The socket to Arkadia's remote server (src-tauri `remote`), shared by the
 * phone page (`src/mobile/remote.ts`) and the client page (`src/client/`):
 * its URL, a reconnect with backoff, and requests answered by `reply`, which
 * fail with a `TransientError` when the connection drops or stays silent.
 * What the messages mean (snapshot, frames, events) is the caller's.
 */

import { TransientError } from "@/lib/bridge";
import type { ClientMsg, ServerMsg } from "@/lib/remoteProtocol";

const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 5000;
export const REQUEST_TIMEOUT_MS = 20_000;
/**
 * A PC that is off leaves connections hanging instead of refusing them: past
 * this, the socket gives up (`onclose` follows, then the retry).
 */
const CONNECT_TIMEOUT_MS = 5000;

/** A dev override from the page URL (`?ws=host:port`, `?gate=host:port`). */
export function override(name: string): string | null {
  return new URLSearchParams(window.location.search).get(name);
}

/** The page's own `/ws` (or the `?ws=` override), with `query` if any. */
export function socketUrl(query = ""): string {
  const tail = query ? `/ws?${query}` : "/ws";
  const host = override("ws");
  if (host) return `ws://${host}${tail}`;
  const scheme = window.location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${window.location.host}${tail}`;
}

/** A `reply` marked `encoding: "base64"`: the raw body it carried. */
function decodeBase64(data: string): ArrayBuffer {
  const binary = window.atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export interface RemoteSocketOptions {
  /** The socket's address; the page's own `/ws` by default. */
  url?: () => string;
  /** A socket starts opening (the first one, and every retry). */
  onConnecting?: () => void;
  /** The socket opened; `again`: it is not the first time. */
  onOpen?: (again: boolean) => void;
  /** The socket closed, its pending requests already failed. */
  onClose?: () => void;
  /** Everything but a `reply`. */
  onMessage?: (msg: ServerMsg) => void;
}

export interface RemoteSocket {
  /** Opens the connection (call once); it then keeps itself up. */
  connect(): void;
  /** Opens one now if none is up or opening, e.g. the page came back. */
  resume(): void;
  /** Same, with the retry delay back at its start. */
  reconnectNow(): void;
  /**
   * No retry once the socket in use closes, until `resume` or
   * `reconnectNow`: a client page another one replaced (`replaced`).
   */
  hold(): void;
  isOpen(): boolean;
  /** False when the connection is down: the message is dropped, not queued. */
  send(msg: ClientMsg): boolean;
  /**
   * Sends the message `build` makes for a fresh id and waits for its `reply`:
   * its `result` (an `ArrayBuffer` for a raw body), or an `Error` for its
   * `error`. A `TransientError` when the socket is down, drops, or stays
   * silent past `timeoutMs`.
   */
  request<T>(build: (id: number) => ClientMsg, timeoutMs?: number): Promise<T>;
}

export function createRemoteSocket(
  options: RemoteSocketOptions = {},
): RemoteSocket {
  const address = options.url ?? (() => socketUrl());
  let socket: WebSocket | null = null;
  let retryMs = RETRY_MIN_MS;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let openedBefore = false;
  let held = false;
  let nextRequestId = 1;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (e: Error) => void }
  >();

  function connect() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    const ws = new WebSocket(address());
    socket = ws;
    // Closing a socket still connecting fires `onclose`.
    const giveUp = setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) ws.close();
    }, CONNECT_TIMEOUT_MS);
    options.onConnecting?.();
    ws.onopen = () => {
      clearTimeout(giveUp);
      retryMs = RETRY_MIN_MS;
      const again = openedBefore;
      openedBefore = true;
      options.onOpen?.(again);
    };
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data)) as ServerMsg;
      if (msg.t === "reply") {
        const waiting = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error !== undefined) waiting?.reject(new Error(msg.error));
        else
          waiting?.resolve(
            msg.encoding === "base64"
              ? decodeBase64(String(msg.result))
              : msg.result,
          );
      } else options.onMessage?.(msg);
    };
    ws.onclose = () => {
      clearTimeout(giveUp);
      if (socket !== ws) return;
      socket = null;
      for (const p of pending.values())
        p.reject(new TransientError("connexion perdue"));
      pending.clear();
      options.onClose?.();
      if (held) return;
      retryTimer = setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    };
  }

  function isOpen(): boolean {
    return socket?.readyState === WebSocket.OPEN;
  }

  function send(msg: ClientMsg): boolean {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(msg));
    return true;
  }

  function request<T>(
    build: (id: number) => ClientMsg,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = nextRequestId++;
      if (!send(build(id))) {
        reject(new TransientError("Arkadia injoignable"));
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new TransientError("pas de réponse d’Arkadia"));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  return {
    connect,
    resume() {
      held = false;
      if (!socket) connect();
    },
    reconnectNow() {
      held = false;
      retryMs = RETRY_MIN_MS;
      if (!socket) connect();
    },
    hold() {
      held = true;
    },
    isOpen,
    send,
    request,
  };
}
