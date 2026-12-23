import { isDeepStrictEqual } from "node:util";
import type { Permit } from "../agent.ts";
import { answersOffered, refusal, replyTo } from "./claude-answers.ts";
import { answersFor, questionsIn } from "./claude-forms.ts";
import { isLent, type LentTools } from "./claude-lent.ts";
import type { Telling } from "./claude-telling.ts";
import type { ToolUse } from "./claude-tools.ts";
import type { OutsideRequest, OutsideStage, VendorCall } from "./dialect.ts";
import { type Fields, fieldsOf, listIn, textIn } from "./fields.ts";
import type { PeerAnswer } from "./lines.ts";

export interface AsksOptions {
  readonly telling: Telling;
  readonly lent: LentTools;
  stopped(): void;
}

/** Puts what the program asks for to the keeper, and his answer back in the program's own words. */
export class Asks {
  constructor(private readonly options: AsksOptions) {}

  asked(subtype: string, request: Fields, withdrawn: AbortSignal): PeerAnswer {
    switch (subtype) {
      case "can_use_tool":
        return this.toolAsked(request, withdrawn);
      case "mcp_message":
        return this.options.lent.answer(request);
      case "elicitation":
        return this.serverAsked(request, withdrawn);
      default:
        return undefined;
    }
  }

  private async toolAsked(request: Fields, withdrawn: AbortSignal): Promise<Fields> {
    const use: ToolUse = {
      id: textIn(request, "tool_use_id") ?? crypto.randomUUID(),
      name: textIn(request, "tool_name") ?? "",
      input: fieldsOf(request.input),
    };
    // The engine's own rules decide about its own tools when they run.
    if (isLent(use.name)) return replyTo({ allowed: true }, [], use.input);
    const stage = this.options.telling.stageFor(request);
    if (use.name === "AskUserQuestion") return this.questionAsked(stage, use, withdrawn);
    const offered = answersOffered(use.name, listIn(request, "permission_suggestions"));
    const reason = reasonFor(request, use);
    const permit = await this.permitted(stage, use, {
      ...(reason !== undefined && { reason }),
      choices: offered.map(({ choice }) => choice),
      withdrawn,
    });
    return this.minding(replyTo(permit, offered, use.input));
  }

  private async questionAsked(
    stage: OutsideStage,
    { id, input }: ToolUse,
    withdrawn: AbortSignal,
  ): Promise<Fields> {
    const permit = await stage.question(id, questionsIn(input), withdrawn);
    if (!permit.allowed) return this.minding(refusal(permit));
    return replyTo(permit, [], { ...input, answers: answersFor(input, permit.answers) });
  }

  private permitted(stage: OutsideStage, use: ToolUse, request: OutsideRequest): Promise<Permit> {
    const { telling } = this.options;
    if (use.name === "ExitPlanMode") {
      stage.started({ id: use.id, name: "plan", arguments: planIn(use.input), changes: true });
      return stage.permit([use.id], request);
    }
    const call = telling.askedAbout(use);
    const announced = telling.announced(use.id);
    if (announced !== undefined && isDeepStrictEqual(announced.arguments, call.arguments)) {
      return stage.permit([use.id], request);
    }
    telling.askedApart(use.id);
    return this.permittedApart(stage, { ...call, id: `${use.id}.asked` }, request);
  }

  private async permittedApart(
    stage: OutsideStage,
    call: VendorCall,
    request: OutsideRequest,
  ): Promise<Permit> {
    stage.started({ ...call, untold: true });
    const permit = await stage.permit([call.id], request);
    stage.finished(call.id, { output: "", isError: false, ran: permit.allowed });
    return permit;
  }

  private minding(reply: Fields): Fields {
    if (reply.interrupt === true) this.options.stopped();
    return reply;
  }

  private async serverAsked(request: Fields, withdrawn: AbortSignal): Promise<Fields> {
    const stage = this.options.telling.stageFor(request);
    const server = textIn(request, "mcp_server_name") ?? "a server";
    const message = textIn(request, "message") ?? "";
    const wanted = Object.keys(fieldsOf(fieldsOf(request.requested_schema).properties));
    if (request.mode === "url" || wanted.length > 0) {
      stage.noticed(
        `the ${server} server of Claude asked for something that cannot be filled in here, so it was declined: ${message}`,
      );
      return { action: "decline" };
    }
    const asking = {
      id: `${server}.${crypto.randomUUID()}`,
      name: `${server}__asks`,
      arguments: { message },
      changes: true,
    };
    const permit = await this.permittedApart(stage, asking, { withdrawn });
    return permit.allowed ? { action: "accept", content: {} } : { action: "decline" };
  }
}

function reasonFor(request: Fields, { input }: ToolUse): string | undefined {
  const reasons = [textIn(request, "decision_reason"), textIn(input, "description")];
  const given = reasons.filter((reason) => reason !== undefined && reason !== "");
  return given.length === 0 ? undefined : given.join(" · ");
}

function planIn(input: Fields): Fields {
  return { plan: textIn(input, "plan") ?? "(Claude gave no plan with this request)" };
}
