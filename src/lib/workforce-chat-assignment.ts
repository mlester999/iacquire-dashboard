import type { WorkforceRoleKey } from "@/lib/agents";
import type { CapabilityKey } from "@/lib/workforce-capabilities";

export interface WorkforceChatAssignment {
  capability: Exclude<CapabilityKey, "lead_research">;
  title: string;
  input: Record<string, unknown>;
  acknowledgement: string;
}

const normalize = (value: string) => value
  .toLocaleLowerCase("en-US")
  .replace(/[^\p{L}\p{N}]+/gu, " ")
  .replace(/\s+/g, " ")
  .trim();

const hasAction = (text: string, words: string) => new RegExp(`\\b(?:${words})\\b`, "i").test(text);

/** “Review” alone is an action. A reputation job also needs a topic, in chat or on a schedule. */
export function hasReputationTopic(text: string): boolean {
  return /\b(?:reputation|reviews|ratings?)\b/i.test(text)
    || /\b(?:customer|client|public|online|google|facebook|latest|recent|new|positive|negative|[1-5][ -]star)[ -]review\b/i.test(text)
    || /\breview from (?:a )?(?:customer|client)\b/i.test(text)
    || /\b(?:my|our|the|all|pending|sent|saved|review|check|show|list|audit) review (?:sites?|requests?|replies)\b/i.test(text);
}

/**
 * Whether a message about performance asks to be told what the numbers mean (a question, or an explicit request to explain) rather than to produce the KPI card. Works on normalized text.
 * Asking outright for the card, the snapshot or a report always wins.
 */
function asksForExplanation(text: string): boolean {
  if (/\b(?:kpi card|the card|snapshot|report)\b/.test(text)) return false;
  return /^(?:what|how|why|which|where|is|are|do|does|did|tell me|talk me|walk me|explain|interpret|in plain)\b/.test(text)
    || /\b(?:explain|interpret|interpretation|plain words|plain english|simple terms|in words|walk me through|talk me through|what stands out|what does (?:this|that|it) mean)\b/.test(text);
}

/**
 * Route only clear requests for existing, server-owned employee workflows. This recognizer does
 * not authorize an action by itself: dispatch still checks employee role and caller permissions.
 * Draft-producing work remains unsent and approval-gated; bookings, CRM imports, outreach and
 * recurring work use their separate guarded flows. Lead research has its own stricter parser.
 */
