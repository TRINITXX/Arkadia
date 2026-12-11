import { useMemo, useState } from "react";
import { EmptyNote } from "@/components/reminders/empty-note";
import { NextLine } from "@/components/reminders/next-line";
import { ProjectCard } from "@/components/reminders/project-card";
import {
  groupUpcoming,
  isSearching,
  searchReminders,
} from "@/lib/reminderMenu";
import type { Reminder } from "@/lib/reminders";
import type { ReminderLauncher } from "@/lib/useReminderLauncher";
import type { Project } from "@/types";

/** « À venir »: what is not due yet, a card per project, series first. */
export function NextTab({
  upcoming,
  projects,
  query,
  now,
  launching,
  launcher,
}: {
  upcoming: readonly Reminder[];
  projects: readonly Project[];
  query: string;
  /** Epoch ms. */
  now: number;
  launching: ReadonlySet<string>;
  launcher: ReminderLauncher;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const groups = useMemo(
    () => groupUpcoming(searchReminders(upcoming, query), projects),
    [upcoming, query, projects],
  );
  if (groups.length === 0) {
    return (
      <EmptyNote>
        {isSearching(query) ? "Aucun rappel trouvé" : "Rien de programmé"}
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
          {group.items.map((reminder) => (
            <NextLine
              key={reminder.id}
              reminder={reminder}
              now={date}
              launcher={launcher}
              launching={launching.has(reminder.id)}
              open={openId === reminder.id}
              onToggle={() =>
                setOpenId((id) => (id === reminder.id ? null : reminder.id))
              }
            />
          ))}
        </ProjectCard>
      ))}
    </>
  );
}
