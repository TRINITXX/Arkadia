/**
 * A stand-in for `window.__TAURI_INTERNALS__` on the client page (served by
 * pc1, shown on the Mac), so the desktop's own modules keep calling `invoke`
 * and `listen` from `@tauri-apps/api` and reach pc1 over the socket instead.
 *
 * Mapped from `@tauri-apps/api` 2.10: `invoke` and `transformCallback`
 * (`core.js`), `plugin:event|listen` and `|unlisten` with
 * `__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener` (`event.js`),
 * `convertFileSrc`, and `metadata` (`window.js`, `webview.js`).
 *
 * `isTauri()` reads `globalThis.isTauri`, which only a real Tauri webview
 * sets: the shim leaves it unset, so the page counts as a plain browser
 * (`chatVisualDom` then builds a visual's frame with `srcdoc`, as the phone
 * does, instead of the `arkvisual` protocol only a Tauri webview serves).
 *
 * When a real `__TAURI_INTERNALS__` exists (the macOS shell loading this
 * page), it is wrapped: commands starting with `NATIVE_PREFIXES` stay local,
 * once the shell has announced itself (`__ARKADIA_MAC_SHELL__`). Anywhere
 * else (Safari) they are dropped.
 * Tauri locks that global and its methods, so the wrapper inherits from it
 * and goes in a global of its own (`installInternals`).
 */

/**
 * Command prefixes the Mac shell runs itself (`mac_notify`, `mac_set_badge`),
 * in the shell only (`nativePrefixesFor`).
 */
export const NATIVE_PREFIXES: readonly string[] = ["mac_"];

/** What the page runs natively in `target`: nothing outside the Mac shell. */
export function nativePrefixesFor(target: ShimTarget): readonly string[] {
  return target.__ARKADIA_MAC_SHELL__ ? NATIVE_PREFIXES : [];
}

/** Commands that only mean something in pc1's own window: answered here. */
const LOCAL_NOOP_COMMANDS: ReadonlySet<string> = new Set([
  // The brain's own bookkeeping.
  "ui_heartbeat",
  "set_pane_projects",
  "remote_desktop_chat_input",
  // pc1's session index, which the brain (and its idle watchdog) keeps.
  "warm_session_index",
  "release_session_index",
  // Chrome of pc1 muted for a dictation there.
  "dictation_mute_set",
]);
/**
 * Same, by prefix: pc1's popups and notifications, and the Mac shell's
 * commands when the page runs elsewhere (Safari): never sent to pc1.
 */
const LOCAL_NOOP_PREFIXES: readonly string[] = ["popup_", ...NATIVE_PREFIXES];

/** A search reads the whole history: it can take longer than a command. */
const SLOW_COMMANDS: ReadonlySet<string> = new Set([
  "list_claude_sessions",
  "search_claude_sessions",
]);

export function isLocalNoop(cmd: string): boolean {
  return (
    LOCAL_NOOP_COMMANDS.has(cmd) ||
    LOCAL_NOOP_PREFIXES.some((p) => cmd.startsWith(p))
  );
}

export function isSlowCommand(cmd: string): boolean {
  return SLOW_COMMANDS.has(cmd);
}

/** What the shim needs of the connection (`clientLink.ts`). */
export interface ShimLink {
  /** Runs `cmd` on pc1; a raw body comes back as an `ArrayBuffer`. */
  invoke(cmd: string, args: Record<string, unknown>): Promise<unknown>;
  /** Hears the desktop event `event` until the returned function is called. */
  listen(event: string, handler: (payload: unknown) => void): () => void;
}

interface TauriInternals {
  invoke?: (
    cmd: string,
    args?: Record<string, unknown>,
    options?: unknown,
  ) => Promise<unknown>;
  transformCallback?: (
    callback?: (data: unknown) => void,
    once?: boolean,
  ) => number;
  unregisterCallback?: (id: number) => void;
  runCallback?: (id: number, data: unknown) => void;
  convertFileSrc?: (path: string, protocol?: string) => string;
  metadata?: unknown;
}

interface EventPluginInternals {
  unregisterListener?: (event: string, eventId: number) => void;
}

/** The globals the shim fills in (`window`, in the page). */
export interface ShimTarget {
  __TAURI_INTERNALS__?: TauriInternals;
  __TAURI_EVENT_PLUGIN_INTERNALS__?: EventPluginInternals;
  /**
   * The shim over a real Tauri runtime, which `@tauri-apps/api` reads before
   * `__TAURI_INTERNALS__` in a build (`tauriShimIndirection`, vite.config.ts).
   */
  __ARKADIA_TAURI_INTERNALS__?: TauriInternals;
  /** Set by the Mac shell before the page's scripts run. */
  __ARKADIA_MAC_SHELL__?: { version: number };
}

/** The label pc1 gives the client's calls (`remote::client::CLIENT_LABEL`). */
const LABEL = "client";

