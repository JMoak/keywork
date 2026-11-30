import { z } from "zod";

export const httpMethods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

export type HttpMethod = (typeof httpMethods)[number];

export const generalWebMethods: readonly HttpMethod[] = ["GET", "HEAD", "OPTIONS"];

export const sendingMethods = ["POST", "PUT", "PATCH", "DELETE", "TRACE"] as const;

export const gitFetchPath = "/**/git-upload-pack";

export const gitPushAdvertisement = { path: "/**/info/refs", query: "service=git-receive-pack" };

export const notGitFetchPath = `/**/{${notSegment("git-upload-pack").join(",")}}`;

export type EgressRule =
  | { readonly host: string; readonly methods: "any" | readonly HttpMethod[] }
  | { readonly host: string; readonly port: number };

export interface EverydayHost {
  readonly host: string;
  readonly for: string;
}

export interface ReachAnswers {
  readonly reads: readonly string[];
  readonly sends: readonly string[];
}

export interface WantedReach {
  readonly rules: readonly EgressRule[];
  readonly everyday: readonly EverydayHost[];
  readonly answers?: ReachAnswers | undefined;
}

export interface PlannedRule {
  readonly decision: "allow" | "deny";
  readonly resource: string;
  readonly methods?: readonly string[];
  readonly path?: string;
  readonly query?: string;
}

export interface EgressPlan {
  readonly rules: readonly PlannedRule[];
  readonly commands: readonly (readonly string[])[];
  readonly readable: readonly string[];
  readonly conflicts: readonly string[];
  readonly conflicting: readonly { readonly host: string; readonly rule: string }[];
}

const hostnamePattern =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export const egressHost = z
  .string()
  .transform((host) => host.trim().toLowerCase())
  .refine((host) => !host.includes("*"), {
    message: "wildcards never reach a workshop's egress; name each host",
  })
  .refine((host) => hostnamePattern.test(host), {
    message: "a host is a bare DNS name such as api.github.com, with no scheme, port or path",
  })
  .refine((host) => !thisMachine.test(host), {
    message:
      "a workshop never reaches the machine it runs on; names under .internal or .localhost are refused",
  });

const thisMachine = /(^|\.)(internal|localhost)$/;

export function isAskableHost(host: string): boolean {
  return hostnamePattern.test(host) && !thisMachine.test(host);
}

export const egressRuleSchema = z
  .strictObject({
    host: egressHost,
    port: z
      .number()
      .int()
      .min(1)
      .max(65_535)
      .optional()
      .describe("Non-HTTP TCP such as SSH on 22, opened only by an explicit host:port (RUN-006)."),
    methods: z
      .union([z.literal("any"), z.array(z.enum(httpMethods)).min(1)])
      .optional()
      .describe("General web egress is GET, HEAD and OPTIONS unless a rule names more (RUN-031)."),
  })
  .refine((rule) => rule.port === undefined || rule.methods === undefined, {
    message: "a port rule is plain TCP and carries no methods",
  })
  .transform(
    (rule): EgressRule =>
      rule.port === undefined
        ? { host: rule.host, methods: rule.methods ?? generalWebMethods }
        : { host: rule.host, port: rule.port },
  );

interface HttpWant {
  methods: Set<string> | "ANY";
  reads: boolean;
  own: boolean;
}

export function planSbxEgress(
  sandbox: string,
  wanted: WantedReach,
  inherited: readonly string[],
): EgressPlan {
  const http = httpWants(wanted);
  const ports = wanted.rules.flatMap((rule) => ("port" in rule ? [rule] : []));
  const rules: PlannedRule[] = [];
  for (const [host, want] of http) rules.push(...allowsFor(host, want));
  for (const rule of ports) rules.push({ decision: "allow", resource: resourceOf(rule) });
  const conflicting: { host: string; rule: string }[] = [];
  const unreachable = new Set<string>();
  for (const resource of unique(inherited)) {
    const covered = coveredBy(resource, http, ports);
    if (covered.length === 0) {
      rules.push({ decision: "deny", resource });
      continue;
    }
    const narrowed = narrowedDenies(resource, covered);
    if (narrowed !== undefined) {
      rules.push(...narrowed.map((pattern) => ({ decision: "deny" as const, resource: pattern })));
      continue;
    }
    const own = covered.filter((host) => http.get(host)?.own !== false);
    if (own.length > 0) {
      conflicting.push(...own.map((host) => ({ host, rule: resource })));
      continue;
    }
    rules.push({ decision: "deny", resource });
    for (const host of covered) unreachable.add(host);
  }
  for (const [host, want] of http) {
    if (want.methods === "ANY") continue;
    if (!inherited.some((resource) => coversHttp(resource, host))) continue;
    rules.push(...sendDeniesFor(host, want));
  }
  return {
    rules,
    commands: commandsOf(sandbox, rules),
    readable: [...http.keys()].filter((host) => !unreachable.has(host)),
    conflicts: conflicting.map(
      ({ host, rule }) =>
        `${host} is also allowed by the inherited rule ${rule}, which opens it on every port, so this workshop could not keep it to the web; remove it with: sbx policy rm network --resource ${rule}`,
    ),
    conflicting,
  };
}

