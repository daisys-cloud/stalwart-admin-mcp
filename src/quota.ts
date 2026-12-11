// Mailbox storage and quota figures. One unit everywhere: MB = 1,048,576 bytes (MiB), as Stalwart's own UI and
// the quotaMb parameter of create_mailbox use it.
import type { JmapObject } from "./jmap.js";

export const MB = 1024 * 1024;
export const QUOTA_WARN_PERCENT = 80;

export function toMb(bytes: number): number {
  return Math.round((bytes / MB) * 10) / 10;
}

export interface QuotaUsage {
  usedMb: number;
  quotaMb: number | null;
  /** Used storage in percent of the limit, null without limit. */
  percent: number | null;
  /** Limits other than disk space (e.g. maxEmails), as set on the account. */
  otherLimits: Record<string, number>;
}

export function quotaUsage(account: JmapObject): QuotaUsage {
  const used = Number(account.usedDiskQuota ?? 0);
  const { maxDiskQuota, ...otherLimits } = (account.quotas ?? {}) as Record<string, number>;
  const limit = maxDiskQuota ? Number(maxDiskQuota) : null;
  return {
    usedMb: toMb(used),
    quotaMb: limit ? toMb(limit) : null,
    percent: limit ? Math.round((used / limit) * 1000) / 10 : null,
    otherLimits,
  };
}
