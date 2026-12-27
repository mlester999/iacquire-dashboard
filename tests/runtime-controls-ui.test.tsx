// @vitest-environment jsdom
// The agency's runtime controls for a client workspace. The component decides nothing: every press asks the server and shows what the SERVER said. Here the server actions are stand-ins, so
// the test proves what the page itself is responsible for: it renders for nobody but a Super Admin looking at a real client (the page passes it null otherwise), a control whose deployment
// switch is off is disabled with the reason and cannot be pressed, a confirmation says what will happen (containment, not deletion), the confirmation will not go ahead without a reason of
// five characters, and the result shown is the server's own, success or refusal.
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { RuntimeControls, SWITCHED_OFF_REASON, type RuntimeControlsData } from "@/components/admin/runtime-controls";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  requeue: vi.fn(),
  deprovision: vi.fn(),
  fleet: vi.fn(),
  revoke: vi.fn(),
  tiers: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock("@/app/(admin)/admin/actions", () => ({ requeueProvisioningAction: mocks.requeue }));
vi.mock("@/app/(admin)/admin/provisioning-actions", () => ({ requestDeprovisionAction: mocks.deprovision, requestFleetSyncAction: mocks.fleet }));
vi.mock("@/app/actions/client-business-access", () => ({ revokeClientBusinessAccess: mocks.revoke, setClientBusinessToolsAction: mocks.tiers }));

vi.mock("@/components/ui/button", async () => {
  const React = await import("react");
  type Props = React.ButtonHTMLAttributes<HTMLButtonElement> & { loading?: boolean; variant?: string; size?: string };
  const Button = React.forwardRef<HTMLButtonElement, Props>(function Button({ loading: _loading, variant: _variant, size: _size, ...props }, ref) {
    return <button {...props} ref={ref} />;
  });
  return { Button };
});
vi.mock("@/components/ui/overlays", async () => {
  const React = await import("react");
  type DialogProps = { open: boolean; title: React.ReactNode; description?: React.ReactNode; children?: React.ReactNode; footer?: React.ReactNode };
  function Dialog({ open, title, description, children, footer }: DialogProps) {
    if (!open) return null;
    return <section role="dialog" aria-label={typeof title === "string" ? title : undefined}><h2>{title}</h2>{description && <p>{description}</p>}{children}<footer>{footer}</footer></section>;
  }
  return { Dialog };
});
vi.mock("@/components/ui/primitives", async () => {
  const React = await import("react");
  type DivProps = React.HTMLAttributes<HTMLDivElement>;
  const Card = ({ children }: DivProps) => <div>{children}</div>;
  const CardHeader = ({ children }: DivProps) => <header>{children}</header>;
  const CardContent = ({ children }: DivProps) => <div>{children}</div>;
  const CardTitle = ({ children }: DivProps) => <h2>{children}</h2>;
  const CardDescription = ({ children }: DivProps) => <p>{children}</p>;
  const Badge = ({ children }: React.HTMLAttributes<HTMLSpanElement>) => <span>{children}</span>;
  const Field = ({ label, htmlFor, children }: { label: string; htmlFor?: string; children: React.ReactNode }) => <label htmlFor={htmlFor}><span>{label}</span>{children}</label>;
  const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(props, ref) { return <textarea {...props} ref={ref} />; });
  return { Card, CardHeader, CardContent, CardTitle, CardDescription, Badge, Field, Textarea };
});

const ORG = "11111111-1111-4111-8111-111111111111";
const data = (over: Partial<RuntimeControlsData> = {}): RuntimeControlsData => ({
  orgId: ORG,
  flags: { provisioner: true, workerConfigured: true, deprovision: true, clientTools: true, clientProposals: true },
  tiers: { tools: false, proposals: false },
  profiles: [
    { id: "a1", name: "AI Growth Partner", enabled: true, hasProfile: true },
    { id: "a2", name: "Previous profile · Lead Hunter", enabled: true, hasProfile: true },
    { id: "a3", name: "Previous profile · Sales Assistant", enabled: true, hasProfile: false },
    { id: "a4", name: "Previous profile · CRM Manager", enabled: false, hasProfile: false },
  ],
  ...over,
});

