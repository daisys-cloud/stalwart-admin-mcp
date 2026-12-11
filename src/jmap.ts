// Minimal client for Stalwart's JMAP management API (v1.x).
// Management objects live in the `urn:stalwart:jmap` capability and are named `x:<Type>`.

export const JMAP_CORE = "urn:ietf:params:jmap:core";
export const JMAP_STALWART = "urn:stalwart:jmap";

export type JmapObject = Record<string, unknown> & { id: string };

type MethodCall = [string, Record<string, unknown>, string];
type MethodResponse = [string, Record<string, unknown>, string];

export class JmapError extends Error {
  constructor(
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface StalwartClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class StalwartClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private session?: Promise<{ apiUrl: string; accountId: string }>;

  constructor(opts: StalwartClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async http(url: string, init: RequestInit = {}): Promise<unknown> {
    const res = await this.fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new JmapError(`HTTP ${res.status} from ${new URL(url).pathname}`, text.slice(0, 500));
    }
    return JSON.parse(text);
  }

  private getSession() {
    this.session ??= (async () => {
      const s = (await this.http(`${this.baseUrl}/jmap/session`)) as {
        apiUrl?: string;
        primaryAccounts?: Record<string, string>;
      };
      const accountId = s.primaryAccounts?.[JMAP_STALWART];
      if (!accountId) {
        throw new JmapError(
          "Session has no urn:stalwart:jmap account – is this a Stalwart v1.x server and does the key have management permissions?",
        );
      }
      // Use the configured base URL instead of the advertised one, so a reverse proxy cannot redirect the token.
      return { apiUrl: `${this.baseUrl}/jmap/`, accountId };
    })();
    return this.session;
  }

  async call(calls: MethodCall[]): Promise<MethodResponse[]> {
    const { apiUrl, accountId } = await this.getSession();
    const body = {
      using: [JMAP_CORE, JMAP_STALWART],
      methodCalls: calls.map(([name, args, tag]) => [name, { accountId, ...args }, tag]),
    };
    const res = (await this.http(apiUrl, { method: "POST", body: JSON.stringify(body) })) as {
      methodResponses?: MethodResponse[];
    };
    const responses = res.methodResponses ?? [];
    for (const [name, args] of responses) {
      if (name === "error") {
        throw new JmapError(`JMAP error: ${String(args.type)}`, args);
      }
    }
    return responses;
  }

  /**
   * Query all ids of a type and fetch the objects in one round trip.
   * `accountId` addresses per-account objects (e.g. x:MailRule) of another account; default is the management account.
   */
  async list(type: string, opts: { filter?: unknown; properties?: string[]; limit?: number; accountId?: string } = {}) {
    const acc = opts.accountId ? { accountId: opts.accountId } : {};
    const responses = await this.call([
      [`${type}/query`, { ...acc, ...(opts.filter ? { filter: opts.filter } : {}), limit: opts.limit ?? 500 }, "q"],
      [
        `${type}/get`,
        {
          ...acc,
          "#ids": { resultOf: "q", name: `${type}/query`, path: "/ids" },
          ...(opts.properties ? { properties: opts.properties } : {}),
        },
        "g",
      ],
    ]);
    const get = responses.find(([name]) => name === `${type}/get`);
    return ((get?.[1].list as JmapObject[] | undefined) ?? []) as JmapObject[];
  }

  async get(type: string, ids: string[], properties?: string[]) {
    const [[, args]] = await this.call([[`${type}/get`, { ids, ...(properties ? { properties } : {}) }, "g"]]);
    return (args.list as JmapObject[]) ?? [];
  }

  /** Create one object; returns its server id. Throws JmapError with the server's reason if rejected. */
  async create(type: string, object: Record<string, unknown>, accountId?: string): Promise<string> {
    const args = await this.set(type, { create: { new: object } }, accountId);
    const created = (args.created as Record<string, { id: string }> | undefined)?.new;
    if (!created) throw setError("create", type, (args.notCreated as Record<string, unknown> | undefined)?.new);
    return created.id;
  }

  /** Patch one object (JMAP patch syntax, e.g. {"aliases/2": {...}} or {"aliases/2": null}). */
  async update(type: string, id: string, patch: Record<string, unknown>, accountId?: string): Promise<void> {
    const args = await this.set(type, { update: { [id]: patch } }, accountId);
    const failed = (args.notUpdated as Record<string, unknown> | undefined)?.[id];
    if (failed || !(args.updated && id in (args.updated as object))) throw setError("update", type, failed);
  }

  async destroy(type: string, id: string, accountId?: string): Promise<void> {
    const args = await this.set(type, { destroy: [id] }, accountId);
    if (!((args.destroyed as string[] | undefined) ?? []).includes(id)) {
      throw setError("destroy", type, (args.notDestroyed as Record<string, unknown> | undefined)?.[id]);
    }
  }

  private async set(type: string, args: Record<string, unknown>, accountId?: string) {
    const [[, res]] = await this.call([[`${type}/set`, { ...(accountId ? { accountId } : {}), ...args }, "s"]]);
    return res;
  }
}

function setError(op: string, type: string, reason: unknown) {
  const r = (reason ?? {}) as { type?: string; description?: string; properties?: string[] };
  const detail = [r.type, r.description, r.properties?.length ? `properties: ${r.properties.join(", ")}` : ""]
    .filter(Boolean)
    .join(" – ");
  return new JmapError(`${type} ${op} rejected${detail ? `: ${detail}` : ""}`, reason);
}
