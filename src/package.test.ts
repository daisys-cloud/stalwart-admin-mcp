// Publishing metadata: package.json, server.json (MCP Registry) and the version the server reports must agree.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VERSION } from "./config.js";

const read = (file: string) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
const pkg = read("package.json");
const server = read("server.json");

describe("publishing metadata", () => {
  it("uses one version everywhere", () => {
    expect(pkg.version).toBe(VERSION);
    expect(server.version).toBe(VERSION);
    expect(server.packages[0].version).toBe(VERSION);
  });

  it("links the npm package to its registry entry", () => {
    expect(server.name).toBe(pkg.mcpName);
    expect(server.packages[0]).toMatchObject({ registryType: "npm", identifier: pkg.name, transport: { type: "stdio" } });
    expect(server.description.length).toBeLessThanOrEqual(100);
  });

  it("starts the stdio server via npx and requires URL and key file", () => {
    expect(pkg.bin[pkg.name]).toBe("dist/index.js");
    expect(readFileSync(new URL("./index.ts", import.meta.url), "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
    const env = Object.fromEntries(server.packages[0].environmentVariables.map((e: { name: string; isRequired: boolean }) => [e.name, e.isRequired]));
    expect(env).toEqual({ STALWART_URL: true, STALWART_TOKEN_FILE: true, STALWART_ENABLE_WRITE: false });
  });
});