async function press(buttonName: string, reason: string, confirmName: string) {
  fireEvent.click(screen.getByRole("button", { name: buttonName }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: reason } });
  fireEvent.click(within(dialog).getByRole("button", { name: confirmName }));
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});
afterEach(() => cleanup());

describe("who sees the controls", () => {
  it("renders nothing at all when the page gives it nothing (not a Super Admin, an agency workspace, a demo)", () => {
    const { container } = render(<RuntimeControls data={null} />);
    expect(container.innerHTML).toBe("");
  });

  it("lists a retry for every runtime profile in the plan, and containment only for a profile that has a runtime connection", () => {
    render(<RuntimeControls data={data()} />);
    expect(screen.getAllByRole("button", { name: /^Retry setup:/ }).map((b) => b.getAttribute("aria-label"))).toEqual(["Retry setup: AI Growth Partner", "Retry setup: Previous profile · Lead Hunter", "Retry setup: Previous profile · Sales Assistant"]);
    expect(screen.getAllByRole("button", { name: /^Contain:/ }).map((b) => b.getAttribute("aria-label"))).toEqual(["Contain: AI Growth Partner", "Contain: Previous profile · Lead Hunter"]);
    expect(screen.getByRole("button", { name: "Synchronize: The whole client runtime" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "End access: All business-tool access" })).toBeTruthy();
  });
});

