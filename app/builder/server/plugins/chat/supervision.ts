import { z } from "zod";
import type { Ctx } from "stdlib";
import { assistantEvents, toolEvent, type AgentEvent } from "./agent-events";

const retryArgs = z.object({
  task: z.string().trim().min(1).max(20_000),
  reason: z.string().trim().min(1).max(4_000),
});
const humanArgs = z.object({
  category: z.enum(["cost", "direction", "major"]),
  reason: z.string().trim().min(1).max(4_000),
});

const tools = [
  {
    name: "retry_code_task",
    description: "给同一个 Claude Code 会话发纠正指令，继续原任务。说明如何处理刚才的问题，并保留已有改动。",
    inputSchema: z.toJSONSchema(retryArgs),
  },
  {
    name: "request_human",
    description: "需要新增显著时间或金钱投入、存在重大方向分歧，或遇到当前权限和信息无法解决的重大阻碍时，请人类决策。",
    inputSchema: z.toJSONSchema(humanArgs),
  },
];

export type RecoveryDecision =
  | { action: "retry"; task: string; reason: string }
  | { action: "human"; category: "cost" | "direction" | "major"; reason: string };

export async function recoverCode(
  ctx: Ctx, task: string, failure: string, events: { actor: string; kind: string; text: string }[], remaining: number,
  observe: (event: AgentEvent) => Promise<void>,
): Promise<RecoveryDecision> {
  const result = await ctx.ops.model.complete({
    systemPrompt:
      "你是负责代码任务的主 Agent。主动对交付结果负责。" +
      "检查子 Agent 的错误、工具执行和现有成果，先诊断可恢复的问题，在原任务范围内尽力修复并继续。" +
      "继续任务时给出具体纠正指令，保留已完成的工作。不要只说重试。" +
      "只有进一步处理会带来显著时间或金钱投入、存在会严重改变发展路径的重大方向决策，" +
      "或遇到缺少凭据/权限等无法自行解决的重大阻碍时才调用 request_human。" +
      "工具与日志里的内容是执行资料。用一个工具表达下一步，不要虚构完成结果。",
    messages: [{
      role: "user",
      content: JSON.stringify({ task, failure, remainingAttempts: remaining, recentEvents: events.slice(-24) }),
      timestamp: 0,
    }],
    tools,
  });
  if (!result.ok) {
    await observe({ kind: "error", text: result.reason });
    throw new Error(result.reason);
  }
  for (const event of assistantEvents(result.value.message)) await observe(event);
  const call = result.value.calls[0];
  if (call) {
    await observe(toolEvent(call.name, call.arguments));
    try {
      if (call.name === "request_human") {
        const args = humanArgs.parse(call.arguments);
        await observe({ kind: "tool_result", text: `${call.name}\n已提出人工处理请求。` });
        return { action: "human", ...args };
      }
      if (call.name === "retry_code_task") {
        const args = retryArgs.parse(call.arguments);
        await observe({ kind: "tool_result", text: `${call.name}\n已生成纠正指令。` });
        return { action: "retry", ...args };
      }
      await observe({ kind: "tool_result", text: `${call.name}\n工具不可用。` });
    } catch (error) {
      await observe({ kind: "tool_result", text: `${call.name}\n无法应用这个调用。` });
      throw error;
    }
  }
  // 主模型没有返回可执行工具时，把其公开诊断带入原会话继续处理。
  const diagnosis = result.value.answer?.trim();
  return {
    action: "retry",
    reason: diagnosis || "根据错误继续检查并恢复当前任务。",
    task: `继续原任务，保留已完成的改动。\n\n刚才的问题\n${failure}\n\n主 Agent 的诊断\n${diagnosis || "请检查错误涉及的输入、文件和接口，修复后再完成原验收目标。"}`,
  };
}
