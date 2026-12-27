"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  ChevronRight,
  Search,
  Building2,
  LogOut,
  Menu as MenuIcon,
  Monitor,
  Moon,
  ShieldHalf,
  Sparkles,
  Sun,
  UserRound,
} from "lucide-react";
import { toast } from "sonner";
import { ButtonLink } from "@/components/ui/button";
import { PartnerMark } from "@/components/growth-partner/partner-mark";
import { Input } from "@/components/ui/primitives";
import { Dialog, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Tooltip } from "@/components/ui/overlays";
import { CLIENT_NAV, isNavItemVisible } from "@/components/shell/sidebar";
import { titleFor } from "@/components/shell/titles";
import { useLogoutConfirmation } from "@/components/auth/logout-confirmation";
import { useTheme } from "@/components/providers";
import { useShell } from "@/components/shell/shell-context";
import { NotificationCenter } from "@/components/notifications/notification-center";
import { switchOrgAction } from "@/app/actions/shell";
import { cn, currentTime, initials } from "@/lib/utils";

function ThemeMenuItems() {
  const { theme, setTheme } = useTheme();
  const opts = [
    { v: "light" as const, label: "Light", icon: Sun },
    { v: "dark" as const, label: "Dark", icon: Moon },
    { v: "system" as const, label: "System", icon: Monitor },
  ];
  return (
    <div className="grid grid-cols-3 gap-1 p-1">
      {opts.map((o) => (
        <button
          key={o.v}
          type="button"
          onClick={() => setTheme(o.v)}
          aria-pressed={theme === o.v}
          className={cn(
            "flex flex-col items-center gap-1 rounded-lg py-2 text-[12px] text-muted transition hover:bg-surface-2",
            theme === o.v && "bg-surface-2 text-ink ring-1 ring-line",
          )}
        >
          <o.icon className="size-4" />
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Topbar({ onOpenMenu }: { onOpenMenu: () => void }) {
  const pathname = usePathname();
  const router = useRouter();
  const shell = useShell();
  const partnerChatHref = shell.org.kind === "client" ? "/growth-partner/conversation" : "/chat/operations-manager";
  const partnerChatLabel = shell.org.kind === "client" ? "My AI Growth Partner" : "Ask iAcquire Operations";
  const showPartnerShortcut = pathname !== partnerChatHref && (shell.org.kind !== "client" || shell.permissions.includes("agents.use"));
  const { requestLogout } = useLogoutConfirmation();
  const [navigationOpen, setNavigationOpen] = React.useState(false);
  const [search, setSearch] = React.useState("");
  const { resolved, setTheme } = useTheme();
  const title = titleFor(pathname);
  const destinations = CLIENT_NAV.filter((item) => isNavItemVisible(shell, item) && item.label.toLowerCase().includes(search.toLowerCase()));
  React.useEffect(() => {
    const key = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setNavigationOpen((s) => !s); } };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);

  const switchOrg = async (id: string) => {
    const res = await switchOrgAction(id);
    if (!res.ok) toast.error(res.error);
    else router.push("/overview");
  };

  return (
    <header className="sticky top-0 z-30 border-b border-line bg-bg/80 backdrop-blur-xl supports-[backdrop-filter]:bg-bg/70">
      <div className="mx-auto flex h-16 max-w-[1600px] items-center gap-1 px-3 sm:gap-2 sm:px-6 lg:px-8">
        <button
          type="button"
          onClick={onOpenMenu}
          className="-ml-1 flex size-10 items-center justify-center rounded-xl text-ink-2 hover:bg-surface-2 lg:hidden"
          aria-label="Open navigation"
        >
          <MenuIcon className="size-5" />
        </button>
        <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-2 text-[12px]"><Link href="/overview" prefetch={false} className="hidden max-w-36 truncate text-muted hover:text-ink md:block">{shell.org.name}</Link><ChevronRight className="hidden size-3 text-faint md:block" /><span className="line-clamp-2 min-w-0 font-medium leading-tight text-ink [overflow-wrap:anywhere] md:block md:truncate">{title}</span></nav>

        <button type="button" onClick={() => { setSearch(""); setNavigationOpen(true); }} aria-label="Search workspace navigation" className="flex size-9 items-center justify-center rounded-xl border border-line bg-surface text-muted hover:text-ink"><Search className="size-4" /></button>
        <button type="button" onClick={() => setTheme(resolved === "light" ? "dark" : "light")} aria-label={`Switch to ${resolved === "light" ? "dark" : "light"} theme`} className="hidden size-9 items-center justify-center rounded-xl text-muted hover:bg-surface-2 sm:flex">{resolved === "light" ? <Moon className="size-4" /> : <Sun className="size-4" />}</button>

        {showPartnerShortcut && <>
          <ButtonLink href={partnerChatHref} variant="secondary" size="sm" className="hidden gap-1.5 sm:inline-flex">
            {shell.org.kind === "client" ? <PartnerMark className="size-5" /> : <Sparkles aria-hidden className="size-3.5 text-primary" />}
            {partnerChatLabel}
          </ButtonLink>
          <Tooltip content={partnerChatLabel}>
            <Link href={partnerChatHref} prefetch={false} className="flex size-10 items-center justify-center rounded-xl text-ink-2 hover:bg-surface-2 sm:hidden" aria-label={partnerChatLabel}>
              {shell.org.kind === "client" ? <PartnerMark className="size-6" /> : <Sparkles aria-hidden className="size-[18px] text-primary" />}
            </Link>
          </Tooltip>
        </>}
        <NotificationCenter
          initialUnread={shell.unreadNotifications}
          initialNow={currentTime()}
          timeZone={shell.org.timezone}
          viewAllHref="/notifications"
          settingsHref="/settings/notifications"
        />

        <Menu>
          <MenuTrigger asChild>
            <button type="button" className="ml-0.5 flex items-center gap-2 rounded-xl p-1 pr-1.5 transition hover:bg-surface-2" aria-label={`Account menu ${initials(shell.user.name)}`}>
              <span className="flex size-8 items-center justify-center rounded-lg bg-gradient-to-br from-primary to-violet text-[12px] font-semibold text-white">
                {initials(shell.user.name)}
              </span>
            </button>
          </MenuTrigger>
          <MenuContent className="w-64">
            <div className="px-2.5 py-2">
              <p className="truncate text-[14px] font-semibold text-ink">{shell.user.name}</p>
              <p className="truncate text-[12px] text-muted">{shell.user.email}</p>
            </div>
            <MenuSeparator />
            <MenuItem onSelect={() => router.push("/settings/security")}>
              <UserRound className="size-4" /> Account &amp; security
            </MenuItem>
            {shell.user.platformRole !== "none" && (
              <MenuItem onSelect={() => router.push("/admin")}>
                <ShieldHalf className="size-4" /> Agency admin
              </MenuItem>
            )}
            {shell.memberships.length > 1 && (
              <>
                <MenuSeparator />
                <MenuLabel>Workspaces</MenuLabel>
                {shell.memberships.map((m) => (
                  <MenuItem key={m.id} onSelect={() => switchOrg(m.id)} disabled={m.id === shell.org.id}>
                    <Building2 className="size-4" />
                    <span className="flex-1 truncate">{m.name}</span>
                    {m.id === shell.org.id && <span className="text-[12px] text-primary">Current</span>}
                  </MenuItem>
                ))}
              </>
            )}
            <MenuSeparator />
            <MenuLabel>Appearance</MenuLabel>
            <ThemeMenuItems />
            <MenuSeparator />
            <MenuItem onSelect={requestLogout} destructive className="w-full">
              <LogOut className="size-4" /> Sign out
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
      <Dialog open={navigationOpen} onOpenChange={setNavigationOpen} title="Jump to your workspace" description="Search the modules available to your account."><Input autoFocus aria-label="Search workspace modules" placeholder="Growth Partner, leads, support…" value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && destinations[0]) { router.push(destinations[0].href); setNavigationOpen(false); } }} /><ul className="mt-3 space-y-1">{destinations.map((n) => <li key={n.href}><Link href={n.href} prefetch={false} onClick={() => setNavigationOpen(false)} className="flex min-h-11 items-center gap-3 rounded-xl px-3 text-sm text-ink hover:bg-primary-soft"><n.icon className="size-4 text-primary" />{n.label}</Link></li>)}</ul>{!destinations.length && <p className="py-8 text-center text-sm text-muted">No modules match your search.</p>}</Dialog>
    </header>
  );
}

export function DemoBanner() {
  return (
    <aside aria-label="Demo workspace" className="border-b border-violet/20 bg-violet-soft px-4 py-2 text-center text-[13px] font-medium text-violet-ink">
      Demo workspace — the records here are fictional sample data for previewing the portal, not live business results.
    </aside>
  );
}

export function SetupBanner() {
  return (
    <div className="mx-auto mt-4 max-w-[1440px] px-4 sm:px-6 lg:px-8">
      <Link href="/onboarding" prefetch={false} className="flex min-h-12 items-center gap-2 rounded-xl border border-primary/20 bg-primary-soft px-3 py-2 text-[13px] font-semibold text-primary-ink focus-visible:outline-2 focus-visible:outline-primary sm:hidden">
        <Building2 className="size-4 shrink-0" aria-hidden />
        Continue company setup
        <ChevronRight className="ml-auto size-4 shrink-0" aria-hidden />
      </Link>
      <div className="hidden items-center justify-between gap-3 rounded-2xl border border-primary/20 bg-primary-soft px-4 py-3 sm:flex">
        <p className="text-[14px] text-primary-ink">
          <span className="font-semibold">Finish company setup</span> so your AI Growth Partner knows your offers, audience and goals.
        </p>
        <ButtonLink href="/onboarding" size="sm" variant="brand">
          Continue setup
        </ButtonLink>
      </div>
    </div>
  );
}
