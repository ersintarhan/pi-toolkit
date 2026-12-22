import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { clearCommandContext, patchBindCommandContext } from "../src/auto-context/command-actions";
import { registerContextRouter } from "../src/auto-context/context/router";
import { excerpt, findAnchors, scanAnchors } from "../src/auto-context/utils";

const tempDirs: string[] = [];
afterEach(() => {
	clearCommandContext();
	delete process.env.PI_CODING_AGENT_DIR;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Create an agent dir, point Pi at it, and return its sessions/ path. */
function agentSessionsDir(): string {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-recall-"));
	tempDirs.push(agentDir);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const sessionsDir = join(agentDir, "sessions");
	mkdirSync(sessionsDir, { recursive: true });
	return sessionsDir;
}

function entry(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

function anchor(id: string, name: string, summary: string, timestamp: string): string {
	return entry({
		type: "message",
		id,
		timestamp,
		message: {
			role: "toolResult",
			toolName: "context",
			details: { anchor: { name, summary } },
		},
	});
}

describe("scanAnchors", () => {
	const cwd = "/work/project";

	test("returns this cwd's anchors newest-first and invalidates cache on append", async () => {
		const sessionsDir = agentSessionsDir();
		const sessionDir = join(sessionsDir, "--work-project--");
		mkdirSync(join(sessionDir, "nested"), { recursive: true });
		const first = join(sessionDir, "first.jsonl");

		writeFileSync(first,
			entry({ type: "session", id: "session-1", cwd }) +
			entry({ type: "message", message: { role: "user", content: "x".repeat(1024 * 1024) } }) +
			anchor("anchor-old", "deploy-start", "Needle in summary", "2025-01-01T00:00:00Z"),
		);
		writeFileSync(join(sessionDir, "second.jsonl"),
			entry({ type: "session", id: "session-2", cwd }) +
			anchor("anchor-new", "needle-finish", "Done", "2025-02-01T00:00:00Z"),
		);
		// Session directories are scanned one level deep, matching how Pi lays them out.
		writeFileSync(join(sessionDir, "nested", "nested.jsonl"),
			entry({ type: "session", id: "nested", cwd }) + anchor("nested", "needle-nested", "nested", "2026-01-01T00:00:00Z"),
		);

		const initial = await scanAnchors("needle", "cwd", cwd);
		expect(initial.map(result => result.anchorId)).toEqual(["anchor-new", "anchor-old"]);
		expect(initial[0]).toMatchObject({
			sessionId: "session-2",
			sessionCwd: cwd,
			anchorName: "needle-finish",
			summary: "Done",
		});

		appendFileSync(first, anchor("anchor-appended", "needle-latest", "Appended", "2025-03-01T00:00:00Z"));
		const future = new Date(Date.now() + 2_000);
		utimesSync(first, future, future);
		const updated = await scanAnchors("needle", "cwd", cwd);
		expect(updated.map(result => result.anchorId)).toEqual(["anchor-appended", "anchor-new", "anchor-old"]);
	});

	test("finds anchors recorded on codemode toolResult entries", async () => {
		const sessionsDir = agentSessionsDir();
		const sessionDir = join(sessionsDir, "--work-project--");
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(
			join(sessionDir, "codemode.jsonl"),
			entry({ type: "session", id: "session-cm", cwd }) +
				entry({
					type: "message",
					id: "cm-anchor-1",
					timestamp: "2026-04-01T00:00:00Z",
					message: {
						role: "toolResult",
						toolName: "codemode",
						details: { calls: [], anchor: { name: "needle-cm", summary: "from codemode" } },
					},
				}),
		);

		const found = await scanAnchors("needle", "cwd", cwd);
		expect(found.map((r) => r.anchorName)).toEqual(["needle-cm"]);
	});

	test("excludes sessions recorded against a different cwd", async () => {
		const sessionsDir = agentSessionsDir();
		const mine = join(sessionsDir, "--work-project--");
		const theirs = join(sessionsDir, "--work-other--");
		mkdirSync(mine, { recursive: true });
		mkdirSync(theirs, { recursive: true });
		writeFileSync(join(mine, "a.jsonl"),
			entry({ type: "session", id: "mine", cwd }) + anchor("a", "needle-mine", "mine", "2026-01-01T00:00:00Z"));
		writeFileSync(join(theirs, "b.jsonl"),
			entry({ type: "session", id: "theirs", cwd: "/work/other" }) + anchor("b", "needle-theirs", "theirs", "2026-01-01T00:00:00Z"));

		const scoped = await scanAnchors("needle", "cwd", cwd);
		expect(scoped.map(result => result.anchorName)).toEqual(["needle-mine"]);

		const everything = await scanAnchors("needle", "all", cwd);
		expect(everything.map(result => result.anchorName).sort()).toEqual(["needle-mine", "needle-theirs"]);
	});

	// Pi encodes the cwd into the session directory name and that encoding has
	// changed between releases, so one cwd can own several directories. Narrowing
	// the scan to the active directory silently hides the older ones.
	test("finds this cwd's sessions under a differently-encoded directory", async () => {
		const sessionsDir = agentSessionsDir();
		const current = join(sessionsDir, "--work-project--");
		const legacy = join(sessionsDir, "~-work-project");
		mkdirSync(current, { recursive: true });
		mkdirSync(legacy, { recursive: true });
		writeFileSync(join(current, "a.jsonl"),
			entry({ type: "session", id: "current", cwd }) + anchor("a", "needle-current", "current", "2026-01-01T00:00:00Z"));
		writeFileSync(join(legacy, "b.jsonl"),
			entry({ type: "session", id: "legacy", cwd }) + anchor("b", "needle-legacy", "legacy", "2025-01-01T00:00:00Z"));

		const found = await scanAnchors("needle", "cwd", cwd);

		expect(found.map(result => result.anchorName)).toEqual(["needle-current", "needle-legacy"]);
	});

	// A header too large for the bounded probe reports an unknown cwd, which must
	// fall through to the full parse rather than dropping the session.
	test("finds sessions whose header exceeds the bounded probe", async () => {
		const sessionsDir = agentSessionsDir();
		const dir = join(sessionsDir, "--work-project--");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "a.jsonl"),
			entry({ type: "session", id: "padded", cwd, pad: "x".repeat(8192) }) +
			anchor("a", "needle-padded", "padded", "2026-01-01T00:00:00Z"));

		const found = await scanAnchors("needle", "cwd", cwd);

		expect(found.map(result => result.anchorName)).toEqual(["needle-padded"]);
	});

	test("throws AbortError for a pre-aborted scan", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(scanAnchors("anything", "cwd", "/work", 10, 0, controller.signal))
			.rejects.toMatchObject({ name: "AbortError" });
	});
});

