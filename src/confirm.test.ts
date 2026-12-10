import { describe, expect, it } from "vitest";
import { generatePassword } from "./admin-tools.js";
import { canonical, Confirmer } from "./confirm.js";

describe("Confirmer", () => {
  const c = new Confirmer("test-secret");
  const args = { address: "a@example.com", recipients: ["x@y.z"] };

  it("accepts the token for identical arguments, regardless of key order", () => {
    const token = c.issue("create_forward", args);
    expect(c.verify("create_forward", { recipients: ["x@y.z"], address: "a@example.com" }, token)).toBe(true);
  });

  it("rejects changed arguments, another tool, a tampered or an expired token", () => {
    const now = Date.now();
    const token = c.issue("create_forward", args, now);
    expect(c.verify("create_forward", { ...args, recipients: ["evil@y.z"] }, token, now)).toBe(false);
    expect(c.verify("delete_forward", args, token, now)).toBe(false);
    expect(c.verify("create_forward", args, token.replace(/.$/, "x"), now)).toBe(false);
    expect(c.verify("create_forward", args, token, now + 11 * 60_000)).toBe(false);
    expect(c.verify("create_forward", args, "garbage", now)).toBe(false);
  });

  it("does not accept tokens from another secret", () => {
    expect(new Confirmer("other").verify("create_forward", args, c.issue("create_forward", args))).toBe(false);
  });

  it("canonicalises nested objects and drops undefined", () => {
    expect(canonical({ b: 1, a: { d: undefined, c: [2, 1] } })).toBe('{"a":{"c":[2,1]},"b":1}');
  });
});

describe("generatePassword", () => {
  it("produces 20 unambiguous characters and differs each time", () => {
    const a = generatePassword();
    expect(a).toMatch(/^[a-km-zA-HJ-NP-Z2-9]{20}$/);
    expect(generatePassword()).not.toBe(a);
  });
});
