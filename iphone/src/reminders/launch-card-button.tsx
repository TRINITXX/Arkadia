import { Pressable, StyleSheet, Text } from "react-native";
import { confirmLabel } from "@/lib/reminderMenu";
import { useConfirmTap } from "~/reminders/use-confirm-tap";
import { tap } from "~/ui/haptics";

/**
 * « Lancer les N » at a card's right in « À lancer », as the desktop's
 * (`due-tab.tsx`): one chat per reminder of that project, after a second tap
 * (`useConfirmTap`, the label then says « Confirmer : N rappels »).
 */
export function LaunchCardButton({
  ids,
  disabled,
  onLaunch,
}: {
  ids: string[];
  disabled: boolean;
  onLaunch: (ids: string[]) => void;
}) {
  const confirm = useConfirmTap(() => onLaunch(ids));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={6}
      onPress={() => {
        tap();
        confirm.press();
      }}
      style={({ pressed }) => [
        styles.base,
        confirm.armed && styles.armed,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <Text style={styles.text} numberOfLines={1}>
        {confirm.armed ? confirmLabel(ids.length) : `Lancer les ${ids.length}`}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    borderRadius: 14,
    height: 28,
    paddingHorizontal: 10,
    justifyContent: "center",
  },
  armed: { backgroundColor: "#0a3a6b" },
  pressed: { opacity: 0.7 },
  disabled: { opacity: 0.4 },
  text: { color: "#0a84ff", fontSize: 14, fontWeight: "600" },
});
