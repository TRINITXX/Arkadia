import { useState } from "react";
import { DatePicker } from "@/components/reminders/date-picker";
import { PromptExcerpt } from "@/components/reminders/prompt-excerpt";
import { ReminderLine } from "@/components/reminders/reminder-line";
import { ACTIONS, KIT, QUIET } from "@/components/reminders/reminder-kit";
import { launchTip, repeatPills } from "@/lib/reminderMenu";
import {
  dismissReminder,
  setReminderAt,
  setReminderRepeat,
  stopReminder,
} from "@/lib/reminderStore";
import {
  repeatLabel,
  reminderTitle,
  rhythmAt,
  upcomingDayLabel,
  type Reminder,
} from "@/lib/reminders";
import type { ReminderLauncher } from "@/lib/useReminderLauncher";

/**
 * A reminder to come: its rhythm or its day at the right. Unfolded, a single
 * one offers « Lancer maintenant », a date and « Supprimer »; a series, its
 * rhythms as pills as well, and « Arrêter ».
 */
export function NextLine({
  reminder,
  now,
  launcher,
  launching,
  open,
  onToggle,
}: {
  reminder: Reminder;
  now: Date;
  launcher: ReminderLauncher;
  launching: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const target = launcher.target(reminder);
  const { repeat } = reminder;
  return (
    <ReminderLine
      title={reminderTitle(reminder.subject)}
      series={repeat !== undefined}
      meta={
        repeat
          ? repeatLabel(repeat, rhythmAt(reminder))
          : upcomingDayLabel(reminder.at, now)
      }
      open={open}
      onToggle={onToggle}
    >
      {repeat && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          {repeatPills(repeat, rhythmAt(reminder)).map((pill) => (
            <button
              key={pill.label}
              type="button"
              disabled={launching}
              aria-pressed={pill.active}
              onClick={() => {
                if (!pill.active) void setReminderRepeat(reminder, pill.repeat);
              }}
              className={pill.active ? KIT.chipOn : KIT.chip}
            >
              {pill.label}
            </button>
          ))}
        </div>
      )}
      <PromptExcerpt prompt={reminder.prompt} />
      <div className={ACTIONS}>
        <button
          type="button"
          disabled={!target || launching}
          onClick={() => launcher.launchOne(reminder)}
          title={launchTip(reminder.conversation, target)}
          className={KIT.chip}
        >
          Lancer maintenant
        </button>
        <button
          type="button"
          aria-expanded={picking}
          disabled={launching}
          onClick={() => setPicking((v) => !v)}
          title={repeat ? "Changer son prochain passage" : undefined}
          className={KIT.chip}
        >
          Choisir une date
        </button>
        <span className="flex-1" />
        <button
          type="button"
          disabled={launching}
          onClick={() =>
            void (repeat ? stopReminder(reminder) : dismissReminder(reminder))
          }
          title={
            repeat
              ? "Arrêter la série : elle ne reviendra plus"
              : "Supprimer ce rappel sans le lancer"
          }
          className={QUIET}
        >
          {repeat ? "Arrêter" : "Supprimer"}
        </button>
      </div>
      {picking && (
        <DatePicker
          initial={new Date(reminder.at)}
          onPick={(at) => {
            setPicking(false);
            void setReminderAt(reminder, at);
          }}
        />
      )}
    </ReminderLine>
  );
}
