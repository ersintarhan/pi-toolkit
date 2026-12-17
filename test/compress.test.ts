import { describe, expect, test } from "bun:test";
import { applyCut, parseModelRef, planAnchorCut } from "../src/auto-context/context/compress";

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
