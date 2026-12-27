import Link from "next/link";
import { CheckCircle2, Clock } from "lucide-react";
import { setupPaymentLine } from "@/lib/onboarding/setup-payment-line";
import { cn } from "@/lib/utils";

/**
 * Whether the setup payment is confirmed, for the client, on the Setup Center. Shows what the database answered and nothing finer; with no answer it shows nothing.
 * `billingHref` is given only to someone who may see billing.
 */
export function SetupPaymentLine({ cleared, billingHref }: { cleared: boolean | null | undefined; billingHref?: string | null }) {
  const line = setupPaymentLine(cleared);
  if (!line) return null;
  const waiting = line.state === "waiting";
  return (
    <section aria-labelledby="setup-payment-title" data-state={line.state} className="mx-auto mb-4 grid max-w-6xl grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 rounded-2xl border border-line bg-surface px-4 py-3 shadow-sm sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:px-5">
      <span aria-hidden className={cn("mt-0.5 grid size-8 shrink-0 place-items-center self-start rounded-xl", waiting ? "bg-warning-soft text-warning-ink" : "bg-success-soft text-success-ink")}>
        {waiting ? <Clock className="size-4" /> : <CheckCircle2 className="size-4" />}
      </span>
      <div className="contents sm:block">
        <h2 id="setup-payment-title" className="text-[14px] font-semibold text-ink">{line.title}</h2>
        <p className="col-span-full mt-1 text-[13px] leading-relaxed text-muted">{line.detail}</p>
      </div>
      {billingHref && (
        <Link href={billingHref} prefetch={false} className="col-span-full inline-flex min-h-11 items-center justify-self-start rounded-lg text-[14px] font-semibold text-primary-ink underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary sm:col-span-1">
          View billing
        </Link>
      )}
    </section>
  );
}
