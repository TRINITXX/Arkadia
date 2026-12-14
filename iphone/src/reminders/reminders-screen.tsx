import { useCallback, useEffect, useRef, useState } from "react";
import { LayoutAnimation, ScrollView, StyleSheet, Text } from "react-native";
import { SegmentedControl } from "@expo/ui/community/segmented-control";
import { Stack } from "expo-router";
import type { SearchBarCommands } from "react-native-screens";
import { confirmLabel, type ReminderTab } from "@/lib/reminderMenu";
import { RemindersList } from "~/reminders/reminders-list";
import { useConfirmTap } from "~/reminders/use-confirm-tap";
import { useReminders, type RemindersPhase } from "~/reminders/use-reminders";
import { tap, tick } from "~/ui/haptics";

const TABS: { id: ReminderTab; label: string }[] = [
  { id: "due", label: "À lancer" },
  { id: "next", label: "À venir" },
  { id: "done", label: "Faits" },
];

const NOTE: Record<Exclude<RemindersPhase, "ready">, string> = {
  loading: "Chargement…",
  failed: "Liste indisponible.",
  outdated: "Recompiler Arkadia sur le PC pour voir les rappels ici.",
};

/**
 * The desktop's « Rappels » menu as a tab (Alexis's choice of 14/12/2026): a
 * card per project under a segmented « À lancer · N » / « À venir » /
 * « Faits », « Tout lancer » at the bar's right on the first, the search
 * field on the other two. A launch leaves the phone on the list: the chat
 * opens on the PC.
 */
export function RemindersScreen() {
  const api = useReminders();
  const { tab, phase, list, dueCount, nextCount } = api;
  // One line unfolded at a time, as on the desktop.
  const [openId, setOpenId] = useState<string | null>(null);
  const searchRef = useRef<SearchBarCommands>(null);

  const launchAll = list?.launchAll ?? [];
  const launching =
    api.busy.size > 0 ||
    (list?.due ?? []).some((card) => card.lines.some((l) => l.launching));
  const showLaunchAll =
    phase === "ready" && tab === "due" && launchAll.length > 1;
  const confirm = useConfirmTap(() => void api.launch(launchAll));
  const { disarm } = confirm;
  useEffect(() => {
    if (!showLaunchAll) disarm();
  }, [showLaunchAll, disarm]);

  // Each tab keeps its own search, and the field is rebuilt on every
  // arrival at « À venir » or « Faits »: it gets the tab's text back.
  const query = useRef(api.query);
  query.current = api.query;
  useEffect(() => {
    if (tab === "due") return;
    const restore = () => searchRef.current?.setText(query.current);
    restore();
    const timer = setTimeout(restore, 250);
    return () => clearTimeout(timer);
  }, [tab]);

  const toggle = useCallback((id: string) => {
    tick();
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    setOpenId((current) => (current === id ? null : id));
  }, []);

  const labels = TABS.map(({ id, label }) => {
    const count = id === "due" ? dueCount : id === "next" ? nextCount : 0;
    return count > 0 ? `${label} · ${count}` : label;
  });

  return (
    <>
      <Stack.Screen
        options={{
          headerSearchBarOptions:
            tab !== "due" && phase !== "outdated"
              ? {
                  ref: searchRef,
                  placeholder: "Chercher un rappel",
                  onChangeText: (e) => api.setQuery(e.nativeEvent.text),
                  onCancelButtonPress: () => api.setQuery(""),
                  hideWhenScrolling: false,
                  // Over the black screen the default field is black too.
                  barTintColor: "#2c2c2e",
                  textColor: "#ffffff",
                  tintColor: "#0a84ff",
                }
              : undefined,
        }}
      />
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Button
          hidden={!showLaunchAll}
          disabled={launching || !api.online}
          variant={confirm.armed ? "prominent" : "plain"}
          onPress={() => {
            tap();
            confirm.press();
          }}
        >
          {confirm.armed ? confirmLabel(launchAll.length) : "Tout lancer"}
        </Stack.Toolbar.Button>
      </Stack.Toolbar>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={styles.content}
        keyboardDismissMode="on-drag"
      >
        {phase !== "outdated" && (
          <SegmentedControl
            values={labels}
            selectedIndex={TABS.findIndex((t) => t.id === tab)}
            onChange={(e) => {
              tick();
              setOpenId(null);
              api.selectTab(
                TABS[e.nativeEvent.selectedSegmentIndex]?.id ?? "due",
              );
            }}
            appearance="dark"
            style={styles.segment}
          />
        )}
        {phase === "ready" && list ? (
          <RemindersList
            list={list}
            api={api}
            openId={openId}
            onToggle={toggle}
          />
        ) : (
          <Text style={styles.note}>
            {NOTE[phase === "ready" ? "loading" : phase]}
          </Text>
        )}
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: 40 },
  segment: { marginHorizontal: 16, marginTop: 4, marginBottom: 6, height: 32 },
  note: { color: "#8e8e93", fontSize: 15, textAlign: "center", padding: 20 },
});
