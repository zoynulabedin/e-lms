import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigation } from "react-router";
import { AlertCircle, CheckCircle2, X } from "lucide-react";

/** An action's answer: what was done, what was not, or some of both. */
type Result = { ok?: string; error?: string; success?: boolean; message?: string } | null | undefined;

/**
 * Shows what the last action did. It stays in view below the header, because
 * the button that was pressed can be far down the page, and goes with the next
 * action or change of page, search or filter. `more` follows the message.
 */
export function Notice({ results, more }: { results: Result[]; more?: ReactNode }) {
  const [dismissed, setDismissed] = useState<Result[]>([]);
  const { key } = useLocation();
  const idle = useNavigation().state === "idle";
  const last = useRef({ key, results: [] as Result[], settled: [] as Result[] });
  useEffect(() => {
    const before = last.current;
    // The answer of a <Form> arrives while its own navigation still runs: that change of page must not take it away.
    last.current = { key, results, settled: idle ? results : before.settled };
    const isNew = results.some((result) => result && !before.results.includes(result));
    if (isNew) setDismissed(before.results);
    else if (key !== before.key) setDismissed(before.settled);
  });
  return (
    <div role="status" className="sticky top-16 z-20 space-y-2 empty:mb-0">
      {results.filter((result) => !dismissed.includes(result)).flatMap((result, i) => ([
        [result?.ok ?? (result?.success && result.message), CheckCircle2, "bg-green-50 text-green-800 border-green-200"],
        [result?.error ?? (!result?.success && result?.message), AlertCircle, "bg-red-50 text-red-800 border-red-200"],
      ] as const).map(([message, Icon, color]) => message && (
        <div key={i + color} className={`flex items-start gap-2 rounded-lg border px-4 py-3 text-sm shadow-sm ${color}`}>
          <Icon size={16} className="mt-0.5 shrink-0" />
          <p className="max-h-32 min-w-0 flex-1 overflow-y-auto break-words">{message}{more}</p>
          <button type="button" aria-label="Dismiss" className="-m-2.5 p-2.5" onClick={() => setDismissed([...dismissed, result])}><X size={16} /></button>
        </div>
      )))}
    </div>
  );
}