export function ruleKey(rule: PlannedRule): string {
  const methods = rule.methods === undefined ? "" : [...rule.methods].sort().join(",");
  const path = rule.methods === undefined ? "" : (rule.path ?? "/**");
  return [rule.decision, rule.resource.toLowerCase(), methods, path, rule.query ?? ""].join(" ");
}

export function commandsOf(sandbox: string, rules: readonly PlannedRule[]): string[][] {
  const groups = new Map<string, { rule: PlannedRule; resources: string[] }>();
  for (const rule of rules) {
    const shape = ruleKey({ ...rule, resource: "" });
    const group = groups.get(shape) ?? { rule, resources: [] };
    if (!group.resources.includes(rule.resource)) group.resources.push(rule.resource);
    groups.set(shape, group);
  }
  return [...groups.values()].map(({ rule, resources }) => [
    ...["policy", rule.decision, "network", "--sandbox", sandbox, resources.join(",")],
    ...(rule.methods === undefined ? [] : ["--method", rule.methods.join(",")]),
    ...(rule.path === undefined ? [] : ["--path", rule.path]),
    ...(rule.query === undefined ? [] : ["--query", rule.query]),
  ]);
}

export function resourceOf(rule: EgressRule): string {
  return "port" in rule ? `${rule.host}:${rule.port}` : rule.host;
}

export function patternCovers(pattern: string, host: string): boolean {
  const resource = withoutPort(pattern.toLowerCase());
  const target = withoutPort(host.toLowerCase());
  if (resource === "*" || resource === "**") return true;
  if (resource.startsWith("**.")) {
    return target === resource.slice(3) || target.endsWith(resource.slice(2));
  }
  if (resource.startsWith("*.")) {
    const parent = resource.slice(2);
    return target.endsWith(`.${parent}`) && !target.slice(0, -parent.length - 1).includes(".");
  }
  return resource === target;
}

function httpWants(wanted: WantedReach): Map<string, HttpWant> {
  const wants = new Map<string, HttpWant>();
  const want = (host: string, methods: readonly string[] | "ANY", reads: boolean, own: boolean) => {
    const found = wants.get(host) ?? { methods: new Set<string>(), reads: false, own: false };
    if (methods === "ANY" || found.methods === "ANY") found.methods = "ANY";
    else for (const method of methods) found.methods.add(method);
    found.reads ||= reads;
    found.own ||= own;
    wants.set(host, found);
  };
  for (const { host } of wanted.everyday) want(host, generalWebMethods, true, false);
  for (const host of wanted.answers?.reads ?? []) want(host, generalWebMethods, true, false);
  for (const host of wanted.answers?.sends ?? []) want(host, "ANY", true, false);
  for (const rule of wanted.rules) {
    if ("port" in rule) continue;
    want(rule.host, rule.methods === "any" ? "ANY" : rule.methods, false, true);
  }
  return wants;
}

function allowsFor(host: string, want: HttpWant): PlannedRule[] {
  if (want.methods === "ANY") return [{ decision: "allow", resource: host, methods: ["ANY"] }];
  const methods = [...want.methods];
  const rules: PlannedRule[] = [{ decision: "allow", resource: host, methods }];
  if (!want.reads || want.methods.has("POST")) return rules;
  return [
    ...rules,
    { decision: "allow", resource: host, methods: ["POST"], path: gitFetchPath },
    { decision: "deny", resource: host, methods: ["GET"], ...gitPushAdvertisement },
  ];
}

