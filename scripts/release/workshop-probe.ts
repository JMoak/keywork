import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { withWorkshopKit } from "../../packages/engine/src/workshop/kit.ts";
import { everydayIn, sbxSubstrate } from "../../packages/engine/src/workshop/sbx.ts";
import { workshopSpecSchema } from "../../packages/engine/src/workshop/spec.ts";
import { fakeSbx } from "../../packages/engine/src/workshop/testing.ts";

const sbx = fakeSbx({ version: "999.0.0" });
const observed: string[] = [];
const directories = new Set<string>();
const substrate = sbxSubstrate({
  stateDir: join(process.cwd(), "state"),
  pause: async () => undefined,
  run: async (invocation) => {
    const { args } = invocation;
    if (args.includes("create")) {
      const path = args[args.indexOf("--kit-arg") + 2];
      if (!path) throw new Error("missing kit");
      const root = basename(path) === "again" ? dirname(path) : path;
      directories.add(root);
      observed.push(readFileSync(join(path, "spec.yaml"), "utf8"));
      if (basename(path) !== "again")
        observed.push(readFileSync(join(path, "everyday.json"), "utf8"));
    }
    return sbx.run(invocation);
  },
});
const spec = workshopSpecSchema.parse({ creature: "pip", substrate: "sbx" });
const made = await substrate.create(spec);
if (!substrate.share) throw new Error("no remake");
await substrate.share(made, spec, []);
const supplied = join(process.cwd(), "state");
const chosen = await withWorkshopKit(supplied, async (path) => path);
if (chosen !== supplied || !existsSync(supplied))
  throw new Error("explicit kit directory was replaced or removed");
const failure = new Error("test failure");
try {
  await withWorkshopKit(undefined, async (path) => {
    directories.add(path);
    throw failure;
  });
} catch (cause) {
  if (cause !== failure) throw cause;
}
if ([...directories].some((path) => existsSync(path))) throw new Error("kit retained after use");
console.log(JSON.stringify({ observed, everyday: await everydayIn() }));
