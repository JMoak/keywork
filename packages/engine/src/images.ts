import { createHash } from "node:crypto";
import { z } from "zod";
import { formatReference } from "./inference/references.ts";
import {
  carriesItsBytes,
  type ImagePart,
  type ImageReference,
  isImageReference,
  type Message,
  type Part,
  type ServedMessage,
  type ServedPart,
} from "./messages.ts";
import type { Provider } from "./provider.ts";
import type { ContextEditEntry, MessageEntry, SessionEntry } from "./session/entries.ts";

export const imageMediaTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

export type ImageMediaType = (typeof imageMediaTypes)[number];

export const mostImages = 8;

export const largestImageBytes = 5 * 1024 * 1024;

const sentImage = z
  .strictObject(
    {
      mediaType: z.enum(imageMediaTypes, `needs a mediaType of ${listed(imageMediaTypes)}`),
      data: z
        .string(needsBase64())
        .refine(isBase64, needsBase64())
        .describe(
          "The picture's bytes in base64 with no `data:` prefix, at most 5 MiB once decoded",
        ),
    },
    "must be { mediaType, data } and nothing else",
  )
  .refine(({ data }) => decodedBytes(data) <= largestImageBytes, "is larger than 5 MiB")
  .refine(isWhatItSays, "is not the kind of picture its mediaType says");

export const sentImages = z
  .array(sentImage, "images must be a list of { mediaType, data }")
  .max(mostImages, `a message takes at most ${mostImages} pictures`);

export interface SentImage {
  mediaType: ImageMediaType;
  data: string;
}

const { $schema: _dialect, ...sentImagesJsonSchema } = z.toJSONSchema(sentImages);

export { sentImagesJsonSchema };

export type ImagesSent = { images: ImagePart[] } | { refused: string };

export function imagesSent(value: unknown): ImagesSent {
  if (value === undefined) return { images: [] };
  const sent = sentImages.safeParse(value);
  return sent.success ? { images: imageParts(sent.data) } : { refused: firstProblemIn(sent.error) };
}

export function imageParts(sent: readonly SentImage[] = []): ImagePart[] {
  return sent.map(({ mediaType, data }) => ({ type: "image", mediaType, data }));
}

export function imagesRefusedBy(provider: Provider): string | undefined {
  if (takesImages(provider)) return undefined;
  return `${nameOf(provider)} takes no pictures here, so nothing was sent; send the message without them, or choose a model that takes pictures.`;
}

export function takesImages(provider: Provider): boolean {
  return provider.capabilities?.input.includes("image") !== false;
}

export const pictureUnseen = "[A picture was here. This model cannot see pictures.]";

export const pictureMissing = "[A picture was here. Its file is missing.]";

export const pictureLeftOut = "[A picture was here.]";

export function withPicturesNoted(message: Message, note: string): Message {
  if (!message.parts.some(isImage)) return message;
  const said: Part = { type: "text", text: note };
  return { ...message, parts: message.parts.map((part) => (isImage(part) ? said : part)) };
}

/** Where a conversation's pictures are kept, for whatever must send one to a model. */
export interface PictureSource {
  load(reference: ImageReference): Promise<ImagePart | undefined>;
}

export async function withPicturesLoaded(
  message: Message,
  pictures: PictureSource | undefined,
): Promise<Message> {
  if (!message.parts.some(isImageReference)) return message;
  const loaded = (part: Part): Part | Promise<Part> =>
    isImageReference(part) ? loadedOrMissing(part, pictures) : part;
  return { ...message, parts: await Promise.all(message.parts.map(loaded)) };
}

export function imageReferenceOf(part: ImagePart | ImageReference): ImageReference {
  if (!carriesItsBytes(part)) return part;
  const known = references.get(part);
  if (known !== undefined) return known;
  const bytes = imageBytes(part);
  const reference: ImageReference = {
    type: "image",
    mediaType: part.mediaType,
    bytes: bytes.byteLength,
    id: createHash("sha256").update(bytes).digest("hex").slice(0, imageIdLength),
  };
  references.set(part, reference);
  return reference;
}

export function imageReferencesIn(message: Message): ImageReference[] {
  return message.parts.flatMap((part) => (part.type === "image" ? [imageReferenceOf(part)] : []));
}

export function servedMessage(message: Message): ServedMessage {
  return { ...message, parts: message.parts.map(servedPart) };
}

export function servedPart(part: Part): ServedPart {
  return part.type === "image" ? imageReferenceOf(part) : part;
}

export type ServedEntry =
  | Exclude<SessionEntry, MessageEntry | ContextEditEntry>
  | (Omit<MessageEntry, "message"> & { message: ServedMessage })
  | (Omit<ContextEditEntry, "replacement"> & { replacement: string | ServedPart[] | null });

export function servedEntry(entry: SessionEntry): ServedEntry {
  if (entry.type === "message") return { ...entry, message: servedMessage(entry.message) };
  if (entry.type !== "context_edit") return entry;
  const { replacement } = entry;
  const served = typeof replacement === "string" ? replacement : replacement?.map(servedPart);
  return { ...entry, replacement: served ?? null };
}

export function imageAmong(
  messages: Iterable<Message>,
  id: string,
): ImagePart | ImageReference | undefined {
  if (!isImageId(id)) return undefined;
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "image" && imageReferenceOf(part).id === id) return part;
    }
  }
  return undefined;
}

export function imageBytes(part: ImagePart): Buffer {
  return Buffer.from(part.data, "base64");
}

export function isImageId(id: string): boolean {
  return /^[a-f0-9]{32}$/.test(id);
}

async function loadedOrMissing(
  reference: ImageReference,
  pictures: PictureSource | undefined,
): Promise<Part> {
  return (await pictures?.load(reference)) ?? { type: "text", text: pictureMissing };
}

function isImage(part: Part): boolean {
  return part.type === "image";
}

const imageIdLength = 32;

const references = new WeakMap<ImagePart, ImageReference>();

function nameOf({ name, modelId }: Provider): string {
  return modelId === undefined ? name : formatReference({ provider: name, model: modelId });
}

function needsBase64(): string {
  return "needs its bytes in data as base64, with no data: prefix";
}

function isBase64(data: string): boolean {
  return data.length > 0 && data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data);
}

function decodedBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor(((data.length - padding) * 3) / 4);
}

function isWhatItSays({ mediaType, data }: SentImage): boolean {
  return signatures[mediaType](Buffer.from(data.slice(0, signatureChars), "base64"));
}

const signatureChars = 16;

const signatures: Readonly<Record<ImageMediaType, (head: Buffer) => boolean>> = {
  "image/png": (head) => startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/jpeg": (head) => startsWith(head, [0xff, 0xd8, 0xff]),
  "image/gif": (head) => ["GIF87a", "GIF89a"].includes(head.toString("latin1", 0, 6)),
  "image/webp": (head) =>
    head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP",
};

function startsWith(head: Buffer, signature: readonly number[]): boolean {
  return signature.every((byte, at) => head[at] === byte);
}

function firstProblemIn({ issues }: z.ZodError): string {
  const [issue] = issues;
  if (issue === undefined) return "images must be a list of { mediaType, data }";
  const [index] = issue.path;
  return typeof index === "number" ? `picture ${index + 1} ${issue.message}` : issue.message;
}

function listed(words: readonly string[]): string {
  return `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`;
}
