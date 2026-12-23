import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

/**
 * A native modal dialog, open for as long as it is rendered: the focus stays
 * inside and returns to the button it came from, Escape closes it, and a form
 * taller than the window scrolls. While busy it stays: closed, it would take
 * the answer of the action with it.
 */
export function Modal({ title, wide, busy, message, error, onClose, children }: {
  title: ReactNode; wide?: boolean; busy?: boolean; message?: string; error?: string; onClose: () => void; children: ReactNode;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    // Start in the first field, unless it is so far down that the dialog would open scrolled past its beginning.
    const field = el.querySelector<HTMLElement>("input:not([type=hidden]), select, textarea");
    if (field && field.getBoundingClientRect().bottom < el.getBoundingClientRect().bottom - 80) field.focus();
    return () => el.close();
  }, []);
  // A button that is off while busy loses the focus: give it back.
  const focused = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    if (busy || !focused.current || el.contains(document.activeElement)) return;
    (el.contains(focused.current) ? focused.current : el.querySelector<HTMLElement>("[aria-label=Close]"))?.focus();
  }, [busy]);
  return (
    <dialog
      ref={dialog}
      onFocus={(e) => { focused.current = e.target; }}
      aria-labelledby={id}
      onClose={(e) => {
        if (e.currentTarget.open) return;
        if (busy) e.currentTarget.showModal();
        else onClose();
      }}
      className={`m-auto max-h-[90vh] w-[calc(100%-2rem)] ${wide ? "max-w-lg" : "max-w-md"} scroll-py-20 overflow-y-auto rounded-xl bg-white text-gray-900 shadow-2xl backdrop:bg-gray-900/50 backdrop:backdrop-blur-sm`}
    >
      <div className="sticky top-0 z-10 border-b border-gray-200 bg-white">
        <div className="flex items-center justify-between px-6 py-4">
          <h2 id={id} className="flex items-center gap-2 text-base font-semibold">{title}</h2>
          <button type="button" aria-label="Close" disabled={busy} onClick={onClose} className="-m-2 rounded p-2 text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-700 disabled:opacity-40">
            <X size={18} />
          </button>
        </div>
        {/* What the last action answered. Up here it stays in view: the button that was pressed can be far down. */}
        <div role="status" className="space-y-2 px-6 text-sm not-empty:pb-4">
          {!busy && message && <p className="rounded-lg border border-green-200 bg-green-50 px-4 py-2.5 text-green-800">{message}</p>}
          {!busy && error && <p className="max-h-32 overflow-y-auto rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-red-700">{error}</p>}
        </div>
      </div>
      {children}
    </dialog>
  );
}
