import { describe, expect, test } from "bun:test";
import { applyCut, parseModelRef, planAnchorCut, registerAnchorCompaction, SUMMARY_CAP_INSTRUCTIONS } from "../src/auto-context/context/compress";

let n = 0;
const msg = (id: string, parentId: string | null, message: any) => ({ id, parentId, type: "message", message });
const user = (t = "go") => ({ role: "user", content: t });
const asst = (t = "ok") => ({ role: "assistant", content: [{ type: "text", text: t }] });
const anchorCall = () => ({ role: "assistant", content: [{ type: "toolCall", name: "context", arguments: { action: "anchor" } }] });
const anchorResult = (name: string) => ({ role: "toolResult", toolName: "context", details: { anchor: { name } }, content: "anchored" });

/** Builds a linear branch; "A" = anchor (toolCall + toolResult pair). */
function build(spec: string[]) {
	const branch: any[] = [];
	let parent: string | null = null;
	for (const s of spec) {
		const push = (m: any) => {
			const id = `e${n++}`;
			branch.push(msg(id, parent, m));
			parent = id;
		};
		if (s === "A") {
			push(anchorCall());
			push(anchorResult(`a${n}`));
		} else push(s === "u" ? user() : asst());
	}
	const projection = { entries: branch.map((e) => ({ sourceEntry: e, messages: [e.message] })) };
	return { branch, projection };
}

describe("planAnchorCut", () => {
	test("cuts at the second-to-last anchor's toolCall", () => {
		const { branch, projection } = build(["u", "a", "A", "u", "a", "A", "u", "a", "A", "u"]);
		const cut = planAnchorCut(projection, branch, 1_000_000)!;
		const callEntry = branch[branch.findIndex((e) => e.message.details?.anchor) + 3]; // 2nd anchor's toolCall
		expect(cut.firstKeptEntryId).toBe(callEntry.id);
		expect(cut.messagesToSummarize).toHaveLength(branch.indexOf(callEntry));
	});

	test("needs two anchors", () => {
		const { branch, projection } = build(["u", "a", "A", "u"]);
		expect(planAnchorCut(projection, branch, 1_000_000)).toBeUndefined();
	});

	test("skips when the kept tail is too large", () => {
		const { branch, projection } = build(["u", "A", "u", "A", "u"]);
		branch.at(-1).message.content = "x".repeat(40_000);
		expect(planAnchorCut(projection, branch, 10_000)).toBeUndefined();
	});

	test("starts after the previous compaction and skips when nothing is new", () => {
		const { branch, projection } = build(["u", "A", "u", "A", "u"]);
		const compaction = { id: "c", type: "compaction" };
		// Projection puts the newest compaction first, then its retained tail (from the 1st anchor on).
		projection.entries = [{ sourceEntry: compaction, messages: [user("summary")] }, ...projection.entries.slice(1)];
		expect(planAnchorCut(projection, branch, 1_000_000)).toBeUndefined();
	});
});

test("applyCut summarizes the whole prefix, no split turn", () => {
	const prep: any = { firstKeptEntryId: "x", messagesToSummarize: [], turnPrefixMessages: [1], isSplitTurn: true, tokensBefore: 5 };
	const out = applyCut(prep, { firstKeptEntryId: "y", messagesToSummarize: [user()] });
	expect(out).toMatchObject({ firstKeptEntryId: "y", turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 5 });
});

test("parseModelRef", () => {
	expect(parseModelRef("zai/glm-5")).toEqual(["zai", "glm-5"]);
	expect(parseModelRef("openrouter/a/b")).toEqual(["openrouter", "a/b"]);
	expect(parseModelRef("nope")).toBeUndefined();
	expect(parseModelRef(undefined)).toBeUndefined();
});


function fakeSetup(spec: string[], percentRef: { percent: number | null }) {
	const { branch, projection } = build(spec);
	const handlers: Record<string, any> = {};
	const sent: any[] = [];
	const compactCalls: any[] = [];
	const pi: any = {
		on: (event: string, handler: any) => { handlers[event] = handler; },
		sendMessage: (msg: any, opts: any) => sent.push({ msg, opts }),
	};
	const ctx: any = {
		hasUI: false,
		ui: { notify: () => {} },
		isIdle: () => true,
		hasPendingMessages: () => false,
		getContextUsage: () => (percentRef.percent == null ? null : { percent: percentRef.percent }),
		model: { provider: "sessionprov", id: "sessionmodel", contextWindow: 1_000_000 },
		modelRegistry: {
			find: (provider: string, id: string) => (provider === "testprov" ? { provider, id, contextWindow: 1_000_000 } : undefined),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
		},
		sessionManager: { buildSessionProjection: () => projection, getBranch: () => branch },
		compact: (opts: any) => { compactCalls.push(opts); opts.onComplete?.(); },
	};
	return { branch, handlers, sent, compactCalls, ctx, pi };
}

