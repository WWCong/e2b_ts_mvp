import type { AssistantMessage } from "@earendil-works/pi-ai";

export type AgentEvent = {
  kind: "thinking" | "message" | "tool" | "tool_result" | "error";
  text: string;
  at?: number;
};

export function assistantEvents(message: AssistantMessage): AgentEvent[] {
  const events: AgentEvent[] = [];
  for (const block of message.content) {
    if (block.type === "thinking" && !block.redacted && block.thinking.trim()) {
      events.push({ kind: "thinking", text: block.thinking, at: message.timestamp });
    } else if (block.type === "text" && block.text.trim()) {
      events.push({ kind: "message", text: block.text, at: message.timestamp });
    }
  }
  return events;
}

export function toolEvent(name: string, args: unknown): AgentEvent {
  return { kind: "tool", text: `${name}\n${JSON.stringify(args, null, 2)}` };
}
