import { useState } from "react";
import { ChatPane } from "@/components/chat/chat-pane";
import { useClientView, type ClientLink } from "@/client/clientLink";
import { useClientChat } from "@/client/useClientChat";
import type {
  RemotePane,
  RemoteProject,
  RemoteSnapshot,
} from "@/lib/remoteSnapshot";
import type { PaneState } from "@/types";

/**
 * Throwaway: lists the brain's projects, tabs and panes and mounts the
 * desktop's `ChatPane` on a chat pane, to try the shim on a real component.
 * The desktop layout replaces it.
 */
export function ClientApp({ link }: { link: ClientLink }) {
  const { status, snapshot } = useClientView(link);
  const [picked, setPicked] = useState<RemotePane | null>(null);
  useClientChat(link, picked?.chat && picked.chatPane ? picked.id : null);

  if (status === "replaced")
    return (
      <p className="mt-[45vh] text-center text-sm text-zinc-500">
        Ouvert ailleurs. Cliquez ici pour reprendre Arkadia dans cette fenêtre.
      </p>
    );

  if (!snapshot)
    return (
      <p className="mt-[45vh] text-center text-sm text-zinc-500">
        {status === "open"
          ? "En attente de l’état d’Arkadia…"
          : status === "lost"
            ? "Connexion à Arkadia perdue, reprise…"
            : "Pas connecté à Arkadia."}
      </p>
    );

  return (
    <div className="flex h-screen bg-[#0a0a0a] text-zinc-200">
      <aside className="w-[340px] shrink-0 overflow-y-auto border-r border-zinc-800 p-3 text-sm">
        {status !== "open" && (
          <p className="mb-2 text-amber-400">Connexion perdue, reprise…</p>
        )}
        {allProjects(snapshot).map((project) => (
          <ProjectBlock
            key={project.id}
            project={project}
            pickedId={picked?.id ?? null}
            onPick={setPicked}
          />
        ))}
      </aside>
      <main className="min-w-0 flex-1">
        {picked?.chat && picked.chatPane ? (
          <ChatPane
            key={picked.id}
            pane={paneState(picked)}
            chat={picked.chatPane}
            isActive
            onActivate={noop}
            onSession={noop}
            onLabel={noop}
            onKeepAccount={noop}
            liveSessions={() => Promise.resolve(new Set<string>())}
            onToast={(level, message) => console.warn(`[${level}]`, message)}
          />
        ) : (
          <p className="mt-[45vh] text-center text-sm text-zinc-500">
            {picked
              ? "Ce volet est un terminal : pas encore affiché ici."
              : "Choisissez un volet de conversation."}
          </p>
        )}
      </main>
    </div>
  );
}

function noop() {}

function allProjects(snapshot: RemoteSnapshot): RemoteProject[] {
  return [...snapshot.active, ...snapshot.groups.flatMap((g) => g.projects)];
}

/** What the desktop's `ChatPane` reads of a pane, from the snapshot's. */
function paneState(pane: RemotePane): PaneState {
  return {
    id: pane.id,
    title: pane.title,
    cwd: null,
    accountId: pane.chatAccount ?? undefined,
    chat: pane.chatPane,
  };
}

function ProjectBlock({
  project,
  pickedId,
  onPick,
}: {
  project: RemoteProject;
  pickedId: string | null;
  onPick: (pane: RemotePane) => void;
}) {
  return (
    <section className="mb-3">
      <h2 className="font-semibold" style={{ color: project.color }}>
        {project.name}
      </h2>
      {project.tabs.map((tab) => (
        <div key={tab.id} className="ml-3 mt-1">
          <div className="text-zinc-400">{tab.title}</div>
          {tab.panes.map((pane) => (
            <button
              key={pane.id}
              type="button"
              onClick={() => onPick(pane)}
              className={`ml-3 block w-full truncate rounded px-2 py-0.5 text-left hover:bg-zinc-800 ${
                pane.id === pickedId ? "bg-zinc-800" : ""
              }`}
            >
              {pane.chat ? "Conversation" : "Terminal"} · {pane.title}
            </button>
          ))}
        </div>
      ))}
    </section>
  );
}