describe("recall results", () => {
	const cwd = "/work/project";

	function sessions(...files: Array<[cwd: string, ...lines: string[]]>): void {
		const dir = join(agentSessionsDir(), "--any--");
		mkdirSync(dir, { recursive: true });
		files.forEach(([recorded, ...lines], i) =>
			writeFileSync(join(dir, `${i}.jsonl`), entry({ type: "session", id: `s${i}`, cwd: recorded }) + lines.join("")));
	}
	async function recall(params: object): Promise<string> {
		let tool: any;
		registerContextRouter({ registerTool(value: unknown) { tool = value; } } as never);
		const result = await tool.execute("call", { action: "recall", ...params }, undefined, () => {}, { cwd });
		return result.content[0].text;
	}

	test("falls back to all words in any order, only when the phrase is not found", async () => {
		sessions([cwd,
			anchor("a", "one", "the limit for each retry is 7", "2026-01-01T00:00:00Z"),
			anchor("b", "two", "retry only", "2026-01-02T00:00:00Z"),
		]);
		expect((await scanAnchors("retry limit", "cwd", cwd)).map((r) => r.anchorName)).toEqual(["one"]);
		expect(await scanAnchors("retry banana", "cwd", cwd)).toEqual([]);

		sessions([cwd,
			anchor("a", "one", "limit of retry", "2026-01-02T00:00:00Z"),
			anchor("b", "two", "the retry limit", "2026-01-01T00:00:00Z"),
		]);
		expect((await scanAnchors("retry limit", "cwd", cwd)).map((r) => r.anchorName)).toEqual(["two"]);
		// Paging past the exact matches must not switch to the loose ones.
		expect(await scanAnchors("retry limit", "cwd", cwd, 10, 1)).toEqual([]);
	});

	test("returns an anchor copied into a forked session once", async () => {
		const shared = anchor("a", "one", "needle", "2026-01-01T00:00:00Z");
		sessions([cwd, shared], [cwd, shared, anchor("b", "two", "needle", "2026-01-02T00:00:00Z")]);
		expect((await scanAnchors("needle", "cwd", cwd)).map((r) => r.anchorName)).toEqual(["two", "one"]);
	});

	test("shows the text around the match", async () => {
		sessions([cwd, anchor("a", "one", `First line\n${"filler ".repeat(100)}\nthe needle is here\n${"more ".repeat(100)}`, "2026-01-01T00:00:00Z")]);
		const text = await recall({ keyword: "needle" });
		expect(text).toContain("the needle is here");
		expect(text).toContain("target='<id>'");
		expect(text.length).toBeLessThan(700);
	});

	test("excerpt", () => {
		expect(excerpt("short\n text", "short")).toBe("short text");
		expect(excerpt("a ".repeat(300), "zzz")).toStartWith("a a"); // only the name matched
		const long = excerpt(`${"x".repeat(500)} needle`, "needle"); // no space to break at
		expect(long).toContain("needle");
		expect(excerpt(`${"pad ".repeat(100)}wide deployment of it`, "it deployment")).toContain("deployment");
	});

	test("reads one anchor in full by id or name, from another project if needed", async () => {
		const summary = `start ${"x".repeat(2000)} end`;
		sessions(
			[cwd, anchor("aaaa1111", "plan", "old plan", "2026-01-01T00:00:00Z"), anchor("bbbb2222", "plan", summary, "2026-01-02T00:00:00Z")],
			["/work/elsewhere", anchor("cccc3333", "far", "far away", "2026-01-03T00:00:00Z"), anchor("dddd4444", "plan", "not ours", "2026-01-04T00:00:00Z")],
		);
		const byName = await recall({ target: "plan" });
		expect(byName).toContain(summary);
		expect(byName).toContain("Same name, older: [aaaa1111] 2026-01-01");
		expect(byName).not.toContain("dddd4444");
		expect(await recall({ target: "aaaa1111" })).toContain("old plan");
		expect(await recall({ target: "far" })).toContain("in /work/elsewhere\n\nfar away");
		expect(await findAnchors("pla", cwd)).toEqual([]);
		expect(await recall({ target: "pla" })).toContain("No anchor named");
		expect(await recall({})).toContain("required for recall");
	});
});

