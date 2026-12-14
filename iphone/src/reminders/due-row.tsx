import { useState } from "react";
import { inOneWeek, tomorrowAtNine } from "@/lib/reminders";
import type { PhoneReminderLine } from "@/lib/remoteReminders";
import { DateField } from "~/reminders/date-field";
import { FoldActions } from "~/reminders/fold-actions";
import { Pill } from "~/reminders/pill";
import { PromptExcerpt } from "~/reminders/prompt-excerpt";
import { ReminderRow } from "~/reminders/reminder-row";
import type { RemindersApi } from "~/reminders/use-reminders";

/**
 * A due reminder: « Lancer », then « Demain »; unfolded, the start of its
 * prompt, the other dates, and « Supprimer » (« Sauter cette fois » for a
 * series: it comes back at its next date).
 */
export function DueRow({
  line,
  api,
  open,
  onToggle,
}: {
  line: PhoneReminderLine;
  api: RemindersApi;
  open: boolean;
  onToggle: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const working = line.launching || api.busy.has(line.id);
  const locked = working || !api.online;
  return (
    <ReminderRow
      title={line.title}
      series={line.series}
      notes={line.notes}
      working={working}
      open={open}
      onToggle={onToggle}
      actions={
        <>
          <Pill
            kind="launch"
            disabled={locked || !line.canLaunch}
            onPress={() => void api.launch([line.id])}
          >
            Lancer
          </Pill>
          <Pill
            kind="later"
            disabled={locked}
            onPress={() =>
              void api.postpone(line.id, tomorrowAtNine(new Date()))
            }
          >
            Demain
          </Pill>
        </>
      }
    >
      <PromptExcerpt
        id={line.id}
        done={false}
        excerpt={line.excerpt}
        long={line.long}
        load={api.promptOf}
      />
      <FoldActions
        end={
          <Pill
            kind="quiet"
            disabled={locked}
            onPress={() => void api.drop(line.id, "dismissed")}
          >
            {line.series ? "Sauter cette fois" : "Supprimer"}
          </Pill>
        }
      >
        <Pill
          kind="chip"
          disabled={locked}
          onPress={() => void api.postpone(line.id, inOneWeek(new Date()))}
        >
          Dans une semaine
        </Pill>
        <Pill
          kind={picking ? "chipOn" : "chip"}
          disabled={locked}
          onPress={() => setPicking((v) => !v)}
        >
          Choisir une date
        </Pill>
      </FoldActions>
      {picking && (
        <DateField
          disabled={locked}
          onPick={(at) => {
            setPicking(false);
            void api.postpone(line.id, at);
          }}
        />
      )}
    </ReminderRow>
  );
}
