import { useLayoutEffect } from "react";

/** What says the reader took the view: the wheel, a touch, a key, a click (the scrollbar's too). */
const TAKEN_BY = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/**
 * Keeps a scroller at its end while its content is drawn in (the tail first,
 * the rest above it, markdown and images after), until the reader scrolls.
 * A conversation opened without a search shows its last messages.
 */
export function useOpenAtEnd(
  scrollRef: React.RefObject<HTMLElement | null>,
  options: { sessionKey: string | null; ready: boolean; enabled: boolean },
) {
  const { sessionKey, ready, enabled } = options;
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || !ready || !enabled) return;
    let following = true;
    const toEnd = () => {
      if (following) root.scrollTop = root.scrollHeight;
    };
    const release = () => {
      following = false;
    };
    toEnd();
    for (const type of TAKEN_BY) {
      root.addEventListener(type, release, { passive: true });
    }
    const mutations = new MutationObserver(toEnd);
    mutations.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    const resizes = new ResizeObserver(toEnd);
    if (root.firstElementChild) resizes.observe(root.firstElementChild);
    return () => {
      for (const type of TAKEN_BY) root.removeEventListener(type, release);
      mutations.disconnect();
      resizes.disconnect();
    };
  }, [scrollRef, sessionKey, ready, enabled]);
}
