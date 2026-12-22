// Changing tools (opt-in via STALWART_ENABLE_WRITE=1). Every tool works in two steps:
// called without confirmToken it only validates and returns a preview plus a token;
// called again with the same arguments and that token it executes the change.
import { randomBytes } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Confirmer } from "./confirm.js";
import { parseZoneFile } from "./dns.js";
import { forwardingRule, loadRules } from "./forwarding.js";
import { describeLock, lockedPermissions, lockState } from "./lock.js";
import { MB, quotaUsage, toMb } from "./quota.js";
import { describeQueuedMessage } from "./queue.js";
import { describePeriod, toUtcDate } from "./vacation.js";
import type { JmapObject, StalwartClient } from "./jmap.js";

/**
 * Tool hints for a changing tool, always all four. destructive: may remove or overwrite data (not only add).
 * idempotent: a second call with the same arguments has no further effect (e.g. because it is refused as a duplicate).
 * The two-step confirmation does not change the classification.
 */
function hints(destructive: boolean, idempotent: boolean) {
  return { readOnlyHint: false, destructiveHint: destructive, idempotentHint: idempotent, openWorldHint: true } as const;
}
const confirmToken = z
  .string()
  .optional()
  .describe("Leave empty for a preview. To execute, repeat the call with identical arguments and the token from the preview.");

type Alias = { name: string; domainId: string; enable?: boolean; description?: string };

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function splitAddress(address: string) {
  const at = address.lastIndexOf("@");
  return { local: address.slice(0, at).toLowerCase(), domain: address.slice(at + 1).toLowerCase() };
}

/** Random initial password: 20 chars from an unambiguous alphabet (~115 bits). */
export function generatePassword(length = 20): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(length * 2);
  let out = "";
  for (const b of bytes) {
    if (b < 256 - (256 % alphabet.length)) out += alphabet[b % alphabet.length];
    if (out.length === length) break;
  }
  return out;
}

/** Snapshot of everything that can own an address: accounts (primary + aliases) and mailing lists. */
class Directory {
  private constructor(
    readonly domains: JmapObject[],
    readonly accounts: JmapObject[],
    readonly lists: JmapObject[],
  ) {}

  static async load(client: StalwartClient) {
    const [domains, accounts, lists] = await Promise.all([
      client.list("x:Domain", { properties: ["name"] }),
      client.list("x:Account"),
      client.list("x:MailingList"),
    ]);
    return new Directory(domains, accounts, lists);
  }

  domainId(name: string) {
    return this.domains.find((d) => String(d.name).toLowerCase() === name.toLowerCase())?.id;
  }

  domainName(id: unknown) {
    return String(this.domains.find((d) => d.id === id)?.name ?? "?");
  }

  aliasesOf(obj: JmapObject): [string, Alias][] {
    return Object.entries((obj.aliases ?? {}) as Record<string, Alias>);
  }

  private addressOf(obj: JmapObject) {
    return String(obj.emailAddress ?? `${obj.name}@${this.domainName(obj.domainId)}`).toLowerCase();
  }

  /** Who owns this address, if anyone. */
  owner(address: string): { kind: "account" | "alias" | "forward" | "forward-alias"; obj: JmapObject; key?: string } | undefined {
    const a = address.toLowerCase();
    for (const [kind, objs] of [["account", this.accounts], ["forward", this.lists]] as const) {
      for (const obj of objs) {
        if (this.addressOf(obj) === a) return { kind, obj };
        for (const [key, al] of this.aliasesOf(obj)) {
          if (`${al.name}@${this.domainName(al.domainId)}`.toLowerCase() === a) {
            return { kind: kind === "account" ? "alias" : "forward-alias", obj, key };
          }
        }
      }
    }
    return undefined;
  }

  account(address: string) {
    const o = this.owner(address);
    if (o?.kind !== "account") throw new Error(`${address} is not a mailbox on this server${o ? ` (it is a ${o.kind})` : ""}`);
    return o.obj;
  }

  forward(address: string) {
    const o = this.owner(address);
    if (o?.kind !== "forward") throw new Error(`${address} is not a forwarding address on this server${o ? ` (it is a ${o.kind})` : ""}`);
    return o.obj;
  }