function sendDeniesFor(host: string, want: HttpWant): PlannedRule[] {
  if (want.methods === "ANY") return [];
  const allowed = want.methods;
  const fetches = want.reads && !allowed.has("POST");
  const refused = sendingMethods.filter(
    (method) => !allowed.has(method) && !(fetches && method === "POST"),
  );
  return [
    ...(refused.length === 0
      ? []
      : [{ decision: "deny" as const, resource: host, methods: refused }]),
    ...(fetches
      ? [
          { decision: "deny" as const, resource: host, methods: ["POST"], path: notGitFetchPath },
          { decision: "deny" as const, resource: host, methods: ["POST"], path: "/" },
        ]
      : []),
  ];
}

function coveredBy(
  resource: string,
  http: ReadonlyMap<string, HttpWant>,
  ports: readonly Extract<EgressRule, { port: number }>[],
): string[] {
  const port = portOf(resource);
  return [
    ...[...http.keys()].filter((host) => coversHttp(resource, host)),
    ...ports
      .filter(
        (rule) => (port === undefined || port === rule.port) && patternCovers(resource, rule.host),
      )
      .map(resourceOf),
  ];
}

function coversHttp(resource: string, host: string): boolean {
  const port = portOf(resource);
  return (port === undefined || port === 80 || port === 443) && patternCovers(resource, host);
}

function narrowedDenies(resource: string, covered: readonly string[]): string[] | undefined {
  const pattern = withoutPort(resource.toLowerCase());
  const names = unique(covered.map((host) => withoutPort(host)));
  if (!/[*?[]/.test(pattern)) return portOf(resource) === undefined ? undefined : [];
  if (pattern === "**" || pattern === "*") return belowExcept("", names);
  if (pattern.startsWith("**.") && !/[*?[]/.test(pattern.slice(3))) {
    const parent = pattern.slice(3);
    return [...(names.includes(parent) ? [] : [parent]), ...belowExcept(parent, names)];
  }
  if (pattern.startsWith("*.") && !/[*?[]/.test(pattern.slice(2))) {
    const parent = pattern.slice(2);
    const labels = names.map((name) => name.slice(0, -parent.length - 1));
    return labelsExcept(labels).map((label) => `${label}.${parent}`);
  }
  return undefined;
}

function belowExcept(parent: string, names: readonly string[]): string[] {
  const under = (label: string) => (parent === "" ? label : `${label}.${parent}`);
  const deep = (label: string) => `**.${under(label)}`;
  const below = names.filter((name) => name !== parent);
  if (below.length === 0) return [parent === "" ? "**" : `**.*.${parent}`];
  const byLabel = new Map<string, string[]>();
  for (const name of below) {
    const rest = parent === "" ? name : name.slice(0, -parent.length - 1);
    const label = rest.slice(rest.lastIndexOf(".") + 1);
    byLabel.set(label, [...(byLabel.get(label) ?? []), name]);
  }
  return [
    ...labelsExcept([...byLabel.keys()]).map(deep),
    ...[...byLabel].flatMap(([label, inside]) => {
      const child = under(label);
      return [...(inside.includes(child) ? [] : [child]), ...belowExcept(child, inside)];
    }),
  ];
}

function labelsExcept(labels: readonly string[], prefix = ""): string[] {
  const firsts = unique(labels.filter((label) => label !== "").map((label) => label[0] ?? ""));
  if (firsts.length === 0) return [`${prefix}?*`];
  const patterns = [`${prefix}[!${classOf(firsts)}]*`];
  for (const first of firsts) {
    const rest = labels.filter((label) => label.startsWith(first)).map((label) => label.slice(1));
    if (!rest.includes("")) patterns.push(`${prefix}${first}`);
    const longer = rest.filter((label) => label !== "");
    patterns.push(...labelsExcept(longer, `${prefix}${first}`));
  }
  return patterns;
}

function classOf(chars: readonly string[]): string {
  return [...chars].sort((left, right) => (left === "-" ? -1 : right === "-" ? 1 : 0)).join("");
}

function notSegment(segment: string): string[] {
  const suffixes = [...segment].map((_, index) => segment.slice(segment.length - index));
  return [
    `[!${segment[0]}]*`,
    ...suffixes.map((suffix) => `*[!${segment[segment.length - suffix.length - 1]}]${suffix}`),
    `*[!/]${segment}`,
  ];
}

function portOf(resource: string): number | undefined {
  const found = /:(\d+)$/.exec(resource);
  return found === null ? undefined : Number(found[1]);
}

function withoutPort(resource: string): string {
  return resource.replace(/:\d+$/, "");
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
