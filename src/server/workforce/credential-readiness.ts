import "server-only";
import { cache } from "react";
import { withServiceRole } from "@/server/db";

/** Only pass agents already visible to the caller. No credential contents leave the database. */
export async function attachCredentialReadiness<T extends { id: string }>(agents: T[]): Promise<Array<T & { credential_ready: boolean }>> {
  if (!agents.length) return [];
  const { rows } = await withServiceRole((db) => db.query<{ agent_id: string; credential_ready: boolean }>(
    `select a.id as agent_id,
            (cred.id is not null and cred.revoked_at is null and
             (cred.credential_reference_id is null or (cred_ref.id is not null and cred_ref.revoked_at is null))) as credential_ready
       from agent_instances a
       left join integration_credentials cred on cred.id=a.credential_id and cred.org_id=a.org_id and cred.provider='hermes'
       left join credential_references cred_ref on cred_ref.id=cred.credential_reference_id and cred_ref.org_id=a.org_id and cred_ref.provider='hermes'
       where a.id=any($1::uuid[])`,
    [agents.map((agent) => agent.id)],
  ));
  const stateById = new Map(rows.map((row) => [row.agent_id, row.credential_ready]));
  return agents.map((agent) => ({ ...agent, credential_ready: stateById.get(agent.id) === true }));
}

// The overview checklist and Partner card may ask about the same visible runtime.
// Reuse one boolean for this render only. Dispatch never uses this presentation hint.
export const recordedCredentialReady = cache(async (id: string) => {
  const rows = await attachCredentialReadiness([{ id }]).catch(() => []);
  return rows[0]?.credential_ready === true;
});
