// @vitest-environment jsdom
import * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import ErrorPage from "@/app/error";
import AdminError from "@/app/(admin)/admin/error";

afterEach(cleanup);

describe("Next.js 16 error boundaries", () => {
  it("root error boundary invokes retry without leaking server details", () => {
    const retry = vi.fn();
    const err = Object.assign(new Error("secret postgres connection string"), { digest: "4130285340" });
    render(<ErrorPage error={err} retry={retry} />);

    expect(screen.getByRole("heading", { name: "We couldn't load this page" })).toBeTruthy();
    expect(screen.queryByText(/secret postgres/)).toBeNull();
    expect(screen.getByText(/check its status before submitting again/i)).toBeTruthy();
    expect(screen.getByText(/Reference: 4130285340/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("admin error boundary keeps recovery inside /admin and invokes retry", () => {
    const retry = vi.fn();
    const err = Object.assign(new Error("EMAXCONNSESSION internal"), { digest: "996487422" });
    render(<AdminError error={err} retry={retry} />);

    expect(screen.getByRole("heading", { name: "This agency view couldn't load" })).toBeTruthy();
    expect(screen.queryByText(/EMAXCONNSESSION/)).toBeNull();
    expect(screen.getByText(/check recent changes before repeating an action/i)).toBeTruthy();
    expect(screen.getByText(/Reference: 996487422/)).toBeTruthy();
    const dashboardLink = screen.getByRole("link", { name: "Agency dashboard" });
    expect(dashboardLink.getAttribute("href")).toBe("/admin");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
