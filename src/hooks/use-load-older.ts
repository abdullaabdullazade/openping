import { useEffect, useState } from "react";

/**
 * Loads older items while the returned ref's element is in view. Checks again
 * after each load, so a page shorter than the screen is followed by the next.
 */
export function useLoadOlder(canLoadMore: boolean, loadMore: () => void) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!el || !canLoadMore) return;
    const io = new IntersectionObserver(([e]) => e.isIntersecting && loadMore(), { threshold: 1 });
    io.observe(el);
    return () => io.disconnect();
  }, [el, canLoadMore, loadMore]);
  return setEl;
}
