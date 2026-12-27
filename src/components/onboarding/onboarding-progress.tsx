"use client";

import * as React from "react";
import { Check, ChevronDown } from "lucide-react";
import { ONBOARDING_SECTIONS, type SectionId } from "@/lib/onboarding/types";
import type { Progress } from "@/lib/onboarding/engine";

type StageState = "complete" | "current" | "todo";

/**
 * The onboarding progress panel stays dark navy in both themes (see `.onboarding-stages` in globals.css)
 * and is the one place that shows the current section, the question position, overall progress and save state.
 * Every figure comes from the live answers via `computeProgress`; the stage tiles jump to that section's next open question.
 */
export function OnboardingProgress({ current, progress, welcome, position, saveState, disabled, onSelect, essentialsFirst, onEssentialsChange }: {
  current: SectionId;
  progress: Progress;
  welcome: boolean;
  /** "Question 4 of 47", or "Final step" on the review. */
  position: string;
  saveState: React.ReactNode;
  disabled: boolean;
  onSelect: (id: SectionId) => void;
  essentialsFirst: boolean;
  onEssentialsChange?: (enabled: boolean) => void;
}) {
  const [sectionsOpen, setSectionsOpen] = React.useState(false);
  const sectionListId = React.useId();
  const sectionsButton = React.useRef<HTMLButtonElement>(null);
  const section = ONBOARDING_SECTIONS.find((s) => s.id === current)!;
  const requiredLeft = progress.requiredOutstanding.length;
  const checksLeft = progress.needsConfirmation.length;
  const stages = ONBOARDING_SECTIONS.map((s, index) => {
    const part = progress.sections.find((item) => item.id === s.id);
    const total = part?.total ?? 0;
    const done = part?.done ?? 0;
    const complete = total > 0 && done === total && part?.requiredOutstanding === 0;
    const state: StageState = s.id === current ? "current" : complete ? "complete" : "todo";
    const status = s.id === "F" ? "Final check" : total === 0 ? "Optional" : complete ? "Complete" : done > 0 || state === "current" ? `${done} of ${total}` : `${total} question${total === 1 ? "" : "s"}`;
    const spoken = s.id === "F" ? "final check" : total === 0 ? "optional section" : `${complete ? "complete" : done > 0 ? "in progress" : "not started"}, ${done} of ${total} answered`;
    return { ...s, number: String(index + 1).padStart(2, "0"), total, done, complete, state, status, label: `${s.short}: ${state === "current" ? "current section, " : ""}${spoken}` };
  });

  return (
    <section aria-labelledby="onboarding-stage-title" className="onboarding-stages p-4 sm:p-5 lg:px-7 lg:pt-6">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <p className="text-[12px] font-semibold uppercase tracking-[.14em] text-[var(--stage-accent)]">Company setup</p>
        {saveState}
      </div>

      <div className="mt-2.5 sm:flex sm:items-end sm:justify-between sm:gap-8 lg:mt-3">
        <div className="min-w-0">
          <h2 id="onboarding-stage-title" className="text-[18px] font-semibold leading-snug tracking-[-0.02em] sm:text-[21px] lg:text-[26px] lg:leading-tight">
            {welcome ? "Let's set up your workspace." : section.title}
          </h2>
          <p className="mt-1 hidden max-w-xl text-[14px] leading-relaxed text-[var(--stage-ink-2)] sm:block lg:mt-1.5 lg:text-[14px]">
            {welcome ? "We'll start with the basics about your business. Everything saves as you go." : section.blurb}
          </p>
        </div>
        <div className="flex shrink-0 items-center justify-between gap-2">
          <p className="flex shrink-0 items-baseline gap-2 text-[13px] tabular-nums sm:flex-col sm:items-end sm:gap-0.5 sm:text-right">
            <span className="font-medium text-[var(--stage-ink-2)] sm:text-[14px]">{position}</span>
            <span className="hidden text-[var(--stage-muted)] sm:inline">{progress.percent}% {essentialsFirst ? "of essentials" : "covered"}</span>
          </p>
          <button ref={sectionsButton} type="button" aria-expanded={sectionsOpen} aria-controls={sectionListId}
            onClick={() => setSectionsOpen((open) => !open)}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg px-1 text-[13px] font-semibold text-[var(--stage-accent)] hover:bg-white/5 sm:hidden">
            Sections <ChevronDown aria-hidden className={`size-4 motion-safe:transition-transform ${sectionsOpen ? "rotate-180" : ""}`} />
          </button>
        </div>
      </div>

      <div
        role="progressbar"
        aria-label="Setup progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress.percent}
        aria-valuetext={`${progress.done} of ${progress.total} ${essentialsFirst ? "essential questions answered" : "questions answered or skipped"}`}
        className="onboarding-meter sm:mt-3 lg:mt-5"
      >
        {essentialsFirst ? (
          <span className="onboarding-meter-segment col-span-full">
            <span style={{ width: `${progress.percent}%` }} />
          </span>
        ) : stages.map((stage) => (
          <span key={stage.id} data-state={stage.state} className="onboarding-meter-segment">
            <span style={{ width: `${stage.total ? (stage.done / stage.total) * 100 : 0}%` }} />
          </span>
        ))}
      </div>

      <nav id={sectionListId} aria-label="Setup sections" className={`mt-3 md:mt-2 ${sectionsOpen ? "" : "hidden sm:block"}`}>
        <ol className="grid grid-cols-2 gap-1.5 min-[375px]:grid-cols-3 md:grid-cols-6 md:gap-2">
          {stages.map((stage) => (
            <li key={stage.id} className="min-w-0">
              <button type="button" data-state={stage.state} onClick={() => {
                if (sectionsOpen) {
                  sectionsButton.current?.focus({ preventScroll: true });
                  setSectionsOpen(false);
                }
                onSelect(stage.id);
              }} disabled={disabled} aria-current={stage.state === "current" ? "step" : undefined} className="onboarding-stage relative max-sm:min-h-11! max-sm:items-center!">
                <span aria-hidden className="hidden w-full items-center justify-between sm:flex">
                  <span className="onboarding-stage-number">{stage.number}</span>
                  <StageMark state={stage.complete ? "complete" : stage.state} />
                </span>
                {/* Named from its own words, with the state said once: an aria-label that replaces visible text fails WCAG label-in-name (axe: label-content-name-mismatch). */}
                <span className="onboarding-stage-label">{stage.short}</span>
                {stage.complete && <Check aria-hidden className="absolute right-1 top-0.5 size-2.5 text-emerald-300 sm:hidden" strokeWidth={3} />}
                <span className="sr-only">: {stage.label.slice(stage.short.length + 2)}</span>
                <span aria-hidden className="onboarding-stage-status hidden sm:block">
                  {stage.status}
                  {stage.state === "current" && stage.total > 0 && !stage.complete && <span className="hidden lg:inline"> answered</span>}
                </span>
              </button>
            </li>
          ))}
        </ol>
      </nav>
      {onEssentialsChange && (
        <div className="-mb-1 mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-white/10 pt-1 sm:pt-2">
          <button
            type="button"
            role="switch"
            aria-checked={essentialsFirst}
            onClick={() => onEssentialsChange(!essentialsFirst)}
            disabled={disabled}
            aria-describedby="essentials-help"
            className="group flex min-h-11 cursor-pointer items-center gap-2 rounded-lg text-[13px] font-medium text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
          >
            <span aria-hidden className="flex h-5 w-9 shrink-0 items-center rounded-full bg-slate-500 px-0.5 transition-colors group-aria-checked:bg-indigo-500 motion-reduce:transition-none">
              <span className="size-4 rounded-full bg-white shadow-sm transition-transform group-aria-checked:translate-x-4 motion-reduce:transition-none" />
            </span>
            Essentials first
          </button>
          <p id="essentials-help" className="order-last basis-full text-[12px] leading-relaxed text-[var(--stage-ink-2)] sm:order-none sm:flex-1 sm:basis-auto">
            {essentialsFirst ? "Only required questions and drafts to review. Turn off to see all questions." : "Turn on to save optional questions for later."}
          </p>
          <p className="text-right text-[12px] font-medium text-[var(--stage-accent)]">
            {requiredLeft ? `${requiredLeft} required left` : "All required answered"}
            {checksLeft > 0 && <span className="block">{checksLeft} to check</span>}
          </p>
        </div>
      )}
    </section>
  );
}

function StageMark({ state }: { state: StageState }) {
  return (
    <span data-state={state} className="onboarding-stage-mark">
      {state === "complete" && <Check className="size-2.5" strokeWidth={3} />}
    </span>
  );
}
