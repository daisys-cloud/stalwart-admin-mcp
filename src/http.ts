#!/usr/bin/env node
// Remote MCP server (Streamable HTTP) for use as a Claude / Cowork connector.
// Stalwart itself is the OAuth authorization server: clients obtain a token there (authorization code + PKCE)
// and send it as Bearer token. Each request is executed with that token, i.e. with the signed-in user's rights.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Request, Response } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerAdminTools } from "./admin-tools.js";
import { Confirmer } from "./confirm.js";
import { envList, VERSION, withToolFilter } from "./config.js";
import { JMAP_STALWART, StalwartClient } from "./jmap.js";
import { registerTools } from "./tools.js";

const SCOPES = ["openid", "offline_access", "urn:stalwart:oauth:scope:full"];

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (!v) throw new Error(`Set ${name}`);
  return v;
}

const stalwartUrl = env("STALWART_URL").replace(/\/+$/, "");
const publicUrl = env("MCP_PUBLIC_URL").replace(/\/+$/, ""); // e.g. https://mcp.example.com/mcp
const confirmSecret = env("STALWART_CONFIRM_SECRET"); // must be stable: requests are stateless
const allowedUsers = envList("MCP_ALLOWED_USERS").map((u) => u.toLowerCase());
const enableWrite = process.env.STALWART_ENABLE_WRITE === "1";
const healthNames = envList("STALWART_HEALTH_NAMES");
const disabledTools = envList("STALWART_DISABLED_TOOLS");
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "127.0.0.1";

const resourceUrl = new URL(publicUrl);
const metadataPath = `/.well-known/oauth-protected-resource${resourceUrl.pathname === "/" ? "" : resourceUrl.pathname}`;
const metadataUrl = `${resourceUrl.origin}${metadataPath}`;
const confirmer = new Confirmer(confirmSecret);

// Token check: ask Stalwart for the JMAP session with the presented token. Cached briefly per token hash.
const cache = new Map<string, { user: string; expires: number }>();
async function verify(token: string): Promise<string | null> {
  const key = createHash("sha256").update(token).digest("hex");
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.user;
  const res = await fetch(`${stalwartUrl}/jmap/session`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!res?.ok) return null;
  const s = (await res.json()) as { username?: string; primaryAccounts?: Record<string, string> };
  const user = String(s.username ?? "").toLowerCase();
  if (!s.primaryAccounts?.[JMAP_STALWART]) return null; // no management access
  if (allowedUsers.length && !allowedUsers.includes(user)) return null;
  if (cache.size > 1000) cache.clear();
  cache.set(key, { user, expires: Date.now() + 60_000 });
  return user;
}

function unauthorized(res: Response, error?: string) {
  res
    .status(401)
    .set(
      "WWW-Authenticate",
      `Bearer resource_metadata="${metadataUrl}", scope="${SCOPES.join(" ")}"${error ? `, error="${error}"` : ""}`,
    )
    .json({ error: error ?? "unauthorized", error_description: "Sign in with your mail server administrator account." });
}

const app = createMcpExpressApp({ host, allowedHosts: [resourceUrl.hostname, "127.0.0.1", "localhost"] });
if (process.env.TRUST_PROXY === "1") app.set("trust proxy", "loopback");

app.get(metadataPath, (_req, res) => {
  res.json({
    resource: publicUrl,
    authorization_servers: [stalwartUrl],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Stalwart mail server administration",
  });
});

app.get("/healthz", (_req, res) => {
  res.json({ ok: true, version: VERSION });
});

async function handle(req: Request, res: Response) {
  const auth = req.headers.authorization ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return unauthorized(res);
  const user = await verify(token);
  if (!user) return unauthorized(res, "invalid_token");

  const client = new StalwartClient({ baseUrl: stalwartUrl, token });
  const server = new McpServer({ name: "stalwart-admin-mcp", version: VERSION });
  const tools = withToolFilter(server, disabledTools);
  registerTools(tools, client, healthNames);
  if (enableWrite) registerAdminTools(tools, client, confirmer);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  console.log(`${new Date().toISOString()} ${user} ${req.method} ${(req.body as { method?: string })?.method ?? ""}`);
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

app.all(resourceUrl.pathname, (req, res) => {
  handle(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ error: "internal_error" });
  });
});

// Optional direct TLS (when no reverse proxy is in front). Certificates are re-read on SIGHUP after renewal.
const certFile = process.env.TLS_CERT_FILE;
const keyFile = process.env.TLS_KEY_FILE;
const tlsOptions = () => ({ cert: readFileSync(certFile!), key: readFileSync(keyFile!) });
const listener = certFile && keyFile ? createHttpsServer(tlsOptions(), app) : createHttpServer(app);
if (certFile && keyFile) {
  process.on("SIGHUP", () => {
    try {
      (listener as ReturnType<typeof createHttpsServer>).setSecureContext(tlsOptions());
      console.log("TLS certificate reloaded");
    } catch (e) {
      console.error("TLS reload failed", e);
    }
  });
}
listener.listen(port, host, () => {
  console.log(
    `stalwart-admin-mcp ${VERSION} (${certFile ? "https" : "http"}) on ${host}:${port}, resource ${publicUrl}, auth ${stalwartUrl}, write ${enableWrite}`,
  );
});
