import { NativeTabs } from "expo-router/native-tabs";
import { useRemoteSelect } from "~/remote/connection";
import { tick } from "~/ui/haptics";

// Apple's tab bar: Projets, Sessions, Rappels, Comptes (choice of 25/10/2026,
// « Rappels » added on 14/12/2026). Only Projets has an `index`: the app
// opens on the list that owns "/", and with several of them the first folder
// by name won, Comptes (an `anchor` does not change that, checked on
// 28/10/2026).
// Expo Router needs the layout as the module's default export.
export default function TabsLayout() {
  // « Rappels »' red badge: how many are due, nothing at 0 (and nothing from
  // a desktop built before the tab, which sends no count).
  const due = useRemoteSelect((v) => v.snapshot?.reminders?.due ?? 0);
  // A tab picked ticks, as a segment does (Alexis's haptics of 02/11/2026).
  return (
    <NativeTabs screenListeners={{ tabPress: () => tick() }}>
      <NativeTabs.Trigger name="(projects)">
        <NativeTabs.Trigger.Icon sf="list.bullet.rectangle" />
        <NativeTabs.Trigger.Label>Projets</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="(sessions)">
        <NativeTabs.Trigger.Icon sf="clock.arrow.circlepath" />
        <NativeTabs.Trigger.Label>Sessions</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="(reminders)">
        <NativeTabs.Trigger.Icon sf="bell" />
        <NativeTabs.Trigger.Label>Rappels</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Badge hidden={due === 0}>
          {due > 0 ? String(due) : undefined}
        </NativeTabs.Trigger.Badge>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="(accounts)">
        <NativeTabs.Trigger.Icon sf="person.2" />
        <NativeTabs.Trigger.Label>Comptes</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
