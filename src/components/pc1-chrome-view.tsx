import { Pc1ChromeScreen } from "@/components/pc1-chrome-screen";
import { usePc1ChromeView } from "@/lib/usePc1ChromeView";

/**
 * The « Chrome de pc1 » tab of the Mac's panel (lot 10 of
 * `docs/portage-mac.md`): pc1 pane `paneId`'s Chrome window, filmed while
 * this is mounted and the page shows.
 */
export function Pc1ChromeView({ paneId }: { paneId: string }) {
  const view = usePc1ChromeView({ paneId });
  return <Pc1ChromeScreen {...view} />;
}
