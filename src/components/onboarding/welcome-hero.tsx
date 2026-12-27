import { ArrowRight, Brain, BriefcaseBusiness, CalendarDays, ChartNoAxesCombined, ChevronDown, ClipboardCheck, ContactRound, ListChecks, MessagesSquare, Search, ShieldCheck, Sparkles } from "lucide-react";
import { ButtonLink } from "@/components/ui/button";
import { PageHero } from "@/components/ui/workspace";
import { AI_GROWTH_PARTNER_CAPABILITIES, AI_GROWTH_PARTNER_CAPABILITY_INFO } from "@/lib/ai-growth-partner";

const setupSteps = [
  { icon: BriefcaseBusiness, title: "Describe your business", detail: "Share what you sell, who you serve and what you want to achieve. Choose Essentials first to leave optional questions for later." },
  { icon: Brain, title: "Review your Business Brain", detail: "Check the details your Growth Partner will use. You can edit your answers before you approve them." },
  { icon: ClipboardCheck, title: "Check launch readiness", detail: "Visit the Setup Center to see what’s connected, what needs your attention and what the iAcquire team is handling." },
];

const examples = {
  lead_discovery_qualification: { icon: Search, question: "Which leads this week best match our ideal customer? Explain the fit." },
  sales_outreach: { icon: MessagesSquare, question: "Draft a short follow-up for my last sales call. Leave it for me to review." },
  calendar_appointments: { icon: CalendarDays, question: "What appointments do I have today, and what should I prepare?" },
  crm_pipeline: { icon: ContactRound, question: "Which open deals have gone the longest without a follow-up?" },
  business_operations: { icon: ListChecks, question: "What’s blocking my team this week, and who owns each next step?" },
  performance_analytics: { icon: ChartNoAxesCombined, question: "Which lead sources brought in the most booked appointments this month?" },
};

export function WelcomeHero({ firstName, orgName, resumed, canViewSetup }: { firstName: string | null; orgName: string; resumed: boolean; canViewSetup: boolean }) {
  const showReadiness = resumed && canViewSetup;
  return (
    <main className="mx-auto max-w-6xl px-4 pb-12 pt-4 sm:px-6 sm:pt-8">
      <PageHero
        className="break-words [overflow-wrap:anywhere] [&_.hero-module-icon]:shrink-0 [&_h1]:lg:text-[38px]"
        eyebrow={firstName ? `Welcome${resumed ? " back" : ""}, ${firstName}` : "Welcome to iAcquireOS"}
        icon={<Sparkles className="size-4" />}
        tone="dark"
        title="Meet your AI Growth Partner"
        description={resumed
          ? `You’ve submitted the company profile for ${orgName}. ${showReadiness ? "Check what’s ready and what still needs your attention." : "You can review your answers and approve changes at any time."}`
          : `Tell us how ${orgName} works. Your Growth Partner uses the details you approve to help you plan follow-ups, prepare for calls and spot opportunities.`}
        action={<>
          {showReadiness && <ButtonLink href="/setup" variant="brand" size="lg" className="w-full sm:w-auto">Open Setup Center <ArrowRight className="size-4" aria-hidden /></ButtonLink>}
          <ButtonLink href="/onboarding" variant={showReadiness ? "outline" : "brand"} size="lg" className={showReadiness
            ? "w-full border-white/25 px-4 text-white hover:bg-white/10 sm:w-auto"
            : "h-auto min-h-12 w-full whitespace-normal px-3 py-2 text-center sm:w-auto sm:px-5"}>
            {resumed ? "Review company setup" : "Set up my AI Growth Partner"} {!showReadiness && <ArrowRight className="size-4 shrink-0" aria-hidden />}
          </ButtonLink>
          <ButtonLink href="/overview" variant="ghost" size="lg" className="w-full px-3 text-slate-200 hover:bg-white/10 hover:text-white sm:w-auto">Open dashboard</ButtonLink>
        </>}
        aside={
          <div className="relative overflow-hidden rounded-2xl border border-white/15 bg-white/5 p-4 sm:p-5">
            <div className="flex items-center gap-2 text-[13px] font-medium text-indigo-200">
              <MessagesSquare className="size-4 shrink-0" aria-hidden /> Example question
            </div>
            <blockquote className="mt-3 text-balance text-[18px] font-medium leading-snug tracking-tight text-white sm:text-[21px]">
              “Which leads need my attention today, and why?”
            </blockquote>
            <p className="mt-3 text-[13px] leading-relaxed text-slate-300">Answers depend on your workspace data, connected tools and permissions.</p>
          </div>
        }
      />

      <section className="mt-5 grid gap-5 lg:grid-cols-2" aria-label="AI Growth Partner setup">
        <div className="card-surface rounded-2xl p-5 sm:p-6">
          <h2 className="text-[18px] font-semibold tracking-tight text-ink">How setup works</h2>
          <ol className="mt-5 space-y-5">
            {setupSteps.map(({ title, detail, icon: Icon }) => (
              <li key={title} className="relative flex items-start gap-3">
                <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-xl bg-primary-soft text-primary-ink">
                  <Icon className="size-4.5" />
                </span>
                <div>
                  <h3 className="text-[14px] font-semibold text-ink">{title}</h3>
                  <p className="mt-1 text-[13px] leading-relaxed text-muted">{detail}</p>
                </div>
              </li>
            ))}
          </ol>
          <p className="mt-5 flex items-start gap-2 border-t border-line pt-4 text-[13px] leading-relaxed text-ink-2">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary-ink" aria-hidden />
            Customer contact, booking and publishing each need verified connections and your approval.
          </p>
        </div>
        <div className="card-surface rounded-2xl p-5 sm:p-6">
          <h2 className="text-[18px] font-semibold tracking-tight text-ink">What can I ask?</h2>
          <p className="mt-1 text-[13px] leading-relaxed text-muted">Choose a capability to see an example. Nothing runs here.</p>
          <ul className="mt-3 divide-y divide-line">
            {AI_GROWTH_PARTNER_CAPABILITIES.map((capability) => {
              const { icon: Icon, question } = examples[capability];
              return (
                <li key={capability}>
                  <details name="welcome-example" className="group">
                    <summary className="flex min-h-12 cursor-pointer list-none items-center gap-3 rounded-lg py-2 text-[14px] font-medium text-ink hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary [&::-webkit-details-marker]:hidden">
                      <Icon className="size-4 shrink-0 text-primary-ink" aria-hidden />
                      <span className="flex-1">{AI_GROWTH_PARTNER_CAPABILITY_INFO[capability].title}</span>
                      <ChevronDown className="size-4 shrink-0 text-muted transition-transform group-open:rotate-180 motion-reduce:transition-none" aria-hidden />
                    </summary>
                    <blockquote className="mb-3 ml-7 rounded-xl bg-primary-soft px-3.5 py-3 text-[14px] leading-relaxed text-ink">“{question}”</blockquote>
                  </details>
                </li>
              );
            })}
          </ul>
        </div>
      </section>
    </main>
  );
}
