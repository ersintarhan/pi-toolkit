import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import statusDisplayExtension, {
	isStatusDisplayEnabled,
	setOptionalStatus,
	setStatusDisplayEnabled,
} from "../src/status-display";
import registerAutoContext from "../src/auto-context/index";

beforeEach(() => setStatusDisplayEnabled(false));
afterEach(() => setStatusDisplayEnabled(false));

describe("optional status display", () => {
	test("hides status values until its package resource is enabled", () => {
		const statuses = new Map<string, string | undefined>();
		const ctx = { ui: { setStatus: (key: string, value: string | undefined) => statuses.set(key, value) } };

		setOptionalStatus(ctx, "auto-context", "ctx 42% · anchor:done");

		expect(statuses.get("auto-context")).toBeUndefined();
	});

	test("shares visibility across reloads and clears all values on shutdown", async () => {
		const statuses = new Map<string, string | undefined>();
		const ctx = { ui: { setStatus: (key: string, value: string | undefined) => statuses.set(key, value) } };
		const handlers: Record<string, (event: unknown, context: typeof ctx) => void> = {};
		statusDisplayExtension({
			on(event: string, handler: (event: unknown, context: typeof ctx) => void) {
				handlers[event] = handler;
			},
		} as never);
		const hot = await import(`../src/status-display.ts?hot=${Date.now()}`);

		setOptionalStatus(ctx, "auto-context", "ctx 42% · anchor:done");
		for (const key of ["search", "claude-oauth-ready", "claude-oauth-issue"]) {
			setOptionalStatus(ctx, key, key);
		}
		expect(isStatusDisplayEnabled()).toBe(true);
		expect(hot.isStatusDisplayEnabled()).toBe(true);
		expect(statuses.get("auto-context")).toBe("ctx 42% · anchor:done");

		handlers.session_shutdown?.({}, ctx);
		expect(isStatusDisplayEnabled()).toBe(false);
		expect(hot.isStatusDisplayEnabled()).toBe(false);
		expect([...statuses.values()].every((value) => value === undefined)).toBe(true);
	});

	test("counts the turns since the anchor, not the records of other extensions", async () => {
		const handlers: Record<string, ((event: unknown, context: unknown) => unknown)[]> = {};
		registerAutoContext({
			on(event: string, handler: (event: unknown, context: unknown) => unknown) {
				(handlers[event] ??= []).push(handler);
			},
			registerTool() {},
			registerCommand() {},
		} as never);
		setStatusDisplayEnabled(true);
		const anchor = { name: "done", summary: "", targetId: "a" };
		const entries: unknown[] = [
			{ id: "a", type: "message", message: { role: "assistant", content: [] } },
			{ id: "r", type: "message", message: { role: "toolResult", toolName: "context", content: [], details: { anchor } } },
		];
		let status: string | undefined;
		const ctx = {
			model: { id: "m" },
			hasUI: true,
			sessionManager: { getBranch: () => entries },
			getContextUsage: () => ({ percent: 42 }),
			ui: { setStatus: (_key: string, value: string | undefined) => (status = value), notify() {} },
		};
		const show = async () => {
			for (const handler of handlers.context) await handler({ messages: [{ role: "user", content: "hi" }] }, ctx);
			return status;
		};
		const swarm = Array.from({ length: 50 }, () => ({ type: "custom", customType: "pi-swarm-v1", data: {} }));

		entries.push(...swarm, { type: "usage" });
		expect(await show()).toBe("ctx 42% · anchor:done");
		entries.push({ type: "message", message: { role: "assistant", content: [] } }, ...swarm);
		expect(await show()).toBe("ctx 42% · anchor:done · 1 turn ago");
		entries.push({ type: "message", message: { role: "toolResult", content: [] } }, { type: "message", message: { role: "assistant", content: [] } });
		expect(await show()).toBe("ctx 42% · anchor:done · 2 turns ago");
		for (const handler of handlers.session_shutdown) await handler({}, ctx);
	});
});
