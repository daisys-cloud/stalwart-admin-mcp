import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkZone, OPTIONAL_TYPES, parseZoneFile } from "./dns.js";
import { loadRules } from "./forwarding.js";
import { overall, runHealthChecks } from "./health.js";
import type { JmapObject, StalwartClient } from "./jmap.js";
import { describeLock, lockState } from "./lock.js";
import { QUOTA_WARN_PERCENT, quotaUsage, toMb } from "./quota.js";
import { describeQueuedMessage } from "./queue.js";

// All four hints explicitly; openWorldHint because every tool talks to a remote server (some also to public DNS).
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function values<T>(map: unknown): T[] {
  return map && typeof map === "object" ? (Object.values(map) as T[]) : [];
}

async function domainNames(client: StalwartClient) {
  const domains = await client.list("x:Domain", { properties: ["name"] });
  return new Map(domains.map((d) => [d.id, String(d.name)]));
}

async function findDomain(client: StalwartClient, name: string): Promise<JmapObject> {
  const domains = await client.list("x:Domain");
  const domain = domains.find((d) => String(d.name).toLowerCase() === name.toLowerCase());
  if (!domain) throw new Error(`Domain ${name} is not configured on this server`);
  return domain;
}

function summarizeAccount(a: JmapObject, domains: Map<string, string>) {
  const domain = domains.get(String(a.domainId)) ?? "?";
  return {
    id: a.id,
    type: a["@type"],
    address: a.emailAddress ?? `${a.name}@${domain}`,
    description: a.description ?? null,
    aliases: values<{ name: string; domainId: string; enable: boolean }>(a.aliases).map(
      (al) => `${al.name}@${domains.get(al.domainId) ?? "?"}${al.enable === false ? " (disabled)" : ""}`,
    ),
    roles: (a.roles as { "@type"?: string } | undefined)?.["@type"] ?? null,
    status: describeLock(lockState(a)),
    storage: quotaUsage(a),
    createdAt: a.createdAt,
  };
}

