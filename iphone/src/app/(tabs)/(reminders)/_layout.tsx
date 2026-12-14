import { Stack } from "expo-router";
import { LARGE_TITLE_SCREEN } from "~/ui/screen-options";

export default function RemindersLayout() {
  return (
    <Stack screenOptions={LARGE_TITLE_SCREEN}>
      <Stack.Screen name="reminders" options={{ title: "Rappels" }} />
    </Stack>
  );
}
