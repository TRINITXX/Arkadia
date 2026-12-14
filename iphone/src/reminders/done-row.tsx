import { useState } from "react";
import type { PhoneReminderLine } from "@/lib/remoteReminders";
import { FoldActions } from "~/reminders/fold-actions";
import { Pill } from "~/reminders/pill";
import { PromptExcerpt } from "~/reminders/prompt-excerpt";
import { ReminderRow } from "~/reminders/reminder-row";
import type { RemindersApi } from "~/reminders/use-reminders";

/**
 * A reminder of the history (its day heads it): its hour or outcome at the
 * right, and « Ouvrir » when it was launched. Unfolded: « Remettre en
 * attente », « Voir le rappel » (its prompt).
 */
export function DoneRow({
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
  const [showing, setShowing] = useState(false);
  const working = line.launching || api.busy.has(line.id);
  const locked = working || !api.online;
  return (
    <ReminderRow
      title={line.title}
      series={line.series}
      meta={line.meta}
      working={working}
      open={open}
      onToggle={onToggle}
      actions={
        line.launched && (
          <Pill
            kind="launch"
            disabled={locked}
            onPress={() => void api.open(line.id)}
          >
            Ouvrir
          </Pill>
        )
      }
    >
      <FoldActions>
        <Pill
          kind="chip"
          disabled={locked}
          onPress={() => void api.requeue(line.id)}
        >
          Remettre en attente
        </Pill>
        <Pill
          kind={showing ? "chipOn" : "chip"}
          onPress={() => setShowing((v) => !v)}
        >
          Voir le rappel
        </Pill>
      </FoldActions>
      {showing && (
        <PromptExcerpt
          id={line.id}
          done
          excerpt={line.excerpt}
          long={line.long}
          load={api.promptOf}
        />
      )}
    </ReminderRow>
  );
}