  requireFree(address: string) {
    const o = this.owner(address);
    if (o) throw new Error(`${address} is already in use (${o.kind} of ${this.addressOf(o.obj)})`);
  }

  requireDomain(name: string) {
    const id = this.domainId(name);
    if (!id) throw new Error(`Domain ${name} is not configured on this server – create it first with create_domain`);
    return id;
  }
}

export function registerAdminTools(server: McpServer, client: StalwartClient, confirmer: Confirmer) {
  /** Shared two-step flow. `plan` validates and describes the change; `run` performs it. */
  function twoStep<A extends object>(
    name: string,
    plan: (args: A, dir: Directory) => Promise<{ summary: string; details?: unknown; run: () => Promise<unknown> }>,
  ) {
    return async (args: A & { confirmToken?: string }) => {
      try {
        const { confirmToken: token, ...rest } = args;
        const dir = await Directory.load(client);
        const p = await plan(args, dir);
        if (!token) {
          return json({
            preview: p.summary,
            details: p.details,
            confirmToken: confirmer.issue(name, rest),
            next: "Show this preview to the user. Only after they agree, call the same tool again with identical arguments plus confirmToken (valid 10 minutes).",
          });
        }
        if (!confirmer.verify(name, rest, token)) {
          return json({ error: "confirmToken is invalid, expired or the arguments changed – request a new preview." });
        }
        return json({ done: p.summary, result: await p.run() });
      } catch (e) {
        return { ...json({ error: e instanceof Error ? e.message : String(e) }), isError: true };
      }
    };
  }

  server.registerTool(
    "create_domain",
    {
      title: "Create a mail domain",
      description:
        "Add an email domain to the server (DKIM keys are generated automatically). Returns the DNS records the domain owner must set. Optionally routes postmaster@<domain> to an existing mailbox.",
      inputSchema: {
        domain: z.string().min(3).describe("e.g. example.com"),
        postmasterMailbox: z.string().email().optional().describe("Existing mailbox that should receive postmaster@<domain>"),
        confirmToken,
      },
      annotations: hints(false, true),
    },
    twoStep("create_domain", async ({ domain, postmasterMailbox }: { domain: string; postmasterMailbox?: string }, dir) => {
      const name = domain.toLowerCase().replace(/\.$/, "");
      if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(name)) throw new Error(`${domain} is not a valid domain name`);
      if (dir.domainId(name)) throw new Error(`Domain ${name} already exists`);
      const pmAccount = postmasterMailbox ? dir.account(postmasterMailbox) : undefined;
      return {
        summary: `Create domain ${name}${pmAccount ? ` and route postmaster@${name} to ${postmasterMailbox}` : ""}`,
        run: async () => {
          const id = await client.create("x:Domain", {
            name,
            certificateManagement: { "@type": "Manual" },
            dnsManagement: { "@type": "Manual" },
            reportAddressUri: "mailto:postmaster",
          });
          if (pmAccount) {
            const next = nextKey(dir.aliasesOf(pmAccount));
            await client.update("x:Account", pmAccount.id, { [`aliases/${next}`]: { name: "postmaster", domainId: id, enable: true } });
          }
          const [d] = await client.get("x:Domain", [id], ["dnsZoneFile"]);
          const records = parseZoneFile(String(d?.dnsZoneFile ?? "")).filter((r) =>
            r.type === "MX" || (r.type === "TXT" && /^(v=spf1|v=DKIM1|v=DMARC1)/.test(r.value)),
          );
          return { domainId: id, dnsRecordsToSet: records };
        },
      };
    }),
  );

  server.registerTool(
    "create_mailbox",
    {
      title: "Create a mailbox",
      description:
        "Create a mailbox (user account). A random initial password is generated and returned ONCE in the result – hand it to the user and ask them to change it in webmail.",
      inputSchema: {
        address: z.string().email(),
        displayName: z.string().max(100).optional(),
        quotaMb: z.number().int().min(1).max(1_000_000).optional().describe("Mailbox size limit in MB (default: unlimited)"),
        confirmToken,
      },
      annotations: hints(false, true),
    },
    twoStep("create_mailbox", async ({ address, displayName, quotaMb }: { address: string; displayName?: string; quotaMb?: number }, dir) => {
      const { local, domain } = splitAddress(address);
      const domainId = dir.requireDomain(domain);
      dir.requireFree(address);
      return {
        summary: `Create mailbox ${local}@${domain}${displayName ? ` (${displayName})` : ""}${quotaMb ? `, quota ${quotaMb} MB` : ""} with a generated initial password`,
        run: async () => {
          const password = generatePassword();
          const id = await client.create("x:Account", {
            "@type": "User",
            name: local,
            domainId,
            ...(displayName ? { description: displayName } : {}),
            ...(quotaMb ? { quotas: { maxDiskQuota: quotaMb * 1024 * 1024 } } : {}),
            credentials: { "0": { "@type": "Password", secret: password } },
          });
          return {
            accountId: id,
            address: `${local}@${domain}`,
            initialPassword: password,
            note: "Shown only once. Server for mail apps: IMAP and SMTP on the mail server host name, user name = full address.",
          };
        },
      };
    }),
  );

  server.registerTool(
    "reset_mailbox_password",
    {
      title: "Reset a mailbox password",
      description: "Replace the password of a mailbox with a new random one, returned ONCE. Existing logins with the old password stop working.",
      inputSchema: { address: z.string().email(), confirmToken },
      annotations: hints(true, false),
    },
    twoStep("reset_mailbox_password", async ({ address }: { address: string }, dir) => {
      const acc = dir.account(address);
      const creds = Object.entries((acc.credentials ?? {}) as Record<string, { "@type"?: string }>);
      const key = creds.find(([, c]) => c["@type"] === "Password")?.[0];
      return {
        summary: `Set a new random password for ${address} (the old one stops working immediately)`,
        run: async () => {
          const password = generatePassword();
          await client.update(
            "x:Account",
            acc.id,
            key !== undefined
              ? { [`credentials/${key}/secret`]: password }
              : { [`credentials/${nextKey(creds)}`]: { "@type": "Password", secret: password } },
          );
          return { address, newPassword: password, note: "Shown only once." };
        },
      };
    }),
  );

  server.registerTool(
    "add_alias",
    {
      title: "Add an alias to a mailbox",
      description: "Make an additional address deliver into an existing mailbox (e.g. info@example.com → anna@example.com). The alias domain must exist on the server.",
      inputSchema: { mailbox: z.string().email(), alias: z.string().email(), confirmToken },
      annotations: hints(false, true),
    },
    twoStep("add_alias", async ({ mailbox, alias }: { mailbox: string; alias: string }, dir) => {
      const acc = dir.account(mailbox);
      const { local, domain } = splitAddress(alias);
      const domainId = dir.requireDomain(domain);
      dir.requireFree(alias);
      return {
        summary: `Deliver ${local}@${domain} into mailbox ${mailbox}`,
        run: async () => {
          await client.update("x:Account", acc.id, {
            [`aliases/${nextKey(dir.aliasesOf(acc))}`]: { name: local, domainId, enable: true },
          });
          return { mailbox, alias: `${local}@${domain}` };
        },
      };
    }),
  );

  server.registerTool(
    "remove_alias",
    {
      title: "Remove an alias",
      description: "Stop accepting mail for an alias address (of a mailbox or a forwarding address). Mail to it will bounce afterwards.",
      inputSchema: { alias: z.string().email(), confirmToken },
      annotations: hints(true, true),
    },
    twoStep("remove_alias", async ({ alias }: { alias: string }, dir) => {
      const o = dir.owner(alias);
      if (!o || !o.key) throw new Error(`${alias} is not an alias${o ? ` (it is a ${o.kind} – use the delete tool for that)` : ""}`);
      const type = o.kind === "alias" ? "x:Account" : "x:MailingList";
      return {
        summary: `Remove alias ${alias} from ${String(o.obj.emailAddress)}`,
        run: async () => {
          await client.update(type, o.obj.id, { [`aliases/${o.key}`]: null });
          return { removed: alias };
        },
      };
    }),
  );

  const recipientsSchema = z.array(z.string().email()).min(1).max(50);

  server.registerTool(
    "create_forward",
    {
      title: "Create a forwarding address",
      description:
        "Create an address without mailbox that forwards every message to one or more recipients (internal or external, e.g. info@example.com → owner@gmail.com).",
      inputSchema: { address: z.string().email(), recipients: recipientsSchema, description: z.string().max(100).optional(), confirmToken },
      annotations: hints(false, true),
    },
    twoStep(
      "create_forward",
      async ({ address, recipients, description }: { address: string; recipients: string[]; description?: string }, dir) => {
        const { local, domain } = splitAddress(address);
        const domainId = dir.requireDomain(domain);
        dir.requireFree(address);
        return {
          summary: `Forward ${local}@${domain} → ${recipients.join(", ")} (no mailbox)`,
          run: async () => {
            const id = await client.create("x:MailingList", {
              name: local,
              domainId,
              recipients: Object.fromEntries(recipients.map((r) => [r.toLowerCase(), true])),
              ...(description ? { description } : {}),
            });
            return { id, address: `${local}@${domain}`, recipients };
          },
        };
      },
    ),
  );

  server.registerTool(
    "update_forward",
    {
      title: "Change forwarding recipients",
      description: "Replace the recipient list of an existing forwarding address.",
      inputSchema: { address: z.string().email(), recipients: recipientsSchema, confirmToken },
      annotations: hints(true, true),
    },
    twoStep("update_forward", async ({ address, recipients }: { address: string; recipients: string[] }, dir) => {
      const list = dir.forward(address);
      const before = Object.keys((list.recipients ?? {}) as object);
      return {
        summary: `Forward ${address} → ${recipients.join(", ")} (was: ${before.join(", ") || "none"})`,
        run: async () => {
          await client.update("x:MailingList", list.id, {
            recipients: Object.fromEntries(recipients.map((r) => [r.toLowerCase(), true])),
          });
          return { address, recipients };
        },
      };
    }),
  );

  server.registerTool(
    "delete_forward",
    {
      title: "Delete a forwarding address",
      description: "Delete a forwarding address (and its aliases). Mail to it will bounce afterwards.",
      inputSchema: { address: z.string().email(), confirmToken },
      annotations: hints(true, true),
    },
    twoStep("delete_forward", async ({ address }: { address: string }, dir) => {
      const list = dir.forward(address);
      return {
        summary: `Delete forwarding address ${address} (currently → ${Object.keys((list.recipients ?? {}) as object).join(", ")})`,
        run: async () => {
          await client.destroy("x:MailingList", list.id);
          return { deleted: address };
        },
      };
    }),
  );

  server.registerTool(
    "delete_mailbox",
    {
      title: "Delete a mailbox",
      description: "Permanently delete a mailbox including all stored mail and its aliases. Cannot be undone.",
      inputSchema: { address: z.string().email(), confirmToken },
      annotations: hints(true, true),
    },
    twoStep("delete_mailbox", async ({ address }: { address: string }, dir) => {
      const acc = dir.account(address);
      const admin = adminReason(acc, dir.accounts);
      if (admin) {
        throw new Error(`${address} ${admin} – accounts with administrator rights are not deleted by this tool; use the Stalwart web interface if really intended`);
      }
      const aliases = dir.aliasesOf(acc).map(([, a]) => `${a.name}@${dir.domainName(a.domainId)}`);
      const mb = toMb(Number(acc.usedDiskQuota ?? 0));
      return {
        summary: `PERMANENTLY delete mailbox ${address} with ${mb} MB of stored mail${aliases.length ? ` and aliases ${aliases.join(", ")}` : ""}. This cannot be undone.`,
        details: { storedMb: mb, aliases },
        run: async () => {
          await client.destroy("x:Account", acc.id);
          return { deleted: address };
        },
      };
    }),
  );

  server.registerTool(
    "unblock_ip",
    {
      title: "Unblock an IP address",
      description:
        "Remove an IP address or network from the server's block list (e.g. a user's device that was locked out after failed logins). Takes effect immediately. Use list_blocked_ips to see the exact entries.",
      inputSchema: {
        address: z.string().min(2).describe("Entry exactly as listed by list_blocked_ips, e.g. 203.0.113.7 or 2001:db8:1::/64"),
        confirmToken,
      },
      annotations: hints(true, true),
    },
    twoStep("unblock_ip", async ({ address }: { address: string }) => {
      const blocked = await client.list("x:BlockedIp");
      const entry = blocked.find((b) => String(b.address).toLowerCase() === address.trim().toLowerCase());
      if (!entry) {
        const current = blocked.map((b) => String(b.address));
        throw new Error(`${address} is not on the block list${current.length ? ` (entries: ${current.join(", ")})` : " (it is empty)"}`);
      }
      return {
        summary: `Unblock ${String(entry.address)} (blocked since ${String(entry.createdAt ?? "?")}, reason: ${String(entry.reason ?? "?")}). If the cause persists the server may block it again.`,
        run: async () => {
          await client.destroy("x:BlockedIp", entry.id);
          // Stalwart keeps the block list in memory; without a reload the deleted entry stays effective.
          await client.create("x:Action", { "@type": "ReloadBlockedIps" });
          return { unblocked: entry.address };
        },
      };
    }),
  );

  server.registerTool(
    "set_mailbox_forwarding",
    {
      title: "Forward a mailbox",
      description:
        "Forward all incoming mail of a mailbox to other addresses (internal or external), with or without keeping a copy in the mailbox. Mail recognised as spam is not forwarded by default (it stays in the mailbox's Junk folder). Replaces an existing forwarding set up by this tool. Existing mail is not affected.",
      inputSchema: {
        mailbox: z.string().email(),
        to: z.array(z.string().email()).min(1).max(20).describe("Addresses to forward to"),
        keepCopy: z.boolean().describe("true: also keep the message in the mailbox; false: forward only"),
        skipSpam: z.boolean().default(true).describe("Do not forward mail with a high spam score (recommended, protects the sender reputation)"),
        confirmToken,
      },
      annotations: hints(true, true),
    },
    twoStep(
      "set_mailbox_forwarding",
      async ({ mailbox, to, keepCopy, skipSpam }: { mailbox: string; to: string[]; keepCopy: boolean; skipSpam: boolean }, dir) => {
        const acc = dir.account(mailbox);
        if (to.some((t) => t.toLowerCase() === mailbox.toLowerCase())) throw new Error("A mailbox cannot forward to itself");
        const { managed, forwarding, otherRedirects } = await loadRules(client, acc.id);
        const warnings = [
          ...(otherRedirects.length
            ? [`The mailbox has other rules that redirect mail too: ${otherRedirects.map((r) => `${r.name} → ${r.to?.join(", ")}`).join("; ")}`]
            : []),
          ...(skipSpam ? [] : ["Spam will be forwarded as well, which can hurt the server's reputation at the receiving provider."]),
        ];
        return {
          summary: `Forward mail for ${mailbox} → ${to.join(", ")} (${keepCopy ? "keep a copy in the mailbox" : "forward only, no copy kept"}${skipSpam ? ", spam is not forwarded" : ""})${forwarding ? `, replacing the current forwarding → ${forwarding.to.join(", ")}` : ""}`,
          details: { current: forwarding ?? null, warnings },
          run: async () => {
            const rule = forwardingRule(to, keepCopy, skipSpam);
            if (managed) await client.update("x:MailRule", managed.id, rule, acc.id);
            else await client.create("x:MailRule", rule, acc.id);
            return { mailbox, to, keepCopy, skipSpam };
          },
        };
      },
    ),
  );

  server.registerTool(
    "set_out_of_office",
    {
      title: "Set an out-of-office reply",
      description:
        "Switch on an automatic out-of-office reply for a mailbox, optionally limited to a period. Each sender gets the reply at most once every few days; mailing lists and automated mail are not answered. Replaces an existing out-of-office text.",
      inputSchema: {
        mailbox: z.string().email(),
        message: z.string().min(1).max(2000).describe("Plain-text reply"),
        subject: z.string().max(200).optional().describe("Subject of the reply (default: the original subject with a prefix)"),
        from: z.string().optional().describe("Start, YYYY-MM-DD (00:00 UTC) or ISO 8601 date-time; default: now"),
        until: z.string().optional().describe("End, YYYY-MM-DD (until 23:59 UTC) or ISO 8601 date-time; default: until switched off"),
        confirmToken,
      },
      annotations: hints(true, true),
    },
    twoStep(
      "set_out_of_office",
      async (
        { mailbox, message, subject, from, until }: { mailbox: string; message: string; subject?: string; from?: string; until?: string },
        dir,
      ) => {
        const acc = dir.account(mailbox);
        const fromDate = from ? toUtcDate(from, false) : null;
        const toDate = until ? toUtcDate(until, true) : null;
        if (toDate && toDate < new Date().toISOString()) throw new Error(`The end date ${toDate} is in the past`);
        if (fromDate && toDate && toDate <= fromDate) throw new Error("The end must be after the start");
        const current = await client.getVacation(acc.id);
        return {
          summary: `Out-of-office reply for ${mailbox} ${describePeriod(fromDate, toDate)}${current.isEnabled ? " (replaces the current one)" : ""}`,
          details: { subject: subject ?? "(original subject with prefix)", message },
          run: async () => {
            await client.setVacation(acc.id, { isEnabled: true, fromDate, toDate, subject: subject ?? null, textBody: message, htmlBody: null });
            return { mailbox, fromDate, toDate };
          },
        };
      },
    ),
  );

  server.registerTool(
    "disable_out_of_office",
    {
      title: "Switch off an out-of-office reply",
      description: "Switch off the automatic out-of-office reply of a mailbox. The text is kept and can be switched on again.",
      inputSchema: { mailbox: z.string().email(), confirmToken },
      annotations: hints(false, true),
    },
    twoStep("disable_out_of_office", async ({ mailbox }: { mailbox: string }, dir) => {
      const acc = dir.account(mailbox);
      const current = await client.getVacation(acc.id);
      if (!current.isEnabled) throw new Error(`${mailbox} has no out-of-office reply switched on`);
      return {
        summary: `Switch off the out-of-office reply of ${mailbox} (was: ${describePeriod(current.fromDate, current.toDate)})`,
        run: async () => {
          await client.setVacation(acc.id, { isEnabled: false });
          return { mailbox, outOfOffice: "off" };
        },
      };
    }),
  );

  server.registerTool(
    "remove_mailbox_forwarding",
    {
      title: "Stop forwarding a mailbox",
      description: "Remove the forwarding set up with set_mailbox_forwarding. Mail is delivered into the mailbox again.",
      inputSchema: { mailbox: z.string().email(), confirmToken },
      annotations: hints(true, true),
    },
    twoStep("remove_mailbox_forwarding", async ({ mailbox }: { mailbox: string }, dir) => {
      const acc = dir.account(mailbox);
      const { managed, forwarding, otherRedirects } = await loadRules(client, acc.id);
      if (!managed || !forwarding) {
        throw new Error(
          `${mailbox} has no forwarding managed by this tool${otherRedirects.length ? ` (other redirecting rules exist: ${otherRedirects.map((r) => r.name).join(", ")} – change them in webmail)` : ""}`,
        );
      }
      return {
        summary: `Stop forwarding ${mailbox} → ${forwarding.to.join(", ")}; new mail stays in the mailbox`,
        run: async () => {
          await client.destroy("x:MailRule", managed.id, acc.id);
          return { mailbox, forwarding: "removed" };
        },
      };
    }),
  );
  server.registerTool(
    "set_mailbox_quota",
    {
      title: "Set a mailbox's storage limit",
      description:
        "Set, change or remove the storage limit of a mailbox. When the limit is reached, new mail is not delivered: with Stalwart's default settings it is accepted, kept in the delivery queue with a temporary error ('mailbox over quota') and retried, and the sender only gets a bounce when the queue gives up on it (by default after several days). It is delivered if space is freed before that. 1 MB = 1,048,576 bytes, 1 GB = 1024 MB. Use list_quota_usage to see current usage.",
      inputSchema: {
        mailbox: z.string().email(),
        size: z.number().positive().max(1_000_000).optional().describe("New limit in `unit`; leave out together with remove=true to remove the limit"),
        unit: z.enum(["MB", "GB"]).default("MB"),
        remove: z.boolean().default(false).describe("true: remove the limit (unlimited storage)"),
        confirmToken,
      },
      annotations: hints(true, true),
    },
    twoStep(
      "set_mailbox_quota",
      async ({ mailbox, size, unit, remove }: { mailbox: string; size?: number; unit: "MB" | "GB"; remove: boolean }, dir) => {
        if (remove === (size !== undefined)) throw new Error("Give either size (new limit) or remove=true, not both and not neither");
        const acc = dir.account(mailbox);
        const usage = quotaUsage(acc);
        const used = Number(acc.usedDiskQuota ?? 0);
        const bytes = size !== undefined ? Math.round(size * (unit === "GB" ? 1024 : 1) * MB) : null;
        if (!remove && bytes === Number((acc.quotas as Record<string, number> | undefined)?.maxDiskQuota ?? 0)) {
          throw new Error(`${mailbox} already has a limit of ${usage.quotaMb} MB`);
        }
        if (remove && usage.quotaMb === null) throw new Error(`${mailbox} has no storage limit`);
        const percentNew = bytes ? Math.round((used / bytes) * 1000) / 10 : null;
        const warnings = bytes && bytes <= used
          ? [`The new limit is below the storage already used (${usage.usedMb} MB): the mailbox is full at once and new mail waits in the delivery queue (and eventually bounces) until mail is deleted.`]
          : percentNew !== null && percentNew >= 80
            ? [`The mailbox would already be at ${percentNew} % of the new limit.`]
            : [];
        const now = usage.quotaMb === null ? "unlimited" : `${usage.quotaMb} MB`;
        const next = bytes ? `${toMb(bytes)} MB` : "unlimited";
        return {
          summary: `Storage limit of ${mailbox}: ${now} → ${next} (used: ${usage.usedMb} MB${percentNew !== null ? `, ${percentNew} % of the new limit` : ""})`,
          details: { usedMb: usage.usedMb, currentLimitMb: usage.quotaMb, newLimitMb: bytes ? toMb(bytes) : null, percentOfNewLimit: percentNew, warnings },
          run: async () => {
            const { maxDiskQuota: _, ...other } = (acc.quotas ?? {}) as Record<string, number>;
            await client.update("x:Account", acc.id, { quotas: bytes ? { ...other, maxDiskQuota: bytes } : other });
            return { mailbox, limitMb: bytes ? toMb(bytes) : null };
          },
        };
      },
    ),
  );

  server.registerTool(
    "disable_mailbox",
    {
      title: "Lock a mailbox",
      description:
        "Lock a mailbox: nobody can log in any more (password, app passwords; webmail, mail apps, all protocols). Stored mail is kept. By default new mail still arrives; with rejectIncoming=true it is rejected and senders get a bounce. Administrator accounts cannot be locked. Undo with enable_mailbox.",
      inputSchema: {
        mailbox: z.string().email(),
        rejectIncoming: z.boolean().default(false).describe("Also reject incoming mail (default: mail keeps arriving)"),
        confirmToken,
      },
      annotations: hints(false, true),
    },
    twoStep("disable_mailbox", async ({ mailbox, rejectIncoming }: { mailbox: string; rejectIncoming: boolean }, dir) => {
      const acc = dir.account(mailbox);
      const admin = adminReason(acc, dir.accounts);
      if (admin) throw new Error(`${mailbox} ${admin} – accounts with administrator rights cannot be locked with this tool`);
      const current = lockState(acc);
      const want = { loginBlocked: true, incomingBlocked: rejectIncoming || current.incomingBlocked };
      if (current.loginBlocked && current.incomingBlocked === want.incomingBlocked) throw new Error(`${mailbox} is already ${describeLock(current)}`);
      return {
        summary: `Lock ${mailbox}: no login any more${want.incomingBlocked ? ", incoming mail is rejected (senders get a bounce)" : ", new mail still arrives"}; stored mail is kept`,
        details: { before: describeLock(current), after: describeLock(want) },
        run: async () => {
          await client.update("x:Account", acc.id, { permissions: lockedPermissions(acc, want) });
          return { mailbox, status: describeLock(want) };
        },
      };
    }),
  );

  server.registerTool(
    "enable_mailbox",
    {
      title: "Unlock a mailbox",
      description: "Undo disable_mailbox: login works again and incoming mail is accepted again. Other permission settings stay as they are.",
      inputSchema: { mailbox: z.string().email(), confirmToken },
      annotations: hints(false, true),
    },
    twoStep("enable_mailbox", async ({ mailbox }: { mailbox: string }, dir) => {
      const acc = dir.account(mailbox);
      const current = lockState(acc);
      if (!current.loginBlocked && !current.incomingBlocked) throw new Error(`${mailbox} is not locked`);
      const want = { loginBlocked: false, incomingBlocked: false };
      return {
        summary: `Unlock ${mailbox} (currently ${describeLock(current)}): login and incoming mail work again`,
        run: async () => {
          await client.update("x:Account", acc.id, { permissions: lockedPermissions(acc, want) });
          return { mailbox, status: describeLock(want) };
        },
      };
    }),
  );

  async function queuedMessage(id: string) {
    const [m] = await client.get("x:QueuedMessage", [id]);
    if (!m) throw new Error(`No message with id ${id} in the queue (it may have been delivered or removed meanwhile) – see list_queue`);
    const d = describeQueuedMessage(m);
    return { m, d, label: `from ${d.from ?? "?"} to ${d.recipients.map((r) => r.address).join(", ")}, ${d.sizeMb} MB, queued ${d.ageHours ?? "?"} h ago` };
  }

  server.registerTool(
    "retry_queued_message",
    {
      title: "Retry a queued message now",
      description: "Try to deliver a message from the delivery queue right away instead of waiting for the next scheduled attempt (id from list_queue).",
      inputSchema: { id: z.string().min(1), confirmToken },
      annotations: hints(false, false),
    },
    twoStep("retry_queued_message", async ({ id }: { id: string }) => {
      const { d, label } = await queuedMessage(id);
      return {
        summary: `Retry delivery now: message ${label}`,
        details: d,
        run: async () => {
          // Same as "Retry Now" in Stalwart's web interface: a next-retry time in the past makes the queue pick it up at once.
          await client.update("x:QueuedMessage", id, { nextRetry: "2000-01-01T00:00:00Z" });
          return { id, retry: "scheduled now" };
        },
      };
    }),
  );

  server.registerTool(
    "cancel_queued_message",
    {
      title: "Cancel a queued message",
      description:
        "Remove a message from the delivery queue: it will not be delivered to any of its remaining recipients. Cannot be undone (id from list_queue).",
      inputSchema: { id: z.string().min(1), confirmToken },
      annotations: hints(true, true),
    },
    twoStep("cancel_queued_message", async ({ id }: { id: string }) => {
      const { d, label } = await queuedMessage(id);
      return {
        summary: `Cancel delivery of message ${label}. It will not be delivered; this cannot be undone.`,
        details: d,
        run: async () => {
          await client.destroy("x:QueuedMessage", id);
          return { id, cancelled: true };
        },
      };
    }),
  );
}

