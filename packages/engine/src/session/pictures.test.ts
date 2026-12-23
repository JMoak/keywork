import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it } from "vitest";
import { imageParts } from "../images.ts";
import type { ImagePart } from "../messages.ts";
import { pngOf } from "../testing/index.ts";
import { PictureStore, pictureDirFor } from "./pictures.ts";

const tempDir = scratchDirs("keywork-pictures-");

async function beside(name = "1-0001-1"): Promise<PictureStore> {
  return PictureStore.beside(join(await tempDir(), `${name}.jsonl`));
}

function picture(bytes: number, filledWith = 7): ImagePart {
  const [part] = imageParts([pngOf(bytes, filledWith)]);
  if (part === undefined) throw new Error("no picture");
  return part;
}

describe("PictureStore", () => {
  it("keeps a picture once, in the log's own folder, under the name its bytes give it", async () => {
    const pictures = await beside();
    const window = picture(4096);

    const kept = await pictures.keep(window);
    const again = await pictures.keep({ ...window });

    expect(pictures.dir).toBe(pictureDirFor(join(pictures.dir, "..", "1-0001-1.jsonl")));
    expect(again).toEqual(kept);
    expect(kept).toEqual({ type: "image", mediaType: "image/png", bytes: 4096, id: kept.id });
    expect(await readdir(pictures.dir)).toEqual([`${kept.id}.png`]);
    expect((await readFile(join(pictures.dir, `${kept.id}.png`))).toString("base64")).toBe(
      window.data,
    );
    expect(await pictures.load(kept)).toEqual(window);
    expect(pictures.loadNow(kept)).toEqual(window);
  });

  it("answers nothing for a picture whose file is gone, cut short or never was", async () => {
    const pictures = await beside();
    const kept = await pictures.keep(picture(4096));
    const path = join(pictures.dir, `${kept.id}.png`);

    await writeFile(path, "cut short");
    expect(await pictures.load(kept)).toBeUndefined();
    expect(pictures.loadNow(kept)).toBeUndefined();
    expect(await pictures.holds(kept)).toBe(false);

    await pictures.drop(kept);
    expect(await pictures.bytes(kept)).toBeUndefined();
    expect(await pictures.load({ ...kept, id: "f".repeat(32) })).toBeUndefined();
  });

  it("never reaches outside its folder, whatever a reference claims to be called", async () => {
    const pictures = await beside();
    const outside = join(pictures.dir, "..", "notes.png");
    await writeFile(outside, "the keeper's own file");
    const kept = await pictures.keep(picture(64));

    for (const id of ["../notes", "..\\notes", `${kept.id}/../../notes`, ""]) {
      const claimed = { ...kept, id };
      expect(pictures.path(claimed)).toBeUndefined();
      await pictures.drop(claimed);
      expect(await pictures.load(claimed)).toBeUndefined();
    }
    await pictures.remove();

    expect(await readFile(outside, "utf8")).toBe("the keeper's own file");
    expect(existsSync(pictures.dir)).toBe(false);
  });

  it("copies a picture into another conversation's folder and leaves its own", async () => {
    const pictures = await beside("1-0001-1");
    const branch = await beside("2-0001-1");
    const kept = await pictures.keep(picture(4096));

    await pictures.copyTo(branch, kept);
    await pictures.copyTo(branch, { ...kept, id: "0".repeat(32) });
    await branch.drop(kept);

    expect(await pictures.holds(kept)).toBe(true);
    expect(await branch.holds(kept)).toBe(false);
  });
});
