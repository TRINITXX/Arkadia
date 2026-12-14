import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import { tap } from "~/ui/haptics";

/**
 * The buttons of a line: `launch` (« Lancer », « Ouvrir »: blue, filled),
 * `later` (« Demain »: grey, filled), `chip` (an option of the unfolded
 * line), `chipOn` (the option that is on: a series' rhythm) and `quiet`
 * (« Supprimer », « Arrêter »). Each press taps; a disabled one greys.
 */
export type PillKind = "launch" | "later" | "chip" | "chipOn" | "quiet";

export function Pill({
  kind,
  disabled = false,
  onPress,
  children,
}: {
  kind: PillKind;
  disabled?: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={kind === "quiet" || kind === "chip" ? 6 : 4}
      onPress={() => {
        tap();
        onPress();
      }}
      style={({ pressed }) => [
        styles.base,
        styles[kind],
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <Text style={[styles.text, styles[`${kind}Text`]]} numberOfLines={1}>
        {children}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: { borderRadius: 16, justifyContent: "center" },
  pressed: { opacity: 0.7 },
  disabled: { opacity: 0.4 },
  text: { fontSize: 14 },
  launch: { backgroundColor: "#0a84ff", paddingHorizontal: 14, height: 32 },
  launchText: { color: "#ffffff", fontWeight: "600" },
  later: { backgroundColor: "#2c2c2e", paddingHorizontal: 12, height: 32 },
  laterText: { color: "#ebebf5" },
  chip: { backgroundColor: "#2c2c2e", paddingHorizontal: 12, height: 30 },
  chipText: { color: "#ebebf5", fontSize: 13 },
  chipOn: { backgroundColor: "#0a3a6b", paddingHorizontal: 12, height: 30 },
  chipOnText: { color: "#64b5ff", fontSize: 13, fontWeight: "600" },
  quiet: { paddingHorizontal: 4, height: 30 },
  quietText: { color: "#8e8e93", fontSize: 13 },
});
