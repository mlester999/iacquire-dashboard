import "server-only";
import { withUser } from "@/server/db";
import type { OrgContext } from "@/server/tenancy/context";
import { CAPABILITY_KEYS, type CapabilityKey } from "@/lib/workforce-capabilities";
import { isWorkforceRoleKey, type WorkforceRoleKey } from "@/lib/agents";
import { capabilityNeed, enabledAbilities, missingAbilities } from "./abilities";

/** One read for the whole board. Dispatch still authorizes the current configuration. */
export async function boardAbilities(ctx: OrgContext) {
  const allowed = new Map<WorkforceRoleKey, Set<CapabilityKey>>();
  if (!ctx.can("agents.use")) return allowed;
  const { rows } = await withUser(ctx.user.id, (db) => db.query<{
    role_key: string; default_tools: unknown; disabled: unknown;
  }>(
    `select a.role_key, r.default_tools, v.settings -> 'disabledTools' as disabled
       from agent_instances a
       join agent_roles r on r.key = a.role_key
       join agent_config_versions v on v.id = a.active_config_version_id and v.org_id = a.org_id and v.agent_instance_id = a.id
      where a.org_id = $1 and a.enabled`,
    [ctx.org.orgId],
  ));
  for (const row of rows) {
    if (!isWorkforceRoleKey(row.role_key)) continue;
    const active = enabledAbilities(row);
    allowed.set(row.role_key, new Set(CAPABILITY_KEYS.filter((key) => !missingAbilities(active, capabilityNeed(key)))));
  }
  return allowed;
}
