import { beforeEach, describe, expect, it } from "vitest";
import { registerAdminTools } from "./admin-tools.js";
import { withToolFilter } from "./config.js";
import { Confirmer } from "./confirm.js";
import { overall } from "./health.js";
import { connect, FakeStalwart } from "./testing/fake-stalwart.js";
import { registerTools } from "./tools.js";

let fake: FakeStalwart;
let call: Awaited<ReturnType<typeof connect>>["call"];
let domainId: string;
let otherDomainId: string;
let queuedId: string;

/** Preview, then execute with the returned token. */
async function confirmed(name: string, args: Record<string, unknown>) {
  const preview = await call(name, args);
  expect(preview.isError, JSON.stringify(preview.data)).toBe(false);
  expect(preview.data.confirmToken).toBeTypeOf("string");
  return call(name, { ...args, confirmToken: preview.data.confirmToken });
}

function account(address: string) {
  return fake.all("x:Account").find((a) => a.emailAddress === address);
}

beforeEach(async () => {
  fake = new FakeStalwart();
  [domainId, otherDomainId] = fake.seed("x:Domain", { name: "example.com" }, { name: "example.org" });
  fake.seed(
    "x:Account",
    { "@type": "User", name: "anna", domainId, emailAddress: "anna@example.com", aliases: { "0": { name: "info", domainId, enable: true } }, credentials: { "0": { "@type": "Password", secret: "old" } }, usedDiskQuota: 5_000_000 },
    { "@type": "User", name: "admin", domainId, emailAddress: "admin@example.com", roles: { "@type": "Admin" } },
  );
  fake.seed("x:MailingList", { name: "team", domainId, emailAddress: "team@example.com", recipients: { "anna@example.com": true } });
  fake.seed("x:BlockedIp", { address: "203.0.113.7", reason: "authFailure", createdAt: "2026-01-01T00:00:00Z" });
  [queuedId] = fake.seed("x:QueuedMessage", {
    returnPath: "anna@example.com",
    createdAt: "2026-01-01T00:00:00Z",
    size: 2 * 1024 * 1024,
    nextRetry: "2026-01-01T01:00:00Z",
    recipients: {
      "bob@example.net": {
        retryCount: 3,
        retryDue: "2026-01-01T01:00:00Z",
        status: { "@type": "TemporaryFailure", errorType: "unexpectedResponse", responseCode: 451, responseEnhanced: "4.7.1", responseHostname: "mx.example.net", responseMessage: "Try again later" },
      },
    },
  });
  const client = fake.client();
  ({ call } = await connect((server) => {
    registerTools(server, client);
    registerAdminTools(server, client, new Confirmer("test"));
  }));
});

describe("two-step confirmation", () => {
  it("only previews without a token and changes nothing", async () => {
    const res = await call("create_mailbox", { address: "bob@example.com" });
    expect(res.data.preview).toContain("bob@example.com");
    expect(account("bob@example.com")).toBeUndefined();
    expect(fake.calls.some((c) => c.endsWith("/set"))).toBe(false);
  });

  it("refuses a token issued for different arguments", async () => {
    const preview = await call("create_mailbox", { address: "bob@example.com" });
    const res = await call("create_mailbox", { address: "eve@example.com", confirmToken: preview.data.confirmToken });
    expect(String(res.data.error)).toMatch(/invalid|changed/);
    expect(account("eve@example.com")).toBeUndefined();
  });
});

