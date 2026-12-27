import { useEffect, useRef, useState, type ReactNode } from "react";
import { MoveHorizontal } from "lucide-react";

/**
 * The box around a table that can be wider than the screen. While it is, a hint
 * says so and the arrow keys move it once it has the focus. `pin` keeps the
 * first column in view, so it stays clear which row the others belong to.
 */
export function ScrollTable({ label, pin, className = "", children }: { label: string; pin?: boolean; className?: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setWide(el.scrollWidth > el.clientWidth + 1));
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      {wide && (
        <p className="mb-2 flex items-center gap-1.5 text-xs text-gray-600">
          <MoveHorizontal size={14} className="shrink-0" aria-hidden /> Scroll sideways to see every column.
        </p>
      )}
      <div ref={box} className={`overflow-x-auto ${pin && wide ? "pinned" : ""} ${className}`}
        onScroll={(e) => e.currentTarget.toggleAttribute("data-moved", e.currentTarget.scrollLeft > 0)}
        {...(wide && { tabIndex: 0, role: "region", "aria-label": label })}>
        {children}
      </div>
    </>
  );
}
