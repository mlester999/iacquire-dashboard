"use client";

import { useSyncExternalStore } from "react";

// Leave narrow screens and short windows clear for the task at hand. A person can
// still request a tour from the launcher, and active tours keep all their controls.
const roomForPrompt = "(min-width: 640px) and (min-height: 540px)";

function promptAllowed() {
  if (!window.matchMedia?.(roomForPrompt).matches || document.hidden) return false;
  const field = document.activeElement;
  if (field instanceof HTMLElement && (field.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(field.tagName))) return false;
  return !document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]');
}

function subscribe(notify: () => void) {
  const media = window.matchMedia?.(roomForPrompt);
  media?.addEventListener?.("change", notify);
  document.addEventListener("visibilitychange", notify);
  document.addEventListener("focusin", notify);
  document.addEventListener("focusout", notify);
  return () => {
    media?.removeEventListener?.("change", notify);
    document.removeEventListener("visibilitychange", notify);
    document.removeEventListener("focusin", notify);
    document.removeEventListener("focusout", notify);
  };
}

export function usePassiveGuidance() {
  return useSyncExternalStore(subscribe, promptAllowed, () => false);
}
