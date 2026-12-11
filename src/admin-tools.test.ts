import { beforeEach, describe, expect, it } from "vitest";
import { registerAdminTools } from "./admin-tools.js";
import { withToolFilter } from "./config.js";
import { Confirmer } from "./confirm.js";
import { connect, FakeStalwart } from "./testing/fake-stalwart.js";
import { registerTools } from "./tools.js";

let fake: FakeStalwart;
let call: Awaited<ReturnType<typeof connect>>["call"];
let domainId: string;
let otherDomainId: string;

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
    expect(data.totals).toMatchObject({ domains: 2, mailboxes: 2, aliases: 1, forwards: 1, storageMb: 5, blockedIps: 1 });
  });
});

describe("STALWART_DISABLED_TOOLS", () => {
  it("does not register disabled tools", async () => {
    const client = fake.client();
    const { client: mcp } = await connect((server) => {
      const tools = withToolFilter(server, ["delete_mailbox", "unblock_ip"]);
      registerTools(tools, client);
      registerAdminTools(tools, client, new Confirmer("test"));
    });
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).toContain("create_mailbox");
    expect(names).toContain("list_domains");
    expect(names).not.toContain("delete_mailbox");
    expect(names).not.toContain("unblock_ip");
  });
});
