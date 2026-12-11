import { useEffect, useRef, type MutableRefObject } from "react";

/**
 * A ref that says whether the component is still mounted, for the result of
 * an `await` to check before it sets state or acts.
 */
export function useMounted(): MutableRefObject<boolean> {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}
