/**
 * A rating on one of Ava's replies, through the sidecar. The sidecar keeps it
 * in ~/.ava/feedback.json and Ava learns from it, as in the extension. Nothing
 * is sent anywhere (Shared Learning was removed on 14 Dec 2026).
 */
import { getSidecar, type SidecarEvent } from './sidecar';

let next = 0;

export interface RatingEntry {
  messageId: string;
  rating: 'up' | 'down';
  reason: string | null;
  note: string | null;
  model: string;
  mode: string;
  timestamp: string;
  conversationId: string | null;
}

/** Resolves with null when done, or the error to show. */
export function rateMessageRequest(entry: RatingEntry): Promise<string | null> {
  const sc = getSidecar();
  const requestId = `rate-${Date.now()}-${next++}`;
  return new Promise((resolve) => {
    const handler = (e: SidecarEvent) => {
      const m = e as unknown as { event: string; requestId?: string; ok?: boolean; error?: string | null };
      if (m.event !== 'rate_message_result' || m.requestId !== requestId) return;
      sc.offAny(handler);
      clearTimeout(timer);
      resolve(m.ok ? null : (m.error || 'Could not save that.'));
    };
    const timer = setTimeout(() => { sc.offAny(handler); resolve('Ava did not answer.'); }, 20_000);
    sc.onAny(handler);
    void sc.rateMessage(requestId, entry as unknown as Record<string, unknown>)
      .catch(() => { sc.offAny(handler); clearTimeout(timer); resolve('Ava did not answer.'); });
  });
}
