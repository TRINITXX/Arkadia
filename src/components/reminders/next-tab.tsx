import { useMemo, useState } from "react";
import { DayHeading } from "@/components/reminders/day-heading";
import { EmptyNote } from "@/components/reminders/empty-note";
import { NextLine } from "@/components/reminders/next-line";
import { ProjectCard } from "@/components/reminders/project-card";
import {
  isSearching,
  searchReminders,
  upcomingByDay,
} from "@/lib/reminderMenu";
import type { Reminder } from "@/lib/reminders";
import type { ReminderLauncher } from "@/lib/useReminderLauncher";
import type { Project } from "@/types";

/** « À venir »: what is not due yet, a day per date, the soonest first, then
 *  a card per project, series first. */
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
  const days = useMemo(
    () => upcomingByDay(searchReminders(upcoming, query), projects, now),
    [upcoming, query, projects, now],
  );
  if (days.length === 0) {
    return (
      <EmptyNote>
        {isSearching(query) ? "Aucun rappel trouvé" : "Rien de programmé"}
      </EmptyNote>
    );
  }
  return (
    <>
      {days.map((day) => (
        <section
          key={day.key}
          className="mt-1.5 flex flex-col gap-2 first:mt-0"
        >
          <DayHeading label={day.label} count={day.count} />
          {day.projects.map((group) => (
            <ProjectCard
              key={group.name}
              name={group.name}
              color={group.project?.color}
            >
              {group.items.map((reminder) => (
                <NextLine
                  key={reminder.id}
                  reminder={reminder}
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
        </section>
      ))}
    </>
  );
}
