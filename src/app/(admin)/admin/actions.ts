"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { withSystem } from "@/server/db";
import { actionError, AppError } from "@/server/errors";
import { recordAudit } from "@/server/audit";
import { requireAgencyOrThrow, requireAgencyOrgAccessOrThrow, requireAgencyOrgPermissionOrThrow, requireAgencyPermissionOrThrow } from "@/server/tenancy/context";
import { requireFreshUserOrThrow } from "@/server/auth/session";
import {
  assignStaff,
  billingSchema,
  createClientTenant,
  createTenantSchema,
  ghlMappingSchema,
  inviteOrgUser,
  resendOrgInvitation,
  setAgentEnabled,
  setGhlMapping,
  setTenantStatus,
  updateBilling,
  updateUsageLimits,
  usageLimitsSchema,
} from "@/server/admin/tenants";
import { connectHermesProfile, decideHeldVersion, runHealthCheck } from "@/server/workforce/service";
import { decideHeldDocument, decideHeldKnowledge } from "@/server/knowledge/service";
import { clientContentAccess, CONTENT_WITHHELD_NOTICE } from "@/server/admin/client-content-policy";
import { decideHeldEmployeeNote } from "@/server/workforce/knowledge";
import {
  connectAgencyHermesProfile,
  getAgencyProfileHistory,
  reviewAgencyHermesToolPermissions,
  testAgencyHermesProfile,
  testAllAgencyHermesProfiles,
} from "@/server/workforce/agency";
import { getProvisioningBundle, requeueProvisioningJob, updateProvisioningJob } from "@/server/workforce/provisioning";
import { syncGhl, verifyGhlConnection } from "@/server/integrations/ghl";
import { agencyReply, updateTicket, TICKET_STATUSES, type TicketStatus } from "@/server/support/service";
import { createInvitation } from "@/server/auth/service";
import { copyAgencyUserPermissions, updateAgencyTeamMember, updateAgencyUserPermission, updateAgencyUserPermissions } from "@/server/admin/team";
import { AGENCY_TEAM_MANAGED_PERMISSIONS, isAgencyTeamPermission, type AgencyPermissionOverrides, type AgencyTeamPermission } from "@/lib/permissions";
import { acknowledgeInternalFullCapabilities, resetHermesToolPolicy, saveHermesToolPolicy, type HermesBlockableToolset, type HermesPolicyCapability } from "@/server/workforce/tool-policies";

async function requireFreshSuperAdmin() {
  const user = await requireFreshUserOrThrow();
  if (user.platformRole !== "agency_super_admin") throw new AppError("forbidden", "Super Admin access is required.");
  return user;
}

async function agentOrg(agentId: string) {
  const { rows } = await withSystem((db) => db.query<{ org_id: string }>("select org_id from agent_instances where id = $1", [agentId]));
  if (!rows[0]) throw new AppError("not_found", "AI partner profile not found.");
  return rows[0].org_id;
}

async function agentKind(agentId: string) {
  const { rows } = await withSystem((db) => db.query<{ kind: string }>(
    "select o.kind from agent_instances a join organizations o on o.id=a.org_id where a.id=$1",
    [agentId],
  ));
  if (!rows[0]) throw new AppError("not_found", "AI partner profile not found.");
  return rows[0].kind;
}

export async function createClientAction(input: z.input<typeof createTenantSchema>) {
  try {
    const admin = await requireAgencyPermissionOrThrow("agency.clients.create");
    const res = await createClientTenant(admin, input);
    revalidatePath("/admin/clients");
    // A starter chosen here is added to the library, and the application shows in its history.
    if (res.blueprint) revalidatePath("/admin/crm-blueprints");
    return { ok: true as const, data: res };
  } catch (err) {
    if (err instanceof z.ZodError) return { ok: false as const, error: err.issues[0]?.message ?? "Check the form.", code: "invalid_input" as const };
    return actionError(err);
  }
}

