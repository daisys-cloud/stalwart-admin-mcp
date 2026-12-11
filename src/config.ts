// Settings shared by the stdio (index.ts) and HTTP (http.ts) entry points.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export const VERSION = "1.0.0";

export function envList(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Returns a view of `server` on which registerTool() silently skips the given tool names,
 * so operators can switch off single tools (e.g. delete_mailbox) via STALWART_DISABLED_TOOLS.
 */
export function withToolFilter(server: McpServer, disabled: Iterable<string>): McpServer {
  const skip = new Set(disabled);
  if (!skip.size) return server;
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "registerTool") {
        return (name: string, ...rest: unknown[]) =>
          skip.has(name) ? undefined : (target.registerTool as (...a: unknown[]) => unknown).call(target, name, ...rest);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}