type Roles = { "@type"?: string } | undefined;
type PermissionList = { enabledPermissions?: Record<string, boolean> } | undefined;

function elevatedPermissions(obj: JmapObject) {
  return Object.keys((obj.permissions as PermissionList)?.enabledPermissions ?? {}).filter((p) => p.startsWith("sys") || p === "impersonate");
}

/**
 * Why an account may have administrator rights, or undefined for a plain user. Deliberately conservative: the admin
 * role, custom roles (which may grant anything), extra management permissions, or such roles/permissions on one of
 * the account's groups all count.
 */
function adminReason(account: JmapObject, accounts: JmapObject[]): string | undefined {
  const role = (account.roles as Roles)?.["@type"];
  if (role === "Admin") return "is an administrator account";
  if (role === "Custom") return "has custom roles that may include administrator rights";
  const elevated = elevatedPermissions(account);
  if (elevated.length) return `has administrative permissions (${elevated.join(", ")})`;
  for (const groupId of Object.keys((account.memberGroupIds ?? {}) as object)) {
    const group = accounts.find((a) => a.id === groupId);
    const name = String(group?.emailAddress ?? groupId);
    if (!group) return `is member of group ${name}, which could not be checked for administrator rights`;
    if ((group.roles as Roles)?.["@type"] === "Custom") return `is member of group ${name} with custom roles that may include administrator rights`;
    if (elevatedPermissions(group).length) return `is member of group ${name} with administrative permissions`;
  }
  return undefined;
}

function nextKey(entries: [string, unknown][]) {
  return entries.reduce((max, [k]) => Math.max(max, Number(k) + 1), 0);
}
