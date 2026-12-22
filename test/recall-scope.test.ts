import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { projectMatcher } from "../src/auto-context/project-scope";

const temp: string[] = [];
afterEach(() => {
	for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** <folder>/app is a repo with live worktree <folder>/worktrees/live; <folder>/other is another repo. */
function workspace() {
	const folder = mkdtempSync(join(tmpdir(), "pi-scope-"));
	temp.push(folder);
	const app = join(folder, "app");
	const live = join(folder, "worktrees", "live");
	const other = join(folder, "other");
	for (const dir of [join(app, ".git", "worktrees", "live"), join(app, "src"), join(live, "src"), join(other, ".git"), join(folder, "plain")]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(live, ".git"), `gitdir: ${join(app, ".git", "worktrees", "live")}\n`);
	return { folder, app, live, other };
}

describe("projectMatcher", () => {
	test("a repository, its subdirectories and its worktrees are one project", () => {
		const { app, live, other, folder } = workspace();
		const all = [app, join(app, "src"), live, join(live, "src")];
		for (const here of all) {
			const matches = projectMatcher(here);
			for (const dir of all) expect(matches(dir)).toBe(true);
			expect(matches(join(app, "deleted-dir"))).toBe(true);
			for (const dir of [other, folder, join(folder, "plain"), undefined]) expect(matches(dir)).toBe(false);
		}
	});

	test("reads relative gitdir links", () => {
		const { app, live } = workspace();
		writeFileSync(join(live, ".git"), "gitdir: ../../app/.git/worktrees/live\n");
		expect(projectMatcher(app)(live)).toBe(true);
	});

	test("a submodule is its own project", () => {
		const { app } = workspace();
		const sub = join(app, "sub");
		mkdirSync(sub);
		writeFileSync(join(sub, ".git"), "gitdir: ../.git/modules/sub\n");
		expect(projectMatcher(app)(sub)).toBe(false);
	});

	test("a deleted worktree matches from inside its shared folder only", () => {
		const { folder, app, live } = workspace();
		const gone = join(folder, "worktrees", "gone");
		for (const here of [folder, app, live]) expect(projectMatcher(here)(gone)).toBe(true);
		expect(projectMatcher(workspace().app)(gone)).toBe(false);
		// Not a worktree: a deleted directory matches only itself.
		expect(projectMatcher(app)(join(folder, "gone"))).toBe(false);
		expect(projectMatcher(gone)(gone)).toBe(true);
	});

	test("never treats home itself as the project", () => {
		const matches = projectMatcher(join(homedir(), "no-such-project-a"));
		expect(matches(join(homedir(), "no-such-project-b"))).toBe(false);
		expect(matches(join(homedir(), "worktrees", "no-such-worktree"))).toBe(false);
	});
});
