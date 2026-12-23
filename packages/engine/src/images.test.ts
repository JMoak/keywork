import { describe, expect, it } from "vitest";
import {
  imageAmong,
  imageParts,
  imageReferenceOf,
  imagesRefusedBy,
  imagesSent,
  largestImageBytes,
  type SentImage,
  servedMessage,
} from "./images.ts";
import { promptMessage } from "./messages.ts";
import { pngOf } from "./testing/index.ts";

describe("pictures a request carries", () => {
  it("takes up to eight of the four kinds, each up to 5 MiB", () => {
    const kinds: SentImage[] = [
      pngOf(),
      { mediaType: "image/jpeg", data: startingWith([0xff, 0xd8, 0xff, 0xe0]) },
      { mediaType: "image/gif", data: Buffer.from("GIF89a-and-the-rest").toString("base64") },
      { mediaType: "image/webp", data: Buffer.from("RIFF0000WEBPVP8 ").toString("base64") },
    ];
    expect(imagesSent(undefined)).toEqual({ images: [] });
    expect(imagesSent([...kinds, ...kinds])).toEqual({ images: imageParts([...kinds, ...kinds]) });
    expect(imagesSent([pngOf(largestImageBytes)])).toMatchObject({ images: [{ type: "image" }] });
  });

  it.each<[string, unknown, string]>([
    [
      "more than eight",
      Array.from({ length: 9 }, () => pngOf()),
      "a message takes at most 8 pictures",
    ],
    ["one byte over 5 MiB", [pngOf(largestImageBytes + 1)], "picture 1 is larger than 5 MiB"],
    [
      "a kind that is not taken",
      [pngOf(), { ...pngOf(), mediaType: "image/bmp" }],
      "picture 2 needs a mediaType of image/png, image/jpeg, image/gif or image/webp",
    ],
    [
      "bytes that are not the kind they are sent as",
      [{ ...pngOf(), mediaType: "image/jpeg" }],
      "picture 1 is not the kind of picture its mediaType says",
    ],
    [
      "a data: address in place of base64",
      [{ mediaType: "image/png", data: `data:image/png;base64,${pngOf().data}` }],
      "picture 1 needs its bytes in data as base64, with no data: prefix",
    ],
    [
      "a field a picture does not have",
      [{ ...pngOf(), name: "window.png" }],
      "picture 1 must be { mediaType, data } and nothing else",
    ],
    ["something that is no list", { 0: pngOf() }, "images must be a list of { mediaType, data }"],
  ])("refuses %s in one sentence", (_what, sent, sentence) => {
    expect(imagesSent(sent)).toEqual({ refused: sentence });
  });
});

describe("a picture told to a reader", () => {
  it("is its kind, its size and an id of its own, and never its bytes", () => {
    const [window, other] = imageParts([pngOf(4096), pngOf(100)]);
    if (window === undefined || other === undefined) throw new Error("no pictures");
    const told = servedMessage(promptMessage("look", [window, other, { ...window }]));

    const [words, first, second, again] = told.parts;
    expect(words).toEqual({ type: "text", text: "look" });
    expect(first).toEqual({
      type: "image",
      mediaType: "image/png",
      bytes: 4096,
      id: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
    expect(second).toMatchObject({ bytes: 100 });
    expect(again).toEqual(first);
    expect(second).not.toMatchObject({ id: imageReferenceOf(window).id });
    expect(JSON.stringify(told)).not.toContain(window.data.slice(0, 64));
  });

  it("is found again by that id among the messages that hold it, and by no other word", () => {
    const [window] = imageParts([pngOf(4096)]);
    if (window === undefined) throw new Error("no picture");
    const held = [promptMessage("", [window])];
    expect(held[0]?.parts).toEqual([window]);
    expect(imageAmong(held, imageReferenceOf(window).id)).toBe(window);
    expect(imageAmong(held, "0".repeat(32))).toBeUndefined();
    expect(imageAmong(held, "../../etc")).toBeUndefined();
  });
});

describe("a model that takes no pictures", () => {
  const stream = async function* () {};

  it("is named in the one sentence the keeper is shown", () => {
    const textOnly = { input: ["text"], toolCalls: true } as const;
    expect(
      imagesRefusedBy({ name: "house", modelId: "small", capabilities: textOnly, stream }),
    ).toBe(
      "house/small takes no pictures here, so nothing was sent; send the message without them, or choose a model that takes pictures.",
    );
  });

  it("is not assumed of a model that says it takes them, or says nothing", () => {
    const seeing = { input: ["text", "image"], toolCalls: true } as const;
    expect(imagesRefusedBy({ name: "house", capabilities: seeing, stream })).toBeUndefined();
    expect(imagesRefusedBy({ name: "house", stream })).toBeUndefined();
  });
});

function startingWith(bytes: readonly number[]): string {
  return Buffer.from([...bytes, ...Array.from({ length: 32 }, () => 1)]).toString("base64");
}
