// Registration rules for all tools, and tests for read-only tools that need DNS or network (mocked, no real connections).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerAdminTools } from "./admin-tools.js";
import { Confirmer } from "./confirm.js";
import { connect, FakeStalwart } from "./testing/fake-stalwart.js";
import { registerTools } from "./tools.js";

// vi.mock factories are hoisted above the imports, so the shared state is hoisted with them.
const { liveDns, runHealthChecks } = vi.hoisted(() => ({
  // Public DNS as seen by check_dns: name → type → answers. Unknown names answer ENOTFOUND.
  liveDns: {} as Record<string, Record<string, unknown[]>>,
  runHealthChecks: vi.fn(),
}));
vi.mock("node:dns/promises", () => {
  const answer = (type: string) =>
    async function (this: unknown, name: string) {
      const a = liveDns[name]?.[type];
      if (!a) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
      return a;
    };
  class Resolver {
    setServers = vi.fn();
    resolve4 = answer("A");
    resolve6 = answer("AAAA");
    resolveMx = answer("MX");
    resolveTxt = answer("TXT");
    resolveCname = answer("CNAME");
    resolveSrv = answer("SRV");
    resolveCaa = answer("CAA");
  }
  return { Resolver };
});

vi.mock("./health.js", async (importActual) => ({ ...(await importActual<typeof import("./health.js")>()), runHealthChecks }));

const zone = `example.com. IN MX 10 mail.example.com.
example.com. IN TXT "v=spf1 mx -all"
v1-rsa-20260101._domainkey.example.com. IN TXT "v=DKIM1; k=rsa; p=ABC"
_dmarc.example.com. IN TXT "v=DMARC1; p=reject"
_25._tcp.mail.example.com. IN TLSA 3 1 1 daf8b855
`;

let fake: FakeStalwart;
let call: Awaited<ReturnType<typeof connect>>["call"];
let mcp: Awaited<ReturnType<typeof connect>>["client"];

beforeEach(async () => {
  for (const k of Object.keys(liveDns)) delete liveDns[k];
  runHealthChecks.mockReset();
  fake = new FakeStalwart();
  const [domainId, otherId] = fake.seed("x:Domain", { name: "example.com", dnsZoneFile: zone }, { name: "example.org" });
  fake.seed(
    "x:Account",
    {
      "@type": "User",
      name: "anna",
      domainId,
      emailAddress: "anna@example.com",
      aliases: { "0": { name: "info", domainId, enable: true }, "1": { name: "old", domainId: otherId, enable: false } },
      usedDiskQuota: 95 * 1024 * 1024,
      quotas: { maxDiskQuota: 100 * 1024 * 1024 },
    },
    { "@type": "User", name: "bob", domainId, emailAddress: "bob@example.com" },
  );
  fake.seed("x:MailingList", { name: "team", domainId, emailAddress: "team@example.com", recipients: { "anna@example.com": true } });
  fake.seed("x:BlockedIp", { address: "203.0.113.7", reason: "authFailure", createdAt: "2026-01-01T00:00:00Z" });
  fake.seed("x:DkimSignature", { "@type": "Rsa", domainId, selector: "v1-rsa-20260101", stage: "active", privateKey: "SECRET", createdAt: "2026-01-01T00:00:00Z" });
  const client = fake.client();
  ({ call, client: mcp } = await connect((server) => registerTools(server, client)));
});

describe("tool registration", () => {
  /** Captures the config every tool is registered with, before the SDK fills in defaults. */
  function registered() {
    const configs = new Map<string, { inputSchema?: unknown; annotations?: Record<string, unknown> }>();
    const capture = { registerTool: (name: string, config: never) => configs.set(name, config) } as unknown as McpServer;
    const client = fake.client();
    registerTools(capture, client);
    registerAdminTools(capture, client, new Confirmer("test"));
    return configs;
  }

  it("declares all four hints and an input schema for every tool", () => {
    const configs = registered();
    expect(configs.size).toBe(34);
    for (const [name, c] of configs) {
      expect(c.inputSchema, name).toBeDefined();
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        expect(typeof c.annotations?.[hint], `${name}.${hint}`).toBe("boolean");
      }
    }
  });

  it("classifies tools consistently", () => {
    const a = (name: string) => registered().get(name)!.annotations!;
    for (const name of ["list_domains", "server_health", "list_quota_usage"]) {
      expect(a(name)).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    }
    for (const name of ["delete_mailbox", "cancel_queued_message", "reset_mailbox_password", "set_mailbox_quota"]) {
      expect(a(name).destructiveHint, name).toBe(true);
    }
    for (const name of ["create_mailbox", "disable_mailbox", "enable_mailbox"]) expect(a(name).destructiveHint, name).toBe(false);
    for (const name of ["reset_mailbox_password", "retry_queued_message"]) expect(a(name).idempotentHint, name).toBe(false);
  });
});

