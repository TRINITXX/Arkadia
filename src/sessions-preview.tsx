// Dev only (not in the build): the real recent sessions layer, open, on
// recorded data served through the bridge. `?q=sentry` types a search.
// `?data=real` serves what the Rust commands returned on the real transcripts
// (dumped into `.screenshots/sessions-real/`), instead of the hand-made mock.
import { useEffect } from "react";
import ReactDOM from "react-dom/client";
import "@/styles/app.css";
import { SessionsOverlay } from "@/components/sessions/sessions-overlay";
import { setBridge } from "@/lib/bridge";
import { foldText } from "@/lib/searchTerms";
import type {
  ClaudeSession,
  SessionMatch,
  SessionPassage,
} from "@/lib/sessionsIndex";
import type { Project } from "@/types";

const params = new URLSearchParams(window.location.search);
const REAL = params.get("data") === "real";
const DATA = REAL
  ? "/.screenshots/sessions-real"
  : "/.screenshots/sessions-mock";

type RecordedSession = ClaudeSession & { auto?: boolean };
interface RecordedHit extends Omit<SessionMatch, "passages" | "at"> {
  passages: { role: "user" | "assistant"; text: string }[];
  at: number[];
}
interface RecordedConversation {
  id: string;
  messages: unknown[];
}

async function load<T>(file: string): Promise<T> {
  return (await window.fetch(`${DATA}/${file}`)).json() as Promise<T>;
}

async function loadOr<T>(file: string, fallback: T): Promise<T> {
  try {
    const res = await window.fetch(`${DATA}/${file}`);
    if (!res.ok) return fallback;
    return (await res.json()) as T;
  } catch {
    return fallback;
  }
}

/** The transcript's file name without `.jsonl`: the session id. */
const stem = (path: string) =>
  (path.split(/[\\/]/).pop() ?? "").replace(/\.jsonl$/, "");

/** The recorded hit, shaped as `search_claude_sessions` returns it. */
function toMatch(hit: RecordedHit): SessionMatch {
  const passages: SessionPassage[] = hit.passages.map((p, i) => ({
    role: p.role,
    text: p.text,
    at: hit.at[i] ?? 0,
    key: "",
  }));
  return { ...hit, passages };
}

/** Types the query in the search field, as the user would. */
function TypeQuery({ query }: { query: string }) {
  useEffect(() => {
    if (!query) return;
    const input = document.querySelector<HTMLInputElement>(".sx-search input");
    if (!input) return;
    const setValue = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    setValue?.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, [query]);
  return null;
}

/** The hand-made mock: one conversation, results for « sentry » only. */
async function mockInvoke(): Promise<
  (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
> {
  const [sessions, search, conversation] = await Promise.all([
    load<RecordedSession[]>("sessions.json"),
    load<{ hits: RecordedHit[] }>("search.json"),
    load<RecordedConversation>("conversation.json"),
  ]);
  const listed = sessions.filter((s) => !s.auto);
  return async (cmd, args) => {
    const path = typeof args?.path === "string" ? args.path : "";
    switch (cmd) {
      case "list_claude_sessions":
        return listed;
      case "warm_session_index":
        return { sessions: listed.length, messages: 0, ms: 0 };
      case "release_session_index":
        return undefined;
      case "search_claude_sessions": {
        const query = typeof args?.query === "string" ? args.query : "";
        return foldText(query).includes("sentry")
          ? search.hits.map(toMatch)
          : [];
      }
      case "session_preview":
        return path.includes(conversation.id) ? conversation.messages : [];
      case "session_passage": {
        const at = typeof args?.at === "number" ? args.at : 0;
        return {
          role: "assistant",
          text: `Message n° ${at} : un passage inventé, assez long pour voir la bulle et la façon dont le texte y est coupé quand il dépasse la place disponible.`,
          at,
          key: "",
        };
      }
      default:
        throw new Error(`${cmd} : absent de l'aperçu`);
    }
  };
}

/** What the real commands returned, recorded per query and per session. */
async function realInvoke(): Promise<
  (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
> {
  const sessions = await load<ClaudeSession[]>("sessions.json");
  return async (cmd, args) => {
    const path = typeof args?.path === "string" ? args.path : "";
    switch (cmd) {
      case "list_claude_sessions":
        return sessions;
      case "warm_session_index":
        return { sessions: sessions.length, messages: 0, ms: 0 };
      case "release_session_index":
        return undefined;
      case "search_claude_sessions": {
        const query = typeof args?.query === "string" ? args.query : "";
        const key = foldText(query.trim()).replace(/\s+/g, "_");
        return loadOr<SessionMatch[]>(`search-${key}.json`, []);
      }
      case "session_preview":
        return loadOr<unknown[]>(`conversation-${stem(path)}.json`, []);
      case "session_passage": {
        const at = typeof args?.at === "number" ? args.at : 0;
        const all = await loadOr<Record<string, SessionPassage>>(
          `passages-${stem(path)}.json`,
          {},
        );
        return all[String(at)] ?? null;
      }
      default:
        throw new Error(`${cmd} : absent de l'aperçu`);
    }
  };
}

async function main() {
  const [projects, invoke] = await Promise.all([
    load<Project[]>("projects.json"),
    REAL ? realInvoke() : mockInvoke(),
  ]);
  setBridge({
    invoke: async <T,>(cmd: string, args?: Record<string, unknown>) =>
      (await invoke(cmd, args)) as T,
    listen: async () => () => {},
    openUrl: async () => {},
    mediaUrl: (path) => path,
  });

  const query = params.get("q") ?? "";
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <>
      <SessionsOverlay
        open
        onClose={() => {}}
        onResume={() => {}}
        livePaneBySession={{}}
        onFocusPane={() => {}}
        projects={projects}
      />
      <TypeQuery query={query} />
    </>,
  );
}

void main();
