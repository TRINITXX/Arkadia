import type { ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";

/** A project of the desktop's list is that colour; one it does not know is grey. */
const NO_PROJECT_COLOR = "#8e8e93";

/**
 * One project's card, as the projects list's: its colour dot and name, then
 * its lines (each draws the hairline above itself, as `TabRow`). In
 * « À lancer », as on the desktop, its count and « Lancer les N » (`action`).
 */
export function ProjectCard({
  name,
  color,
  count,
  action,
  children,
}: {
  name: string;
  color: string | null;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <View style={styles.group}>
      <View style={styles.head}>
        <View
          style={[styles.dot, { backgroundColor: color ?? NO_PROJECT_COLOR }]}
        />
        <Text style={styles.name} numberOfLines={1}>
          {name}
        </Text>
        {count !== undefined && <Text style={styles.count}>{count}</Text>}
        <View style={styles.spacer} />
        {action}
      </View>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  group: {
    marginHorizontal: 16,
    marginBottom: 12,
    borderRadius: 24,
    backgroundColor: "#1c1c1e",
    overflow: "hidden",
  },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 46,
    paddingHorizontal: 16,
  },
  dot: { width: 10, height: 10, borderRadius: 5 },
  name: { flexShrink: 1, color: "#ffffff", fontSize: 17, fontWeight: "600" },
  count: { color: "#8e8e93", fontSize: 15 },
  spacer: { flex: 1 },
});
