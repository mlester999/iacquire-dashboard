"use client";

import { Home, RefreshCw, TriangleAlert } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/button";

export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  const digest = error instanceof Error && "digest" in error && typeof error.digest === "string" ? error.digest : null;

  return (
    <main className="flex min-h-[70dvh] flex-col items-center justify-center px-6 py-12 text-center">
      <div className="card-surface w-full max-w-md rounded-3xl p-8">
        <div className="mx-auto flex size-14 items-center justify-center rounded-2xl bg-danger-soft text-danger-ink ring-1 ring-inset ring-danger/15">
          <TriangleAlert className="size-6" aria-hidden />
        </div>
        <h1 className="mt-5 text-[22px] font-semibold tracking-[-0.03em] text-ink">We couldn&apos;t load this page</h1>
        <p className="mt-2 text-[14px] leading-relaxed text-muted">
          Something interrupted the request, and nothing was changed. Try again in a moment, or return to your workspace.
        </p>
        {digest && <p className="mt-3 font-mono text-[12px] text-faint">Reference: {digest}</p>}
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          <Button onClick={() => retry()} variant="brand">
            <RefreshCw className="size-4" aria-hidden /> Try again
          </Button>
          <ButtonLink href="/" variant="secondary">
            <Home className="size-4" aria-hidden /> Return home
          </ButtonLink>
        </div>
      </div>
    </main>
  );
}
