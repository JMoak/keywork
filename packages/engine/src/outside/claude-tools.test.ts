import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toolScope } from "../tools/confine.ts";
import { resultOf } from "./claude-forms.ts";
import { callOf } from "./claude-tools.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "keywork-claude-tools-"));
});

afterEach(() => rm(dir, { recursive: true, force: true }));

describe("what a change of the program's looks like before it is made", () => {
  it("shows the whole file as it will be, and keeps the line ends it has", async () => {
    await writeFile(join(dir, "a.md"), "one\r\ntwo\r\none\r\n");
    const input = { file_path: join(dir, "a.md"), old_string: "one\n", new_string: "$& 1\n" };
    expect(await previewed("Edit", { ...input, replace_all: true })).toMatchObject({
      path: "a.md",
      before: "one\r\ntwo\r\none\r\n",
      after: "$& 1\r\ntwo\r\n$& 1\r\n",
    });
  });

  it("still shows the words of an edit it cannot place", async () => {
    await writeFile(join(dir, "a.md"), "something else\n");
    const input = { file_path: "a.md", old_string: "one", new_string: "two" };
    expect(await previewed("Edit", input)).toMatchObject({ before: "one", after: "two" });
  });

  it("shows the cell of a notebook and not the notebook", async () => {
    const cells = [{ id: "x", source: ["a = 1\n", "b = 2"] }, { source: "c = 3" }];
    await writeFile(join(dir, "n.ipynb"), JSON.stringify({ cells }));
    const input = { notebook_path: "n.ipynb", new_source: "d = 4" };
    expect(await previewed("NotebookEdit", { ...input, cell_id: "x" })).toMatchObject({
      path: "n.ipynb",
      before: "a = 1\nb = 2",
      after: "d = 4",
    });
    const removed = { ...input, cell_id: "cell-1", edit_mode: "delete" };
    expect(await previewed("NotebookEdit", removed)).toMatchObject({ before: "c = 3", after: "" });
  });
});

describe("the names its tools go by here", () => {
  it.each([
    ["WebSearch", "web_search", false],
    ["CronCreate", "cron_create", true],
    ["mcp__google_calendar__add_event", "google_calendar__add_event", true],
    ["SomethingNew", "something_new", true],
  ])("%s is %s", (name, called, changes) => {
    expect(named(name)).toMatchObject({ name: called, changes, arguments: { about: "tea" } });
  });

  function named(name: string) {
    return callOf({ id: "1", name, input: { about: "tea" } }, { scope: toolScope(dir) });
  }
});

it("reads a result of several parts in words", () => {
  const content = [
    { type: "text", text: "found" },
    { type: "tool_reference", tool_name: "WebFetch" },
    { type: "image", source: {} },
  ];
  const { output } = resultOf({ block: { content }, about: {}, notRun: false, command: false });
  expect(output).toBe("found\nWebFetch\n(picture)");
});

function previewed(name: string, input: Record<string, unknown>) {
  return callOf({ id: "1", name, input }, { scope: toolScope(dir) }).preview?.();
}
