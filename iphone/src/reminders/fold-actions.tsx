import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";

/** The buttons of an unfolded line: the options on the left, the quiet one
 *  (« Supprimer ») at the right end. */
export function FoldActions({
  end,
  children,
}: {
  end?: ReactNode;
  children: ReactNode;
}) {
  return (
    <View style={styles.row}>
      <View style={styles.options}>{children}</View>
      {end}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  options: { flex: 1, flexDirection: "row", flexWrap: "wrap", gap: 8 },
});
