import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SymbolView } from "expo-symbols";
import type { ToolItem } from "@/lib/chat/chatGroups";
import type { ChatState } from "@/lib/chat/chatState";
import {
  visualHtml,
  visualInput,
  visualPhase,
  visualProblem,
  visualVerified,
} from "@/lib/chat/chatVisual";
import { C, T } from "~/chat/chat-theme";
import { VisualPage } from "~/chat/feed/visual/visual-page";
import { VisualZoom } from "~/chat/feed/visual/visual-zoom";
import type { ChatActions } from "~/chat/use-chat";
import { tap, tick } from "~/ui/haptics";

export interface ChatVisualCardProps {
  chatId: string;
  tool: ToolItem;
  state: ChatState;
  actions: ChatActions;
  /** The page's choice (`arkadia.choose`): into the composer, never sent. */
  onChoose: (text: string) => void;
  /** Its place among the versions of one visual (`visualVersions`). */
  version?: number;
  /** The call that replaced it: it folds, its pill points there. */
  replacedBy?: string;
  /** Scrolls the feed to a call's card (the pill's tap). */
  onReveal?: (toolUseId: string) => void;
}

/** Visuals the user folded (by call): a card mounted again stays folded. */
const folded = new Set<string>();

/** Visuals folded once for their replacement: the user's unfold then stays. */
const foldedForUpdate = new Set<string>();

/**
 * A past visual's page is asked of the PC (`visual_html`) once: the feed's
 * list unmounts a card scrolled away, and one mounted again this soon
 * doesn't ask again. Later it does, in case the answer was lost.
 */
const ASK_AGAIN_MS = 20_000;
const asked = new Map<string, number>();

function askHtml(chatId: string, toolUseId: string, actions: ChatActions) {
  const key = `${chatId}\n${toolUseId}`;
  const at = asked.get(key);
  if (at !== undefined && Date.now() - at < ASK_AGAIN_MS) return;
  asked.set(key, Date.now());
  void actions.visualHtml(toolUseId);
}

/**
 * Claude's visual (`show_visual`) where it was called, as the desktop's card
 * (`chat-visual-card.tsx`): a band (title, « Agrandir ») over the page. It
 * shows once the PC checked it; one found broken stays folded to a line
 * (Claude sends a fixed one), « Voir quand même » opens it. `wide` changes
 * nothing here: the phone's column is the screen's width already. A replaced
 * one (`updates`) folds to its band when its replacement comes (« Déplier »
 * opens it for good) and says so in a pill that scrolls to the replacement,
 * which wears its version.
 */
