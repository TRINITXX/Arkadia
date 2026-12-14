import type { ReactNode } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";

/**
 * A line of a card: a tap on its title (or what the line says at the right,
 * `meta`) unfolds it; `actions` sit beside, out of that tap. `working`: the
 * PC is opening its chat or running a button, a small indicator says so.
 * `notes`, unfolded: what the desktop's buttons say on hover.
 */
export function ReminderRow({
  title,
  series,
  meta,
  notes,
  actions,
  working,
  open,
  onToggle,
  children,
}: {
  title: string;
  /** A series: a discreet ↻ after the title. */
  series: boolean;
  meta?: string;
  notes?: string[];
  actions?: ReactNode;
  working: boolean;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <View>
      <View style={styles.separator} />
      <View style={styles.head}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={onToggle}
          style={({ pressed }) => [styles.toggle, pressed && styles.pressed]}
        >
          <Text style={styles.title} numberOfLines={open ? undefined : 2}>
            {title}
            {series && <Text style={styles.series}> ↻</Text>}
          </Text>
          {meta ? <Text style={styles.meta}>{meta}</Text> : null}
        </Pressable>
        {working && <ActivityIndicator size="small" color="#8e8e93" />}
        {actions}
      </View>
      {open && (
        <View style={styles.fold}>
          {notes?.map((note) => (
            <Text key={note} style={styles.note}>
              {note}
            </Text>
          ))}
          {children}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  separator: {
    position: "absolute",
    top: 0,
    left: 16,
    right: 0,
    height: StyleSheet.hairlineWidth,
    backgroundColor: "#38383a",
  },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 48,
    paddingLeft: 4,
    paddingRight: 16,
  },
  toggle: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    alignSelf: "stretch",
    paddingLeft: 12,
    paddingVertical: 8,
    borderRadius: 12,
  },
  pressed: { backgroundColor: "#2c2c2e" },
  title: { flex: 1, color: "#ffffff", fontSize: 15 },
  series: { color: "#8e8e93" },
  meta: { color: "#8e8e93", fontSize: 13 },
  fold: { gap: 10, paddingLeft: 16, paddingRight: 16, paddingBottom: 12 },
  note: { color: "#8e8e93", fontSize: 13 },
});