// A synced session keeps the cwd of the machine that recorded it, so the same
// project reads as /Users/me/proj on macOS and /home/me/proj on Linux. Derived
// from the running user so these hold on any host.
describe("scanAnchors across synced machines", () => {
	const user = basename(homedir());
	const macCwd = `/Users/${user}/Projects/demo`;
	const linuxCwd = `/home/${user}/Projects/demo`;

	function sessionWithCwd(recordedCwd: string, anchorName: string): void {
		const dir = join(agentSessionsDir(), "--any-encoding--");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "a.jsonl"),
			entry({ type: "session", id: "synced", cwd: recordedCwd }) +
			anchor("a", anchorName, "needle", "2026-01-01T00:00:00Z"));
	}

	test("finds a macOS-recorded session from the Linux path", async () => {
		sessionWithCwd(macCwd, "needle-from-mac");

		const found = await scanAnchors("needle", "cwd", linuxCwd);

		expect(found.map(r => r.anchorName)).toEqual(["needle-from-mac"]);
	});

	test("finds a Linux-recorded session from the macOS path", async () => {
		sessionWithCwd(linuxCwd, "needle-from-linux");

		const found = await scanAnchors("needle", "cwd", macCwd);

		expect(found.map(r => r.anchorName)).toEqual(["needle-from-linux"]);
	});

	// Only the current user's home is reconciled, so two accounts sharing a
	// machine never see each other's anchors.
	test("keeps another user's identically-named project separate", async () => {
		sessionWithCwd(`/Users/not-${user}/Projects/demo`, "needle-someone-else");

		const found = await scanAnchors("needle", "cwd", linuxCwd);

		expect(found).toEqual([]);
	});

	test("still separates different projects under the same home", async () => {
		sessionWithCwd(`/Users/${user}/Projects/other`, "needle-other-project");

		const found = await scanAnchors("needle", "cwd", linuxCwd);

		expect(found).toEqual([]);
	});
});

describe("pivot model instructions", () => {
	test("tell the model to stop the current turn after scheduling", async () => {
		let tool: any;
		registerContextRouter({ registerTool(value: unknown) { tool = value; } } as never);
		expect(tool.promptGuidelines.join(" ")).toContain("call no more tools and end the current turn immediately");

		patchBindCommandContext();
		try {
			ExtensionRunner.prototype.bindCommandContext.call({} as never, {
				navigateTree: async () => ({ cancelled: false }),
				fork: () => {}, newSession: () => {}, switchSession: () => {}, reload: () => {}, waitForIdle: () => {},
			});
		} catch { /* command ops are captured before the stub runner fails */ }

		const sessionManager = {
			getEntries: () => [{ id: "target-entry" }],
			getLabel: (id: string) => id === "target-entry" ? "checkpoint" : undefined,
			getLeafId: () => "current-leaf",
			getEntry: () => null,
		};
		const result = await tool.execute("call", {
			action: "pivot",
			target: "checkpoint",
			carryover: "Keep this",
		}, new AbortController().signal, () => {}, { sessionManager });
		expect(result.content[0].text).toContain("Call no more tools; end the current turn immediately.");
	});
});
