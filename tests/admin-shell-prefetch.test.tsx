// @vitest-environment jsdom
import * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const prefetchCalls: string[] = [];
const linkProps: Array<{ href: string; prefetch: unknown }> = [];

vi.mock("next/link", () => ({
  default: ({ href, prefetch, children, ...props }: { href: string; prefetch?: unknown; children?: React.ReactNode } & Record<string, unknown>) => {
    linkProps.push({ href: String(href), prefetch });
    return (
      <a href={String(href)} data-prefetch={String(prefetch)} {...props}>
        {children}
      </a>
    );
  },
  useLinkStatus: () => ({ pending: false }),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin",
  useRouter: () => ({
    prefetch: (href: string) => prefetchCalls.push(href),
    push: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock("@/components/providers", () => ({
  useTheme: () => ({ theme: "light", resolved: "light", setTheme: vi.fn() }),
}));

vi.mock("@/components/notifications/notification-center", () => ({
  NotificationCenter: () => <div data-testid="notifications-stub" />,
}));

vi.mock("@/components/auth/logout-confirmation", () => ({
  LogoutTrigger: ({ children, ...props }: { children: React.ReactNode } & Record<string, unknown>) => <button {...props}>{children}</button>,
}));

vi.mock("@/components/staff-messages/use-messages-badge", () => ({
  useMessagesBadge: () => ({ state: "enabled", unread: 0 }),
}));

describe("AdminShell prefetch discipline", () => {
  it("disables automatic viewport prefetching on all admin shell links and warms once on hover intent", async () => {
    linkProps.length = 0;
    prefetchCalls.length = 0;

    const { AdminShell } = await import("@/components/admin/admin-shell");
    render(
      <AdminShell
        user={{ name: "Super Admin", email: "admin@example.com", platformRole: "agency_super_admin" }}
        hasWorkspace
        notifications={{ unread: 0, timeZone: "UTC" }}
      >
        <div>Admin content</div>
      </AdminShell>,
    );

    expect(linkProps.length).toBeGreaterThan(20);
    const autoPrefetched = linkProps.filter((entry) => entry.prefetch !== false);
    expect(autoPrefetched).toEqual([]);

    const clientsLink = screen.getByRole("link", { name: "Clients" });
    fireEvent.mouseEnter(clientsLink);
    fireEvent.focus(clientsLink);
    fireEvent.pointerDown(clientsLink);
    expect(prefetchCalls).toEqual(["/admin/clients"]);
  });
});
