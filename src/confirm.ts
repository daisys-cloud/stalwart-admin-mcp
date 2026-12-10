// Two-step confirmation for changing tools: the first call returns a preview and a short-lived
// token bound to the exact tool name and arguments; only a second call with that token executes.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const TTL_MS = 10 * 60_000;

export class Confirmer {
  private readonly key: Buffer;

  constructor(secret?: string) {
    this.key = secret ? Buffer.from(secret) : randomBytes(32);
  }

  issue(tool: string, args: unknown, now = Date.now()): string {
    const expires = now + TTL_MS;
    return `${expires}.${this.mac(tool, args, expires)}`;
  }

  verify(tool: string, args: unknown, token: string, now = Date.now()): boolean {
    const [exp, mac] = token.split(".");
    const expires = Number(exp);
    if (!mac || !Number.isFinite(expires) || expires < now) return false;
    const expected = Buffer.from(this.mac(tool, args, expires));
    const given = Buffer.from(mac);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  private mac(tool: string, args: unknown, expires: number) {
    return createHmac("sha256", this.key).update(`${tool}\n${expires}\n${canonical(args)}`).digest("base64url");
  }
}

/** JSON with sorted keys, so the same arguments always produce the same token. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
