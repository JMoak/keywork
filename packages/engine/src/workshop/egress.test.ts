import { describe, expect, it } from "vitest";
import { type EgressRule, patternCovers, planSbxEgress } from "./egress.ts";
import { parseWorkshopSpec, workshopSpecSchema } from "./spec.ts";

const balancedDefaults = ["*.googleapis.com", "*.npmjs.org", "api.anthropic.com"];

function rulesOf(egress: unknown): readonly EgressRule[] {
  return workshopSpecSchema.parse({ creature: "pip", substrate: "sbx", egress }).egress;
}

function plan(rules: readonly EgressRule[], inherited: readonly string[]) {
  return planSbxEgress("stead-pip", { rules, everyday: [] }, inherited);
}

describe("egress rendered to sbx policy", () => {
  it("starts from deny-all: a creature that names no host is allowed none", () => {
    expect(plan([], [])).toMatchObject({ commands: [], readable: [], conflicts: [] });
  });

  it("denies every inherited allow for this sandbox, so no wildcard survives", () => {
    const rules = rulesOf([{ host: "pypi.org" }, { host: "api.openai.com", methods: "any" }]);

    const planned = plan(rules, balancedDefaults);

    expect(planned.conflicts).toEqual([]);
    expect(planned.commands).toEqual([
      [
        ...["policy", "allow", "network", "--sandbox", "stead-pip", "pypi.org"],
        ...["--method", "GET,HEAD,OPTIONS"],
      ],
      [
        ...["policy", "allow", "network", "--sandbox", "stead-pip", "api.openai.com"],
        ...["--method", "ANY"],
      ],
      [
        ...["policy", "deny", "network", "--sandbox", "stead-pip"],
        "*.googleapis.com,*.npmjs.org,api.anthropic.com",
      ],
    ]);
    expect(planned.readable).toEqual(["pypi.org", "api.openai.com"]);
  });

  it("narrows an inherited wildcard that covers a wanted host instead of refusing it", () => {
    const planned = plan(rulesOf([{ host: "api.github.com" }]), ["*.github.com"]);
    const denied = planned.rules.filter((rule) => rule.decision === "deny" && !rule.methods);

    expect(planned.conflicts).toEqual([]);
    expect(denied.map((rule) => rule.resource)).toEqual([
      "[!a]*.github.com",
      "a.github.com",
      "a[!p]*.github.com",
      "ap.github.com",
      "ap[!i]*.github.com",
      "api?*.github.com",
    ]);
  });

  it("treats an inherited exact host as a conflict, since an inherited rule opens every port", () => {
    const fewerMethods = plan(rulesOf([{ host: "api.anthropic.com" }]), ["api.anthropic.com"]);
    const anyMethod = plan(rulesOf([{ host: "api.anthropic.com", methods: "any" }]), [
      "api.anthropic.com",
    ]);

    expect(fewerMethods.conflicts).toHaveLength(1);
    expect(anyMethod.conflicts).toHaveLength(1);
  });

  it("opens non-HTTP TCP only through an explicit host and port", () => {
    const planned = plan(rulesOf([{ host: "git.example.com", port: 22 }]), []);

    expect(planned.commands).toEqual([
      ["policy", "allow", "network", "--sandbox", "stead-pip", "git.example.com:22"],
    ]);
  });

  it.each([
    ["a wildcard", "*.example.com", "wildcards never reach a workshop's egress"],
    ["a scheme", "https://example.com", "a bare DNS name"],
    ["an address", "10.1.2.3", "a bare DNS name"],
    [
      "this machine, which sbx maps to its loopback",
      "host.docker.internal",
      "never reaches the machine",
    ],
  ])("refuses %s in a creature's egress", (_what, host, message) => {
    const parsed = parseWorkshopSpec({ creature: "pip", substrate: "sbx", egress: [{ host }] });

    expect(parsed).toEqual({ invalid: expect.stringContaining(message) });
  });

  it("refuses a port rule that also names methods", () => {
    const parsed = parseWorkshopSpec({
      creature: "pip",
      substrate: "sbx",
      egress: [{ host: "git.example.com", port: 22, methods: ["GET"] }],
    });

    expect(parsed).toEqual({ invalid: expect.stringContaining("carries no methods") });
  });

  it("matches inherited patterns the way sbx host wildcards read", () => {
    expect(patternCovers("*.github.com", "api.github.com")).toBe(true);
    expect(patternCovers("*.github.com", "github.com")).toBe(false);
    expect(patternCovers("**", "anything.example")).toBe(true);
    expect(patternCovers("myhost:22", "myhost")).toBe(true);
  });
});
