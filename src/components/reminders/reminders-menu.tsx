import { useEffect, useState, type RefObject } from "react";
import { ConfirmLaunchButton } from "@/components/reminders/confirm-launch-button";
import { DoneTab } from "@/components/reminders/done-tab";
import { DueTab } from "@/components/reminders/due-tab";
import { NextTab } from "@/components/reminders/next-tab";
import { PillSearch } from "@/components/reminders/pill-search";
import { PillTabs } from "@/components/reminders/pill-tabs";
import { defaultTab, type ReminderTab } from "@/lib/reminderMenu";
import { refreshHistory, useReminders } from "@/lib/reminderStore";
import { groupByProject } from "@/lib/reminders";
import {
  useOpenHistoryEntry,
  type OpenTargets,
} from "@/lib/useOpenHistoryEntry";
import {
  useReminderLauncher,
  type LaunchAway,
  type LaunchChat,
  type LaunchOnBrain,
} from "@/lib/useReminderLauncher";
import type { Project } from "@/types";

/** Where the menu opens: beside the sidebar, its bottom on the button's. */
export interface MenuPlace {
  left: number;
  bottom: number;
  maxHeight: number;
}

interface RemindersMenuProps extends OpenTargets {
  place: MenuPlace;
  menuRef: RefObject<HTMLDivElement>;
  projects: Project[];
  onLaunch: LaunchChat;
  /** The client page: the desktop window launches (`useReminderLauncher`). */
  launchOnBrain?: LaunchOnBrain;
  /** The desktop: reminders the pc1 / Mac switch sends to the other machine. */
  launchAway?: LaunchAway;
  onClose: () => void;
}

/**
 * The « Rappels » menu, one card per project under three pill tabs. It opens
 * on « À lancer » when something is due, on « À venir » otherwise (it is
 * mounted as it opens). The tabs and the search stay at the top while the
 * cards scroll: no top padding on the menu, or the sticky header would stop
 * that far down and cover the first cards' top; its own bottom padding is
 * the 8 px between it and the first card.
 */
export function RemindersMenu({
  place,
  menuRef,
  projects,
  onLaunch,
  launchOnBrain,
  launchAway,
  onClose,
  ...targets
}: RemindersMenuProps) {
  const { due, upcoming, history, now, launching } = useReminders();
  const [tab, setTab] = useState<ReminderTab>(() => defaultTab(due.length));
  const [queries, setQueries] = useState({ next: "", done: "" });
  const launcher = useReminderLauncher(
    projects,
    onLaunch,
    onClose,
    launchOnBrain,
    launchAway,
  );
  const openEntry = useOpenHistoryEntry(targets, onClose);

  // The history is read each time its tab opens, never by the polling.
  useEffect(() => {
    if (tab === "done") void refreshHistory();
  }, [tab]);

  // « Tout lancer » opens the chats in the order the cards show.
  const launchable = groupByProject(due, projects)
    .flatMap((group) => group.items)
    .filter((r) => launcher.target(r));
  const searchTab = tab === "due" ? null : tab;

  return (
    // Portalled to <body> by the button: inside the sidepanel (a
    // .chrome-surface) the glass background preset would turn its fill
    // translucent.
    <div
      ref={menuRef}
      className="scrollbar-dark fixed z-40 w-[440px] overflow-y-auto rounded-2xl border border-white/[0.08] bg-zinc-900 p-2.5 pt-0 text-xs shadow-2xl"
      style={{
        left: place.left,
        bottom: place.bottom,
        maxHeight: place.maxHeight,
      }}
    >
      <div className="sticky top-0 z-10 -mx-2.5 bg-zinc-900 px-2.5 pb-2 pt-2.5">
        <PillTabs
          tab={tab}
          onTab={setTab}
          dueCount={due.length}
          nextCount={upcoming.length}
          right={
            tab === "due" &&
            launchable.length > 1 && (
              <ConfirmLaunchButton
                label="Tout lancer"
                count={launchable.length}
                disabled={launcher.running || launching.size > 0}
                title="Une nouvelle conversation par rappel, chacun dans son projet"
                className="rounded-full bg-amber-400 px-3 py-1 text-[12px] font-medium text-zinc-950 hover:bg-amber-300"
                armedClassName="ring-2 ring-amber-200/60"
                onConfirm={() => void launcher.launchMany(launchable)}
              />
            )
          }
        />
        {searchTab && (
          <PillSearch
            value={queries[searchTab]}
            onChange={(value) =>
              setQueries((q) => ({ ...q, [searchTab]: value }))
            }
          />
        )}
      </div>
      <div className="flex flex-col gap-2">
        {tab === "due" && (
          <DueTab
            due={due}
            projects={projects}
            launching={launching}
            launcher={launcher}
          />
        )}
        {tab === "next" && (
          <NextTab
            upcoming={upcoming}
            projects={projects}
            query={queries.next}
            now={now}
            launching={launching}
            launcher={launcher}
          />
        )}
        {tab === "done" && (
          <DoneTab
            history={history}
            projects={projects}
            query={queries.done}
            now={now}
            onOpen={openEntry}
          />
        )}
      </div>
    </div>
  );
}
