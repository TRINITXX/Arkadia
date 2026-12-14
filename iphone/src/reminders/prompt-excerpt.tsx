import { useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { tick } from "~/ui/haptics";
import { showFailure } from "~/ui/notice";

/**
 * The start of a reminder's prompt, three lines of it. « Voir tout » (when
 * the PC says there is more, `long`) fetches the whole text, « Réduire »
 * folds it back.
 */
export function PromptExcerpt({
  id,
  done,
  excerpt,
  long,
  load,
}: {
  id: string;
  /** A history entry's prompt (« Faits »). */
  done: boolean;
  excerpt: string;
  long: boolean;
  load: (id: string, done: boolean) => Promise<string>;
}) {
  const [full, setFull] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);

  const toggle = async () => {
    tick();
    if (expanded) {
      setExpanded(false);
      return;
    }
    if (full !== null) {
      setExpanded(true);
      return;
    }
    setLoading(true);
    try {
      setFull(await load(id, done));
      setExpanded(true);
    } catch (e) {
      showFailure(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <View style={styles.box}>
      {expanded && full !== null ? (
        <ScrollView style={styles.full} nestedScrollEnabled>
          <Text style={styles.text} selectable>
            {full}
          </Text>
        </ScrollView>
      ) : (
        <Text style={styles.text} numberOfLines={3}>
          {excerpt}
        </Text>
      )}
      {long && (
        <Pressable
          accessibilityRole="button"
          disabled={loading}
          hitSlop={8}
          onPress={() => void toggle()}
          style={styles.more}
        >
          <Text style={styles.moreText}>
            {expanded ? "Réduire" : "Voir tout"}
          </Text>
          {loading && <ActivityIndicator size="small" color="#8e8e93" />}
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    gap: 6,
    borderRadius: 12,
    backgroundColor: "#2c2c2e",
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  full: { maxHeight: 260 },
  text: { color: "#c7c7cc", fontSize: 13, lineHeight: 18 },
  more: { flexDirection: "row", alignItems: "center", gap: 6 },
  moreText: { color: "#0a84ff", fontSize: 13 },
});
