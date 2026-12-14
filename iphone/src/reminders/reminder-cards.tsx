import type { ReminderTab } from "@/lib/reminderMenu";
import type { PhoneReminderCard } from "@/lib/remoteReminders";
import { DoneRow } from "~/reminders/done-row";
import { DueRow } from "~/reminders/due-row";
import { LaunchCardButton } from "~/reminders/launch-card-button";
import { NextRow } from "~/reminders/next-row";
import { ProjectCard } from "~/reminders/project-card";
import type { RemindersApi } from "~/reminders/use-reminders";

/** The cards the PC built, a line of the tab's kind in each; in « À lancer »,
 *  « Lancer les N » once a card holds two it can launch (`due-tab.tsx`). */
export function ReminderCards({
  cards,
  tab,
  api,
  openId,
  onToggle,
}: {
  cards: PhoneReminderCard[];
  tab: ReminderTab;
  api: RemindersApi;
  openId: string | null;
  onToggle: (id: string) => void;
}) {
  const busy =
    !api.online ||
    api.busy.size > 0 ||
    cards.some((card) => card.lines.some((l) => l.launching));
  return (
    <>
      {cards.map((card) => {
        const launchable = card.lines
          .filter((l) => l.canLaunch)
          .map((l) => l.id);
        return (
          <ProjectCard
            key={card.name}
            name={card.name}
            color={card.color}
            count={tab === "due" ? card.lines.length : undefined}
            action={
              tab === "due" &&
              launchable.length > 1 && (
                <LaunchCardButton
                  ids={launchable}
                  disabled={busy}
                  onLaunch={(ids) => void api.launch(ids)}
                />
              )
            }
          >
            {card.lines.map((line) => {
              const props = {
                line,
                api,
                open: openId === line.id,
                onToggle: () => onToggle(line.id),
              };
              if (tab === "due") return <DueRow key={line.id} {...props} />;
              if (tab === "next") return <NextRow key={line.id} {...props} />;
              return <DoneRow key={line.id} {...props} />;
            })}
          </ProjectCard>
        );
      })}
    </>
  );
}
