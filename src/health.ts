// External health checks of a mail server, run from wherever this MCP server runs:
// DNS/PTR, TLS certificates, port reachability and DNS blocklists.
import { promises as dns } from "node:dns";
import net from "node:net";
import tls from "node:tls";

/** "info": a hint that does not affect the overall status (e.g. a check that cannot be run from this network). */
export type Status = "ok" | "info" | "warn" | "fail";
export interface Check {
  check: string;
  status: Status;
  detail: string;
}

// Published DNS (A/AAAA/PTR) is looked up at public resolvers: on the mail server itself the local stub resolver and
// /etc/hosts answer for its own name and addresses with local values instead of the published records.
const publicResolver = new dns.Resolver({ timeout: 5000, tries: 2 });
publicResolver.setServers(["1.1.1.1", "9.9.9.9"]);

const TLS_PORTS = [993, 465, 443];
const TCP_PORTS = [25, 587, 143, 4190];
const CERT_WARN_DAYS = 14;
// A well-known mail server to tell "our port 25 is down" from "this network blocks outbound port 25".
const PORT25_REFERENCE = "gmail.com";
const DNSBLS = [
  "zen.spamhaus.org",
  "bl.spamcop.net",
  "b.barracudacentral.org",
  "psbl.surriel.com",
  "bl.mailspike.net",
  "dnsbl-1.uceprotect.net",
];

export async function runHealthChecks(host: string, extraNames: string[] = []): Promise<Check[]> {
  const [v4, v6] = await Promise.all([publicResolver.resolve4(host).catch(() => []), publicResolver.resolve6(host).catch(() => [])]);
  const checks: Check[] = [];
  if (!v4.length) checks.push({ check: `DNS A ${host}`, status: "fail", detail: "no A record" });

  const tasks: Promise<Check | Check[]>[] = [
    ...[...v4, ...v6].map((ip) => checkPtr(ip, host)),
    ...[host, ...extraNames].flatMap((name) => TLS_PORTS.map((port) => checkTls(name, port))),
    ...TCP_PORTS.map((port) => checkTcp(host, port)),
    ...v4.map((ip) => checkDnsbls(ip)),
    ...extraNames.map((name) => checkSameAddress(name, v4)),
  ];
  for (const r of await Promise.all(tasks)) checks.push(...(Array.isArray(r) ? r : [r]));
  return checks;
}

export function overall(checks: Check[]): Status {
  return checks.some((c) => c.status === "fail") ? "fail" : checks.some((c) => c.status === "warn") ? "warn" : "ok";
}


function arpaName(ip: string): string {
  if (net.isIPv4(ip)) return `${ip.split(".").reverse().join(".")}.in-addr.arpa`;
  const groups = ip.split("::");
  const head = groups[0] ? groups[0].split(":") : [];
  const tail = groups.length > 1 && groups[1] ? groups[1].split(":") : [];
  const full = [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail].map((g) => g.padStart(4, "0"));
  return `${full.join("").split("").reverse().join(".")}.ip6.arpa`;
}

async function checkPtr(ip: string, host: string): Promise<Check> {
  const names = await publicResolver.resolvePtr(arpaName(ip)).catch(() => [] as string[]);
  const ok = names.some((n) => n.replace(/\.$/, "").toLowerCase() === host.toLowerCase());
  return {
    check: `PTR ${ip}`,
    status: ok ? "ok" : "fail",
    detail: names.length ? names.join(", ") : "no PTR record",
  };
}

async function checkSameAddress(name: string, hostV4: string[]): Promise<Check> {
  const ips = await publicResolver.resolve4(name).catch(() => [] as string[]);
  const ok = ips.length > 0 && ips.every((ip) => hostV4.includes(ip));
  return { check: `DNS A ${name}`, status: ok ? "ok" : "warn", detail: ips.join(", ") || "no A record" };
}

function checkTls(name: string, port: number): Promise<Check> {
  return new Promise((resolve) => {
    const sock = tls.connect({ host: name, port, servername: name, timeout: 8000 }, () => {
      const cert = sock.getPeerCertificate();
      const authorized = sock.authorized;
      sock.end();
      const days = Math.floor((new Date(cert.valid_to).getTime() - Date.now()) / 86_400_000);
      const status: Status = !authorized || days < 0 ? "fail" : days < CERT_WARN_DAYS ? "warn" : "ok";
      resolve({
        check: `TLS ${name}:${port}`,
        status,
        detail: authorized
          ? `valid ${days} more days (until ${new Date(cert.valid_to).toISOString().slice(0, 10)})`
          : `certificate not trusted: ${sock.authorizationError}`,
      });
    });
    sock.on("timeout", () => sock.destroy(new Error("timeout")));
    sock.on("error", (e) => resolve({ check: `TLS ${name}:${port}`, status: "fail", detail: e.message }));
  });
}

function connectTcp(host: string, port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port, timeout: 8000 }, () => {
      sock.end();
      resolve(null);
    });
    sock.on("timeout", () => sock.destroy(new Error("timeout")));
    sock.on("error", (e) => resolve(e.message));
  });
}

async function checkTcp(host: string, port: number): Promise<Check> {
  const check = `TCP ${host}:${port}`;
  const error = await connectTcp(host, port);
  if (!error) return { check, status: "ok", detail: "reachable" };
  if (port !== 25) return { check, status: "fail", detail: error };
  // Many networks block outbound port 25. Only if a well-known mail server is unreachable as well is this a property
  // of the network we check from; if that one answers, our server's port 25 is really not reachable.
  const mx = await publicResolver.resolveMx(PORT25_REFERENCE).catch(() => []);
  const reference = mx.sort((a, b) => a.priority - b.priority)[0]?.exchange;
  const referenceError = reference ? await connectTcp(reference, 25) : "no MX found";
  return referenceError
    ? { check, status: "info", detail: `${error} – not checkable from here: this network blocks outbound port 25 (${PORT25_REFERENCE} unreachable too)` }
    : { check, status: "fail", detail: `${error} (other mail servers are reachable on port 25 from here)` };
}

async function checkDnsbls(ip: string): Promise<Check[]> {
  const reversed = ip.split(".").reverse().join(".");
  return Promise.all(
    DNSBLS.map(async (bl) => {
      const answers = await dns.resolve4(`${reversed}.${bl}`).catch(() => [] as string[]);
      // 127.255.255.x means the list refused the query (e.g. via a public resolver), not a listing.
      const refused = answers.length > 0 && answers.every((a) => a.startsWith("127.255.255."));
      const listed = answers.filter((a) => a.startsWith("127.") && !a.startsWith("127.255.255."));
      return {
        check: `DNSBL ${bl} ${ip}`,
        status: listed.length ? "fail" : refused ? "info" : "ok",
        detail: listed.length
          ? `LISTED (${listed.join(", ")})`
          : refused
            ? "not checkable from here: the list refuses queries via this DNS resolver"
            : "not listed",
      } satisfies Check;
    }),
  );
}