export function parseWorkforceChatAssignment(role: WorkforceRoleKey, content: string): WorkforceChatAssignment | null {
  const text = normalize(content);
  if (!text) return null;
  const reviewAction = hasAction(text, "review|check|audit|summari[sz]e|analy[sz]e|identify|find|show|list|compare|scan");

  if (role === "growth_partner") {
    if (reviewAction && /\b(?:operations?|operational work|workforce|our workload|tasks?|blockers?|approvals?)\b/.test(text)) {
      return { capability: "proactive_review", title: "On-demand operations review", input: { sinceDays: /\btoday\b/.test(text) ? 1 : 7 }, acknowledgement: "I’ll review persisted operational records and record evidence-backed priorities. This read-only review will not change tasks, approve requests or start monitoring." };
    }
    if (reviewAction && /\b(?:lead generation|lead research|research pipeline|lead pipeline|researched leads|research candidates|candidates (?:need|needing) review)\b/.test(text)) {
      return { capability: "lead_generation_review", title: "Lead generation review", input: {}, acknowledgement: "I’ll review the saved research queue and coverage, then record evidence-backed recommendations. This review does not start new research or contact anyone." };
    }
    if (reviewAction && /\b(?:calendar|availability|available slots|available time|appointment slots)\b/.test(text)) {
      return { capability: "appointment_availability", title: "Calendar availability check", input: {}, acknowledgement: "I’ll check real bookable calendar slots and record the result. This check does not hold a slot, create or change a booking, or contact anyone." };
    }
    if (reviewAction && /\b(?:appointments|booking requests|booking risks)\b/.test(text)) {
      return { capability: "appointment_review", title: "Appointment review", input: {}, acknowledgement: "I’ll review persisted appointment requests and confirmation status. This read-only review will not book, reschedule, cancel or confirm an appointment." };
    }
    if (reviewAction && /\b(?:missed calls?|call recovery)\b/.test(text)) {
      return { capability: "missed_call_review", title: "Missed-call review", input: {}, acknowledgement: "I’ll review recorded missed calls and follow-up status. This review will not call or text anyone." };
    }
    if (reviewAction && /\b(?:hot leads?|lead priorities|promising leads?)\b/.test(text)) {
      return { capability: "lead_priority_review", title: "Lead priority review", input: {}, acknowledgement: "I’ll review saved lead priorities and follow-up status. This review will not score, change or contact a lead." };
    }
    if (reviewAction && /\b(?:sales pipeline|pipeline|opportunities|deals|stale deals|follow[\s-]*ups?)\b/.test(text)
      && /\b(?:draft|prepare|write|compose)\b.{0,60}\b(?:follow[\s-]*ups?|messages?|emails?)\b/.test(text)) {
      return { capability: "pipeline_followup_drafts", title: "Sales pipeline review and follow-up drafts", input: { limit: 5 }, acknowledgement: "I’ll review stale opportunities and prepare up to five unsent, neutral follow-up drafts only in open conversations already assigned to AI in this workspace. A person must review every draft before anything is sent." };
    }
    if (reviewAction && /\b(?:sales pipeline|pipeline|opportunities|deals|stale deals|follow ups|followups)\b/.test(text)) {
      return { capability: "pipeline_review", title: "Sales pipeline review", input: {}, acknowledgement: "I’ll review saved opportunities and record follow-up risks and next-step recommendations. This review does not change deals or send outreach." };
    }
    if (reviewAction && /\b(?:crm|duplicates|incomplete records|data quality|contact records|company records)\b/.test(text)) {
      return { capability: "crm_quality_review", title: "CRM quality review", input: {}, acknowledgement: "I’ll review tenant-scoped CRM records for missing details and possible duplicates. This read-only review will not edit, merge, delete or import records." };
    }
    if (reviewAction && /\b(?:social|social media|posts?|engagement|tracked leads?)\b/.test(text)) {
      return { capability: "social_performance_review", title: "Social media review", input: {}, acknowledgement: "I’ll review stored social results, tracked leads and items needing attention. This review will not draft, publish or contact anyone." };
    }
    if (reviewAction && /\b(?:receivables|invoices?|payments?|refunds?|overdue)\b/.test(text)) {
      return { capability: "receivables_review", title: "Receivables review", input: {}, acknowledgement: "I’ll review issued invoices and recorded payments for overdue balances or items needing attention. This review will not issue invoices, send reminders or contact customers." };
    }
    if (reviewAction && hasReputationTopic(text)) {
      return { capability: "reputation_review", title: "Reputation review", input: {}, acknowledgement: "I’ll review saved reputation and customer review records. This read-only review will not reply to reviews or contact anyone." };
    }
    if (reviewAction && /\b(?:performance|metrics|kpis|results|trends|report)\b/.test(text) && !asksForExplanation(text)) {
      return { capability: "performance_snapshot", title: "Performance snapshot", input: /\b(?:this month|month to date)\b/.test(text) ? { period: "current_month" } : {}, acknowledgement: "I’ll calculate saved workspace metrics and record their sources and limits. No value or benchmark will be estimated." };
    }
  }

  if (role === "operations_manager" && (
    (reviewAction && /\b(?:operations|operational work|workforce|our workload)\b/.test(text))
    || /\bwhat (?:needs|requires) my attention\b/.test(text)
    || /\bwhat should i focus on today\b/.test(text)
  )) {
    return {
      capability: "proactive_review",
      title: "On-demand operations review",
      input: { sinceDays: /\btoday\b/.test(text) ? 1 : 7 },
      acknowledgement: "I’ll review persisted operational records and record evidence-backed priorities. This read-only review will not change tasks, approve requests or start monitoring.",
    };
  }

  if (role === "lead_hunter" && reviewAction && /\b(?:lead generation|lead research|research pipeline|lead pipeline|researched leads|research candidates|candidates (?:need|needing) review)\b/.test(text)) {
    return {
      capability: "lead_generation_review",
      title: "Lead generation review",
      input: {},
      acknowledgement: "I’ll review the saved research queue and coverage, then record evidence-backed recommendations. This review does not start new research or contact anyone.",
    };
  }

  if (role === "appointment_setter" && reviewAction && /\b(?:calendar|availability|available slots|available time|appointment slots)\b/.test(text)) {
    return {
      capability: "appointment_availability",
      title: "Calendar availability check",
      input: {},
      acknowledgement: "I’ll check the workspace’s real bookable calendar slots and record the result. This check does not hold a slot, create or change a booking, or contact anyone. Afterward, you can continue in Appointments to choose a contact and request a time; the calendar is checked again and any required approval still applies.",
    };
  }

  if (role === "appointment_setter" && reviewAction && /\b(?:appointments|booking requests|booking risks)\b/.test(text)) {
    return {
      capability: "appointment_review",
      title: "Appointment review",
      input: {},
      acknowledgement: "I’ll review persisted appointment requests and confirmation status. This read-only review will not book, reschedule, cancel or confirm an appointment.",
    };
  }

  if (role === "sales_assistant" && reviewAction && /\b(?:sales pipeline|pipeline|opportunities|deals|stale deals|follow[\s-]*ups?)\b/.test(text)
    && /\b(?:draft|prepare|write|compose)\b.{0,60}\b(?:follow[\s-]*ups?|messages?|emails?)\b/.test(text)) {
    return {
      capability: "pipeline_followup_drafts",
      title: "Sales pipeline review and follow-up drafts",
      input: { limit: 5 },
      acknowledgement: "I’ll review stale opportunities, prepare up to five follow-up drafts only in open conversations I already handle, and leave every draft unsent for a person to review. I won’t contact anyone or invent prices, promises or deal activity.",
    };
  }

  if (role === "sales_assistant" && reviewAction && /\b(?:sales pipeline|pipeline|opportunities|stale deals|follow ups|followups)\b/.test(text)) {
    return {
      capability: "pipeline_review",
      title: "Sales pipeline review",
      input: {},
      acknowledgement: "I’ll review saved opportunities and record follow-up risks and next-step recommendations. This review does not prepare personalized message drafts, change deals or send outreach.",
    };
  }

  if (role === "crm_manager" && reviewAction && /\b(?:crm|duplicates|incomplete records|data quality|contact records|company records)\b/.test(text)) {
    return {
      capability: "crm_quality_review",
      title: "CRM quality review",
      input: {},
      acknowledgement: "I’ll review tenant-scoped CRM records for missing details and possible duplicates. This read-only review will not edit, merge, delete or import records.",
    };
  }

  // A question or a request to explain is answered in words by the employee from the same verified figures; only an explicit request for the numbers or the card runs the saved KPI job
  // (its calculation and its evidence are unchanged). The employee points to the card when the person wants the sources.
  if (role === "performance_analyst" && reviewAction && /\b(?:performance|metrics|kpis|results|trends)\b/.test(text) && !asksForExplanation(text)) {
    const currentMonth = /\b(?:this month|month to date)\b/.test(text);
    return {
      capability: "performance_snapshot",
      title: "Performance snapshot",
      input: currentMonth ? { period: "current_month" } : {},
      acknowledgement: `I’ll calculate the saved workspace metrics for ${currentMonth ? "the current calendar month" : "the last 30 days"} and record their sources and limits. No value or benchmark will be estimated.`,
    };
  }

  return null;
}
