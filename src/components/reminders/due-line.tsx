import { useState } from "react";
import { DatePicker } from "@/components/reminders/date-picker";
import { PromptExcerpt } from "@/components/reminders/prompt-excerpt";
import { ReminderLine } from "@/components/reminders/reminder-line";
import { ACTIONS, KIT, QUIET } from "@/components/reminders/reminder-kit";
import { launchTip } from "@/lib/reminderMenu";
import { dismissReminder, setReminderAt } from "@/lib/reminderStore";
import {
  inOneWeek,
  reminderTitle,
  tomorrowAtNine,
  type Reminder,
} from "@/lib/reminders";
import type { ReminderLauncher } from "@/lib/useReminderLauncher";

/**
 * A due reminder: « Lancer », then « Demain »; unfolded, the start of its
 * prompt, the other dates, and « Supprimer » (« Sauter cette fois » for a
 * series: it comes back at its next date).
 */
export function DueLine({
  reminder,
  launcher,
  launching,
  open,
  onToggle,
}: {
  reminder: Reminder;
  launcher: ReminderLauncher;
  launching: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const target = launcher.target(reminder);
  const series = reminder.repeat !== undefined;
  return (
    <ReminderLine
      title={reminderTitle(reminder.subject)}
      series={series}
      open={open}
      onToggle={onToggle}
      actions={
        <>
          <button
            type="button"
            disabled={!target || launching}
            onClick={() => void launcher.launchOne(reminder)}
            title={launchTip(reminder.conversation, target)}
            className={KIT.launch}
          >
            Lancer
          </button>
          <button
            type="button"
            disabled={launching}
            onClick={() =>
              void setReminderAt(reminder, tomorrowAtNine(new Date()))
            }
            title="Le reporter à demain 9 h"
            className={KIT.later}
          >
            Demain
          </button>
        </>
      }
    >
      <PromptExcerpt prompt={reminder.prompt} />
      <div className={ACTIONS}>
        <button
          type="button"
          disabled={launching}
          onClick={() => void setReminderAt(reminder, inOneWeek(new Date()))}
          className={KIT.chip}
        >
          Dans une semaine
        </button>
        <button
          type="button"
          aria-expanded={picking}
          disabled={launching}
          onClick={() => setPicking((v) => !v)}
          className={KIT.chip}
        >
          Choisir une date
        </button>
        <span className="flex-1" />
        <button
          type="button"
          disabled={launching}
          onClick={() => void dismissReminder(reminder)}
          title={
            !series
              ? "Supprimer ce rappel sans le lancer"
              : reminder.repeat?.times === 1
                ? "Passer ce rappel : c'était la dernière fois, la série s'arrête"
                : "Passer ce rappel : la série reprend à sa prochaine date"
          }
          className={QUIET}
        >
          {series ? "Sauter cette fois" : "Supprimer"}
        </button>
      </div>
      {picking && (
        <DatePicker
          initial={new Date(tomorrowAtNine(new Date()))}
          onPick={(at) => {
            setPicking(false);
            void setReminderAt(reminder, at);
          }}
        />
      )}
    </ReminderLine>
  );
}
