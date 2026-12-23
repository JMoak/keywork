import { readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { renameOver } from "@keywork/shared";
import { imageBytes, imageReferenceOf, isImageId, type PictureSource } from "../images.ts";
import type { ImagePart, ImageReference } from "../messages.ts";

/** A conversation's pictures, each a file named by its bytes in one folder beside the log. */
export class PictureStore implements PictureSource {
  constructor(readonly dir: string) {}

  static beside(sessionFile: string): PictureStore {
    return new PictureStore(pictureDirFor(sessionFile));
  }

  async keep(picture: ImagePart): Promise<ImageReference> {
    const reference = imageReferenceOf(picture);
    const path = this.path(reference);
    if (path === undefined || (await this.holds(reference))) return reference;
    await mkdir(this.dir, { recursive: true });
    await writeFile(`${path}.writing`, imageBytes(picture));
    await renameOver(`${path}.writing`, path);
    return reference;
  }

  async load(reference: ImageReference): Promise<ImagePart | undefined> {
    const bytes = await this.bytes(reference);
    return bytes && asPart(reference, bytes);
  }

  loadNow(reference: ImageReference): ImagePart | undefined {
    const path = this.path(reference);
    const bytes = path === undefined ? undefined : whole(reference, readNow(path));
    return bytes && asPart(reference, bytes);
  }

  async bytes(reference: ImageReference): Promise<Buffer | undefined> {
    const path = this.path(reference);
    if (path === undefined) return undefined;
    return whole(reference, await readFile(path).catch(() => undefined));
  }

  async holds(reference: ImageReference): Promise<boolean> {
    const path = this.path(reference);
    if (path === undefined) return false;
    const kept = await stat(path).catch(() => undefined);
    return kept?.size === reference.bytes;
  }

  async copyTo(other: PictureStore, reference: ImageReference): Promise<void> {
    const from = this.path(reference);
    const to = other.path(reference);
    if (from === undefined || to === undefined || (await other.holds(reference))) return;
    await mkdir(other.dir, { recursive: true });
    await copyFile(from, to).catch(() => undefined);
  }

  async drop(reference: ImageReference): Promise<void> {
    const path = this.path(reference);
    if (path !== undefined) await unlink(path).catch(() => undefined);
  }

  remove(): Promise<void> {
    return rm(this.dir, { recursive: true, force: true });
  }

  /** Nothing but an id of the engine's own making names a file, so no path leaves the folder. */
  path({ id, mediaType }: ImageReference): string | undefined {
    return isImageId(id) ? join(this.dir, `${id}.${extensions[mediaType] ?? "bin"}`) : undefined;
  }
}

export function pictureDirFor(sessionFile: string): string {
  const stem = basename(sessionFile).replace(/\.jsonl$/, "");
  return join(dirname(sessionFile), `${stem}.pictures`);
}

const extensions: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function asPart({ mediaType }: ImageReference, bytes: Buffer): ImagePart {
  return { type: "image", mediaType, data: bytes.toString("base64") };
}

function whole(reference: ImageReference, bytes: Buffer | undefined): Buffer | undefined {
  return bytes?.byteLength === reference.bytes ? bytes : undefined;
}

function readNow(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
}
