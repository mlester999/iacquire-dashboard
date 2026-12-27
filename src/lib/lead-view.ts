export const LEAD_PAGE_SIZE = 100;
export const LEAD_EXPORT_LIMIT = 500;
export const LEAD_REVIEW_LIMIT = 200;
export const LEAD_IMPORT_LIMIT = 100;

export type LeadStatus = "all" | "approved" | "pending" | "rejected";
export interface LeadView {
  tab: "review" | "all" | "upload" | "research" | "targeting";
  status: LeadStatus;
  handoff: boolean;
  q: string;
  sort: "newest" | "score" | "name";
  page: number;
}
export interface LeadCounts {
  total: number;
  pending: number;
  approved: number;
  matching: number;
}

export function parseLeadView(params: Record<string, string | string[] | undefined>, canUpload: boolean): LeadView {
  // Saved Work Board findings link directly to the approved cohort.
  const tab = params.tab === "approved" ? "all" : params.tab === "all" || params.tab === "research"
    || params.tab === "targeting" || (params.tab === "upload" && canUpload) ? params.tab : "review";
  const table = tab === "review" || tab === "all";
  const status = params.tab === "approved" ? "approved" : params.status;
  const page = typeof params.page === "string" && /^\d{1,8}$/.test(params.page) ? Number(params.page) : 1;
  return {
    tab,
    status: tab === "review" ? "pending" : tab === "all" && (status === "pending" || status === "approved" || status === "rejected") ? status : "all",
    handoff: params.tab === "approved",
    q: table && typeof params.q === "string" ? params.q.trim().slice(0, 120) : "",
    sort: table && (params.sort === "score" || params.sort === "name") ? params.sort : "newest",
    page: table ? Math.max(1, page) : 1,
  };
}

export function leadViewUrl(view: LeadView) {
  const query = new URLSearchParams({ tab: view.handoff ? "approved" : view.tab });
  if (view.tab === "all" && view.status !== "all" && !view.handoff) query.set("status", view.status);
  if (view.q) query.set("q", view.q);
  if (view.sort !== "newest") query.set("sort", view.sort);
  if (view.page > 1) query.set("page", String(view.page));
  return `/leads?${query}`;
}
