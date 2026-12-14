import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { DatePicker, Host } from "@expo/ui/swift-ui";
import { datePickerStyle } from "@expo/ui/swift-ui/modifiers";
import { pickedAt, toDatetimeLocal } from "@/lib/reminderMenu";
import { tomorrowAtNine } from "@/lib/reminders";
import { failure } from "~/ui/haptics";
import { Pill } from "~/reminders/pill";

/**
 * « Choisir une date »: iOS's own date and time picker (SwiftUI's, from
 * `@expo/ui`, already in the app), starting at `initial` (ISO UTC), else
 * tomorrow 9 h, as the desktop's line of each tab. « OK » hands
 * the date over as ISO UTC (`onPick`); a date that is not after now
 * (`pickedAt`, the desktop's rule) is refused with a word, not ignored.
 */
export function DateField({
  initial,
  disabled,
  onPick,
}: {
  initial?: string;
  disabled: boolean;
  onPick: (at: string) => void;
}) {
  const [date, setDate] = useState(
    () => new Date(initial ?? tomorrowAtNine(new Date())),
  );
  const [refused, setRefused] = useState(false);

  const submit = () => {
    const at = pickedAt(toDatetimeLocal(date), Date.now());
    if (at) onPick(at);
    else {
      failure();
      setRefused(true);
    }
  };

  return (
    <View style={styles.wrap}>
      <View style={styles.line}>
        <Host colorScheme="dark" seedColor="#0a84ff" style={styles.host}>
          <DatePicker
            title="Date et heure du rappel"
            selection={date}
            displayedComponents={["date", "hourAndMinute"]}
            modifiers={[datePickerStyle("compact")]}
            onDateChange={(next) => {
              setDate(next);
              setRefused(false);
            }}
          />
        </Host>
        <Pill kind="launch" disabled={disabled} onPress={submit}>
          OK
        </Pill>
      </View>
      {refused && (
        <Text accessibilityRole="alert" style={styles.refused}>
          Choisissez une date à venir
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 6 },
  line: { flexDirection: "row", alignItems: "center", gap: 8 },
  host: { flex: 1, height: 36 },
  refused: { color: "#ff9f0a", fontSize: 13 },
});
