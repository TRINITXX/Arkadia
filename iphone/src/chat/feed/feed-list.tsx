import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { FlatList, StyleSheet, type ListRenderItemInfo } from "react-native";
import { isArtifactUrl } from "@/lib/artifactUrl";
import { runningBash } from "@/lib/chat/chatBash";
import { peerLabel } from "@/lib/chat/chatPeer";
import type { ChatItem, ChatState } from "@/lib/chat/chatState";
import type { FeedRow } from "@/lib/chat/phoneFeed";
import { visualVersions } from "@/lib/chat/visualVersions";
import { ArtifactCard } from "~/chat/feed/artifact-card";
import type {
  AgentSheetRender,
  FeedEnv,
  FeedSheetRef,
} from "~/chat/feed/feed-env";
import { FeedGap } from "~/chat/feed/feed-gap";
import { FeedRowView } from "~/chat/feed/feed-row";
import { FeedSheet } from "~/chat/feed/feed-sheet";
import { FeedSheetContent, sheetHead } from "~/chat/feed/feed-sheet-content";
import { ImageViewerHost } from "~/chat/feed/image-viewer";
import type { ChatActions } from "~/chat/use-chat";
import { LinkCardsContext, type LinkCards } from "~/messages/link-cards";
import { tap } from "~/ui/haptics";

type UserItem = Extract<ChatItem, { kind: "user" }>;

const rowKey = (row: FeedRow) => row.key;
const NO_IDS: readonly string[] = [];

/**
 * The chat's artifact links as cards, by the desktop's rule
 * (`chat-prose-contexts.tsx`); the Messages tab, as the desktop's reading
 * view, keeps links.
 */
const LINK_CARDS: LinkCards = { match: isArtifactUrl, Card: ArtifactCard };

/**
 * The newest row stays in place when rows come under it while the reader
 * is up the conversation; at its end, the feed follows what comes.
 */
const FOLLOW = { minIndexForVisible: 0, autoscrollToTopThreshold: 48 };

/**
 * A conversation's rows in an inverted list, newest at the bottom, and the
 * sheets its rows open (one at a time, its content following the row).
 * The chat's own feed, or a subagent's in its sheet (`acts` off: read only).
 * Its images open full size over the list, or over the sheet they're in.
 */
