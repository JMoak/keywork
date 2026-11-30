import { describe, expect, it } from "vitest";
import {
  allowedFor,
  compareVersions,
  healthIn,
  policyRulesIn,
  refusedConnectionsIn,
  UnreadableSbxOutput,
  versionOf,
} from "./sbx-output.ts";

const listing = JSON.stringify([
  { name: "my-sandbox", agent: "claude", status: "running", cpus: 2, memory: "2g" },
  { name: "stead-pip-0a1b2c", agent: "stead-workshop", status: "running (not responding)" },
  { name: "stead-wren-9f8e7d", agent: "stead-workshop", status: "stopped" },
  { name: "stead-moss-111111", agent: "stead-workshop", status: "starting" },
]);

const kitRule = {
  id: "e3a213b6-19e4-4970-93b6-7f7f4a9b6eef",
  scope: "sandbox:stead-pip-0a1b2c",
  resource_type: "network",
  decision: "allow",
  resources: ["archive.ubuntu.com", "security.ubuntu.com"],
  status: "active",
  provenance: { created_via: "provisioned", source: "sandboxes" },
};

describe("reading sbx output", () => {
  it.each([
    ["my-sandbox", "up"],
    ["stead-pip-0a1b2c", "unresponsive"],
    ["stead-wren-9f8e7d", "resting"],
    ["stead-moss-111111", "starting"],
    ["stead-gone-000000", "down"],
  ])("reads %s from sbx ls --json as %s", (sandbox, health) => {
    expect(healthIn(listing, sandbox)).toBe(health);
  });

  it("reads the version out of whatever line sbx prints", () => {
    expect(versionOf("sbx version v0.54.1 3df896d5784200e8dfe6dca28ebd7102fe064169\n")).toBe(
      "0.54.1",
    );
    expect(() => versionOf("sbx: command not found")).toThrow(UnreadableSbxOutput);
  });

  it("orders versions numerically", () => {
    expect(compareVersions("0.45.1", "0.54.1")).toBe(-1);
    expect(compareVersions("0.100.0", "0.99.9")).toBe(1);
    expect(compareVersions("0.54.1", "0.54.1")).toBe(0);
  });

  it("collects the active allows that reach one sandbox from sbx policy ls --json", () => {
    const rules = policyRulesIn(
      JSON.stringify({
        rules: [
          {
            scope: "global",
            resource_type: "filesystem:read",
            decision: "allow",
            resources: ["**"],
          },
          { scope: "global", resource_type: "network", decision: "deny", resources: ["**"] },
          {
            scope: "global",
            resource_type: "network",
            decision: "allow",
            resources: ["*.npmjs.org"],
          },
          kitRule,
          { ...kitRule, scope: "sandbox:stead-wren-9f8e7d", resources: ["crates.io"] },
          {
            scope: "sandbox:stead-pip-0a1b2c",
            resource_type: "http",
            decision: "allow",
            resources: ["pypi.org"],
            status: "inactive",
          },
        ],
      }),
    );

    expect(allowedFor(rules, "stead-pip-0a1b2c")).toEqual([
      "*.npmjs.org",
      "archive.ubuntu.com",
      "security.ubuntu.com",
    ]);
  });

  it("reads the hosts sbx refused for a sandbox from its policy log", () => {
    const log = JSON.stringify({
      allowed: [{ sandbox_id: "stead-pip-0a1b2c", host: "ports.ubuntu.com:80", count: 2 }],
      blocked: [
        {
          sandbox_id: "stead-pip-0a1b2c",
          host: "download.docker.com:443",
          proxy_type: "forward",
          rule: "no applicable policies",
          reason: "No matching allow rule (default deny)",
          count: 1,
          first_seen: "2026-11-29T14:42:09.3145551-05:00",
          last_seen: "2026-11-29T14:42:09.3145551-05:00",
        },
      ],
    });

    expect(refusedConnectionsIn(log)).toEqual([
      {
        host: "download.docker.com:443",
        reason: "No matching allow rule (default deny)",
        count: 1,
        firstAt: "2026-11-29T14:42:09.3145551-05:00",
        lastAt: "2026-11-29T14:42:09.3145551-05:00",
      },
    ]);
  });

  it("refuses to guess at output it cannot read", () => {
    expect(() => policyRulesIn("POLICY  SOURCE  APPLIES TO  SUMMARY")).toThrow(UnreadableSbxOutput);
    expect(() => healthIn("No sandboxes found\n", "stead-pip-0a1b2c")).toThrow(UnreadableSbxOutput);
  });
});
