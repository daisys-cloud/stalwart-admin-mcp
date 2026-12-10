// Parse the zone file Stalwart generates for a domain and compare it with live DNS.
import { Resolver } from "node:dns/promises";

export interface ZoneRecord {
  name: string;
  type: string;
  value: string;
}

/** Record types that only matter in special setups (DNSSEC, pinned CA) – skipped unless asked for. */
export const OPTIONAL_TYPES = new Set(["TLSA", "CAA"]);

/** Parse the subset of zone-file syntax Stalwart emits (one record per line, parenthesised multi-string TXT). */
export function parseZoneFile(zone: string): ZoneRecord[] {
  // Join "( ... )" continuations into a single line.
  const joined = zone.replace(/\(\s*([\s\S]*?)\s*\)/g, (_, inner: string) => inner.replace(/\s*\n\s*/g, " "));
  const records: ZoneRecord[] = [];
  for (const raw of joined.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith(";")) continue;
    const m = line.match(/^(\S+)\s+(?:\d+\s+)?IN\s+(\S+)\s+(.*)$/i);
    if (!m) continue;
    const [, name, type, rest] = m;
    let value = rest.trim();
    if (type.toUpperCase() === "TXT") {
      value = [...value.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((q) => q[1]).join("");
    }
    records.push({ name: name.replace(/\.$/, "").toLowerCase(), type: type.toUpperCase(), value });
  }
  return records;
}

export type CheckStatus = "ok" | "missing" | "different";

export interface RecordCheck extends ZoneRecord {
  status: CheckStatus;
  live: string[];
}

const norm = (s: string) => s.replace(/\.$/, "").replace(/\s+/g, " ").trim().toLowerCase();

async function lookup(resolver: Resolver, name: string, type: string): Promise<string[]> {
  try {
    switch (type) {
      case "A":
        return await resolver.resolve4(name);
      case "AAAA":
        return await resolver.resolve6(name);
      case "MX":
        return (await resolver.resolveMx(name)).map((r) => `${r.priority} ${r.exchange}`);
      case "TXT":
        return (await resolver.resolveTxt(name)).map((parts) => parts.join(""));
      case "CNAME":
        return await resolver.resolveCname(name);
      case "SRV":
        return (await resolver.resolveSrv(name)).map((r) => `${r.priority} ${r.weight} ${r.port} ${r.name}`);
      case "CAA":
        return (await resolver.resolveCaa(name)).map((r) =>
          Object.entries(r)
            .filter(([k]) => k !== "critical")
            .map(([k, v]) => `${r.critical} ${k} "${v}"`)
            .join(""),
        );
      default:
        return [];
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOTFOUND" || code === "ENODATA") return [];
    throw err;
  }
}

/** Some record values legitimately differ in form (e.g. the MTA-STS id is regenerated) – compare loosely there. */
function matches(rec: ZoneRecord, live: string[]): boolean {
  const want = norm(rec.value);
  if (rec.type === "TXT" && want.startsWith("v=dmarc1")) {
    // Policy strength is an operator decision (quarantine vs reject) – only require a DMARC record.
    return live.some((v) => norm(v).startsWith("v=dmarc1"));
  }
  if (rec.type === "TXT" && want.startsWith("v=stsv1")) {
    return live.some((v) => norm(v).startsWith("v=stsv1"));
  }
  return live.some((v) => norm(v) === want);
}

export async function checkZone(
  zone: string,
  opts: { includeOptional?: boolean; resolvers?: string[] } = {},
): Promise<RecordCheck[]> {
  const resolver = new Resolver({ timeout: 5000, tries: 2 });
  if (opts.resolvers?.length) resolver.setServers(opts.resolvers);
  const records = parseZoneFile(zone).filter((r) => opts.includeOptional || !OPTIONAL_TYPES.has(r.type));
  return Promise.all(
    records.map(async (rec) => {
      const live = await lookup(resolver, rec.name, rec.type);
      const status: CheckStatus = live.length === 0 ? "missing" : matches(rec, live) ? "ok" : "different";
      return { ...rec, status, live };
    }),
  );
}