export function installTauriShim(
  target: ShimTarget,
  link: ShimLink,
  nativePrefixes: readonly string[] = nativePrefixesFor(target),
): void {
  // The runtime this wraps, if any. Tauri defines its methods with
  // `Object.defineProperty` (neither writable nor configurable, `core.js`):
  // they are read here, never replaced.
  const real = target.__TAURI_INTERNALS__ ?? null;

  // Callbacks by id, only those made here (no real runtime). With one, its
  // own ids serve: a Channel of one of its plugins is called by id from
  // Rust, and a handler of ours runs through its `runCallback`.
  let nextCallbackId = 1;
  const callbacks = new Map<number, (data: unknown) => void>();

  function unregisterCallback(id: number): void {
    if (!callbacks.delete(id)) real?.unregisterCallback?.(id);
  }

  function transformCallback(
    callback?: (data: unknown) => void,
    once = false,
  ): number {
    if (real?.transformCallback) return real.transformCallback(callback, once);
    const id = nextCallbackId++;
    callbacks.set(id, (data) => {
      if (once) unregisterCallback(id);
      callback?.(data);
    });
    return id;
  }

  function runCallback(id: number, data: unknown): void {
    const own = callbacks.get(id);
    if (own) own(data);
    else real?.runCallback?.(id, data);
  }

  // Event listeners by the id `plugin:event|listen` answered with.
  let nextEventId = 1;
  const listeners = new Map<number, { handlerId: number; stop: () => void }>();

  function addListener(args: Record<string, unknown>): number {
    const event = String(args.event);
    const handlerId = Number(args.handler);
    const id = nextEventId++;
    // The shape of Tauri's `Event`: its handlers read `payload` (and `id`,
    // which `once` hands back to `unlisten`).
    const stop = link.listen(event, (payload) =>
      runCallback(handlerId, { event, id, payload }),
    );
    listeners.set(id, { handlerId, stop });
    return id;
  }

  /** Both `event.js` (`unregisterListener`, then `plugin:event|unlisten`) end here. */
  function removeListener(eventId: number): boolean {
    const listener = listeners.get(eventId);
    if (!listener) return false;
    listeners.delete(eventId);
    listener.stop();
    unregisterCallback(listener.handlerId);
    return true;
  }

  async function invoke(
    cmd: string,
    args: Record<string, unknown> = {},
    options?: unknown,
  ): Promise<unknown> {
    if (cmd === "plugin:event|listen") return addListener(args);
    if (cmd === "plugin:event|unlisten") {
      removeListener(Number(args.eventId));
      return undefined;
    }
    if (real?.invoke && nativePrefixes.some((p) => cmd.startsWith(p)))
      return real.invoke(cmd, args, options);
    if (isLocalNoop(cmd)) return undefined;
    return link.invoke(cmd, args);
  }

  function convertFileSrc(path: string, protocol = "asset"): string {
    // pc1's `arkmedia` protocol is its server's `/video` route here. `bridge`
    // asks for the bare protocol (`path` empty) and adds `?path=` itself.
    if (protocol === "arkmedia")
      return path === "" ? "/video" : `/video?path=${encodeURIComponent(path)}`;
    if (real?.convertFileSrc) return real.convertFileSrc(path, protocol);
    // No other protocol is served to this page.
    return `${protocol}://localhost/${encodeURIComponent(path)}`;
  }

  // Over a real runtime, the rest (`metadata`, `ipc`, `plugins`) is its own,
  // through the prototype: `getCurrentWindow()` is the Mac's window.
  const own = (value: unknown): PropertyDescriptor => ({
    value,
    writable: true,
    configurable: true,
    enumerable: true,
  });
  const internals: TauriInternals = Object.create(real ?? Object.prototype, {
    invoke: own(invoke),
    transformCallback: own(transformCallback),
    unregisterCallback: own(unregisterCallback),
    runCallback: own(runCallback),
    convertFileSrc: own(convertFileSrc),
    // `getCurrentWindow()` and `getCurrentWebview()` read the label here.
    ...(real
      ? {}
      : {
          metadata: own({
            currentWindow: { label: LABEL },
            currentWebview: { windowLabel: LABEL, label: LABEL },
          }),
        }),
  });
  installInternals(target, internals);

  // Tauri defines this global as it does `__TAURI_INTERNALS__`, but its
  // object is a plain one: its method is replaced in place.
  const eventInternals = target.__TAURI_EVENT_PLUGIN_INTERNALS__;
  const realUnregister =
    eventInternals?.unregisterListener?.bind(eventInternals);
  const unregisterListener = (event: string, eventId: number) => {
    if (!removeListener(eventId)) realUnregister?.(event, eventId);
  };
  if (eventInternals) eventInternals.unregisterListener = unregisterListener;
  else target.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener };
}

/**
 * `window.__TAURI_INTERNALS__` becomes the shim when it can: in a browser,
 * where it does not exist. Tauri defines it with `Object.defineProperty`
 * and a bare `value` (`manager/webview.rs`): neither writable nor
 * configurable, assigning it throws. The shim then goes in its own global,
 * which the build makes `@tauri-apps/api` read first.
 */
function installInternals(target: ShimTarget, internals: TauriInternals): void {
  const key = "__TAURI_INTERNALS__";
  const current = Object.getOwnPropertyDescriptor(target, key);
  if (!current || current.configurable)
    Object.defineProperty(target, key, {
      value: internals,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  else if (current.writable) target[key] = internals;
  else target.__ARKADIA_TAURI_INTERNALS__ = internals;
}