export async function inviteClientUserAction(orgId: string, email: string, role: "owner" | "admin" | "member") {
  try {
    const admin = await requireAgencyPermissionOrThrow("agency.clients.invite_users");
    await requireAgencyOrgAccessOrThrow(orgId);
    if (!z.string().email().safeParse(email).success) throw new AppError("invalid_input", "Enter a valid email.");
    const res = await inviteOrgUser(admin, orgId, email, role);
    await recordAudit({ orgId, actorUserId: admin.id, actorKind: "agency", action: "team.invited", targetType: "invitation", targetId: res.id, result: "success", metadata: { role } });
    revalidatePath(`/admin/clients/${orgId}`);
    return { ok: true as const, data: { link: res.link, delivery: publicDelivery(res.delivery) } };
  } catch (err) {
    return actionError(err);
  }
}

/** Sends a pending client invitation again with a fresh link; reports whether the email was really delivered. */
export async function resendInvitationAction(orgId: string, inviteId: string) {
  try {
    const admin = await requireFreshSuperAdmin();
    const res = await resendOrgInvitation(admin, orgId, inviteId);
    revalidatePath(`/admin/clients/${orgId}`);
    revalidatePath("/admin/clients");
    return { ok: true as const, data: { email: res.email, link: res.link, delivery: publicDelivery(res.delivery) } };
  } catch (err) {
    return actionError(err);
  }
}

function publicDelivery(delivery: { status: string; error?: string | null } | null) {
  return { status: delivery?.status ?? "queued", error: delivery?.error ?? null };
}

