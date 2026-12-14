import { useState } from "react";
import type { PhoneReminderLine } from "@/lib/remoteReminders";
import { DateField } from "~/reminders/date-field";
import { FoldActions } from "~/reminders/fold-actions";
import { Pill } from "~/reminders/pill";
import { PromptExcerpt } from "~/reminders/prompt-excerpt";
import { ReminderRow } from "~/reminders/reminder-row";
import type { RemindersApi } from "~/reminders/use-reminders";

/**
 * A reminder to come: its rhythm or its hour at the right (its day heads
 * it). Unfolded, a single one offers « Lancer maintenant », a date and
 * « Supprimer »; a series, its rhythms as pills as well, and « Arrêter ».
 */
export function NextRow({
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
      meta={line.meta}
      working={working}
      open={open}
      onToggle={onToggle}
    >
      {line.pills && (
        <FoldActions>
          {line.pills.map((pill) => (
            <Pill
              key={pill.label}
              kind={pill.active ? "chipOn" : "chip"}
              disabled={locked}
              onPress={() => {
                if (!pill.active) void api.setRepeat(line.id, pill.repeat);
              }}
            >
              {pill.label}
            </Pill>
          ))}
        </FoldActions>
      )}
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
            onPress={() =>
              void api.drop(line.id, line.series ? "stopped" : "dismissed")
            }
          >
            {line.series ? "Arrêter" : "Supprimer"}
          </Pill>
        }
      >
        <Pill
          kind="chip"
          disabled={locked || !line.canLaunch}
          onPress={() => void api.launch([line.id])}
        >
          Lancer maintenant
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
          initial={line.at}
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
