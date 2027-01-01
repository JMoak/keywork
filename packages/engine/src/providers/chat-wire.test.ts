import { describe, expect, it } from "vitest";
import { type Message, textMessage } from "../messages.ts";
import type { ProviderRequest } from "../provider.ts";
import { toChatRequest } from "./chat-wire.ts";

function request(messages: Message[]): ProviderRequest {
  return { systemPrompt: "", messages, tools: [] };
}

function wireMessages(messages: Message[]): unknown {
  return (toChatRequest(request(messages), "paper-model") as { messages: unknown }).messages;
}

describe("toChatRequest", () => {
  it("maps image parts to image_url data-URL content parts in order", () => {
    const message: Message = {
      role: "user",
      parts: [
        { type: "text", text: "what is this?" },
        { type: "image", mediaType: "image/png", data: "aGVsbG8=" },
      ],
    };
    expect(wireMessages([message])).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
        ],
      },
    ]);
  });

  it("preserves the turn boundary when stopped before the first word", () => {
    const interrupted: Message = {
      role: "assistant",
      parts: [{ type: "visible-thinking", text: "still planning" }],
    };
    const history = [textMessage("user", "start"), interrupted, textMessage("user", "instead")];
    expect(wireMessages(history)).toEqual([
      { role: "user", content: "start" },
      { role: "assistant", content: "" },
      { role: "user", content: "instead" },
    ]);
  });

  it("drops thinking parts the chat wire cannot express", () => {
    const message: Message = {
      role: "assistant",
      parts: [
        { type: "thinking", thinking: "quietly", signature: "sig==" },
        { type: "redacted-thinking", data: "opaque==" },
        { type: "visible-thinking", text: "shown reasoning" },
        { type: "text", text: "answer" },
      ],
    };
    expect(wireMessages([message])).toEqual([{ role: "assistant", content: "answer" }]);
  });
});