export async function setTenantStatusAction(orgId: string, status: "active" | "suspended", reason?: string) {
  try {
    const admin = await requireFreshSuperAdmin();
    await setTenantStatus(admin, orgId, status, reason);
    revalidatePath(`/admin/clients/${orgId}`);
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

/** `data` says what the change did for a client workspace (configured, provisioning requested, synchronization queued, requests cancelled); it is null for the internal workspace and demos, which only switch. */
export async function setAgentEnabledAction(orgId: string, agentId: string, enabled: boolean, reason: string) {
  try {
    const admin = await requireFreshSuperAdmin();
    const data = await setAgentEnabled(admin, orgId, agentId, enabled, reason);
    revalidatePath(`/admin/clients/${orgId}`);
    return { ok: true as const, data };
  } catch (err) {
    return actionError(err);
  }
}

export async function connectHermesAction(agentId: string, input: { baseUrl?: string; gatewayId?: string; profile: string; apiKey: string }) {
  try {
    const admin = await requireFreshSuperAdmin();
    if (await agentKind(agentId) === "agency") throw new AppError("forbidden", "Map iAcquire employees from the Internal Workforce page so their existing profile identity is confirmed.");
    const orgId = await agentOrg(agentId);
    await connectHermesProfile({ agentId, ...input, agencyUserId: admin.id });
    const health = await runHealthCheck(agentId, { userId: admin.id, kind: "agency" });
    revalidatePath(`/admin/clients/${orgId}`);
    revalidatePath("/admin/employees");
    revalidatePath("/admin/integrations");
    return { ok: true as const, data: health };
  } catch (err) {
    return actionError(err);
  }
}

export async function connectAgencyHermesProfileAction(agentId: string, input: { gatewayId: string; profile: string; apiKey: string; confirmedExistingProfile: boolean }) {
  try {
    const admin = await requireFreshSuperAdmin();
    const health = await connectAgencyHermesProfile(admin, { agentId, ...input });
    revalidatePath("/admin/employees");
    revalidatePath("/admin/integrations");
    return { ok: true as const, data: health };
  } catch (err) {
    return actionError(err);
  }
}

export async function testAgencyHermesProfileAction(agentId: string) {
  try {
    const admin = await requireFreshSuperAdmin();
    const health = await testAgencyHermesProfile(admin, agentId);
    revalidatePath("/admin/employees");
    revalidatePath("/admin/integrations");
    return { ok: true as const, data: health };
  } catch (err) {
    return actionError(err);
  }
}

export async function getAgencyProfileHistoryAction(agentId: string) {
  try {
    const admin = await requireFreshSuperAdmin();
    return { ok: true as const, data: await getAgencyProfileHistory(admin, agentId) };
  } catch (err) {
    return actionError(err);
  }
}

export async function reviewAgencyHermesToolsAction(agentId: string) {
  try {
    const admin = await requireFreshSuperAdmin();
    return { ok: true as const, data: await reviewAgencyHermesToolPermissions(admin, agentId) };
  } catch (err) {
    return actionError(err);
  }
}

export async function testAllAgencyProfilesAction() {
  try {
    const admin = await requireFreshSuperAdmin();
    const result = await testAllAgencyHermesProfiles(admin);
    revalidatePath("/admin/employees");
    revalidatePath("/admin/integrations");
    return { ok: true as const, data: result };
  } catch (err) {
    return actionError(err);
  }
}

export async function healthCheckAction(agentId: string) {
  try {
    const orgId = await agentOrg(agentId);
    // A health check writes status, inventory attestation and integration state, so it requires the
    // management permission (and the same assigned-client scope) rather than read-only view access.
    const user = await requireAgencyOrgPermissionOrThrow(orgId, "agency.workforce.manage");
    const health = await runHealthCheck(agentId, { userId: user.id, kind: "agency" });
    revalidatePath(`/admin/clients/${orgId}`);
    revalidatePath("/admin/employees");
    return { ok: true as const, data: health };
  } catch (err) {
    return actionError(err);
  }
}

export async function provisioningBundleAction(agentId: string) {
  try {
    const orgId = await agentOrg(agentId);
    await requireAgencyOrgPermissionOrThrow(orgId, "agency.workforce.view");
    return { ok: true as const, data: await getProvisioningBundle(agentId) };
  } catch (err) {
    return actionError(err);
  }
}

export async function updateProvisioningJobAction(orgId: string, jobId: string, status: "in_progress" | "failed" | "cancelled", detail?: string) {
  try {
    const user = await requireAgencyOrgPermissionOrThrow(orgId, "agency.workforce.manage");
    await updateProvisioningJob(user.id, orgId, jobId, status, detail);
    revalidatePath(`/admin/clients/${orgId}`);
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

/** The agency's way out of a provisioning request that ended in failure or was cancelled: one new request for the same employee, with a recorded reason. */
export async function requeueProvisioningAction(orgId: string, agentId: string, reason: string) {
  try {
    const user = await requireAgencyOrgPermissionOrThrow(orgId, "agency.workforce.manage");
    await requeueProvisioningJob(user.id, orgId, agentId, reason);
    revalidatePath(`/admin/clients/${orgId}`);
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function decideHeldVersionAction(orgId: string, versionId: string, approve: boolean, note = "") {
  try {
    const user = await requireAgencyOrgPermissionOrThrow(orgId, "agency.workforce.manage");
    const parsedNote = z.string().trim().min(5, "Add a short reason for this decision.").max(300, "Keep the decision note under 300 characters.").safeParse(note ?? "");
    if (!parsedNote.success) throw new AppError("invalid_input", parsedNote.error.issues[0]?.message ?? "Add a short reason for this decision.");
    await withSystem((db) => decideHeldVersion(db, { orgId, versionId, approve, agencyUserId: user.id, decisionNote: parsedNote.data }));
    revalidatePath(`/admin/clients/${orgId}`);
    revalidatePath("/admin/employees/reviews");
    revalidatePath("/admin/employees");
    revalidatePath("/employees");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

// The three held-content decisions share one shape: the agency permission for THIS client is checked first, then the decision, its audit row and the client's
// notification run in one transaction (see decideHeldKnowledge, decideHeldEmployeeNote and decideHeldDocument).
export async function decideHeldKnowledgeAction(orgId: string, section: string, approve: boolean, expectedReview: string) {
  try {
    const user = await requireAgencyOrgPermissionOrThrow(orgId, "agency.workforce.manage");
    if (typeof approve !== "boolean") throw new AppError("invalid_input", "Choose Approve or Reject.");
    await withSystem(async (db) => {
      // A previously visible proposal can outlive the reviewer's access to the client content.
      const { rows } = await db.query<{ allowed: boolean }>("select app.user_has_agency_permission($1, 'agency.workforce.view') as allowed", [user.id]);
      if (!rows[0]?.allowed) throw new AppError("forbidden", "You no longer have access to these reviews.");
      if (!(await clientContentAccess(db, user.id, orgId)).permitted) throw new AppError("forbidden", CONTENT_WITHHELD_NOTICE);
      await decideHeldKnowledge(db, { orgId, section, approve, agencyUserId: user.id, expectedReview });
    });
    revalidatePath(`/admin/clients/${orgId}`);
    revalidatePath("/knowledge");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function decideHeldEmployeeNoteAction(orgId: string, entryId: string, approve: boolean) {
  try {
    const user = await requireAgencyOrgPermissionOrThrow(orgId, "agency.workforce.manage");
    await withSystem((db) => decideHeldEmployeeNote(db, { orgId, entryId, approve, agencyUserId: user.id }));
    revalidatePath(`/admin/clients/${orgId}`);
    revalidatePath("/employees");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function decideHeldDocumentAction(orgId: string, documentId: string, approve: boolean) {
  try {
    const user = await requireAgencyOrgPermissionOrThrow(orgId, "agency.workforce.manage");
    await withSystem((db) => decideHeldDocument(db, { orgId, documentId, approve, agencyUserId: user.id }));
    revalidatePath(`/admin/clients/${orgId}`);
    revalidatePath("/knowledge");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function setGhlMappingAction(orgId: string, input: z.input<typeof ghlMappingSchema>) {
  try {
    const admin = await requireFreshSuperAdmin();
    const parsed = ghlMappingSchema.safeParse(input);
    if (!parsed.success) throw new AppError("invalid_input", parsed.error.issues[0]?.message ?? "Check the form.");
    await setGhlMapping(admin, orgId, parsed.data);
    revalidatePath(`/admin/clients/${orgId}`);
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function verifyGhlAction(orgId: string) {
  try {
    const user = await requireAgencyOrgPermissionOrThrow(orgId, "agency.integrations.health");
    const res = await verifyGhlConnection(orgId, user.id);
    revalidatePath(`/admin/clients/${orgId}`);
    return { ok: true as const, data: res };
  } catch (err) {
    return actionError(err);
  }
}

export async function syncGhlAction(orgId: string) {
  try {
    const user = await requireAgencyOrgPermissionOrThrow(orgId, "agency.integrations.health");
    const res = await syncGhl(orgId, user.id);
    revalidatePath(`/admin/clients/${orgId}`);
    return { ok: true as const, data: res };
  } catch (err) {
    return actionError(err);
  }
}

export async function updateUsageLimitsAction(orgId: string, input: z.input<typeof usageLimitsSchema>) {
  try {
    const admin = await requireFreshSuperAdmin();
    await updateUsageLimits(admin, orgId, input);
    revalidatePath(`/admin/clients/${orgId}`);
    return { ok: true as const };
  } catch (err) {
    if (err instanceof z.ZodError) return { ok: false as const, error: err.issues[0]?.message ?? "Check the values.", code: "invalid_input" as const };
    return actionError(err);
  }
}

export async function updateBillingAction(orgId: string, input: z.input<typeof billingSchema>) {
  try {
    const admin = await requireFreshSuperAdmin();
    await updateBilling(admin, orgId, input);
    revalidatePath(`/admin/clients/${orgId}`);
    return { ok: true as const };
  } catch (err) {
    if (err instanceof z.ZodError) return { ok: false as const, error: err.issues[0]?.message ?? "Check the values.", code: "invalid_input" as const };
    return actionError(err);
  }
}

export async function assignStaffAction(orgId: string, staffUserId: string, assign: boolean, expectedRevision?: string) {
  try {
    const admin = await requireFreshSuperAdmin();
    await assignStaff(admin, orgId, staffUserId, assign, expectedRevision);
    revalidatePath(`/admin/clients/${orgId}`);
    revalidatePath(`/admin/team/${staffUserId}`);
    revalidatePath("/admin/team");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function agencyReplyAction(ticketId: string, body: string, internal: boolean, status?: string) {
  try {
    const user = await requireAgencyOrThrow();
    const s = status && TICKET_STATUSES.includes(status as TicketStatus) ? (status as TicketStatus) : undefined;
    await agencyReply(user, ticketId, body, { internal, status: s });
    revalidatePath(`/admin/support/${ticketId}`);
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function updateTicketAction(ticketId: string, changes: { status?: string; assignToMe?: boolean; priority?: string }) {
  try {
    const user = await requireAgencyOrThrow();
    await updateTicket(user, ticketId, { ...changes, status: changes.status as TicketStatus | undefined });
    revalidatePath(`/admin/support/${ticketId}`);
    revalidatePath("/admin/support");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function inviteStaffAction(
  email: string,
  platformRole: "agency_staff" | "agency_manager",
  scopeMode: "all_clients" | "assigned_clients",
  initialClientIds: string[],
  permissionOverrides: AgencyPermissionOverrides = {},
) {
  try {
    const admin = await requireFreshSuperAdmin();
    if (!z.string().email().safeParse(email).success) throw new AppError("invalid_input", "Enter a valid email.");
    if (scopeMode === "all_clients" && platformRole !== "agency_manager") throw new AppError("invalid_input", "Only an Agency Manager can have all-client scope.");
    if (initialClientIds.length > 100 || initialClientIds.some((id) => !z.string().uuid().safeParse(id).success)) throw new AppError("invalid_input", "The selected client list is invalid.");
    const permissionEntries = Object.entries(permissionOverrides);
    if (permissionEntries.length > AGENCY_TEAM_MANAGED_PERMISSIONS.length || permissionEntries.some(([permission, effect]) => !isAgencyTeamPermission(permission) || !["allow", "deny"].includes(effect))) {
      throw new AppError("invalid_input", "One or more customized permissions are not supported.");
    }
    const res = await createInvitation({ orgId: null, email, platformRole, agencyScopeMode: scopeMode, initialClientIds, agencyPermissionOverrides: permissionOverrides, invitedBy: admin.id });
    await recordAudit({ actorUserId: admin.id, actorKind: "agency", action: "team.invited", targetType: "invitation", targetId: res.id, result: "success", metadata: { platformRole, scopeMode, initialAssignmentCount: initialClientIds.length, emailDelivery: res.delivery?.status ?? "unknown" } });
    revalidatePath("/admin/team");
    return { ok: true as const, data: { link: res.link, delivery: publicDelivery(res.delivery) } };
  } catch (err) {
    return actionError(err);
  }
}

export async function updateAgencyTeamMemberAction(input: {
  userId: string;
  platformRole: "agency_manager" | "agency_staff";
  status: "active" | "disabled";
  scopeMode: "all_clients" | "assigned_clients";
  expectedRevision: string;
  permissionOverrides?: AgencyPermissionOverrides;
}) {
  try {
    const admin = await requireFreshSuperAdmin();
    const parsed = z.object({
      userId: z.string().uuid(),
      platformRole: z.enum(["agency_manager", "agency_staff"]),
      status: z.enum(["active", "disabled"]),
      scopeMode: z.enum(["all_clients", "assigned_clients"]),
      expectedRevision: z.string().regex(/^\d{1,20}$/),
      permissionOverrides: z.record(z.string(), z.enum(["allow", "deny"])).optional(),
    }).parse(input);
    if (parsed.permissionOverrides && Object.keys(parsed.permissionOverrides).some((permission) => !isAgencyTeamPermission(permission))) throw new AppError("invalid_input", "One or more permissions are protected or unsupported.");
    await updateAgencyTeamMember(admin, parsed);
    revalidatePath("/admin/team");
    revalidatePath(`/admin/team/${parsed.userId}`);
    revalidatePath("/admin");
    return { ok: true as const };
  } catch (err) {
    if (err instanceof z.ZodError) return { ok: false as const, error: "Check the role, scope and account status." };
    return actionError(err);
  }
}

export async function setAgencyUserPermissionAction(input: {
  userId: string;
  permission: string;
  effect: "allow" | "deny" | null;
  reason?: string;
  expectedRevision?: string;
}) {
  try {
    const admin = await requireFreshSuperAdmin();
    const parsed = z.object({ userId: z.string().uuid(), permission: z.string().refine(isAgencyTeamPermission), effect: z.enum(["allow", "deny"]).nullable(), reason: z.string().trim().max(300).optional(), expectedRevision: z.string().regex(/^\d{1,20}$/).optional() }).parse(input);
    await updateAgencyUserPermission(admin, parsed);
    revalidatePath("/admin/team");
    revalidatePath(`/admin/team/${parsed.userId}`);
    return { ok: true as const };
  } catch (err) {
    if (err instanceof z.ZodError) return { ok: false as const, error: "This permission is protected or the change is invalid." };
    return actionError(err);
  }
}

export async function updateAgencyUserPermissionsAction(input: {
  userId: string;
  permissions: Partial<Record<AgencyTeamPermission, "allow" | "deny" | null>>;
  expectedRevision: string;
  reason?: string;
}) {
  try {
    const admin = await requireFreshSuperAdmin();
    const parsed = z.object({
      userId: z.string().uuid(),
      permissions: z.record(z.string(), z.enum(["allow", "deny"]).nullable()),
      expectedRevision: z.string().regex(/^\d{1,20}$/),
      reason: z.string().trim().max(300).optional(),
    }).parse(input);
    if (Object.keys(parsed.permissions).some((permission) => !isAgencyTeamPermission(permission))) throw new AppError("invalid_input", "One or more permissions are protected or unsupported.");
    await updateAgencyUserPermissions(admin, parsed as typeof input);
    revalidatePath("/admin/team");
    revalidatePath(`/admin/team/${parsed.userId}`);
    return { ok: true as const };
  } catch (err) {
    if (err instanceof z.ZodError) return { ok: false as const, error: "Check the selected permissions and access states." };
    return actionError(err);
  }
}

export async function copyAgencyUserPermissionsAction(input: {
  sourceUserId: string;
  targetUserId: string;
  permissions: AgencyTeamPermission[];
  expectedRevision: string;
}) {
  try {
    const admin = await requireFreshSuperAdmin();
    const parsed = z.object({
      sourceUserId: z.string().uuid(),
      targetUserId: z.string().uuid(),
      permissions: z.array(z.string().refine(isAgencyTeamPermission)).max(AGENCY_TEAM_MANAGED_PERMISSIONS.length),
      expectedRevision: z.string().regex(/^\d{1,20}$/),
    }).parse(input);
    await copyAgencyUserPermissions(admin, { ...parsed, permissions: parsed.permissions as AgencyTeamPermission[] });
    revalidatePath("/admin/team");
    revalidatePath(`/admin/team/${parsed.targetUserId}`);
    return { ok: true as const };
  } catch (err) {
    if (err instanceof z.ZodError) return { ok: false as const, error: "Choose a teammate and supported permissions to copy." };
    return actionError(err);
  }
}

export async function saveHermesToolPolicyAction(input: {
  scopeKind: "client_default" | "client" | "agent";
  orgId?: string;
  agentId?: string;
  name: string;
  allowedCapabilities: string[];
  blockedToolsets: string[];
  approvalMode: "client_rules" | "approval_required" | "read_only";
}) {
  try {
    const admin = await requireAgencyPermissionOrThrow("agency.tool_policies.manage");
    const parsed = z.object({
      scopeKind: z.enum(["client_default", "client", "agent"]),
      orgId: z.string().uuid().optional(),
      agentId: z.string().uuid().optional(),
      name: z.string().trim().min(1).max(80),
      allowedCapabilities: z.array(z.string()).max(40),
      blockedToolsets: z.array(z.string()).max(24),
      approvalMode: z.enum(["client_rules", "approval_required", "read_only"]),
    }).parse(input);
    await saveHermesToolPolicy(admin, {
      ...parsed,
      allowedCapabilities: parsed.allowedCapabilities as HermesPolicyCapability[],
      blockedToolsets: parsed.blockedToolsets as HermesBlockableToolset[],
    });
    revalidatePath("/admin/employees/policies");
    revalidatePath("/admin/employees");
    return { ok: true as const };
  } catch (err) {
    if (err instanceof z.ZodError) return { ok: false as const, error: "Check the policy scope, capabilities and approval mode." };
    return actionError(err);
  }
}

export async function resetHermesToolPolicyAction(input: { scopeKind: "client" | "agent"; orgId?: string; agentId?: string }) {
  try {
    const admin = await requireAgencyPermissionOrThrow("agency.tool_policies.manage");
    const parsed = z.object({ scopeKind: z.enum(["client", "agent"]), orgId: z.string().uuid().optional(), agentId: z.string().uuid().optional() }).parse(input);
    await resetHermesToolPolicy(admin, parsed);
    revalidatePath("/admin/employees/policies");
    return { ok: true as const };
  } catch (err) {
    if (err instanceof z.ZodError) return { ok: false as const, error: "Choose a valid client or employee." };
    return actionError(err);
  }
}

export async function acknowledgeInternalHermesCapabilitiesAction(targets: Array<{ agentId: string; expectedActiveConfigVersionId: string }>) {
  try {
    const admin = await requireAgencyPermissionOrThrow("agency.workforce.full_capabilities.acknowledge");
    const parsed = z.array(z.object({ agentId: z.string().uuid(), expectedActiveConfigVersionId: z.string().uuid() }).strict()).min(1).max(6).parse(targets);
    if (new Set(parsed.map((target) => target.agentId)).size !== parsed.length) throw new AppError("invalid_input", "Select each internal employee only once.");
    await acknowledgeInternalFullCapabilities(admin, parsed);
    revalidatePath("/admin/employees/policies");
    revalidatePath("/admin/employees");
    return { ok: true as const };
  } catch (err) {
    if (err instanceof z.ZodError) return { ok: false as const, error: "Select one or more internal profiles with an applied configuration." };
    return actionError(err);
  }
}

export async function updateAccessRequestAction(id: string, status: "contacted" | "approved" | "declined") {
  try {
    const admin = await requireFreshSuperAdmin();
    await withSystem((db) => db.query("update access_requests set status = $2, reviewed_by = $3 where id = $1", [id, status, admin.id]));
    revalidatePath("/admin/requests");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function revokeInvitationAction(inviteId: string, orgId?: string) {
  try {
    const admin = await requireFreshSuperAdmin();
    await withSystem(async (db) => {
      await db.query("update invitations set revoked_at = now() where id = $1 and accepted_at is null", [inviteId]);
      await recordAudit({ orgId: orgId ?? null, actorUserId: admin.id, actorKind: "agency", action: "team.invitation_revoked", targetType: "invitation", targetId: inviteId, result: "success" }, db);
    });
    if (orgId) revalidatePath(`/admin/clients/${orgId}`);
    revalidatePath("/admin/team");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}
