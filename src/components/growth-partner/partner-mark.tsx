import { cn } from "@/lib/utils";

/** The waveform from the sign-in illustration, simplified for a small workspace avatar. */
export function PartnerMark({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cn(
      "relative inline-grid shrink-0 place-items-center overflow-hidden rounded-full border border-violet-300/30",
      "bg-[radial-gradient(ellipse_at_26%_16%,#ac9afb_0%,#6350b6_32%,#342275_66%,#1c173d_100%)]",
      "shadow-[inset_0_0_5px_rgba(228,212,255,0.55),0_2px_8px_rgba(63,43,151,0.18)]",
      className,
    )}>
      <svg width="100%" height="100%" viewBox="0 0 56 56" fill="none" strokeLinecap="round" focusable="false">
        <path d="M5 28C14 28 14 11 21 11C29 11 28 45 36 45C43 45 43 28 51 28" stroke="#ccbdff" strokeWidth="1.7" />
        <path d="M5 28C13 28 15 17 21 17C28 17 29 39 36 39C43 39 43 28 51 28" stroke="white" strokeWidth="3.8" />
        <path d="M5 28C14 28 15 24 21 24C27 24 29 32 36 32C42 32 44 28 51 28" stroke="#dddeff" strokeWidth="1.7" />
      </svg>
    </span>
  );
}
