import { StyleSheet, Text, View } from "react-native";
import { isSearching } from "@/lib/reminderMenu";
import type { PhoneReminders } from "@/lib/remoteReminders";
import { ReminderCards } from "~/reminders/reminder-cards";
import type { RemindersApi } from "~/reminders/use-reminders";

/**
 * What the current tab lists, as the PC built it: « À lancer », a card per
 * project; « À venir » and « Faits », a day heading over each day's cards.
 */
export function RemindersList({
  list,
  api,
  openId,
  onToggle,
}: {
  list: PhoneReminders;
  api: RemindersApi;
  openId: string | null;
  onToggle: (id: string) => void;
}) {
  const { tab, query } = api;
  if (tab === "due") {
    if (list.due.length === 0)
      return <Text style={styles.note}>Aucun rappel à lancer</Text>;
    return (
      <ReminderCards
        cards={list.due}
        tab={tab}
        api={api}
        openId={openId}
        onToggle={onToggle}
      />
    );
  }
  const days = tab === "next" ? list.next : list.done;
  if (days.length === 0) {
    const none =
      tab === "next"
        ? "Rien de programmé"
        : "Aucun rappel fait ces 7 derniers jours";
    return (
      <Text style={styles.note}>
        {isSearching(query) ? "Aucun rappel trouvé" : none}
      </Text>
    );
  }
  return (
    <>
      {days.map((day) => (
        <View key={day.heading} style={styles.day}>
          <Text style={styles.heading}>{day.heading}</Text>
          <ReminderCards
            cards={day.cards}
            tab={tab}
            api={api}
            openId={openId}
            onToggle={onToggle}
          />
        </View>
      ))}
    </>
  );
}

const styles = StyleSheet.create({
  note: { color: "#8e8e93", fontSize: 15, textAlign: "center", padding: 20 },
  day: { paddingTop: 14 },
  heading: {
    color: "#8e8e93",
    fontSize: 15,
    fontWeight: "600",
    paddingHorizontal: 32,
    paddingBottom: 6,
  },
});
