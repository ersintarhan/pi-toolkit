import { describe, expect, test } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { accountMessages, estimateStringTokens, registerContextCommand, sourceAllocationName, splitAvailableSkillsTokens } from "../src/context-command";

describe("context accounting helpers", () => {
  test("moves the exact available_skills block out of system without double counting", () => {
    const prompt = "before\n<available_skills>\n<skill>one</skill>\n</available_skills>\nafter";
    const split = splitAvailableSkillsTokens(prompt);

    expect(split.skills).toBe(estimateStringTokens("<available_skills>\n<skill>one</skill>\n</available_skills>"));
    expect(split.system + split.skills).toBe(estimateStringTokens(prompt));
  });

  test("leaves prompts without a skills block in system", () => {
    expect(splitAvailableSkillsTokens("plain system prompt")).toEqual({
      system: estimateStringTokens("plain system prompt"),
      skills: 0,
    });
  });

  test("keeps both segments of scoped node_modules package names", () => {
    expect(sourceAllocationName({ sourceInfo: { path: "/tmp/node_modules/@scope/package/index.ts" } })).toBe("@scope/package");
    expect(sourceAllocationName({ sourceInfo: { path: "/tmp/node_modules/plain-package/index.ts" } })).toBe("plain-package");
  });
});

describe("active context accounting", () => {
  const usage = { input: 0, output: 0, cacheRead: 10, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 } };
  const assistant = (content: any[]) => ({ role: "assistant", content, usage, stopReason: "stop", timestamp: 0 }) as any;
  const result = (id: string, text: string, details?: any, toolName = "read") =>
    ({ role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text }], details, isError: false, timestamp: 0 }) as any;
  const call = (id: string, name = "read") => ({ type: "toolCall", id, name, arguments: {} });

  async function report(sm: SessionManager, tools: string[]): Promise<string> {
    let handler: any;
    let sent = "";
    registerContextCommand({
      registerMessageRenderer() {},
      on() {},
      registerCommand(_name: string, command: any) { handler = command.handler; },
      sendMessage(message: any) { sent = message.content; },
      getAllTools: () => tools.map((name) => ({ name, description: "", parameters: {} })),
      getActiveTools: () => [],
      getCommands: () => [],
    } as any);
    await handler("", {
      sessionManager: sm,
      getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
      getSystemPrompt: () => "",
      model: { id: "m" },
      ui: { notify() {} },
    });
    return sent;
  }
  const messagesLine = (text: string) => text.match(/Messages: (\S+) tokens/)?.[1];

  test("ignores history that was compacted away but keeps session totals", async () => {
    const sm = SessionManager.inMemory("/tmp");
    sm.appendMessage({ role: "user", content: "x".repeat(400_000), timestamp: 0 } as any);
    sm.appendMessage(assistant([{ type: "text", text: "old" }]));
    const kept = sm.appendMessage({ role: "user", content: "y".repeat(400), timestamp: 0 } as any);
    sm.appendCompaction("summary", kept, 100_000);
    sm.appendMessage(assistant([{ type: "text", text: "new" }]));

    const text = await report(sm, []);
    expect(messagesLine(text)).toBe(String(estimateStringTokens("y".repeat(400)) + estimateStringTokens("new")));
    expect(text).toContain("Turns 2");
    expect(text).toContain("Cost $2.0000");
  });

  test("counts thinned tool results only when context management is loaded", async () => {
    const sm = SessionManager.inMemory("/tmp");
    sm.appendMessage(assistant([call("r1")]));
    sm.appendMessage(result("r1", "z".repeat(40_000)));
    sm.appendMessage(assistant([call("a1", "context")]));
    sm.appendMessage(result("a1", "[Anchor: a]\ndone", { anchor: { name: "a", targetId: "t", summary: "done" } }, "context"));

    expect(messagesLine(await report(sm, []))).toBe("10k");
    expect(Number(messagesLine(await report(sm, ["context"])))).toBeLessThan(100);
    // Accounting works on a copy: the stored session keeps the full result.
    expect(JSON.stringify(sm.getBranch())).toContain("z".repeat(40_000));
  });

  test("skips shell output excluded from context", () => {
    const bash = { role: "bashExecution", command: "ls", output: "o".repeat(400) };
    expect(accountMessages([{ ...bash, excludeFromContext: true }]).toolResults).toBe(0);
    expect(accountMessages([bash]).toolResults).toBeGreaterThan(0);
  });
});
