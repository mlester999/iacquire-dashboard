/** Extra consistency check for a tab that may outlive an account or workspace switch.
 * The server always authorizes its current session before comparing these values. */
export interface WorkViewScope {
  workspaceId: string;
  viewerId: string;
}

export function matchesWorkView(scope: WorkViewScope | undefined, ctx: { org: { orgId: string }; user: { id: string } }) {
  return scope === undefined || (scope?.workspaceId === ctx.org.orgId && scope?.viewerId === ctx.user.id);
}

export function workViewHeaders(scope: WorkViewScope | undefined): Record<string, string> | undefined {
  return scope ? { "x-work-workspace": scope.workspaceId, "x-work-viewer": scope.viewerId } : undefined;
}

export function matchesWorkViewHeaders(headers: Headers, ctx: Parameters<typeof matchesWorkView>[1]): boolean {
  const workspaceId = headers.get("x-work-workspace");
  const viewerId = headers.get("x-work-viewer");
  if (workspaceId === null && viewerId === null) return true;
  return Boolean(workspaceId && viewerId && matchesWorkView({ workspaceId, viewerId }, ctx));
}

export const WORK_VIEW_CHANGED = "Your account or workspace changed. Reload this page to see the current workspace.";
