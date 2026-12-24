"use client";

import * as React from "react";
import { usePathname } from "next/navigation";
import { MotionConfig } from "motion/react";
import { Toaster } from "sonner";
import { TooltipProvider } from "@/components/ui/overlays";
import { LogoutConfirmationProvider } from "@/components/auth/logout-confirmation";
import { AqiWidget } from "@/components/aqi/aqi-widget";
import { OpsLauncher } from "@/components/aqi/ops/ops-launcher";
import { GuidanceHost } from "@/components/aqi/tutorial/guidance-host";
import { isAqiSurface } from "@/lib/aqi/surface";

export type ThemePreference = "light" | "dark" | "system";

/**
 * AQi lives at the application shell, not inside each page layout. A client-side navigation between
 * the portal and agency areas therefore keeps the same widget (and its temporary chat) mounted
 * instead of recreating it. Dedicated employee chat, auth, setup and public pages are outside this surface.
 */

export type AqiMode = "assistant" | "operations";

function AqiMount({ allowed, mode }: { allowed: boolean; mode: AqiMode }) {
  const pathname = usePathname();
  if (!allowed || !isAqiSurface(pathname)) return null;
  // A Super Admin gets the Operations copilot everywhere AQi appears, never the Client assistant. The
  // mode comes from the server-resolved role; the chat endpoint independently picks the runtime from the
  // same role, so a wrong value here could change what is drawn but not what the server will do.
  if (mode === "operations") return <OpsLauncher />;
  return (
    <>
      <AqiWidget />
      <GuidanceHost />
    </>
  );
}

const ThemeContext = React.createContext<{ theme: ThemePreference; resolved: "light" | "dark"; setTheme: (t: ThemePreference) => void }>({
  theme: "light",
  resolved: "light",
  setTheme: () => undefined,
});

export function useTheme() {
  return React.useContext(ThemeContext);
}

function resolve(t: ThemePreference): "light" | "dark" {
  if (t === "system") return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  return t;
}

export function Providers({ children, aqiAllowed, aqiMode = "assistant" }: { children: React.ReactNode; aqiAllowed: boolean; aqiMode?: AqiMode }) {
  const [theme, setThemeState] = React.useState<ThemePreference>("light");
  const [resolved, setResolved] = React.useState<"light" | "dark">("light");

  React.useEffect(() => {
    let saved: ThemePreference | null = null;
    try {
      const v = localStorage.getItem("iaq-theme");
      if (v === "dark" || v === "system" || v === "light") saved = v;
    } catch {
      /* storage unavailable */
    }
    const domTheme = document.documentElement.dataset.theme;
    const effectivePref: ThemePreference = saved ?? (domTheme === "dark" ? "dark" : "light");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync from storage and initial DOM theme after hydration
    setThemeState(effectivePref);
    const current = resolve(effectivePref);
    setResolved(current);
    document.documentElement.dataset.theme = current;

    const observer = new MutationObserver(() => {
      const attr = document.documentElement.dataset.theme;
      if (attr === "dark" || attr === "light") {
        setResolved((prev) => (prev === attr ? prev : attr));
      }
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  React.useEffect(() => {
    if (theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      const r = resolve("system");
      setResolved(r);
      document.documentElement.dataset.theme = r;
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme]);

  const setTheme = React.useCallback((t: ThemePreference) => {
    setThemeState(t);
    const r = resolve(t);
    setResolved(r);
    document.documentElement.dataset.theme = r;
    try {
      localStorage.setItem("iaq-theme", t);
    } catch {
      /* storage unavailable */
    }
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, resolved, setTheme }}>
      <LogoutConfirmationProvider>
        <MotionConfig reducedMotion="user">
          <TooltipProvider>
            {children}
            <AqiMount allowed={aqiAllowed} mode={aqiMode} />
            <Toaster
              position="top-center"
              theme={resolved}
              toastOptions={{
                classNames: {
                  toast: "!rounded-2xl !border !border-line !bg-surface !text-ink !shadow-float !font-sans",
                  description: "!text-muted",
                },
              }}
            />
          </TooltipProvider>
        </MotionConfig>
      </LogoutConfirmationProvider>
    </ThemeContext.Provider>
  );
}
