"use client";

import * as React from "react";
import { toast } from "sonner";
import type { WorkViewScope } from "@/lib/work-view-scope";

export const WorkViewContext = React.createContext<WorkViewScope | undefined>(undefined);

/** A job panel can also be opened outside the Work Board. Send scope only when
 * the enclosing page supplied it, so standalone views keep their existing API. */
export function workViewArgs(scope: WorkViewScope | undefined): [WorkViewScope] | [] {
  return scope ? [scope] : [];
}

/** The server may commit before a connection drops. Release the controls, explain
 * how to verify the outcome and never replay a write automatically. */
export function useWorkAction() {
  const [busy, setBusy] = React.useState<string | null>(null);
  const pending = React.useRef(false);

  async function run<T>(key: string, request: () => Promise<T>, unknownOutcome: string): Promise<T | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(key);
    try {
      return await request();
    } catch {
      toast.error(unknownOutcome);
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return [busy, run] as const;
}