describe("mailboxes", () => {
  it("creates a mailbox with generated password and quota", async () => {
    const res = await confirmed("create_mailbox", { address: "Bob@example.com", displayName: "Bob", quotaMb: 100 });
    const result = res.data.result as { initialPassword: string };
    expect(result.initialPassword).toMatch(/^.{20}$/);
    const bob = account("bob@example.com")!;
    expect(bob.description).toBe("Bob");
    expect(bob.quotas).toEqual({ maxDiskQuota: 100 * 1024 * 1024 });
    expect((bob.credentials as Record<string, { secret: string }>)["0"].secret).toBe(result.initialPassword);
  });

  it("rejects unknown domains and addresses already in use (also as alias or forward)", async () => {
    expect((await call("create_mailbox", { address: "x@unknown.net" })).data.error).toMatch(/not configured/);
    expect((await call("create_mailbox", { address: "info@example.com" })).data.error).toMatch(/already in use \(alias/);
    expect((await call("create_mailbox", { address: "team@example.com" })).data.error).toMatch(/already in use \(forward/);
  });

  it("resets the password", async () => {
    const res = await confirmed("reset_mailbox_password", { address: "anna@example.com" });
    const pw = (res.data.result as { newPassword: string }).newPassword;
    expect((account("anna@example.com")!.credentials as Record<string, { secret: string }>)["0"].secret).toBe(pw);
  });

  it("deletes a mailbox but refuses admin accounts", async () => {
    expect((await call("delete_mailbox", { address: "admin@example.com" })).data.error).toMatch(/administrator/);
    await confirmed("delete_mailbox", { address: "anna@example.com" });
    expect(account("anna@example.com")).toBeUndefined();
  });
});

describe("aliases and forwards", () => {
  it("adds and removes an alias, also on another domain", async () => {
    await confirmed("add_alias", { mailbox: "anna@example.com", alias: "sales@example.org" });
    expect(account("anna@example.com")!.aliases).toMatchObject({ "1": { name: "sales", domainId: otherDomainId } });
    await confirmed("remove_alias", { alias: "info@example.com" });
    expect(Object.keys(account("anna@example.com")!.aliases as object)).toEqual(["1"]);
  });

  it("creates, updates and deletes a forwarding address", async () => {
    await confirmed("create_forward", { address: "hello@example.com", recipients: ["Owner@Gmail.com"] });
    const list = () => fake.all("x:MailingList").find((l) => l.emailAddress === "hello@example.com");
    expect(list()!.recipients).toEqual({ "owner@gmail.com": true });
    await confirmed("update_forward", { address: "hello@example.com", recipients: ["a@b.de", "c@d.de"] });
    expect(list()!.recipients).toEqual({ "a@b.de": true, "c@d.de": true });
    expect((await call("update_forward", { address: "anna@example.com", recipients: ["a@b.de"] })).data.error).toMatch(/not a forwarding address/);
    await confirmed("delete_forward", { address: "hello@example.com" });
    expect(list()).toBeUndefined();
  });
});

describe("domains", () => {
  it("creates a domain and routes postmaster to an existing mailbox", async () => {
    await confirmed("create_domain", { domain: "New-Shop.de", postmasterMailbox: "anna@example.com" });
    const d = fake.all("x:Domain").find((x) => x.name === "new-shop.de")!;
    expect(d.certificateManagement).toEqual({ "@type": "Manual" });
    expect(account("anna@example.com")!.aliases).toMatchObject({ "1": { name: "postmaster", domainId: d.id } });
    expect((await call("create_domain", { domain: "example.com" })).data.error).toMatch(/already exists/);
    expect((await call("create_domain", { domain: "not a domain" })).data.error).toMatch(/not a valid/);
  });
});

describe("unblock_ip", () => {
  it("removes the entry and reloads the block list", async () => {
    await confirmed("unblock_ip", { address: "203.0.113.7" });
    expect(fake.all("x:BlockedIp")).toHaveLength(0);
    expect(fake.all("x:Action")).toEqual([expect.objectContaining({ "@type": "ReloadBlockedIps" })]);
  });

  it("explains unknown entries", async () => {
    const res = await call("unblock_ip", { address: "198.51.100.1" });
    expect(res.isError).toBe(true);
    expect(res.data.error).toMatch(/entries: 203\.0\.113\.7/);
  });
});

describe("mailbox forwarding", () => {
  const rules = () => fake.all("x:MailRule", account("anna@example.com")!.id);

  it("sets, shows, replaces and removes a forwarding rule in the mailbox's account", async () => {
    await confirmed("set_mailbox_forwarding", { mailbox: "anna@example.com", to: ["Anna@Gmail.com"], keepCopy: false });
    expect(rules()).toHaveLength(1);
    expect(rules()[0]).toMatchObject({
      actions: { redirect: { addresses: { "anna@gmail.com": true }, keepCopy: false } },
      conditions: { matchNone: { "0": { "@type": "SpamScore", percent: 50 } } },
    });
    expect(fake.all("x:MailRule")).toHaveLength(0); // not in the management account

    const shown = await call("get_mailbox_forwarding", { mailbox: "anna@example.com" });
    expect(shown.data.forwarding).toMatchObject({ to: ["anna@gmail.com"], keepCopy: false, skipSpam: true });

    const preview = await call("set_mailbox_forwarding", { mailbox: "anna@example.com", to: ["a@b.de"], keepCopy: true, skipSpam: false });
    expect(preview.data.preview).toMatch(/replacing the current forwarding → anna@gmail\.com/);
    expect((preview.data.details as { warnings: string[] }).warnings.join()).toMatch(/Spam will be forwarded/);
    await call("set_mailbox_forwarding", { mailbox: "anna@example.com", to: ["a@b.de"], keepCopy: true, skipSpam: false, confirmToken: preview.data.confirmToken });
    expect(rules()).toHaveLength(1);
    expect(rules()[0]).toMatchObject({ actions: { redirect: { addresses: { "a@b.de": true }, keepCopy: true } }, conditions: {} });

    await confirmed("remove_mailbox_forwarding", { mailbox: "anna@example.com" });
    expect(rules()).toHaveLength(0);
    expect((await call("remove_mailbox_forwarding", { mailbox: "anna@example.com" })).data.error).toMatch(/no forwarding/);
  });

  it("warns about other redirecting rules and leaves them alone", async () => {
    fake.seed(`x:MailRule@${account("anna@example.com")!.id}`, {
      name: "Own rule",
      actions: { redirect: { addresses: { "boss@example.org": true }, keepCopy: true } },
    });
    const preview = await call("set_mailbox_forwarding", { mailbox: "anna@example.com", to: ["a@b.de"], keepCopy: true });
    expect((preview.data.details as { warnings: string[] }).warnings.join()).toMatch(/Own rule → boss@example\.org/);
    await call("set_mailbox_forwarding", { mailbox: "anna@example.com", to: ["a@b.de"], keepCopy: true, confirmToken: preview.data.confirmToken });
    expect(rules().map((r) => r.name)).toEqual(["Own rule", "Forwarding (managed by stalwart-admin-mcp)"]);
  });

  it("rejects forwarding to itself and unknown mailboxes", async () => {
    expect((await call("set_mailbox_forwarding", { mailbox: "anna@example.com", to: ["anna@example.com"], keepCopy: true })).data.error).toMatch(/itself/);
    expect((await call("set_mailbox_forwarding", { mailbox: "info@example.com", to: ["a@b.de"], keepCopy: true })).data.error).toMatch(/not a mailbox/);
    expect((await call("get_mailbox_forwarding", { mailbox: "nobody@example.com" })).isError).toBe(true);
  });
});

describe("out-of-office", () => {
  const vacation = () => fake.all("VacationResponse", account("anna@example.com")!.id)[0];

  it("sets a reply for a period, shows it and switches it off again", async () => {
    await confirmed("set_out_of_office", { mailbox: "anna@example.com", message: "Back on Monday.", from: "2099-01-02", until: "2099-01-10" });
    expect(vacation()).toMatchObject({
      isEnabled: true,
      fromDate: "2099-01-02T00:00:00Z",
      toDate: "2099-01-10T23:59:59Z",
      textBody: "Back on Monday.",
      subject: null,
    });
    expect(fake.all("VacationResponse")).toHaveLength(0); // not the management account

    const shown = await call("get_out_of_office", { mailbox: "anna@example.com" });
    expect(shown.data).toMatchObject({ enabled: true, activeNow: false, message: "Back on Monday." });

    await confirmed("disable_out_of_office", { mailbox: "anna@example.com" });
    expect(vacation()).toMatchObject({ isEnabled: false, textBody: "Back on Monday." });
    expect((await call("disable_out_of_office", { mailbox: "anna@example.com" })).data.error).toMatch(/no out-of-office/);
  });

  it("accepts ISO date-times with offset and rejects invalid periods", async () => {
    const res = await confirmed("set_out_of_office", { mailbox: "anna@example.com", message: "x", subject: "Away", until: "2099-03-01T18:00:00+04:00" });
    expect(res.data.result).toMatchObject({ fromDate: null, toDate: "2099-03-01T14:00:00Z" });
    expect((await call("set_out_of_office", { mailbox: "anna@example.com", message: "x", until: "2000-01-01" })).data.error).toMatch(/past/);
    expect((await call("set_out_of_office", { mailbox: "anna@example.com", message: "x", from: "2099-02-01", until: "2099-01-01" })).data.error).toMatch(/after the start/);
    expect((await call("set_out_of_office", { mailbox: "anna@example.com", message: "x", from: "next week" })).data.error).toMatch(/not a valid date/);
  });
});

describe("read-only tools", () => {
  it("mail_overview counts mailboxes, aliases, forwards and storage per domain", async () => {
    const { data } = await call("mail_overview");
    // 5,000,000 bytes in MB of 1,048,576 bytes
    expect(data.totals).toMatchObject({ domains: 2, mailboxes: 2, aliases: 1, forwards: 1, storageMb: 4.8, blockedIps: 1, queuedMessages: 1 });
  });

  it("list_accounts shows status and storage", async () => {
    const { data } = await call("list_accounts", { domain: "example.com" });
    const anna = (data as unknown as { address: string; status: string; storage: unknown }[]).find((a) => a.address === "anna@example.com")!;
    expect(anna.status).toBe("active");
    expect(anna.storage).toEqual({ usedMb: 4.8, quotaMb: null, percent: null, otherLimits: {} });
  });

  it("list_quota_usage groups mailboxes by threshold and limit", async () => {
    fake.seed("x:Account",
      { "@type": "User", name: "full", domainId, emailAddress: "full@example.com", usedDiskQuota: 90 * 1024 * 1024, quotas: { maxDiskQuota: 100 * 1024 * 1024, maxEmails: 5000 } },
      { "@type": "User", name: "half", domainId, emailAddress: "half@example.com", usedDiskQuota: 50 * 1024 * 1024, quotas: { maxDiskQuota: 100 * 1024 * 1024 } },
    );
    const { data } = await call("list_quota_usage", {});
    expect(data.atOrAboveThreshold).toEqual([{ address: "full@example.com", usedMb: 90, quotaMb: 100, percent: 90, otherLimits: { maxEmails: 5000 } }]);
    expect((data.belowThreshold as { address: string }[]).map((r) => r.address)).toEqual(["half@example.com"]);
    expect((data.withoutLimit as { address: string }[]).map((r) => r.address)).toEqual(["anna@example.com", "admin@example.com"]);
    const low = await call("list_quota_usage", { threshold: 40 });
    expect((low.data.atOrAboveThreshold as { address: string }[]).map((r) => r.address)).toEqual(["full@example.com", "half@example.com"]);
  });

  it("list_queue and get_queued_message show recipients with the last answer", async () => {
    const { data } = await call("get_queued_message", { id: queuedId });
    expect(data).toMatchObject({ from: "anna@example.com", sizeMb: 2 });
    expect(data.recipients).toEqual([
      expect.objectContaining({ address: "bob@example.net", status: "TemporaryFailure", attempts: 3, lastAnswer: "mx.example.net: 451 4.7.1 Try again later" }),
    ]);
    expect((await call("get_queued_message", { id: "nope" })).isError).toBe(true);
    const list = await call("list_queue", {});
    expect(JSON.stringify(list.data)).toContain("Try again later");
  });

  it("health: info checks do not change the overall status", () => {
    expect(overall([{ check: "a", status: "ok", detail: "" }, { check: "b", status: "info", detail: "" }])).toBe("ok");
    expect(overall([{ check: "a", status: "warn", detail: "" }, { check: "b", status: "info", detail: "" }])).toBe("warn");
  });
});

describe("storage limit", () => {
  const quotas = () => account("anna@example.com")!.quotas;

  it("sets, changes and removes the limit, keeping other limits", async () => {
    fake.store.get("x:Account")!.get(account("anna@example.com")!.id)!.quotas = { maxEmails: 1000 };
    const preview = await call("set_mailbox_quota", { mailbox: "anna@example.com", size: 100 });
    expect(preview.data.preview).toBe("Storage limit of anna@example.com: unlimited → 100 MB (used: 4.8 MB, 4.8 % of the new limit)");
    await call("set_mailbox_quota", { mailbox: "anna@example.com", size: 100, confirmToken: preview.data.confirmToken });
    expect(quotas()).toEqual({ maxEmails: 1000, maxDiskQuota: 100 * 1024 * 1024 });
    await confirmed("set_mailbox_quota", { mailbox: "anna@example.com", size: 2, unit: "GB" });
    expect(quotas()).toEqual({ maxEmails: 1000, maxDiskQuota: 2 * 1024 * 1024 * 1024 });
    await confirmed("set_mailbox_quota", { mailbox: "anna@example.com", remove: true });
    expect(quotas()).toEqual({ maxEmails: 1000 });
  });

  it("warns when the new limit is below the current usage", async () => {
    const res = await call("set_mailbox_quota", { mailbox: "anna@example.com", size: 4 });
    expect((res.data.details as { warnings: string[] }).warnings.join()).toMatch(/below the storage already used/);
    const near = await call("set_mailbox_quota", { mailbox: "anna@example.com", size: 5.5 });
    expect((near.data.details as { warnings: string[] }).warnings.join()).toMatch(/already be at 86\.7 %/);
  });

  it("rejects contradictory or pointless input", async () => {
    expect((await call("set_mailbox_quota", { mailbox: "anna@example.com" })).data.error).toMatch(/either size/);
    expect((await call("set_mailbox_quota", { mailbox: "anna@example.com", size: 10, remove: true })).data.error).toMatch(/either size/);
    expect((await call("set_mailbox_quota", { mailbox: "anna@example.com", remove: true })).data.error).toMatch(/no storage limit/);
    await confirmed("set_mailbox_quota", { mailbox: "anna@example.com", size: 100 });
    expect((await call("set_mailbox_quota", { mailbox: "anna@example.com", size: 100 })).data.error).toMatch(/already has a limit/);
    expect((await call("set_mailbox_quota", { mailbox: "info@example.com", size: 100 })).data.error).toMatch(/not a mailbox/);
  });

  it("refuses a token after the arguments changed", async () => {
    const preview = await call("set_mailbox_quota", { mailbox: "anna@example.com", size: 100 });
    const res = await call("set_mailbox_quota", { mailbox: "anna@example.com", size: 1, confirmToken: preview.data.confirmToken });
    expect(String(res.data.error)).toMatch(/invalid|changed/);
    expect(quotas()).toBeUndefined();
  });
});

const LOGIN_LOCK = { authenticate: true, authenticateWithAlias: true, imapAuthenticate: true, pop3Authenticate: true, sieveAuthenticate: true };

describe("locking a mailbox", () => {
  const permissions = () => account("anna@example.com")!.permissions;
  const status = async () =>
    (((await call("list_accounts", {})).data as unknown as { address: string; status: string }[]).find((a) => a.address === "anna@example.com")!).status;

  it("blocks login only, then also incoming mail, then unlocks to the default", async () => {
    await confirmed("disable_mailbox", { mailbox: "anna@example.com" });
    expect(permissions()).toEqual({
      "@type": "Merge",
      enabledPermissions: {},
      disabledPermissions: LOGIN_LOCK,
    });
    expect(await status()).toBe("locked (no login, mail still arrives)");
    expect((await call("disable_mailbox", { mailbox: "anna@example.com" })).data.error).toMatch(/already locked/);

    await confirmed("disable_mailbox", { mailbox: "anna@example.com", rejectIncoming: true });
    expect((permissions() as { disabledPermissions: object }).disabledPermissions).toEqual({ ...LOGIN_LOCK, emailReceive: true });
    expect(await status()).toBe("locked (no login, incoming mail rejected)");

    await confirmed("enable_mailbox", { mailbox: "anna@example.com" });
    expect(permissions()).toEqual({ "@type": "Inherit" });
    expect(await status()).toBe("active");
    expect((await call("enable_mailbox", { mailbox: "anna@example.com" })).data.error).toMatch(/not locked/);
  });

  it("keeps other permission settings", async () => {
    fake.store.get("x:Account")!.get(account("anna@example.com")!.id)!.permissions = {
      "@type": "Replace",
      enabledPermissions: { emailSend: true },
      disabledPermissions: { jmapEmailImport: true },
    };
    await confirmed("disable_mailbox", { mailbox: "anna@example.com" });
    expect(permissions()).toEqual({
      "@type": "Replace",
      enabledPermissions: { emailSend: true },
      disabledPermissions: { jmapEmailImport: true, ...LOGIN_LOCK },
    });
    await confirmed("enable_mailbox", { mailbox: "anna@example.com" });
    expect(permissions()).toEqual({ "@type": "Replace", enabledPermissions: { emailSend: true }, disabledPermissions: { jmapEmailImport: true } });
  });

  it("refuses accounts that may have administrator rights, also via custom roles, permissions or groups", async () => {
    const [groupId, customGroupId] = fake.seed(
      "x:Account",
      { "@type": "Group", name: "staff", domainId, emailAddress: "staff@example.com", roles: { "@type": "Default" } },
      { "@type": "Group", name: "ops", domainId, emailAddress: "ops@example.com", roles: { "@type": "Custom", roleIds: { r1: true } } },
    );
    fake.seed(
      "x:Account",
      { "@type": "User", name: "custom", domainId, emailAddress: "custom@example.com", roles: { "@type": "Custom", roleIds: { r1: true } } },
      { "@type": "User", name: "perm", domainId, emailAddress: "perm@example.com", roles: { "@type": "User" }, permissions: { "@type": "Merge", enabledPermissions: { sysAccountUpdate: true } } },
      { "@type": "User", name: "opsmember", domainId, emailAddress: "opsmember@example.com", roles: { "@type": "User" }, memberGroupIds: { [customGroupId]: true } },
      { "@type": "User", name: "staffmember", domainId, emailAddress: "staffmember@example.com", roles: { "@type": "User" }, memberGroupIds: { [groupId]: true } },
    );
    for (const [mailbox, reason] of [
      ["admin@example.com", /is an administrator account/],
      ["custom@example.com", /custom roles/],
      ["perm@example.com", /administrative permissions \(sysAccountUpdate\)/],
      ["opsmember@example.com", /group ops@example\.com with custom roles/],
    ] as const) {
      const res = await call("disable_mailbox", { mailbox });
      expect(res.data.error, mailbox).toMatch(reason);
      expect((await call("delete_mailbox", { address: mailbox })).data.error, mailbox).toMatch(reason);
    }
    expect((await call("disable_mailbox", { mailbox: "staffmember@example.com" })).data.preview).toMatch(/Lock staffmember@example\.com/);
  });

  it("does nothing without confirmation", async () => {
    await call("disable_mailbox", { mailbox: "anna@example.com" });
    expect(permissions()).toBeUndefined();
  });
});

describe("delivery queue", () => {
  it("retries a message now like the web interface does", async () => {
    const preview = await call("retry_queued_message", { id: queuedId });
    expect(preview.data.preview).toMatch(/from anna@example\.com to bob@example\.net, 2 MB/);
    await call("retry_queued_message", { id: queuedId, confirmToken: preview.data.confirmToken });
    expect(fake.all("x:QueuedMessage")[0].nextRetry).toBe("2000-01-01T00:00:00Z");
  });

  it("cancels a message only after confirmation", async () => {
    const preview = await call("cancel_queued_message", { id: queuedId });
    expect(preview.data.preview).toMatch(/cannot be undone/);
    expect(fake.all("x:QueuedMessage")).toHaveLength(1);
    await call("cancel_queued_message", { id: queuedId, confirmToken: preview.data.confirmToken });
    expect(fake.all("x:QueuedMessage")).toHaveLength(0);
  });

  it("explains unknown ids and rejects a token for another message", async () => {
    expect((await call("cancel_queued_message", { id: "nope" })).data.error).toMatch(/No message with id nope/);
    const [otherId] = fake.seed("x:QueuedMessage", { returnPath: "x@example.com", recipients: {} });
    const preview = await call("cancel_queued_message", { id: otherId });
    const res = await call("cancel_queued_message", { id: queuedId, confirmToken: preview.data.confirmToken });
    expect(String(res.data.error)).toMatch(/invalid|changed/);
    expect(fake.all("x:QueuedMessage")).toHaveLength(2);
  });
});

describe("STALWART_DISABLED_TOOLS", () => {
  it("does not register disabled tools", async () => {
    const client = fake.client();
    const { client: mcp } = await connect((server) => {
      const tools = withToolFilter(server, ["delete_mailbox", "unblock_ip", "set_mailbox_quota", "disable_mailbox", "cancel_queued_message", "list_quota_usage"]);
      registerTools(tools, client);
      registerAdminTools(tools, client, new Confirmer("test"));
    });
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).toContain("create_mailbox");
    expect(names).toContain("list_domains");
    expect(names).not.toContain("delete_mailbox");
    expect(names).not.toContain("unblock_ip");
    for (const n of ["set_mailbox_quota", "disable_mailbox", "cancel_queued_message", "list_quota_usage"]) expect(names).not.toContain(n);
    for (const n of ["enable_mailbox", "retry_queued_message", "get_queued_message"]) expect(names).toContain(n);
  });
});
