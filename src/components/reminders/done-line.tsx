import { useState } from "react";
import { PromptExcerpt } from "@/components/reminders/prompt-excerpt";
import { ReminderLine } from "@/components/reminders/reminder-line";
import { KIT } from "@/components/reminders/reminder-kit";
import { historyOutcomeLabel } from "@/lib/reminderMenu";
import {
  historyTimeLabel,
  reminderTitle,
  type HistoryEntry,
} from "@/lib/reminders";
import { useMounted } from "@/lib/useMounted";

/**
 * A reminder of the history: its time and « Ouvrir » when it was launched,
 * « écarté » or « série arrêtée » otherwise. Unfolded: « Remettre en
 * attente », « Voir le rappel » (its prompt), and what a refusal said.
 */
export function DoneLine({
  entry,
  now,
  open,
  note,
  onToggle,
  onOpen,
  onRequeue,
}: {
  entry: HistoryEntry;
  now: Date;
  open: boolean;
  /** Why « Remettre en attente » was refused, if it was. */
  note: string | null;
  onToggle: () => void;
  onOpen: (entry: HistoryEntry) => Promise<void>;
  onRequeue: (entry: HistoryEntry) => void;
}) {
  const [showing, setShowing] = useState(false);
  const [opening, setOpening] = useState(false);
  const mounted = useMounted();
  const launched = entry.outcome === "launched";
  return (
    <ReminderLine
      title={reminderTitle(entry.subject)}
      meta={historyOutcomeLabel(entry) ?? historyTimeLabel(entry, now)}
      open={open}
      onToggle={onToggle}
      actions={
        launched && (
          <button
            type="button"
            disabled={opening}
            onClick={() => {
              setOpening(true);
              void onOpen(entry).finally(() => {
                if (mounted.current) setOpening(false);
              });
            }}
            title="Aller à la conversation que ce rappel a ouverte"
            className={KIT.launch}
          >
            Ouvrir
          </button>
        )
      }
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => onRequeue(entry)}
          title="Le remettre dans « À lancer »"
          className={KIT.chip}
        >
          Remettre en attente
        </button>
        <button
          type="button"
          aria-expanded={showing}
          onClick={() => setShowing((v) => !v)}
          className={KIT.chip}
        >
          Voir le rappel
        </button>
      </div>
      {note && <div className="mt-2 text-[11px] text-amber-300">{note}</div>}
      {showing && (
        <div className="mt-2">
          <PromptExcerpt prompt={entry.prompt} />
        </div>
      )}
    </ReminderLine>
  );
}