describe("registerAnchorCompaction trigger", () => {
	test("agent_settled compacts at 70% with two anchors", async () => {
		const ref = { percent: 75 };
		const s = fakeSetup(["u", "A", "u", "A", "u"], ref);
		registerAnchorCompaction(s.pi);
		await s.handlers.agent_settled({}, s.ctx);
		expect(s.compactCalls).toHaveLength(1);
		expect(s.sent).toHaveLength(0);
		ref.percent = 50;
		await s.handlers.agent_settled({}, s.ctx);
		expect(s.compactCalls).toHaveLength(1);
	});

	test("nudges once per crossing when fewer than two anchors", async () => {
		const ref = { percent: 80 };
		const s = fakeSetup(["u", "A", "u"], ref);
		registerAnchorCompaction(s.pi);
		await s.handlers.agent_settled({}, s.ctx);
		await s.handlers.agent_settled({}, s.ctx);
		expect(s.sent).toHaveLength(1);
		expect(s.sent[0].opts).toMatchObject({ deliverAs: "nextTurn" });
		expect(s.compactCalls).toHaveLength(0);
		ref.percent = 10;
		await s.handlers.agent_settled({}, s.ctx);
		ref.percent = 80;
		await s.handlers.agent_settled({}, s.ctx);
		expect(s.sent).toHaveLength(2);
	});

	test("session_before_compact applies the anchor cut with the digest model", async () => {
		const prev = process.env.PI_TOOLKIT_DIGEST_MODEL;
		process.env.PI_TOOLKIT_DIGEST_MODEL = "testprov/digestmodel";
		try {
			const s = fakeSetup(["u", "A", "u", "A", "u"], { percent: null });
			let capturedPrep: any;
			let capturedModel: any;
			let capturedInstructions: any;
			registerAnchorCompaction(s.pi, {
				compact: async (prep: any, model: any, _key: any, _headers: any, instructions: any) => {
					capturedPrep = prep;
					capturedModel = model;
					capturedInstructions = instructions;
					return { summary: "s", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore, details: prep.fileOps };
				},
			} as any);
			const event: any = {
				branchEntries: s.branch,
				preparation: { firstKeptEntryId: "native", messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 123, fileOps: { read: [], edited: [] } },
				customInstructions: "focus on auth",
				signal: { aborted: false },
			};
			const out = await s.handlers.session_before_compact(event, s.ctx);
			expect(capturedInstructions).toBe(`focus on auth\n\n${SUMMARY_CAP_INSTRUCTIONS}`);
			const callEntry = s.branch[1]!; // second-to-last anchor toolCall (only 2 anchors: idx 1 and 4)
			expect(capturedPrep.firstKeptEntryId).toBe(callEntry.id);
			expect(capturedModel.id).toBe("digestmodel");
			expect(out.compaction.summary).toBe("s");
		} finally {
			if (prev === undefined) delete process.env.PI_TOOLKIT_DIGEST_MODEL;
			else process.env.PI_TOOLKIT_DIGEST_MODEL = prev;
		}
	});

	test("session_before_compact caps the summary on pi's own cut too", async () => {
		const prev = process.env.PI_TOOLKIT_DIGEST_MODEL;
		delete process.env.PI_TOOLKIT_DIGEST_MODEL;
		try {
			const s = fakeSetup(["u", "A", "u"], { percent: null }); // one anchor: no anchor cut
			const calls: any[] = [];
			registerAnchorCompaction(s.pi, {
				compact: async (prep: any, model: any, _key: any, _headers: any, instructions: any) => {
					calls.push({ prep, model, instructions });
					return { summary: "s", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore, details: prep.fileOps };
				},
			} as any);
			const preparation = { firstKeptEntryId: "native", messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 1, fileOps: { read: [], edited: [] } };
			await s.handlers.session_before_compact({ branchEntries: s.branch, preparation, customInstructions: undefined, signal: { aborted: false } }, s.ctx);
			expect(calls).toHaveLength(1);
			expect(calls[0].prep.firstKeptEntryId).toBe("native");
			expect(calls[0].model.id).toBe("sessionmodel");
			expect(calls[0].instructions).toBe(SUMMARY_CAP_INSTRUCTIONS);
		} finally {
			if (prev !== undefined) process.env.PI_TOOLKIT_DIGEST_MODEL = prev;
		}
	});
});
