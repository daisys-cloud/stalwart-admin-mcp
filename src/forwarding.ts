// Mailbox forwarding via Stalwart mail rules (x:MailRule, stored per account).
// Redirects sent by a mail rule use the mailbox as envelope sender, so SPF passes at the receiver.
import type { JmapObject, StalwartClient } from "./jmap.js";

/** Name of the rule this server manages; other rules of the account are left alone. */
export const FORWARD_RULE_NAME = "Forwarding (managed by stalwart-admin-mcp)";
/** Messages at or above this spam score (0–100) are not forwarded when skipSpam is set. */
export const SPAM_PERCENT = 50;

export interface Forwarding {
  ruleId: string;
  enabled: boolean;
  to: string[];
  keepCopy: boolean;
  skipSpam: boolean;
}

export function forwardingRule(to: string[], keepCopy: boolean, skipSpam: boolean) {
  return {
    name: FORWARD_RULE_NAME,
    isEnabled: true,
    position: 0,
    conditions: skipSpam ? { matchNone: { "0": { "@type": "SpamScore", percent: SPAM_PERCENT } } } : {},
    actions: { redirect: { addresses: Object.fromEntries(to.map((a) => [a.toLowerCase(), true])), keepCopy } },
  };
}

function describeRule(rule: JmapObject): Forwarding | undefined {
  const redirect = (rule.actions as { redirect?: { addresses?: Record<string, boolean>; keepCopy?: boolean } | null } | undefined)
    ?.redirect;
  if (!redirect) return undefined;
  const none = Object.values(((rule.conditions as { matchNone?: object } | undefined)?.matchNone ?? {}) as { "@type"?: string }[]);
  return {
    ruleId: rule.id,
    enabled: rule.isEnabled !== false,
    to: Object.keys(redirect.addresses ?? {}),
    keepCopy: redirect.keepCopy !== false,
    skipSpam: none.some((c) => c["@type"] === "SpamScore"),
  };
}

/** All mail rules of an account, with the forwarding managed here (if any) and other redirecting rules. */
export async function loadRules(client: StalwartClient, accountId: string) {
  const rules = await client.list("x:MailRule", { accountId });
  const managed = rules.find((r) => r.name === FORWARD_RULE_NAME);
  return {
    rules,
    managed,
    forwarding: managed ? describeRule(managed) : undefined,
    otherRedirects: rules
      .filter((r) => r !== managed)
      .map((r) => ({ name: String(r.name), ...describeRule(r) }))
      .filter((r) => r.to?.length),
  };
}
