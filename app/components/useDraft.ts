import { useEffect, useRef, useState, type MouseEvent } from "react";
import { useLocation, useNavigation } from "react-router";

/**
 * What is typed or chosen in a page's filters. After every navigation it is
 * what the page shows again, so a reset also drops what was not applied yet.
 * Only what was changed while the page was loading stays. The fields stay in
 * place, and with them the focus.
 */
export function useDraft<T extends string | Record<string, string>>(applied: T) {
  const { key } = useLocation();
  const next = useNavigation().location?.key;
  const [draft, setDraft] = useState(applied);
  const sent = useRef({ key, draft });
  useEffect(() => {
    if (next) sent.current = { key: next, draft };
  }, [next]);
  useEffect(() => {
    const { key: from, draft: before } = sent.current;
    setDraft((now) => {
      if (from !== key) return applied;
      if (typeof now !== "object" || typeof before !== "object") return now === before ? applied : now;
      return { ...now, ...Object.fromEntries(Object.entries(applied).filter(([name]) => now[name] === before[name])) };
    });
  }, [key]);
  return [draft, setDraft] as const;
}

/** For a link that clears the filters and then disappears: the focus goes to the first of them. */
export const toFirstField = (e: MouseEvent<HTMLElement>) =>
  e.currentTarget.closest("form, section")?.querySelector<HTMLElement>("input:not([type=hidden]), select")?.focus();