export function registerTools(server: McpServer, client: StalwartClient, healthNames: string[] = []) {
  server.registerTool(
    "list_domains",
    {
      title: "List mail domains",
      description: "List all email domains configured on the Stalwart server with certificate, DKIM and DNS management mode.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      const domains = await client.list("x:Domain");
      return json(
        domains.map((d) => ({
          id: d.id,
          name: d.name,
          enabled: d.enable,
          catchAll: d.catchAllAddress ?? null,
          certificate: (d.certificateManagement as { "@type"?: string })?.["@type"],
          dkim: (d.dkimManagement as { "@type"?: string })?.["@type"],
          dns: (d.dnsManagement as { "@type"?: string })?.["@type"],
          createdAt: d.createdAt,
        })),
      );
    },
  );

  server.registerTool(
    "list_accounts",
    {
      title: "List mail accounts",
      description:
        "List user/group accounts with their primary address, aliases, status (active or locked) and storage (used MB, limit MB, percent; 1 MB = 1,048,576 bytes). Optionally restrict to one domain (e.g. example.com).",
      inputSchema: { domain: z.string().optional().describe("Only accounts of this domain") },
      annotations: READ_ONLY,
    },
    async ({ domain }) => {
      const [accounts, domains] = await Promise.all([client.list("x:Account"), domainNames(client)]);
      const rows = accounts.map((a) => summarizeAccount(a, domains));
      return json(domain ? rows.filter((r) => String(r.address).toLowerCase().endsWith(`@${domain.toLowerCase()}`)) : rows);
    },
  );

  server.registerTool(
    "find_address",
    {
      title: "Find which account receives an address",
      description: "Look up which account owns an email address, either as primary address or as alias.",
      inputSchema: { address: z.string().email() },
      annotations: READ_ONLY,
    },
    async ({ address }) => {
      const [accounts, domains] = await Promise.all([client.list("x:Account"), domainNames(client)]);
      const needle = address.toLowerCase();
      const hits = accounts
        .map((a) => summarizeAccount(a, domains))
        .filter((r) => String(r.address).toLowerCase() === needle || r.aliases.some((al) => al.toLowerCase().startsWith(needle)));
      return json(hits.length ? hits : { found: false, address });
    },
  );

  server.registerTool(
    "get_mailbox_forwarding",
    {
      title: "Show a mailbox's forwarding",
      description:
        "Show whether a mailbox forwards its mail (to which addresses, with or without copy, spam excluded or not), including other mail rules of the mailbox that redirect mail.",
      inputSchema: { mailbox: z.string().email() },
      annotations: READ_ONLY,
    },
    async ({ mailbox }) => {
      const accounts = await client.list("x:Account");
      const acc = accounts.find((a) => String(a.emailAddress).toLowerCase() === mailbox.toLowerCase());
      if (!acc) return { ...json({ error: `${mailbox} is not a mailbox on this server (aliases: use find_address)` }), isError: true };
      const { forwarding, otherRedirects, rules } = await loadRules(client, acc.id);
      return json({ mailbox, forwarding: forwarding ?? null, otherRedirectingRules: otherRedirects, totalRules: rules.length });
    },
  );

  server.registerTool(
    "get_out_of_office",
    {
      title: "Show a mailbox's out-of-office reply",
      description: "Show whether a mailbox has an automatic out-of-office reply, for which period and with which text.",
      inputSchema: { mailbox: z.string().email() },
      annotations: READ_ONLY,
    },
    async ({ mailbox }) => {
      const accounts = await client.list("x:Account");
      const acc = accounts.find((a) => String(a.emailAddress).toLowerCase() === mailbox.toLowerCase());
      if (!acc) return { ...json({ error: `${mailbox} is not a mailbox on this server (aliases: use find_address)` }), isError: true };
      const v = await client.getVacation(acc.id);
      const now = new Date().toISOString();
      const activeNow = v.isEnabled && (!v.fromDate || v.fromDate <= now) && (!v.toDate || v.toDate > now);
      return json({
        mailbox,
        enabled: v.isEnabled,
        activeNow,
        fromDate: v.fromDate,
        toDate: v.toDate,
        subject: v.subject,
        message: v.textBody,
      });
    },
  );

  server.registerTool(
    "list_dkim_keys",
    {
      title: "List DKIM keys",
      description: "List DKIM signing keys per domain with selector, algorithm and rotation stage (private keys are never returned).",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      const [keys, domains] = await Promise.all([
        client.list("x:DkimSignature", { properties: ["domainId", "selector", "stage", "createdAt", "@type"] }),
        domainNames(client),
      ]);
      return json(
        keys.map((k) => ({
          id: k.id,
          domain: domains.get(String(k.domainId)) ?? k.domainId,
          selector: k.selector,
          algorithm: k["@type"] ?? null,
          stage: k.stage,
          createdAt: k.createdAt,
        })),
      );
    },
  );

  server.registerTool(
    "get_dns_records",
    {
      title: "Get required DNS records for a domain",
      description:
        "Return the DNS records Stalwart expects for a domain (MX, SPF, DKIM, DMARC, MTA-STS, SRV, ...). TLSA and CAA are omitted unless includeOptional is true.",
      inputSchema: {
        domain: z.string(),
        includeOptional: z.boolean().default(false).describe("Also include TLSA and CAA records"),
      },
      annotations: READ_ONLY,
    },
    async ({ domain, includeOptional }) => {
      const d = await findDomain(client, domain);
      const records = parseZoneFile(String(d.dnsZoneFile ?? "")).filter(
        (r) => includeOptional || !OPTIONAL_TYPES.has(r.type),
      );
      return json(records);
    },
  );

  server.registerTool(
    "check_dns",
    {
      title: "Check a domain's live DNS against Stalwart",
      description:
        "Resolve every record Stalwart expects for a domain and report which are ok, missing or different in public DNS.",
      inputSchema: {
        domain: z.string(),
        includeOptional: z.boolean().default(false),
        resolvers: z.array(z.string()).optional().describe("DNS servers to ask, e.g. the domain's authoritative nameserver IPs"),
      },
      annotations: READ_ONLY,
    },
    async ({ domain, includeOptional, resolvers }) => {
      const d = await findDomain(client, domain);
      const checks = await checkZone(String(d.dnsZoneFile ?? ""), { includeOptional, resolvers });
      const summary = {
        ok: checks.filter((c) => c.status === "ok").length,
        missing: checks.filter((c) => c.status === "missing").length,
        different: checks.filter((c) => c.status === "different").length,
      };
      return json({ domain, summary, problems: checks.filter((c) => c.status !== "ok"), ok: checks.filter((c) => c.status === "ok").map((c) => `${c.type} ${c.name}`) });
    },
  );

  server.registerTool(
    "list_queue",
    {
      title: "List outbound mail queue",
      description:
        "List messages waiting in the delivery queue: sender, age, next retry and per recipient the status and the last answer of the receiving server.",
      inputSchema: { limit: z.number().int().min(1).max(500).default(50) },
      annotations: READ_ONLY,
    },
    async ({ limit }) => json((await client.list("x:QueuedMessage", { limit })).map((m) => describeQueuedMessage(m))),
  );

  server.registerTool(
    "get_queued_message",
    {
      title: "Show one queued message",
      description:
        "Details of one message in the delivery queue (id from list_queue): every recipient with status, number of attempts, next attempt, expiry and the last answer of the receiving server.",
      inputSchema: { id: z.string().min(1) },
      annotations: READ_ONLY,
    },
    async ({ id }) => {
      const [m] = await client.get("x:QueuedMessage", [id]);
      if (!m) return { ...json({ error: `No message with id ${id} in the queue (it may have been delivered meanwhile)` }), isError: true };
      return json(describeQueuedMessage(m));
    },
  );

  server.registerTool(
    "list_quota_usage",
    {
      title: "Mailbox storage and limits",
      description:
        "Storage used per mailbox against its limit, sorted by percent. Groups: mailboxes at or above the threshold (default 80 %), mailboxes without a limit, and the rest. 1 MB = 1,048,576 bytes.",
      inputSchema: {
        threshold: z.number().min(1).max(100).default(QUOTA_WARN_PERCENT).describe("Percent of the limit from which a mailbox is reported"),
        domain: z.string().optional().describe("Only mailboxes of this domain"),
      },
      annotations: READ_ONLY,
    },
    async ({ threshold, domain }) => {
      const [accounts, domains] = await Promise.all([client.list("x:Account"), domainNames(client)]);
      const rows = accounts
        .filter((a) => a["@type"] === "User")
        .map((a) => ({ address: String(summarizeAccount(a, domains).address), ...quotaUsage(a) }))
        .filter((r) => !domain || r.address.toLowerCase().endsWith(`@${domain.toLowerCase()}`));
      const limited = rows.filter((r) => r.percent !== null).sort((a, b) => b.percent! - a.percent!);
      return json({
        threshold,
        unit: "MB = 1,048,576 bytes",
        atOrAboveThreshold: limited.filter((r) => r.percent! >= threshold),
        withoutLimit: rows.filter((r) => r.percent === null).sort((a, b) => b.usedMb - a.usedMb),
        belowThreshold: limited.filter((r) => r.percent! < threshold),
      });
    },
  );

  server.registerTool(
    "list_blocked_ips",
    {
      title: "List blocked IP addresses",
      description: "List IP addresses or networks currently blocked by the server (e.g. after failed logins).",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => json(await client.list("x:BlockedIp")),
  );

  server.registerTool(
    "list_mailing_lists",
    {
      title: "List mailing lists",
      description: "List mailing lists / distribution lists and their recipients.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => json(await client.list("x:MailingList")),
  );

  server.registerTool(
    "server_health",
    {
      title: "Mail server health check",
      description:
        "Check the mail server from outside: reverse DNS, TLS certificates (expiry), reachable ports, DNS blocklists, the size of the outbound queue and mailboxes near their storage limit. Returns overall status ok/warn/fail plus every single check – suitable for a dashboard. Checks with status info are hints (e.g. a check that could not be run from this network) and do not change the overall status.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      const host = new URL(client.baseUrl).hostname;
      const [checks, queue, accounts] = await Promise.all([
        runHealthChecks(host, healthNames),
        client.list("x:QueuedMessage", { limit: 500 }).catch(() => null),
        client.list("x:Account").catch(() => null),
      ]);
      if (queue) {
        checks.push({
          check: "Outbound queue",
          status: queue.length > 50 ? "fail" : queue.length > 10 ? "warn" : "ok",
          detail: `${queue.length} message(s) waiting`,
        });
      }
      if (accounts) {
        const full = accounts
          .map((a) => ({ address: String(a.emailAddress ?? a.name), percent: quotaUsage(a).percent }))
          .filter((r) => r.percent !== null && r.percent >= QUOTA_WARN_PERCENT)
          .sort((a, b) => b.percent! - a.percent!);
        checks.push({
          check: `Mailboxes at or above ${QUOTA_WARN_PERCENT} % of their limit`,
          status: full.some((r) => r.percent! >= 100) ? "fail" : full.length ? "warn" : "ok",
          detail: full.length ? full.map((r) => `${r.address} ${r.percent} %`).join(", ") : "none",
        });
      }
      return json({ host, checkedAt: new Date().toISOString(), status: overall(checks), checks });
    },
  );

  server.registerTool(
    "mail_overview",
    {
      title: "Mail server statistics",
      description:
        "Statistics for a dashboard: per domain the number of mailboxes, aliases and forwarding addresses and the storage used, plus totals, largest mailboxes (with limit and percent), queue size and blocked IPs. 1 MB = 1,048,576 bytes.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      const [domains, accounts, lists, queue, blocked] = await Promise.all([
        client.list("x:Domain", { properties: ["name", "createdAt"] }),
        client.list("x:Account"),
        client.list("x:MailingList"),
        client.list("x:QueuedMessage", { properties: ["id"] }).catch(() => []),
        client.list("x:BlockedIp", { properties: ["id"] }).catch(() => []),
      ]);
      const names = new Map(domains.map((d) => [d.id, String(d.name)]));
      const perDomain = new Map(
        domains.map((d) => [d.id, { domain: String(d.name), mailboxes: 0, aliases: 0, forwards: 0, storageMb: 0 }]),
      );
      const users = accounts.filter((a) => a["@type"] === "User");
      for (const a of users) {
        const row = perDomain.get(String(a.domainId));
        if (row) {
          row.mailboxes++;
          row.storageMb += Number(a.usedDiskQuota ?? 0);
        }
        for (const al of values<{ domainId: string }>(a.aliases)) {
          const r = perDomain.get(al.domainId);
          if (r) r.aliases++;
        }
      }
      for (const l of lists) {
        const row = perDomain.get(String(l.domainId));
        if (row) row.forwards++;
      }
      const totalBytes = [...perDomain.values()].reduce((s, r) => s + r.storageMb, 0);
      const rows = [...perDomain.values()].map((r) => ({ ...r, storageMb: toMb(r.storageMb) }));
      return json({
        generatedAt: new Date().toISOString(),
        totals: {
          domains: domains.length,
          mailboxes: users.length,
          aliases: rows.reduce((s, r) => s + r.aliases, 0),
          forwards: lists.length,
          storageMb: toMb(totalBytes),
          queuedMessages: queue.length,
          blockedIps: blocked.length,
        },
        domains: rows.sort((a, b) => a.domain.localeCompare(b.domain)),
        largestMailboxes: users
          .map((a) => {
            const q = quotaUsage(a);
            return {
              address: a.emailAddress ?? `${a.name}@${names.get(String(a.domainId)) ?? "?"}`,
              storageMb: q.usedMb,
              quotaMb: q.quotaMb,
              percent: q.percent,
            };
          })
          .sort((a, b) => b.storageMb - a.storageMb)
          .slice(0, 10),
      });
    },
  );
}