describe("a control behind a switch that is off", () => {
  it("distinguishes workspace access from deployment configuration without promising a connected worker", () => {
    const fixture = data({ tiers: { tools: true, proposals: true } });
    const view = render(<RuntimeControls data={{ ...fixture, flags: { ...fixture.flags, workerConfigured: false } }} />);
    const section = screen.getByRole("region", { name: "Runtime configuration" });
    expect(within(section).getByText("Worker setup incomplete")).toBeTruthy();
    expect(within(section).getAllByText("Configured")).toHaveLength(2);
    expect(within(section).queryByText(/Signing setup/)).toBeNull();
    expect(screen.getByRole("button", { name: "Synchronize: The whole client runtime" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Retry setup: AI Growth Partner" }));
    expect(screen.getByRole("dialog").textContent).toContain("cannot process the new request");
    view.rerender(<RuntimeControls data={{ ...fixture, orgId: "other-tenant" }} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getAllByText("Configured")).toHaveLength(3);
    expect(mocks.requeue).not.toHaveBeenCalled();
  });

  it("blocks new proposals when only reads are deployed, leaving turn-off and emergency controls available", () => {
    const fixture = data({ tiers: { tools: true, proposals: false } });
    const view = render(<RuntimeControls data={{ ...fixture, flags: { ...fixture.flags, clientProposals: false } }} />);
    const proposals = screen.getByRole("button", { name: "Turn on: Change proposals" });
    expect(proposals).toHaveProperty("disabled", true);
    expect(within(screen.getByRole("region", { name: "Business tools" })).getByText(SWITCHED_OFF_REASON)).toBeTruthy();
    fireEvent.click(proposals);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.tiers).not.toHaveBeenCalled();
    view.rerender(<RuntimeControls data={{ ...fixture, flags: { ...fixture.flags, clientTools: false, clientProposals: false }, tiers: { tools: true, proposals: true } }} />);
    for (const name of ["Turn off: Business tools (reads)", "Turn off: Change proposals", "End access: All business-tool access"]) {
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", false);
    }
  });

  it("distinguishes saving proposal permission for later from taking a profile offline", () => {
    render(<RuntimeControls data={data()} />);
    expect(within(screen.getByRole("region", { name: "Runtime configuration" })).getByText("Requires business tools")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn on: Change proposals" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("profiles stay unchanged");
    expect(dialog.textContent).not.toMatch(/restarted in an approved window/);
  });

  it("warns when turning on reads also activates saved proposal permission, only if proposals are deployed", () => {
    const fixture = data({ tiers: { tools: false, proposals: true } });
    const view = render(<RuntimeControls data={fixture} />);
    const openReads = () => fireEvent.click(screen.getByRole("button", { name: "Turn on: Business tools (reads)" }));
    openReads();
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("also activates the saved permission to propose changes");
    expect(dialog.textContent).toContain("A person must approve each proposal");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    view.rerender(<RuntimeControls data={{ ...fixture, flags: { ...fixture.flags, clientProposals: false } }} />);
    openReads();
    expect(screen.getByRole("dialog").textContent).not.toContain("also activates");
  });

  it("does not confirm a stale change after the tier has already switched", () => {
    const view = render(<RuntimeControls data={data()} />);
    fireEvent.click(screen.getByRole("button", { name: "Turn on: Business tools (reads)" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: "A reviewed change" } });
    view.rerender(<RuntimeControls data={data({ tiers: { tools: true, proposals: false } })} />);
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn on" }));
    expect(mocks.tiers).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("workspace settings changed");
  });

  it("is disabled with the reason beside it and cannot be pressed", () => {
    render(<RuntimeControls data={data({ flags: { provisioner: false, workerConfigured: false, deprovision: false, clientTools: false, clientProposals: false } })} />);
    for (const name of ["Contain: AI Growth Partner", "Contain: Previous profile · Lead Hunter", "Synchronize: The whole client runtime", "Turn on: Business tools (reads)", "Turn on: Change proposals"]) {
      const button = screen.getByRole("button", { name }) as HTMLButtonElement;
      expect(button.disabled, name).toBe(true);
      fireEvent.click(button);
    }
    expect(screen.getAllByText(SWITCHED_OFF_REASON).length).toBeGreaterThanOrEqual(5);
    expect(screen.queryByRole("dialog")).toBeNull();
    for (const mock of [mocks.deprovision, mocks.fleet, mocks.tiers]) expect(mock).not.toHaveBeenCalled();
  });

  it("leaves the controls that do not depend on a switch usable", () => {
    render(<RuntimeControls data={data({ flags: { provisioner: false, workerConfigured: false, deprovision: false, clientTools: false, clientProposals: false } })} />);
    expect((screen.getByRole("button", { name: "End access: All business-tool access" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Retry setup: AI Growth Partner" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("pressing a control", () => {
  it("shows a confirmation that says containment is not deletion, and will not go ahead without a reason of five characters", async () => {
    render(<RuntimeControls data={data()} />);
    fireEvent.click(screen.getByRole("button", { name: "Contain: AI Growth Partner" }));
    const dialog = await screen.findByRole("dialog", { name: "Contain AI Growth Partner's runtime profile?" });
    expect(dialog.textContent).toMatch(/containment, not deletion/i);
    expect(dialog.textContent).toMatch(/key is replaced/i);
    expect(dialog.textContent).toMatch(/profile, its history and its settings stay/i);
    const confirm = within(dialog).getByRole("button", { name: "Contain" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: "four" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: "fives" } });
    expect(confirm.disabled).toBe(false);
    expect(mocks.deprovision).not.toHaveBeenCalled();
  });

  it("calls the server action once with the workspace, runtime profile and reason, and shows the server's own success", async () => {
    mocks.deprovision.mockResolvedValue({ ok: true, data: { jobId: "j1", alreadyOpen: false, replaced: 0 } });
    render(<RuntimeControls data={data()} />);
    await press("Contain: AI Growth Partner", "  The client left the programme.  ", "Contain");
    await waitFor(() => expect(mocks.deprovision).toHaveBeenCalledTimes(1));
    expect(mocks.deprovision).toHaveBeenCalledWith(ORG, "a1", "The client left the programme.");
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/Containment was requested\. Nothing is changed until the worker proves it/)));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("status").textContent).toMatch(/^Done: Containment was requested/);
  });

  it("says so when the server reports that the request was already open, rather than claiming a new one", async () => {
    mocks.deprovision.mockResolvedValue({ ok: true, data: { jobId: "j1", alreadyOpen: true, replaced: 0 } });
    render(<RuntimeControls data={data()} />);
    await press("Contain: AI Growth Partner", "Pressed twice by mistake.", "Contain");
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/already open.*nothing new was requested/)));
  });

  it("shows the server's refusal in its own words, changes nothing on the page, and does not refresh", async () => {
    mocks.deprovision.mockResolvedValue({ ok: false, error: "Containment is turned off in this deployment." });
    render(<RuntimeControls data={data()} />);
    await press("Contain: AI Growth Partner", "Trying anyway for the audit.", "Contain");
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Containment is turned off in this deployment."));
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe("Not done: Containment is turned off in this deployment.");
    // The confirmation stays open so the person can read it and cancel.
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("asks the admin to check an unconfirmed response before repeating a request", async () => {
    mocks.fleet.mockRejectedValue(new Error("network"));
    render(<RuntimeControls data={data()} />);
    await press("Synchronize: The whole client runtime", "Runtime updated today.", "Synchronize");
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(expect.stringMatching(/couldn’t confirm the result/)));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("before trying again");
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.fleet).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });
});

describe("the other controls", () => {
  it("retries a setup through the existing action with the reason", async () => {
    mocks.requeue.mockResolvedValue({ ok: true });
    render(<RuntimeControls data={data()} />);
    await press("Retry setup: Previous profile · Sales Assistant", "The first attempt timed out.", "Retry setup");
    await waitFor(() => expect(mocks.requeue).toHaveBeenCalledWith(ORG, "a3", "The first attempt timed out."));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/new setup request was opened/)));
  });

  it("reports a fleet synchronization with the server's real counts and says when there is more to do", async () => {
    mocks.fleet.mockResolvedValue({ ok: true, data: { queued: [{}, {}, {}], alreadyOpen: 2, skipped: 1, truncated: true } });
    render(<RuntimeControls data={data()} />);
    await press("Synchronize: The whole client runtime", "Runtime updated today.", "Synchronize");
    await waitFor(() => expect(mocks.fleet).toHaveBeenCalledWith("Runtime updated today."));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/Asked for 3 synchronizations; 2 profiles were already waiting and 1 had nothing to synchronize\. More profiles qualify.*press it again/)));
  });

  it("ends business-tool access with the reason and reports how many credentials the server ended", async () => {
    mocks.revoke.mockResolvedValue({ ok: true, data: { revoked: 6 } });
    render(<RuntimeControls data={data()} />);
    await press("End access: All business-tool access", "Suspected leak of a profile file.", "End access");
    await waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith({ orgId: ORG, reason: "Suspected leak of a profile file." }));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Ended 6 credentials."));
  });

  it("switches a tier the other way round from where it is, with the reason, and reports what the server did", async () => {
    mocks.tiers.mockResolvedValue({ ok: true, data: { changed: true, queued: 4 } });
    render(<RuntimeControls data={data({ tiers: { tools: true, proposals: false } })} />);
    await press("Turn off: Business tools (reads)", "Pausing tools while we review.", "Turn off");
    await waitFor(() => expect(mocks.tiers).toHaveBeenCalledWith({ orgId: ORG, tools: false, reason: "Pausing tools while we review." }));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Switched off; 4 synchronizations were requested."));
    mocks.tiers.mockClear();
    mocks.tiers.mockResolvedValue({ ok: true, data: { changed: false, queued: 0 } });
    cleanup();
    render(<RuntimeControls data={data({ tiers: { tools: false, proposals: false } })} />);
    await press("Turn on: Change proposals", "Trying the proposals phase.", "Turn on");
    await waitFor(() => expect(mocks.tiers).toHaveBeenCalledWith({ orgId: ORG, proposals: true, reason: "Trying the proposals phase." }));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("It was already that way, so nothing changed."));
  });

  it("says before the person confirms that switching a tier ON needs the client gateway restarted, and that switching it OFF does not", async () => {
    // Observed against Hermes 0.21.5 (tests/hermes-client-business-mcp-pinned-runtime.test.ts): tools are connected when the gateway starts; removed tools leave at its next rescan.
    render(<RuntimeControls data={data({ tiers: { tools: true, proposals: false } })} />);
    fireEvent.click(screen.getByRole("button", { name: "Turn on: Change proposals" }));
    let dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/only when it starts/);
    expect(dialog.textContent).toMatch(/restarted in an approved window/);
    expect(dialog.textContent).toMatch(/profile stays offline/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Turn off: Business tools (reads)" }));
    dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/no restart is needed/);
    expect(dialog.textContent).not.toMatch(/restarted in an approved window/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.tiers).not.toHaveBeenCalled();
  });
});
