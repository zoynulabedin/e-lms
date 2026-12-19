import { AlertCircle, CheckCircle2 } from "lucide-react";

/**
 * Tells the learner what happened to the feedback they sent from a feedback
 * slide. Sits at the top of the player, clear of the lesson-complete card in
 * the bottom corner. The wrapper stays mounted so screen readers announce it.
 */
export function FeedbackNotice({
  status,
  error,
  onRetry,
}: {
  status: "sent" | "failed" | null;
  error?: string;
  onRetry: () => void;
}) {
  return (
    <div aria-live="polite" className="pointer-events-none absolute inset-x-4 top-4 z-20 flex justify-center">
      {status && (
        <div className="pointer-events-auto flex items-center gap-3 rounded-xl border border-white/15 bg-brand-navy-deeper/95 px-4 py-3 text-sm text-white shadow-2xl animate-fade-in">
          {status === "sent" ? (
            <>
              <CheckCircle2 size={18} className="shrink-0 text-green-400" aria-hidden="true" />
              Thank you! Your feedback was sent.
            </>
          ) : (
            <>
              <AlertCircle size={18} className="shrink-0 text-red-300" aria-hidden="true" />
              <span>{error ?? "Your feedback could not be sent."}</span>
              <button
                type="button"
                onClick={onRetry}
                className="shrink-0 rounded-lg bg-brand-mustard px-3 py-1.5 text-[13px] font-semibold text-brand-navy-deeper hover:opacity-90"
              >
                Try again
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
