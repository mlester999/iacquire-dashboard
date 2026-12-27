import Link from "next/link";
import { ArrowRight, ArrowUpRight, CalendarDays, CheckCheck, ClipboardList } from "lucide-react";
import { ButtonLink } from "@/components/ui/button";
import { formatDate, formatTime } from "@/lib/utils";
import type { DashboardData } from "@/server/queries/dashboard";

type Briefing = Pick<DashboardData, "nextMeetingAt" | "nextActions" | "setup" | "work"> & {
  kpis: Pick<DashboardData["kpis"], "upcomingMeetings">;
};
type PartnerAction = { label: string; href: string };

function greeting(now: Date, timeZone: string) {
  let hour = now.getUTCHours();
  try {
    hour = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone }).format(now));
  } catch {
    // A workspace without a valid time zone uses UTC.
  }
  return hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
}

/** Keep a decision or a deadline ahead of optional setup. No client action runs on navigation. */
export function overviewFocus(data: Briefing, partner: PartnerAction | null) {
  const [first] = data.nextActions;
  if (first) return { label: first.cta, href: first.href, description: first.title + ". " + first.body };
  if (data.work.failedJobs) return { label: "Review work", href: "/work?status=attention", description: "Some work needs attention. Check what happened before trying again." };
  if (data.work.integrationErrors) return { label: "Review connections", href: "/settings/integrations", description: "A connection needs attention. Check which workspace tools are affected." };
  if (partner) return { ...partner, description: partner.href.endsWith("/conversation")
    ? "Pick up your last conversation or ask for a summary of your open work."
    : "Check your Partner’s connection and the company information it can use." };
  if (data.work.leadReviews === null) return { label: "View tasks", href: "#tasks", description: "Review the open tasks on your workspace and plan your next step." };
  return { label: "View leads", href: "/leads", description: "Explore the businesses on your team’s list and see which ones are a good fit." };
}

function BriefingDetail({ data, timeZone }: { data: Briefing; timeZone: string }) {
  const next = data.nextMeetingAt;
  const completed = data.setup.filter((step) => step.done).length;
  const setup = data.setup.find((step) => !step.done);
  const upcoming = data.kpis.upcomingMeetings.value;
  const detail = next
    ? { href: "/appointments", icon: CalendarDays, label: "Next meeting", title: formatTime(next, timeZone), subtitle: formatDate(next, timeZone) + " · " + timeZone.replaceAll("_", " ") }
    : setup
      ? { href: "#getting-started", icon: ClipboardList, label: "Getting started", title: `${completed} of ${data.setup.length} steps`, subtitle: "See your checklist" }
      : upcoming === 0
        ? { href: "/appointments", icon: CalendarDays, label: "Calendar", title: "No meetings ahead", subtitle: "Open calendar" }
        : { href: "#workspace-priorities", icon: CheckCheck, label: "Workspace", title: "Your priorities", subtitle: "See what needs attention" };
  const Icon = detail.icon;
  return (
    <Link href={detail.href} prefetch={false} className="group flex min-w-0 items-center gap-3 rounded-2xl border border-white/20 bg-[#131d43]/70 p-3 text-white shadow-lg backdrop-blur-md transition-colors hover:bg-[#212e61] sm:p-4 lg:w-[270px] lg:flex-wrap lg:gap-x-2 lg:gap-y-3 lg:p-5">
      <span className="grid size-10 shrink-0 place-items-center rounded-xl border border-white/15 bg-white/10 text-[#dae3ff] lg:size-8">
        <Icon aria-hidden className="size-[18px]" />
      </span>
      <span className="min-w-0 flex-1 text-[12px] font-medium text-[#dde6ff] lg:contents">
        <span className="block lg:mr-auto">{detail.label}</span>
        <span className="block min-w-0 lg:order-3 lg:w-full">
          <strong className="block text-[18px] leading-snug font-semibold tracking-tight text-white tabular-nums lg:text-[26px]">{detail.title}</strong>
          <span className="mt-0.5 block [overflow-wrap:anywhere]">{detail.subtitle}</span>
        </span>
      </span>
      <ArrowUpRight aria-hidden className="size-4 shrink-0 text-[#cbdcff] transition-transform motion-safe:group-hover:translate-x-0.5" />
    </Link>
  );
}

export function DailyBriefing({ data, name, timeZone, partner, now = new Date() }: {
  data: Briefing;
  name: string;
  timeZone: string;
  partner: PartnerAction | null;
  now?: Date;
}) {
  const focus = overviewFocus(data, partner);
  const firstName = name.trim().split(/\s+/)[0] || "there";
  return (
    <section data-aqi-target="overview.hero" aria-labelledby="briefing-title" className="relative isolate overflow-hidden rounded-[22px] border border-white/10 bg-[#111a33] text-white shadow-soft">
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(75%_135%_at_94%_12%,#5047ac_0%,#263b81_39%,transparent_84%)]" />
      <svg aria-hidden focusable="false" viewBox="0 0 700 260" preserveAspectRatio="none" className="pointer-events-none absolute inset-y-0 right-0 -z-10 h-full w-full text-[#abbaff] opacity-50 sm:w-2/3">
        {Array.from({ length: 19 }, (_, i) => <path key={i} d={`M0 ${275 + i * 3} C220 ${295 - i * 5} 226 ${45 + i * 11} 405 ${116 + i * 6} S615 ${130 - i * 12} 725 ${-20 + i * 6}`} fill="none" stroke="currentColor" strokeOpacity={0.55 - i * 0.023} strokeWidth="1" />)}
      </svg>
      <div className="relative grid min-w-0 items-center gap-5 p-5 sm:gap-7 sm:p-7 lg:grid-cols-[minmax(0,1fr)_auto] xl:px-8">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-[12px] font-semibold tracking-[0.12em] text-[#bdcfff] uppercase"><CalendarDays className="size-4" aria-hidden />{formatDate(now, timeZone)}</p>
          <h1 id="briefing-title" className="mt-2 text-[27px] leading-[1.16] font-semibold tracking-[-0.045em] [overflow-wrap:anywhere] sm:text-[34px]">{greeting(now, timeZone)}, {firstName}.</h1>
          <p className="mt-2 max-w-[58ch] text-[14px] leading-relaxed text-[#dce5fb]">{focus.description}</p>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <ButtonLink href={focus.href} variant="secondary" className="h-auto min-h-11 max-w-full !border-white !bg-white py-2 !text-[#192952] hover:!bg-[#edf2ff] whitespace-normal sm:min-h-10">
              {focus.label} <ArrowRight className="size-4 shrink-0" aria-hidden />
            </ButtonLink>
            {partner && partner.href !== focus.href && (
              <Link prefetch={false} href={partner.href} className="inline-flex min-h-11 items-center gap-1.5 text-[14px] font-medium text-[#f1f5ff] underline-offset-4 hover:underline sm:min-h-10">
                {partner.label} <ArrowUpRight className="size-3.5 shrink-0" aria-hidden />
              </Link>
            )}
          </div>
        </div>
        <BriefingDetail data={data} timeZone={timeZone} />
      </div>
    </section>
  );
}
