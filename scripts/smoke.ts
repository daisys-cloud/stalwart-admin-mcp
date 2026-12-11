// Smoke test against a real server: spawns the built MCP server over stdio and calls every tool once.
// Usage: STALWART_URL=https://mail.example.com STALWART_TOKEN_FILE=~/.config/token SMOKE_DOMAIN=example.com npx tsx scripts/smoke.ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const domain = process.env.SMOKE_DOMAIN;
if (!domain) throw new Error("Set SMOKE_DOMAIN");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
  env: { ...process.env } as Record<string, string>,
});
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(`tools: ${tools.map((t) => t.name).join(", ")}`);

const calls: [string, Record<string, unknown>][] = [
  ["list_domains", {}],
  ["list_accounts", { domain }],
  ["find_address", { address: `postmaster@${domain}` }],
  ["list_dkim_keys", {}],
  ["get_dns_records", { domain }],
  ["check_dns", { domain }],
  ["list_queue", {}],
  ["list_quota_usage", {}],
  ["server_health", {}],
  ["mail_overview", {}],
  ["list_blocked_ips", {}],
  ["list_mailing_lists", {}],
];
let failed = 0;
for (const [name, args] of calls) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text: string }[])[0]?.text ?? "";
  if (res.isError) failed++;
  console.log(`\n== ${name} ${res.isError ? "FEHLER" : "ok"}\n${text.slice(0, 600)}`);
}
await client.close();
process.exit(failed ? 1 : 0);
