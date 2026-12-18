import { useCallback, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bell } from "lucide-react";
import {
  RemindersMenu,
  type MenuPlace,
} from "@/components/reminders/reminders-menu";
import { useReminders } from "@/lib/reminderStore";
import { useMenuDismiss } from "@/lib/useMenuDismiss";
import type { OpenTargets } from "@/lib/useOpenHistoryEntry";
import type {
  LaunchAway,
  LaunchChat,
  LaunchOnBrain,
} from "@/lib/useReminderLauncher";
import type { Project } from "@/types";

interface RemindersButtonProps extends OpenTargets {
  projects: Project[];
  /** Opens a new chat tab in `project` and sends `prompt` as its first
   *  message; gives the id of its pane, null when the tab could not open. */
  onLaunch: LaunchChat;
  /** The client page: « Lancer » asks the desktop window, which may claim a
   *  reminder (this page may not); `onLaunch` is then unused. */
  launchOnBrain?: LaunchOnBrain;
  /** The desktop: a reminder whose project the pc1 / Mac switch sends to
   *  the other machine is launched there (`useReminderLauncher`). */
  launchAway?: LaunchAway;
}

/**
 * The sidebar's « Rappels », above « Sessions récentes »: amber with the
 * count while a reminder is due (`reminderStore`), as quiet as its neighbour
 * otherwise. Its menu opens beside the sidebar (`RemindersMenu`); Escape or
 * a click outside closes it.
 */
export function RemindersButton({
  projects,
  onLaunch,
  launchOnBrain,
  launchAway,
  openPane,
  findLivePane,
  openSession,
  onToast,
}: RemindersButtonProps) {
  const { due } = useReminders();
  const [place, setPlace] = useState<MenuPlace | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const open = place !== null;
  const close = useCallback(() => setPlace(null), []);
  useMenuDismiss(open, menuRef, buttonRef, close);

  const toggle = () => {
    const button = buttonRef.current;
    if (open || !button) {
      close();
      return;
    }
    const rect = button.getBoundingClientRect();
    const side = button.closest("aside")?.getBoundingClientRect().right;
    setPlace({
      left: (side ?? rect.right) + 8,
      bottom: window.innerHeight - rect.bottom,
      maxHeight: Math.max(120, rect.bottom - 8),
    });
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={toggle}
        title={
          due.length > 0
            ? "Rappels arrivés à échéance"
            : "Rappels à lancer, à venir et faits"
        }
        className={
          due.length > 0
            ? "flex items-center justify-center gap-1.5 rounded border border-amber-400/40 bg-amber-400/10 px-2 py-1.5 text-xs text-amber-200 hover:bg-amber-400/20"
            : "flex items-center justify-center gap-1.5 rounded border border-zinc-800/60 bg-transparent px-2 py-1.5 text-xs text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
        }
      >
        <Bell size={13} className="shrink-0" />
        Rappels
        {due.length > 0 && (
          <span className="rounded bg-amber-400/80 px-1.5 text-[10px] font-semibold text-zinc-950">
            {due.length}
          </span>
        )}
      </button>
      {place &&
        createPortal(
          <RemindersMenu
            place={place}
            menuRef={menuRef}
            projects={projects}
            onLaunch={onLaunch}
            launchOnBrain={launchOnBrain}
            launchAway={launchAway}
            openPane={openPane}
            findLivePane={findLivePane}
            openSession={openSession}
            onToast={onToast}
            onClose={close}
          />,
          document.body,
        )}
    </>
  );
}
