import { describe, expect, it } from "vitest";
import { withSystem } from "@/server/db";
import { getDashboard } from "@/server/queries/dashboard";
import { addMember, createOrg, createUser, ctxFor } from "./support/fixtures";

describe("Workspace overview", () => {
  it("separates past appointments from upcoming meetings and keeps undated tasks out of the due count", async () => {
    const org = await createOrg();
    const owner = await createUser();
    await addMember(org.id, owner.id, "owner");
    const next = await withSystem(async (db) => {
      await db.query(`insert into tasks (org_id, title, status, due_at, completed_at) values
        ($1, 'No date', 'open', null, null), ($1, 'Late', 'open', now() - interval '1 day', null),
        ($1, 'Soon', 'open', now() + interval '23 hours', null), ($1, 'Later', 'open', now() + interval '25 hours', null),
        ($1, 'Completed', 'done', now() - interval '1 hour', now())`, [org.id]);
      await db.query(`insert into integration_status (org_id, provider, status) values ($1, 'ghl_calendar', 'connected')`, [org.id]);
      const meetings = await db.query<{ start_at: Date; ghl_appointment_id: string }>(
        `insert into appointment_refs (org_id, ghl_appointment_id, ghl_calendar_id, status, start_at, end_at)
         select $1, label, 'fixture', state, now() + offset_hours * interval '1 hour', now() + (offset_hours + 1) * interval '1 hour'
         from (values ('past', 'showed', -12), ('next', 'confirmed', 12), ('later', 'new', 24),
                      ('missed', 'noshow', -36), ('cancelled', 'cancelled', 6), ('old', 'showed', -800)) slots(label, state, offset_hours)
         returning start_at, ghl_appointment_id`, [org.id],
      );
      return meetings.rows.find((row) => row.ghl_appointment_id === "next")!.start_at;
    });
    const ctx = ctxFor(owner, org, "owner");
    const native = await getDashboard(ctx);
    expect(native.sources.native.appointments).toBe(true);
    expect(native.nextMeetingAt).toBeNull();
    expect(native.kpis.upcomingMeetings.value).toBe(0);
    await withSystem((db) => db.query("update crm_workspaces set mode = 'ghl' where org_id = $1", [org.id]));
    const dashboard = await getDashboard(ctx);
    expect(dashboard.kpis).toMatchObject({ followUps: { value: 2 }, appointmentsBooked: { value: 2 }, upcomingMeetings: { value: 2 } });
    expect(dashboard.nextMeetingAt).toBe(new Date(next).toISOString());
    expect(dashboard.tasks.map(({ title }) => title)).toEqual(["Late", "Soon", "Later", "No date"]);
    expect(dashboard.nextActions[0].href).toBe("/overview#tasks");
    const limited = await getDashboard({ ...ctx, can: (permission) => permission !== "appointments.view" && permission !== "sales.view" && ctx.can(permission) });
    expect(limited.nextMeetingAt).toBeNull();
    expect(limited.kpis.appointmentsBooked).toMatchObject({ value: null, available: false });
    expect(limited.kpis.upcomingMeetings).toMatchObject({ value: null, available: false });
    expect(limited.kpis.activeOpportunities).toMatchObject({ value: null, available: false });
    expect(limited.kpis.wonDeals).toMatchObject({ value: null, available: false });
    await withSystem((db) => db.query("update integration_status set status = 'error' where org_id = $1", [org.id]));
    const disconnected = await getDashboard(ctx);
    expect(disconnected.nextMeetingAt).toBeNull();
    expect(disconnected.kpis.upcomingMeetings.available).toBe(false);
  });

  it("never asks a viewer to configure, approve or visit a restricted page", async () => {
    const org = await createOrg();
    const viewer = await createUser();
    const owner = await createUser();
    await addMember(org.id, viewer.id, "viewer");
    await addMember(org.id, owner.id, "owner");
    await withSystem(async (db) => {
      await db.query(`insert into approval_requests (org_id, kind, title, status) values ($1, 'outreach', 'Review draft', 'pending')`, [org.id]);
      await db.query(`update agent_instances set enabled = true, status = 'offline' where org_id = $1 and role_key = 'operations_manager'`, [org.id]);
    });
    const readOnly = await getDashboard(ctxFor(viewer, org, "viewer"));
    expect(readOnly.hasEnabledLegacyProfile).toBe(false);
    expect(readOnly.setup.every((step) => step.href === "/crm")).toBe(true);
    expect(readOnly.nextActions).toEqual([]);
    expect(readOnly.alerts.some((alert) => alert.href.startsWith("/employees"))).toBe(false);
    const manage = await getDashboard(ctxFor(owner, org, "owner"));
    expect(manage.hasEnabledLegacyProfile).toBe(true);
    expect(manage.nextActions[0].href).toBe("/approvals");
    expect(manage.nextActions.some((action) => action.href === "/onboarding")).toBe(true);
  });
});