describe("read-only tools without network", () => {
  it("find_address finds primary addresses and aliases, and reports unknown ones", async () => {
    expect((await call("find_address", { address: "Info@Example.com" })).data).toEqual([expect.objectContaining({ address: "anna@example.com" })]);
    expect((await call("find_address", { address: "bob@example.com" })).data).toEqual([expect.objectContaining({ address: "bob@example.com" })]);
    expect((await call("find_address", { address: "nobody@example.com" })).data).toEqual({ found: false, address: "nobody@example.com" });
  });

  it("list_blocked_ips and list_mailing_lists return the entries", async () => {
    expect((await call("list_blocked_ips")).data).toEqual([expect.objectContaining({ address: "203.0.113.7", reason: "authFailure" })]);
    expect((await call("list_mailing_lists")).data).toEqual([expect.objectContaining({ emailAddress: "team@example.com" })]);
  });

  it("list_dkim_keys shows selector and domain but never the private key", async () => {
    const { data } = await call("list_dkim_keys");
    expect(data).toEqual([{ id: expect.any(String), domain: "example.com", selector: "v1-rsa-20260101", algorithm: "Rsa", stage: "active", createdAt: "2026-01-01T00:00:00Z" }]);
    expect(JSON.stringify(data)).not.toContain("SECRET");
    expect(fake.calls).toContain("x:DkimSignature/get");
  });

  it("get_dns_records parses the zone and leaves out TLSA unless asked", async () => {
    const plain = (await call("get_dns_records", { domain: "example.com" })).data as unknown as { type: string }[];
    expect(plain.map((r) => r.type)).toEqual(["MX", "TXT", "TXT", "TXT"]);
    const all = (await call("get_dns_records", { domain: "example.com", includeOptional: true })).data as unknown as { type: string }[];
    expect(all.map((r) => r.type)).toContain("TLSA");
    const unknown = (await mcp.callTool({ name: "get_dns_records", arguments: { domain: "unknown.net" } })) as { isError?: boolean; content: { text: string }[] };
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/not configured/);
  });
});

describe("check_dns (mocked resolver)", () => {
  it("reports ok, different and missing records", async () => {
    liveDns["example.com"] = { MX: [{ priority: 10, exchange: "mail.example.com" }], TXT: [["v=spf1 a -all"]] };
    liveDns["_dmarc.example.com"] = { TXT: [["v=DMARC1; p=quarantine"]] };
    const { data } = await call("check_dns", { domain: "example.com" });
    expect(data.summary).toEqual({ ok: 2, missing: 1, different: 1 });
    expect(data.ok).toEqual(["MX example.com", "TXT _dmarc.example.com"]); // DMARC policy strength is not compared
    expect((data.problems as { type: string; name: string; status: string }[]).map((p) => `${p.status} ${p.name}`)).toEqual([
      "different example.com",
      "missing v1-rsa-20260101._domainkey.example.com",
    ]);
  });
});

describe("server_health (mocked network checks)", () => {
  it("adds queue and mailbox-limit checks; info does not change the overall status", async () => {
    runHealthChecks.mockResolvedValue([
      { check: "PTR 192.0.2.1", status: "ok", detail: "mail.example.com" },
      { check: "TCP mail.example.com:25", status: "info", detail: "not checkable from here" },
    ]);
    const { data } = await call("server_health");
    expect(runHealthChecks).toHaveBeenCalledWith("mail.example.com", []);
    const checks = data.checks as { check: string; status: string; detail: string }[];
    expect(checks.find((c) => c.check === "Outbound queue")).toMatchObject({ status: "ok", detail: "0 message(s) waiting" });
    expect(checks.find((c) => c.check.startsWith("Mailboxes at or above 80"))).toMatchObject({ status: "warn", detail: "anna@example.com 95 %" });
    expect(data.status).toBe("warn"); // from the mailbox at 95 %, not from the info check
  });

  it("is ok when only info checks remain and fails on a failed check", async () => {
    fake.store.get("x:Account")!.forEach((a) => delete a.quotas);
    runHealthChecks.mockResolvedValue([{ check: "DNSBL x", status: "info", detail: "refused" }]);
    expect((await call("server_health")).data.status).toBe("ok");
    runHealthChecks.mockResolvedValue([{ check: "TLS mail.example.com:993", status: "fail", detail: "expired" }]);
    expect((await call("server_health")).data.status).toBe("fail");
  });
});
