import { useEffect, useId, useRef, type ReactNode } from "react";

const WIDTH = 236;

export const menuItem = "flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-gray-50 disabled:opacity-50";

/**
 * A button that opens a menu. A native popover: a table's sideways scroller
 * cannot clip it, it covers nothing until it is clicked, one is open at a time,
 * and Escape or a click elsewhere closes it. Choosing an item closes it too,
 * and the focus goes back to the button.
 */
export function Menu({ label, button, className, children }: {
  label: string; button: ReactNode; className: string; children: ReactNode;
}) {
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // The menu does not move with the page, so scrolling the page closes it.
    const onScroll = (e: Event) => {
      if (!menu.current?.contains(e.target as Node)) menu.current?.hidePopover();
    };
    window.addEventListener("scroll", onScroll, true);
    return () => window.removeEventListener("scroll", onScroll, true);
  }, []);

  function place() {
    const box = opener.current!.getBoundingClientRect();
    const { style } = menu.current!;
    const below = window.innerHeight - box.bottom;
    const down = below > 260 || below > box.top;
    style.left = `${Math.max(8, box.right - WIDTH)}px`;
    style.top = down ? `${box.bottom + 4}px` : "auto";
    style.bottom = down ? "auto" : `${window.innerHeight - box.top + 4}px`;
    style.maxHeight = `${(down ? below : box.top) - 12}px`;
  }

  return (
    <>
      <button ref={opener} type="button" popoverTarget={id} aria-label={label} className={className}>{button}</button>
      <div ref={menu} id={id} popover="auto" onBeforeToggle={place} onClick={() => menu.current?.hidePopover()} style={{ width: WIDTH }}
        className="fixed m-0 overflow-y-auto rounded-lg border border-gray-200 bg-white py-1.5 text-sm font-medium text-brand-navy shadow-lg">
        {children}
      </div>
    </>
  );
}
