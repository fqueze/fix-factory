// An agent's run as a conversation, from its out.log (claude -p stream-json): what it was told, what it said, its tool
// calls in order, and its report. GET /api/requests/<id>/jobs/<job>/activity, read when its job's line opens.
import { toolCallText, type StreamSummary } from "../../agents/run.ts";
import type { JobView } from "../../types.ts";

export type Turn =
  | { kind: "user"; text: string; synthetic?: boolean } // synthetic: a skill's instructions, loaded by a tool call
  | { kind: "said"; text: string }
  | { kind: "call"; id: string; tool: string; input: Record<string, unknown>; output?: string; error?: boolean; subagent?: boolean };

// What the server reads of a run.
export interface Activity {
  prompt?: string; // its prompt.md: the first prompt, or the message a resumed session got
  turns: Turn[];
  summary: StreamSummary;
  transcript: boolean; // the session's transcript exists
}

// A long text, cut: what's left out, counted.
export interface Clip {
  text: string;
  more?: number;
}

export type ShownTurn =
  | { kind: "user"; text: string }
  | { kind: "loaded"; skill: boolean; text: Clip } // instructions a tool call loaded: a skill's, or others
  | { kind: "said"; text: string }
  | { kind: "call"; id: string; tool: string; text: string; input: Clip; output?: Clip; pending: boolean; error?: boolean; subagent?: boolean };

export interface ActivityModel {
  job: { item?: string; startedAt: string; running: boolean };
  transcript: boolean;
  found: boolean; // it wrote its output yet
  prompt?: string;
  turns: ShownTurn[];
  report?: unknown;
  error?: string; // how it ended, when it failed without a report
}

interface Block {
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export function conversationOf(log: string): Turn[] {
  const turns: Turn[] = [];
  const calls = new Map<string, Extract<Turn, { kind: "call" }>>();
  for (const line of log.split("\n")) {
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(line);
    } catch {
      continue; // blank, or still being written
    }
    if ((msg?.type !== "assistant" && msg?.type !== "user") || !Array.isArray(msg.message?.content)) {
      continue;
    }
    // A subagent's own conversation runs beside the main one: only its tool calls are shown.
    const subagent = typeof msg.parent_tool_use_id === "string";
    for (const b of msg.message.content as Block[]) {
      if (b.type === "tool_use" && b.id && b.name) {
        const call = { kind: "call" as const, id: b.id, tool: b.name, input: b.input ?? {}, ...(subagent ? { subagent } : {}) };
        calls.set(b.id, call);
        turns.push(call);
      } else if (b.type === "tool_result" && b.tool_use_id && calls.has(b.tool_use_id)) {
        const call = calls.get(b.tool_use_id)!;
        call.output = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? (b.content as Block[]).map((c) => c.text ?? `[${c.type}]`).join("\n") : "";
        call.error = b.is_error === true;
      } else if (b.type === "text" && b.text?.trim() && !subagent) {
        turns.push(msg.type === "assistant" ? { kind: "said", text: b.text } : { kind: "user", text: b.text, ...(msg.isSynthetic ? { synthetic: true } : {}) });
      }
    }
  }
  return turns;
}

const MAX_TEXT = 3000; // of a tool call's input or output

function clip(text: string): Clip {
  return text.length > MAX_TEXT ? { text: text.slice(0, MAX_TEXT), more: text.length - MAX_TEXT } : { text };
}

// Agents start most commands with "cd <their worktree>;", the same on every line.
function withoutCd(command: string): string {
  return command.replace(/^cd \S+\s*(?:&&|;)\s*/, "");
}

export function buildActivity(job: JobView, a: Activity | undefined): ActivityModel {
  const base = { job: { ...(job.item !== undefined ? { item: job.item } : {}), startedAt: job.startedAt, running: job.endedAt === undefined } };
  if (!a) return { ...base, transcript: false, found: false, turns: [] };
  const s = a.summary;
  return {
    ...base,
    transcript: a.transcript,
    found: true,
    ...(a.prompt ? { prompt: a.prompt } : {}),
    turns: a.turns
      .filter((t) => t.kind !== "call" || t.tool !== "StructuredOutput")
      .map((t): ShownTurn => {
        if (t.kind === "said") return t;
        if (t.kind === "user") return t.synthetic ? { kind: "loaded", skill: t.text.startsWith("Base directory for this skill"), text: clip(t.text) } : { kind: "user", text: t.text };
        // Tools it has no short form for (Skill, ToolSearch…): their first text argument.
        const text = withoutCd(toolCallText(t.tool, t.input) || (Object.values(t.input).find((x) => typeof x === "string") as string | undefined) || "");
        const input = t.tool === "Bash" && typeof t.input.command === "string" ? t.input.command : JSON.stringify(t.input, null, 2);
        return {
          kind: "call",
          id: t.id,
          tool: t.tool,
          text,
          input: clip(input),
          ...(t.output ? { output: clip(t.output) } : {}),
          pending: t.output === undefined,
          ...(t.error ? { error: true } : {}),
          ...(t.subagent ? { subagent: true } : {}),
        };
      }),
    ...(s.report !== undefined ? { report: s.report } : s.isError && s.resultText ? { error: s.resultText } : {}),
  };
}
