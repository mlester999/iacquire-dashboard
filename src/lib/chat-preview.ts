import { parseEvidenceMarker, type EvidenceMarker } from "@/lib/evidence-class";

/** Pass only the rendered conversation, oldest first. A ledger entry already has its own review flow. */
export function latestChatPreviewId(messages: readonly {
  id: string;
  status: string;
  role: string;
  evidence?: EvidenceMarker | null;
}[]): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "assistant" || message.status !== "complete") continue;
    const marker = parseEvidenceMarker(message.evidence);
    if (marker?.class === "proposed_change" && !marker.ledger) return message.id || null;
  }
  return null;
}
