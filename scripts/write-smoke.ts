// End-to-end test of the changing tools against a real server, on a throwaway domain that is removed afterwards.
// Needs an API key with write permissions. Never prints generated passwords.
// Usage: STALWART_URL=... STALWART_TOKEN_FILE=... SMOKE_DOMAIN=mcp-selftest.example.com npx tsx scripts/write-smoke.ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readFileSync } from "node:fs";
import tls from "node:tls";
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
/** Talks a line-based protocol over implicit TLS: sends each command after the previous answer, returns all answers. */
function tlsDialog(host: string, port: number, commands: string[], done: (line: string) => boolean): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const answers: string[] = [];
    let buffer = "";
    let next = 0;
    const sock = tls.connect({ host, port, servername: host, timeout: 15000 }, () => {});
    sock.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\r\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!done(line)) continue;
        answers.push(line);
        if (next < commands.length) sock.write(`${commands[next++]}\r\n`);
        else sock.end();
      }
    });
    sock.on("timeout", () => sock.destroy(new Error("timeout")));
    sock.on("error", reject);
    sock.on("close", () => resolve(answers));
  });
}
/** IMAP LOGIN on port 993; true if the server accepts the credentials. */
async function imapLogin(host: string, user: string, password: string) {
  const quote = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;
  const answers = await tlsDialog(host, 993, [`a1 LOGIN ${quote(user)} ${quote(password)}`, "a2 LOGOUT"], (l) => /^(\* OK|a\d )/.test(l));
  return answers.some((l) => /^a1 OK/.test(l));
}
/** SMTP AUTH PLAIN on port 465; true if the server accepts the credentials. */
async function smtpLogin(host: string, user: string, password: string) {
  const plain = Buffer.from(`\0${user}\0${password}`).toString("base64");
  const answers = await tlsDialog(host, 465, ["EHLO write-smoke.invalid", `AUTH PLAIN ${plain}`, "QUIT"], (l) => /^\d{3} /.test(l));
  return answers.some((l) => l.startsWith("235 "));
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

  r = await confirmed("set_mailbox_quota", { mailbox: `test1@${domain}`, size: 200 });
  expect("set_mailbox_quota changes the limit", !r.isError && r.data.result?.limitMb === 200, r.data);
  r = await call("list_quota_usage", { domain });
  expect("list_quota_usage sees the new limit", r.data.belowThreshold?.[0]?.quotaMb === 200, r.data);
  r = await confirmed("set_mailbox_quota", { mailbox: `test1@${domain}`, remove: true });
  r = await call("list_quota_usage", { domain });
  expect("set_mailbox_quota removes the limit", r.data.withoutLimit?.[0]?.quotaMb === null, r.data);

  // Locking: the generated password must stop working for a login and work again after unlocking.
  r = await confirmed("reset_mailbox_password", { address: `test1@${domain}` });
  const password = r.data.result?.newPassword as string;
  const host = new URL(process.env.STALWART_URL!).hostname;
  const user = `test1@${domain}`;
  const logins = async () => ({
    jmap: (await fetch(`${process.env.STALWART_URL}/jmap/session`, {
      headers: { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` },
    })).status === 200,
    imap: await imapLogin(host, user, password),
    smtp: await smtpLogin(host, user, password),
  });
  let l = await logins();
  expect(`logins work before locking ${JSON.stringify(l)}`, l.jmap && l.imap && l.smtp);
  r = await confirmed("disable_mailbox", { mailbox: user });
  expect("disable_mailbox", !r.isError && r.data.done, r.data);
  l = await logins();
  expect(`all logins are refused right after locking ${JSON.stringify(l)}`, !l.jmap && !l.imap && !l.smtp);
  r = await call("list_accounts", { domain });
  expect("list_accounts shows the lock", JSON.stringify(r.data).includes("locked (no login, mail still arrives)"), r.data);
  r = await confirmed("enable_mailbox", { mailbox: user });
  l = await logins();
  expect(`logins work again after unlocking ${JSON.stringify(l)}`, !r.isError && l.jmap && l.imap && l.smtp);

  r = await call("retry_queued_message", { id: "does-not-exist" });
  expect("retry_queued_message explains an unknown id", r.isError && /No message with id/.test(r.data.error), r.data);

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
