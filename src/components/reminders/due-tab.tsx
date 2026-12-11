import { useState } from "react";
import { ConfirmLaunchButton } from "@/components/reminders/confirm-launch-button";
import { DueLine } from "@/components/reminders/due-line";
import { EmptyNote } from "@/components/reminders/empty-note";
import { ProjectCard } from "@/components/reminders/project-card";
import { groupByProject, type Reminder } from "@/lib/reminders";
import type { ReminderLauncher } from "@/lib/useReminderLauncher";
import type { Project } from "@/types";

/** « À lancer »: the due reminders, a card per project. */
export function DueTab({
  due,
  projects,
  launching,
  launcher,
}: {
  due: readonly Reminder[];
  projects: readonly Project[];
  launching: ReadonlySet<string>;
  launcher: ReminderLauncher;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  if (due.length === 0) return <EmptyNote>Aucun rappel à lancer</EmptyNote>;
  const busy = launcher.running || launching.size > 0;
  return (
    <>
      {groupByProject(due, projects).map((group) => {
        const launchable = group.items.filter((r) => launcher.target(r));
        return (
          <ProjectCard
            key={group.name}
            name={group.name}
            color={group.project?.color}
            count={group.items.length}
            action={
              launchable.length > 1 && (
                <ConfirmLaunchButton
                  label={`Lancer les ${launchable.length}`}
                  count={launchable.length}
                  disabled={busy}
                  title={`Une nouvelle conversation par rappel, dans ${group.name}`}
                  className="rounded-full px-2 py-0.5 text-[11px] text-amber-300 hover:bg-amber-400/10"
                  armedClassName="bg-amber-400/15 ring-1 ring-inset ring-amber-400/40"
                  onConfirm={() => void launcher.launchMany(launchable)}
                />
              )
            }
          >
            {group.items.map((reminder) => (
              <DueLine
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
        );
      })}
    </>
  );
}
