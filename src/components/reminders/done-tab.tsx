import { useMemo, useState } from "react";
import { DoneLine } from "@/components/reminders/done-line";
import { EmptyNote } from "@/components/reminders/empty-note";
import { ProjectCard } from "@/components/reminders/project-card";
import { isSearching, visibleHistory } from "@/lib/reminderMenu";
import { requeueReminder } from "@/lib/reminderStore";
import { groupByProject, type HistoryEntry } from "@/lib/reminders";
import { useMounted } from "@/lib/useMounted";
import type { Project } from "@/types";

/**
 * « Faits »: the last 7 days of the history, or all of it for a search; a
 * card per project, the latest first.
 */
export function DoneTab({
  history,
  projects,
  query,
  now,
  onOpen,
}: {
  history: readonly HistoryEntry[];
  projects: readonly Project[];
  query: string;
  /** Epoch ms. */
  now: number;
  onOpen: (entry: HistoryEntry) => Promise<void>;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const mounted = useMounted();
  const [note, setNote] = useState<{ id: string; text: string } | null>(null);
  const groups = useMemo(
    () => groupByProject(visibleHistory(history, query, now), projects),
    [history, query, now, projects],
  );

  const requeue = async (entry: HistoryEntry) => {
    setNote(null);
    if (await requeueReminder(entry)) return;
    if (!mounted.current) return;
    setNote({
      id: entry.id,
      text: "Impossible de le remettre en attente : un rappel attend déjà sous cet identifiant, ou son fichier a disparu.",
    });
    setOpenId(entry.id);
  };

  if (groups.length === 0) {
    return (
      <EmptyNote>
        {isSearching(query)
          ? "Aucun rappel trouvé"
          : "Aucun rappel fait ces 7 derniers jours"}
      </EmptyNote>
    );
  }
  const date = new Date(now);
  return (
    <>
      {groups.map((group) => (
        <ProjectCard
          key={group.name}
          name={group.name}
          color={group.project?.color}
        >
          {group.items.map((entry) => (
            <DoneLine
              key={entry.id}
              entry={entry}
              now={date}
              open={openId === entry.id}
              note={note?.id === entry.id ? note.text : null}
              onToggle={() =>
                setOpenId((id) => (id === entry.id ? null : entry.id))
              }
              onOpen={onOpen}
              onRequeue={(e) => void requeue(e)}
            />
          ))}
        </ProjectCard>
      ))}
    </>
  );
}