export function ChatVisualCard({
  chatId,
  tool,
  state,
  actions,
  onChoose,
  version = 1,
  replacedBy,
  onReveal,
}: ChatVisualCardProps) {
  const { title } = visualInput(tool);
  const phase = visualPhase(tool);
  const html = visualHtml(tool, state.visuals[tool.id]);
  const [anyway, setAnyway] = useState(false);
  const [why, setWhy] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [fold, setFold] = useState(
    () =>
      folded.has(tool.id) ||
      (replacedBy !== undefined && !foldedForUpdate.has(tool.id)),
  );
  // Replaced while open: folds then, once (the user can unfold it again).
  useEffect(() => {
    if (replacedBy === undefined || foldedForUpdate.has(tool.id)) return;
    foldedForUpdate.add(tool.id);
    folded.add(tool.id);
    setFold(true);
    // Folded, the zoom goes too: it would reopen by itself on « Déplier ».
    setZoom(false);
  }, [replacedBy, tool.id]);
  const toggleFold = () => {
    tap();
    if (fold) folded.delete(tool.id);
    else folded.add(tool.id);
    if (!fold) setZoom(false);
    setFold(!fold);
  };
  // A past call: its page with the images in is the PC's to say. Folded, it
  // waits for the unfold.
  const needs = html === undefined && phase !== "checking" && !fold;
  useEffect(() => {
    if (needs) askHtml(chatId, tool.id, actions);
  }, [needs, chatId, tool.id, actions]);

  if (phase === "broken" && !anyway) {
    return (
      <View style={styles.broken}>
        <SymbolView
          name="exclamationmark.triangle"
          size={14}
          tintColor={C.warn}
        />
        {/* The whole of the PC's verdict on a tap: the desktop's tooltip. */}
        <Text
          style={styles.brokenText}
          numberOfLines={why ? undefined : 1}
          onPress={() => {
            tick();
            setWhy(!why);
          }}
        >
          <Text style={styles.brokenTitle}>Visuel « {title} » écarté</Text>
          {` · ${why ? (tool.result?.text ?? "") : visualProblem(tool)}`}
        </Text>
        {html ? (
          <Pressable
            onPress={() => {
              tap();
              setAnyway(true);
            }}
            accessibilityRole="button"
            hitSlop={6}
            style={({ pressed }) => [styles.btn, pressed && styles.pressed]}
          >
            <Text style={styles.btnText}>Voir quand même</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }
  const page = phase === "checking" || !html ? undefined : html;
  return (
    <View style={styles.card}>
      <View style={styles.head}>
        <SymbolView name="square.on.circle" size={15} tintColor={C.accent} />
        <Text
          style={[styles.title, replacedBy !== undefined && styles.titleOld]}
          numberOfLines={1}
        >
          {title}
        </Text>
        {replacedBy !== undefined ? (
          <Pressable
            onPress={() => {
              tick();
              onReveal?.(replacedBy);
            }}
            accessibilityRole="button"
            accessibilityLabel={`Version ${version}, remplacée plus bas`}
            hitSlop={6}
            style={styles.ver}
          >
            <Text style={styles.verText}>v{version} · remplacée ↓</Text>
          </Pressable>
        ) : (
          version >= 2 && (
            <View style={[styles.ver, styles.verNew]}>
              <Text style={[styles.verText, styles.verTextNew]}>
                version {version}
              </Text>
            </View>
          )
        )}
        <View style={styles.tail}>
          {page === undefined ? (
            fold ? null : (
              <ActivityIndicator size="small" color={C.mute} />
            )
          ) : fold ? null : (
            <Pressable
              onPress={() => {
                tap();
                setZoom(true);
              }}
              accessibilityRole="button"
              hitSlop={6}
              style={({ pressed }) => [styles.btn, pressed && styles.pressed]}
            >
              <SymbolView
                name="arrow.up.left.and.arrow.down.right"
                size={12}
                tintColor={C.dim}
              />
              <Text style={styles.btnText}>Agrandir</Text>
            </Pressable>
          )}
          <Pressable
            onPress={toggleFold}
            accessibilityRole="button"
            accessibilityState={{ expanded: !fold }}
            hitSlop={6}
            style={({ pressed }) => [styles.btn, pressed && styles.pressed]}
          >
            <SymbolView
              name={fold ? "chevron.down" : "chevron.up"}
              size={12}
              tintColor={C.dim}
            />
            <Text style={styles.btnText}>{fold ? "Déplier" : "Replier"}</Text>
          </Pressable>
        </View>
      </View>
      {fold ? null : page === undefined ? (
        <View style={styles.wait}>
          <Text style={styles.waitText}>
            {phase === "checking"
              ? "Arkadia vérifie le visuel…"
              : "Chargement du visuel…"}
          </Text>
        </View>
      ) : (
        <>
          {/* A new page, a new WebView: never the old page's state. */}
          <VisualPage
            key={page}
            html={page}
            verified={visualVerified(tool)}
            onChoose={onChoose}
          />
          <VisualZoom
            visible={zoom}
            html={page}
            title={title}
            onClose={() => setZoom(false)}
            onChoose={onChoose}
          />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: C.lineStrong,
    borderRadius: 12,
    backgroundColor: C.bg,
    overflow: "hidden",
  },
  head: {
    flexDirection: "row",
    // Too narrow for title, pill and buttons: the buttons drop to a second
    // line rather than squeezing the title below its minimum.
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: 8,
    rowGap: 2,
    minHeight: 38,
    paddingVertical: 4,
    paddingLeft: 12,
    paddingRight: 6,
    backgroundColor: C.card,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: C.line,
  },
  title: {
    flex: 1,
    minWidth: 90,
    color: C.ink,
    fontSize: T.small,
    fontWeight: "500",
  },
  titleOld: { color: C.mute },
  ver: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: C.line,
  },
  verNew: { borderColor: C.accent },
  verText: { color: C.mute, fontSize: 11.5 },
  verTextNew: { color: C.accent },
  tail: { flexDirection: "row", alignItems: "center", marginLeft: "auto" },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 28,
    paddingHorizontal: 9,
    borderRadius: 8,
  },
  pressed: { backgroundColor: C.raised },
  btnText: { color: C.dim, fontSize: T.small },
  wait: { height: 120, justifyContent: "center", paddingHorizontal: 16 },
  waitText: { color: C.mute, fontSize: T.small },
  broken: { flexDirection: "row", alignItems: "center", gap: 8 },
  brokenText: { flexShrink: 1, color: C.mute, fontSize: T.small },
  brokenTitle: { color: C.dim, fontWeight: "500" },
});
