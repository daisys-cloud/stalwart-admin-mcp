// In-memory stand-in for Stalwart's JMAP management API, used by the tests through StalwartClient's fetchImpl.
// Supports x:<Type>/query, /get (incl. #ids back-references) and /set with create, JMAP patch-path updates and destroy.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StalwartClient } from "../jmap.js";

type Obj = Record<string, unknown> & { id: string };

export class FakeStalwart {
  readonly store = new Map<string, Map<string, Obj>>();
  readonly calls: string[] = [];
  private nextId = 1;

  /** Objects of another account (per-account types like x:MailRule) are stored under "<type>@<accountId>". */
  private key(type: string, accountId: unknown) {
    return accountId && accountId !== "a" ? `${type}@${String(accountId)}` : type;
  }

  seed(type: string, ...objects: Omit<Obj, "id">[]) {
    return objects.map((o) => {
      const id = `${type.replace("x:", "").toLowerCase()}${this.nextId++}`;
      this.table(type).set(id, { ...structuredClone(o), id });
      return id;
    });
  }

  all(type: string, accountId?: string) {
    return [...this.table(this.key(type, accountId)).values()];
  }

  client() {
    return new StalwartClient({ baseUrl: "https://mail.example.com", token: "test", fetchImpl: this.fetch });
  }

  private table(type: string) {
    let t = this.store.get(type);
    if (!t) this.store.set(type, (t = new Map()));
    return t;
  }

  private fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === "/jmap/session") return Response.json({ primaryAccounts: { "urn:stalwart:jmap": "a" } });
    const { methodCalls } = JSON.parse(String(init?.body)) as { methodCalls: [string, Record<string, unknown>, string][] };
    const results: Record<string, Record<string, unknown>> = {};
    const methodResponses = methodCalls.map(([name, args, tag]) => {
      this.calls.push(name);
      const [type, method] = name.split("/");
      const resolved = this.resolveRefs(args, results);
      const res = this.method(this.key(type, resolved.accountId), method, resolved);
      results[tag] = res;
      return [name, res, tag];
    });
    return Response.json({ methodResponses });
  }) as typeof fetch;

  private resolveRefs(args: Record<string, unknown>, results: Record<string, Record<string, unknown>>) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      if (k.startsWith("#")) out[k.slice(1)] = results[(v as { resultOf: string }).resultOf].ids;
      else out[k] = v;
    }
    return out;
  }

  private method(type: string, method: string, args: Record<string, unknown>): Record<string, unknown> {
    const t = this.table(type);
    // Every account has exactly one VacationResponse with id "singleton".
    if (type.startsWith("VacationResponse") && !t.has("singleton")) {
      t.set("singleton", { id: "singleton", isEnabled: false, fromDate: null, toDate: null, subject: null, textBody: null, htmlBody: null });
    }
    if (method === "query") return { ids: [...t.keys()] };
    if (method === "get") {
      const ids = (args.ids as string[] | null) ?? [...t.keys()];
      return { list: ids.map((id) => t.get(id)).filter(Boolean).map((o) => structuredClone(o)) };
    }
    const res: Record<string, unknown> = {};
    for (const [key, obj] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
      const id = `${type.replace(/^x:|@.*$/g, "").toLowerCase()}${this.nextId++}`;
      const created = { ...structuredClone(obj), id };
      // Mimic Stalwart: accounts and lists get a computed emailAddress.
      if ((type === "x:Account" || type === "x:MailingList") && obj.domainId) {
        created.emailAddress = `${String(obj.name)}@${String(this.table("x:Domain").get(String(obj.domainId))?.name)}`;
      }
      t.set(id, created);
      res.created = { ...(res.created as object), [key]: { id } };
    }
    for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>)) {
      const obj = t.get(id);
      if (!obj) {
        res.notUpdated = { ...(res.notUpdated as object), [id]: { type: "notFound" } };
        continue;
      }
      for (const [p, v] of Object.entries(patch)) {
        // JMAP: null on a top-level property sets it to null; null on a patch path into a map removes that entry.
        if (!p.includes("/")) obj[p] = structuredClone(v);
        else applyPatch(obj, p.split("/"), v);
      }
      res.updated = { ...(res.updated as object), [id]: null };
    }
    for (const id of (args.destroy ?? []) as string[]) {
      if (t.delete(id)) res.destroyed = [...((res.destroyed as string[]) ?? []), id];
      else res.notDestroyed = { ...(res.notDestroyed as object), [id]: { type: "notFound" } };
    }
    return res;
  }
}

function applyPatch(obj: Record<string, unknown>, path: string[], value: unknown) {
  const [head, ...rest] = path;
  if (!rest.length) {
    if (value === null) delete obj[head];
    else obj[head] = structuredClone(value);
    return;
  }
  obj[head] ??= {};
  applyPatch(obj[head] as Record<string, unknown>, rest, value);
}

/** Connects an MCP client to a server set up by `register`, returning a helper that calls tools and parses their JSON. */
export async function connect(register: (server: McpServer) => void) {
  const server = new McpServer({ name: "test", version: "0" });
  register(server);
  const client = new Client({ name: "test-client", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    client,
    async call(name: string, args: Record<string, unknown> = {}) {
      const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { isError: !!res.isError, data: JSON.parse(res.content[0].text) as Record<string, unknown> };
    },
  };
}