export function FeedList({
  chatId,
  state,
  rows,
  cwd,
  actions,
  onChoose,
  acts,
  top,
  bottom,
  agentSheet,
  bareIds = NO_IDS,
  onEdit,
  editBlocked = false,
}: {
  chatId: string;
  /** The conversation the rows are of: its requests, subagents, visuals. */
  state: ChatState;
  /** Newest first (`feedRows`). */
  rows: FeedRow[];
  /** The chat's folder: tool lines name files from it; null: from home. */
  cwd: string | null;
  actions: ChatActions;
  onChoose: (text: string) => void;
  acts: boolean;
  /** Above the oldest row: « Charger les messages plus anciens ». */
  top?: ReactElement | null;
  /** Under the newest row: the chat's end and its « Reprendre ». */
  bottom?: ReactElement | null;
  agentSheet?: AgentSheetRender;
  /** Claude's replies whose questions the round's sheet shows (`useRoundShown`). */
  bareIds?: readonly string[];
  /** The pencil on the user's messages; absent: none. */
  onEdit?: (item: UserItem) => void;
  /** The pencil can't act now: dim. */
  editBlocked?: boolean;
}) {
  // The sheet keeps its row while it slides away: it doesn't empty as it goes.
  const [sheet, setSheet] = useState<FeedSheetRef | null>(null);
  const [shown, setShown] = useState(false);
  // Every row's sheet opens here: one tap, whatever row asked.
  const open = useCallback((ref: FeedSheetRef) => {
    tap();
    setSheet(ref);
    setShown(true);
  }, []);
  const close = useCallback(() => setShown(false), []);
  // Read when a visual chooses: a parent's new arrow each render would
  // draw every row again (`FeedRowView` compares `env`).
  const chooseRef = useRef(onChoose);
  useEffect(() => {
    chooseRef.current = onChoose;
  });
  const choose = useCallback((text: string) => chooseRef.current(text), []);
  // The same for the pencil: only whether there is one changes the rows.
  const editRef = useRef(onEdit);
  useEffect(() => {
    editRef.current = onEdit;
  });
  const canEdit = onEdit !== undefined;
  const edit = useCallback((item: UserItem) => editRef.current?.(item), []);
  // A replaced visual's pill scrolls to the new card. The list is inverted
  // (newest first): the card's top is its far edge, `viewPosition` 1 puts that
  // edge at the top of the screen.
  const listRef = useRef<FlatList<FeedRow>>(null);
  const rowsRef = useRef(rows);
  useEffect(() => {
    rowsRef.current = rows;
  });
  /** The pending retry of a reveal, and how many were made (one at most). */
  const revealRetry = useRef<{
    timer?: ReturnType<typeof setTimeout>;
    tries: number;
  }>({ tries: 0 });
  useEffect(() => () => clearTimeout(revealRetry.current.timer), []);
  const reveal = useCallback((toolUseId: string) => {
    revealRetry.current.tries = 0;
    const index = rowsRef.current.findIndex(
      (r) => r.unit.kind === "visual" && r.unit.item.id === toolUseId,
    );
    if (index >= 0)
      listRef.current?.scrollToIndex({
        index,
        viewPosition: 1,
        animated: true,
      });
  }, []);
  // The row isn't measured yet: jump near it, then ask again.
  const revealFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      const retry = revealRetry.current;
      if (retry.tries >= 1 || info.index >= rowsRef.current.length) return;
      retry.tries += 1;
      listRef.current?.scrollToOffset({
        offset: info.index * info.averageItemLength,
        animated: false,
      });
      clearTimeout(retry.timer);
      retry.timer = setTimeout(() => {
        // The rows may have changed meanwhile: an index past them throws.
        if (info.index < rowsRef.current.length)
          listRef.current?.scrollToIndex({
            index: info.index,
            viewPosition: 1,
            animated: true,
          });
      }, 120);
    },
    [],
  );
  const env = useMemo<FeedEnv>(
    () => ({
      chatId,
      cwd,
      actions,
      onChoose: choose,
      acts,
      open,
      reveal,
      edit: canEdit ? edit : undefined,
    }),
    [chatId, cwd, actions, choose, acts, open, reveal, canEdit, edit],
  );
  // Each visual call's version, once for the whole conversation.
  const versions = useMemo(() => visualVersions(state.items), [state.items]);

  const closed = state.closed !== null;
  // Held behind a running `!` command, a queued message goes when it ends:
  // stopping Claude's turn wouldn't send it.
  const bashBusy = useMemo(
    () => runningBash(state.items) !== null,
    [state.items],
  );
  const pendingIds = useMemo(
    () => new Set(state.requests.map((r) => r.toolUseId)),
    [state.requests],
  );
  const renderItem = useCallback(
    ({ item: row }: ListRenderItemInfo<FeedRow>) => {
      const { unit } = row;
      const queued =
        (unit.kind === "user" || unit.kind === "command") && !!unit.item.queued;
      const versionOf =
        unit.kind === "visual" ? versions.get(unit.item.id) : undefined;
      return (
        <FeedRowView
          row={row}
          env={env}
          sendNow={queued && acts && !closed && !bashBusy}
          withdraw={queued && acts && !closed}
          bare={unit.kind === "text" && bareIds.includes(unit.item.id)}
          pending={
            (unit.kind === "question" || unit.kind === "plan") &&
            pendingIds.has(unit.item.id)
          }
          label={
            unit.kind === "peer"
              ? peerLabel(unit.item, state.subagents)
              : undefined
          }
          visual={
            unit.kind === "visual" ? state.visuals[unit.item.id] : undefined
          }
          version={versionOf?.version}
          replacedBy={versionOf?.replacedBy}
          state={state}
          // The user's rows only: the others don't redraw when it flips.
          editBlocked={unit.kind === "user" && editBlocked}
        />
      );
    },
    [
      env,
      acts,
      closed,
      bashBusy,
      pendingIds,
      bareIds,
      versions,
      state,
      editBlocked,
    ],
  );

  const found = sheet ? rows.find((r) => r.key === sheet.key) : undefined;
  // Its row as last seen: once it leaves the feed (a thought gone under its
  // reply's bulb, an exchange folded), the sheet keeps that, never the row
  // as it was when opened.
  // Only while it shows: a closed sheet costs no render per chat event.
  useEffect(() => {
    if (found && shown)
      setSheet((s) =>
        s && s.key === found.key && s.row !== found ? { ...s, row: found } : s,
      );
  }, [found, shown]);
  const row = found ?? sheet?.row;
  const head = sheet && row ? sheetHead(sheet.kind, row, sheet.paste) : null;
  return (
    <LinkCardsContext.Provider value={LINK_CARDS}>
      <ImageViewerHost items={state.items}>
        <FlatList
          ref={listRef}
          inverted
          data={rows}
          keyExtractor={rowKey}
          renderItem={renderItem}
          ItemSeparatorComponent={FeedGap}
          // Inverted: the header draws under the newest row, the footer above
          // the oldest.
          ListHeaderComponent={bottom ?? undefined}
          ListFooterComponent={top ?? undefined}
          contentContainerStyle={styles.list}
          maintainVisibleContentPosition={FOLLOW}
          onScrollToIndexFailed={revealFailed}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          indicatorStyle="white"
          initialNumToRender={12}
          maxToRenderPerBatch={8}
          windowSize={13}
        />
        {sheet && row && head && (
          <FeedSheet
            visible={shown}
            title={head.title}
            icon={head.icon}
            onClose={close}
          >
            <ImageViewerHost items={state.items}>
              <FeedSheetContent
                kind={sheet.kind}
                row={row}
                paste={sheet.paste}
                cwd={cwd}
                subagents={state.subagents}
                agentSheet={agentSheet}
              />
            </ImageViewerHost>
          </FeedSheet>
        )}
      </ImageViewerHost>
    </LinkCardsContext.Provider>
  );
}

const styles = StyleSheet.create({
  list: { paddingHorizontal: 14, paddingVertical: 12 },
});
