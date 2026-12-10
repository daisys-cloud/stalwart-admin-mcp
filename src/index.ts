#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StalwartClient } from "./jmap.js";
import { registerAdminTools } from "./admin-tools.js";
import { Confirmer } from "./confirm.js";
import { registerTools } from "./tools.js";

function readToken(): string {
  const file = process.env.STALWART_TOKEN_FILE;
  const token = file ? readFileSync(file, "utf8").trim() : process.env.STALWART_TOKEN?.trim();
  if (!token) {
    throw new Error("Set STALWART_TOKEN or STALWART_TOKEN_FILE (a Stalwart API key, ideally with read-only permissions)");
  }
  return token;
}

async function main() {
  const baseUrl = process.env.STALWART_URL;
  if (!baseUrl?.startsWith("https://") && !process.env.STALWART_ALLOW_HTTP) {
    throw new Error("Set STALWART_URL to the server's https:// base URL, e.g. https://mail.example.com");
  }
  const client = new StalwartClient({ baseUrl: baseUrl!, token: readToken() });
  const server = new McpServer({ name: "stalwart-admin-mcp", version: "0.2.0" });
  const healthNames = (process.env.STALWART_HEALTH_NAMES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  registerTools(server, client, healthNames);
  if (process.env.STALWART_ENABLE_WRITE === "1") {
    registerAdminTools(server, client, new Confirmer(process.env.STALWART_CONFIRM_SECRET));
  }
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error(`stalwart-admin-mcp: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
