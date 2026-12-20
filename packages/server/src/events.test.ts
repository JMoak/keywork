import { type EngineEvents, EventBus } from "@keywork/engine";
import { describe, expect, it } from "vitest";
import { EventLog } from "./events.ts";

describe("the event log's followers", () => {
  it("keeps a follower that throws from starving the ones after it or reading as a failed turn", () => {
    const notices: string[] = [];
    const log = new EventLog({ notice: (line) => notices.push(line) });
    const bus = new EventBus<EngineEvents>();
    log.attach(bus, "s1");
    const heard: string[] = [];
    log.subscribe(() => {
      throw new Error("a follower broke");
    });
    log.subscribe(({ type }) => heard.push(type));

    bus.emit("turn.started", { userText: "go" });

    expect(heard).toEqual(["turn.started"]);
    expect(notices).toEqual(["a follower of turn.started failed: a follower broke"]);
  });
});
