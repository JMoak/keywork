import { describe, expect, it, vi } from "vitest";
import {
  encodeLine,
  type LineFloodError,
  LineReader,
  PeerRefusalError,
  PeerSilentError,
  RequestPeer,
} from "./lines.ts";

describe("LineReader", () => {
  it("puts a message together from half lines and passes over what is not a message", () => {
    const heard: unknown[] = [];
    const reader = new LineReader((message) => heard.push(message), vi.fn());
    for (const chunk of ['{"a":', '1}\nnot json\n\n{"b"', ":2}\r\n", '{"c":3'])
      reader.receive(chunk);
    expect(heard).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("gives up once on a line that never ends, and takes nothing after it", () => {
    const heard: unknown[] = [];
    const floods: LineFloodError[] = [];
    const reader = new LineReader(
      (message) => heard.push(message),
      (flood) => floods.push(flood),
      8,
    );
    for (const chunk of ["12345", "67890", '\n{"a":1}\n']) reader.receive(chunk);
    expect(floods).toHaveLength(1);
    expect(heard).toEqual([]);
  });
});

describe("encodeLine", () => {
  it("never sends half of a surrogate pair, wherever the text was cut", () => {
    const line = encodeLine({ text: "whole 🌲 cut \ud83c", list: ["\udf32 tail"] });
    expect(JSON.parse(line)).toEqual({ text: "whole 🌲 cut \ufffd", list: ["\ufffd tail"] });
    expect(line.endsWith("}\n")).toBe(true);
  });
});

describe("RequestPeer", () => {
  it("keeps the two directions apart when both use the same number", async () => {
    const { peer, sent } = peerThat({ asked: async () => "yes" });
    const answer = peer.request("ours", {});
    peer.take({ id: 1, method: "theirs", params: {} });
    await vi.waitFor(() => expect(sent).toContainEqual({ id: 1, result: "yes" }));
    peer.take({ id: 1, result: "done" });
    await expect(answer).resolves.toBe("done");
  });

  it("answers a request it does not know with an error, so nobody waits for ever", async () => {
    const { peer, sent } = peerThat({ asked: () => undefined });
    peer.take({ id: 0, method: "attestation/generate" });
    await vi.waitFor(() => expect(sent).toMatchObject([{ id: 0, error: { code: -32_601 } }]));
  });

  it("tells a refusal, a silence and an end apart", async () => {
    const { peer } = peerThat({});
    const refused = peer.request("a", {});
    peer.take({ id: 1, error: { message: "no such thread" } });
    await expect(refused).rejects.toEqual(new PeerRefusalError("a", "no such thread"));
    await expect(peer.request("b", {}, 1)).rejects.toBeInstanceOf(PeerSilentError);
    const cut = peer.request("c", {});
    peer.close(new Error("it ended"));
    await expect(cut).rejects.toThrow("it ended");
    await expect(peer.request("d", {})).rejects.toThrow("it ended");
  });
});

function peerThat({
  asked = () => undefined,
}: Partial<ConstructorParameters<typeof RequestPeer>[1]>) {
  const sent: unknown[] = [];
  const peer = new RequestPeer((message) => sent.push(message), { noticed: vi.fn(), asked });
  return { peer, sent };
}
