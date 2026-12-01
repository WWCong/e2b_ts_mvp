import { z } from "zod";

const taskId = z.uuid();
const taskStatus = z.enum(["running", "done", "failed", "needs_input"]);
export type TaskStatus = z.infer<typeof taskStatus>;
export type TaskSummary = { id: string; title: string; status: TaskStatus };

export function codeTitle(text: string) {
  const heading = text.replace(/@builder\b/ig, "").trim().split(/\r?\n/, 1)[0] ?? "";
  return heading.length > 100 ? heading.slice(0, 100) + "…" : heading || "代码任务";
}

/** 从一份聊天记录读任务卡片和旧格式结果，忽略损坏的行。 */
export function tasksInChat(text: string, clean: (text: string) => string): TaskSummary[] {
  if (!text.includes('"codeStatus"')) return [];
  const requests = new Map<string, string>();
  const tasks = new Map<string, { status: TaskStatus; title?: string }>();

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    if (typeof entry.id === "string" && typeof entry.text === "string") requests.set(entry.id, entry.text);
    if (entry.role !== "builder") continue;
    const id = taskId.safeParse(entry.codeTaskId ?? entry.replyTo);
    const status = taskStatus.safeParse(entry.codeStatus);
    if (!id.success || !status.success) continue;
    const title = typeof entry.codeTitle === "string" && entry.codeTitle.trim() ? entry.codeTitle : tasks.get(id.data)?.title;
    tasks.set(id.data, { status: status.data, title });
  }

  return Array.from(tasks, ([id, { title, status }]) => ({
    id, title: codeTitle(clean(title ?? requests.get(id) ?? "")), status,
  })).reverse();
}
