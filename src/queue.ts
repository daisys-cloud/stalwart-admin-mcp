// Readable view of an x:QueuedMessage: per recipient the delivery status and the last answer of the receiving server.
import type { JmapObject } from "./jmap.js";
import { toMb } from "./quota.js";

type Response = {
  errorType?: string;
  errorMessage?: string | null;
  responseCode?: number | null;
  responseEnhanced?: string | null;
  responseHostname?: string | null;
  responseMessage?: string | null;
};
type Recipient = {
  status?: { "@type"?: string } & Response;
  retryCount?: number;
  retryDue?: string;
  expires?: { "@type"?: string; expiresAt?: string };
};

function lastAnswer(r: Response | undefined): string | null {
  if (!r) return null;
  const code = [r.responseCode, r.responseEnhanced].filter(Boolean).join(" ");
  const reply = [code, r.responseMessage].filter(Boolean).join(" ");
  if (reply) return `${r.responseHostname ? `${r.responseHostname}: ` : ""}${reply}`;
  return [r.errorType, r.errorMessage].filter(Boolean).join(": ") || null;
}

export function describeQueuedMessage(m: JmapObject, now = Date.now()) {
  const created = m.createdAt ? Date.parse(String(m.createdAt)) : NaN;
  return {
    id: m.id,
    from: m.returnPath ?? null,
    receivedAt: m.createdAt ?? null,
    ageHours: Number.isFinite(created) ? Math.round((now - created) / 360_000) / 10 : null,
    sizeMb: toMb(Number(m.size ?? 0)),
    nextRetry: m.nextRetry ?? null,
    flags: Object.keys((m.flags ?? {}) as object),
    recipients: Object.entries((m.recipients ?? {}) as Record<string, Recipient>).map(([address, r]) => ({
      address,
      status: r.status?.["@type"] ?? "Scheduled",
      attempts: r.retryCount ?? 0,
      nextAttempt: r.retryDue ?? null,
      expiresAt: r.expires?.expiresAt ?? null,
      lastAnswer: lastAnswer(r.status),
    })),
  };
}
