/**
 * A rating on one of Ava's replies, through the sidecar (14 Dec 2026). The
 * sidecar keeps it in ~/.ava/feedback.json and Ava learns from it whatever the
 * setting; it is sent to us only when Shared Learning is on, as in the
 * extension. Before this the IDE sent every rating, switch or not.
 */
import { getSidecar, type SidecarEvent } from './sidecar';

let next = 0;

/** The Shared Learning switch on the IDE's Settings page. Off unless turned on. */
export function sharedLearningOn(): boolean {
  try {
    const blob = JSON.parse(localStorage.getItem('ava-ide-settings') || '{}') as { contributeSharedLearning?: unknown };
    return blob.contributeSharedLearning === true;
  } catch {
    return false;
  }
}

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

/** Resolves with null when done, or the error to show if sharing failed. */
export function rateMessageRequest(entry: RatingEntry, deviceId: string): Promise<string | null> {
  const sc = getSidecar();
  const requestId = `rate-${Date.now()}-${next++}`;
  const share = sharedLearningOn();
  return new Promise((resolve) => {
    const handler = (e: SidecarEvent) => {
      const m = e as unknown as { event: string; requestId?: string; ok?: boolean; error?: string | null };
      if (m.event !== 'rate_message_result' || m.requestId !== requestId) return;
      sc.offAny(handler);
      clearTimeout(timer);
      resolve(m.ok ? null : (m.error || 'Could not reach the server.'));
    };
    const timer = setTimeout(() => { sc.offAny(handler); resolve('Ava did not answer.'); }, 20_000);
    sc.onAny(handler);
    void sc.rateMessage(requestId, entry as unknown as Record<string, unknown>, share, deviceId)
      .catch(() => { sc.offAny(handler); clearTimeout(timer); resolve('Ava did not answer.'); });
  });
}
