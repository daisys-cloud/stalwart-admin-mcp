// End-to-end test of the changing tools against a real server, on a throwaway domain that is removed afterwards.
// Needs an API key with write permissions. Never prints generated passwords.
// Usage: STALWART_URL=... STALWART_TOKEN_FILE=... SMOKE_DOMAIN=mcp-selftest.example.com npx tsx scripts/write-smoke.ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readFileSync } from "node:fs";
import { StalwartClient } from "../src/jmap.js";

const domain = process.env.SMOKE_DOMAIN;
if (!domain) throw new Error("Set SMOKE_DOMAIN to a domain that does not exist yet");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
  env: { ...process.env, STALWART_ENABLE_WRITE: "1" } as Record<string, string>,
});
const client = new Client({ name: "write-smoke", version: "0" });
await client.connect(transport);

let failed = 0;
async function call(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  return { isError: !!res.isError, data: JSON.parse((res.content as { text: string }[])[0].text) };
}
async function confirmed(name: string, args: Record<string, unknown>) {
  const preview = await call(name, args);
  if (!preview.data.confirmToken) return preview;
  console.log(`  preview: ${preview.data.preview}`);
  return call(name, { ...args, confirmToken: preview.data.confirmToken });
}
function expect(label: string, ok: boolean, info?: unknown) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : ` ${JSON.stringify(info)}`}`);
}
const mask = (d: Record<string, unknown>) => JSON.stringify(d, (k, v) => (/password/i.test(k) ? "***" : v));

try {
  const health = await call("server_health", {});
  expect(`server_health → ${health.data.status}`, !health.isError && ["ok", "warn", "fail"].includes(health.data.status));
  for (const c of health.data.checks.filter((c: { status: string }) => c.status !== "ok")) console.log(`     ${c.status}: ${c.check} – ${c.detail}`);
  const ov = await call("mail_overview", {});
  expect(`mail_overview → ${JSON.stringify(ov.data.totals)}`, !ov.isError && ov.data.totals.domains > 0);

  let r = await confirmed("create_domain", { domain });
  expect("create_domain", !r.isError && r.data.result?.dnsRecordsToSet?.length >= 3, r.data);
  console.log(`     DNS records: ${r.data.result?.dnsRecordsToSet?.map((x: { type: string; name: string }) => `${x.type} ${x.name}`).join(" | ")}`);

  r = await confirmed("create_mailbox", { address: `test1@${domain}`, displayName: "Smoke Test", quotaMb: 100 });
  expect("create_mailbox returns initial password", !r.isError && /^[A-Za-z0-9]{20}$/.test(r.data.result?.initialPassword ?? ""), mask(r.data));

  r = await call("create_mailbox", { address: `test1@${domain}` });
  expect("create_mailbox on existing address is refused", r.isError && /already in use/.test(r.data.error), r.data);

  const prev = await call("add_alias", { mailbox: `test1@${domain}`, alias: `info@${domain}` });
  r = await call("add_alias", { mailbox: `test1@${domain}`, alias: `sales@${domain}`, confirmToken: prev.data.confirmToken });
  expect("token for other arguments is rejected", /invalid/.test(r.data.error ?? ""), r.data);

  r = await confirmed("add_alias", { mailbox: `test1@${domain}`, alias: `info@${domain}` });
  expect("add_alias", !r.isError && r.data.done, r.data);

  r = await confirmed("create_forward", { address: `fw@${domain}`, recipients: [`test1@${domain}`] });
  expect("create_forward", !r.isError && r.data.done, r.data);
  r = await confirmed("update_forward", { address: `fw@${domain}`, recipients: [`test1@${domain}`, "nobody@example.com"] });
  expect("update_forward", !r.isError && r.data.done, r.data);

  const found = await call("find_address", { address: `info@${domain}` });
  expect("find_address sees the alias", JSON.stringify(found.data).includes(`test1@${domain}`), found.data);

  r = await confirmed("reset_mailbox_password", { address: `test1@${domain}` });
  expect("reset_mailbox_password", !r.isError && /^[A-Za-z0-9]{20}$/.test(r.data.result?.newPassword ?? ""), mask(r.data));

  r = await confirmed("set_mailbox_forwarding", { mailbox: `test1@${domain}`, to: ["nobody@example.com"], keepCopy: false });
  expect("set_mailbox_forwarding", !r.isError && r.data.done, r.data);
  r = await call("get_mailbox_forwarding", { mailbox: `test1@${domain}` });
  expect("get_mailbox_forwarding", r.data.forwarding?.to?.[0] === "nobody@example.com" && r.data.forwarding.keepCopy === false && r.data.forwarding.skipSpam, r.data);
  r = await confirmed("set_mailbox_forwarding", { mailbox: `test1@${domain}`, to: ["nobody@example.com"], keepCopy: true });
  r = await call("get_mailbox_forwarding", { mailbox: `test1@${domain}` });
  expect("set_mailbox_forwarding replaces the rule", r.data.forwarding?.keepCopy === true && r.data.totalRules === 1, r.data);
  r = await confirmed("remove_mailbox_forwarding", { mailbox: `test1@${domain}` });
  expect("remove_mailbox_forwarding", !r.isError && r.data.done, r.data);

  r = await confirmed("set_out_of_office", { mailbox: `test1@${domain}`, message: "Smoke test – away.", until: "2099-12-31" });
  expect("set_out_of_office", !r.isError && r.data.done, r.data);
  r = await call("get_out_of_office", { mailbox: `test1@${domain}` });
  expect("get_out_of_office", r.data.enabled === true && r.data.activeNow === true && r.data.toDate === "2099-12-31T23:59:59Z", r.data);
  r = await confirmed("disable_out_of_office", { mailbox: `test1@${domain}` });
  r = await call("get_out_of_office", { mailbox: `test1@${domain}` });
  expect("disable_out_of_office", r.data.enabled === false, r.data);

  r = await confirmed("remove_alias", { alias: `info@${domain}` });
  expect("remove_alias", !r.isError && r.data.done, r.data);
  r = await confirmed("delete_forward", { address: `fw@${domain}` });
  expect("delete_forward", !r.isError && r.data.done, r.data);
  r = await confirmed("delete_mailbox", { address: `test1@${domain}` });
  expect("delete_mailbox", !r.isError && r.data.done, r.data);
} finally {
  await client.close();
  // Remove the throwaway domain directly (deleting domains is deliberately not a tool).
  const token = readFileSync(process.env.STALWART_TOKEN_FILE!, "utf8").trim();
  const api = new StalwartClient({ baseUrl: process.env.STALWART_URL!, token });
  for (const a of await api.list("x:Account")) if (String(a.emailAddress ?? "").endsWith(`@${domain}`)) await api.destroy("x:Account", a.id);
  const d = (await api.list("x:Domain", { properties: ["name"] })).find((x) => x.name === domain);
  if (d) {
    for (const k of await api.list("x:DkimSignature", { properties: ["domainId"] })) if (k.domainId === d.id) await api.destroy("x:DkimSignature", k.id);
    await api.destroy("x:Domain", d.id);
  }
  console.log(`cleanup: domain ${domain} ${d ? "removed" : "was not created"}`);
}
process.exit(failed ? 1 : 0);
