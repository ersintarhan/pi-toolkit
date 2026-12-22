import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Home prefixes that may introduce the same project. The local home covers the
// normal case; the /Users and /home spellings cover a session that was recorded
// on another OS and synced here. Restricted to the current username so two
// accounts on one machine never collapse into each other.
let cachedHomePrefixes: string[] | undefined;
function homePrefixes(): string[] {
	if (cachedHomePrefixes) return cachedHomePrefixes;
	const home = os.homedir();
	const user = path.basename(home);
	cachedHomePrefixes = [...new Set([home, `/Users/${user}`, `/home/${user}`])];
	return cachedHomePrefixes;
}

/**
 * Spell a recorded directory the way this machine would.
 *
 * A synced session keeps the cwd it was recorded with, and typically only the
 * home prefix differs: `/Users/me/proj` on macOS against `/home/me/proj` on
 * Linux. Paths outside home are returned unchanged, since they cannot be
 * reconciled.
 */
function toLocal(dir: string): string {
	for (const home of homePrefixes()) {
		if (dir === home) return os.homedir();
		if (dir.startsWith(home + path.sep) || dir.startsWith(home + "/")) {
			return os.homedir() + dir.slice(home.length);
		}
	}
	return dir;
}

/**
 * Main checkout of the repository holding `dir`, or undefined outside one.
 *
 * Reads `.git` directly instead of running git, because a recall may ask about
 * hundreds of directories. A repository at home (dotfiles) or above is ignored:
 * it would make every other directory one project.
 */
function repositoryRoot(dir: string): string | undefined {
	const home = os.homedir();
	for (let at = dir; at !== home && path.dirname(at) !== at; at = path.dirname(at)) {
		const git = path.join(at, ".git");
		try {
			if (fs.statSync(git).isDirectory()) return at;
			// A linked worktree has a file here: "gitdir: <main>/.git/worktrees/<name>".
			const gitdir = path.resolve(at, fs.readFileSync(git, "utf8").replace(/^gitdir:\s*/, "").trim());
			const main = /^(.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(gitdir)?.[1];
			return main ?? at;
		} catch { /* no .git here, or the directory is gone: look further up */ }
	}
	return undefined;
}

/**
 * Whether a session belongs to the project at `cwd`: the same directory, or any
 * directory or worktree of the same repository.
 *
 * Worktrees are usually deleted once merged, and git then no longer knows whose
 * they were. One kept in a shared `<folder>/worktrees/<name>` still matches from
 * anywhere inside `<folder>`.
 */
export function projectMatcher(cwd: string): (sessionCwd: string | undefined) => boolean {
	const here = toLocal(cwd);
	const root = repositoryRoot(here) ?? here;
	const cache = new Map<string, boolean>();

	const matches = (dir: string): boolean => {
		if (dir === here) return true;
		const other = repositoryRoot(dir);
		if (other !== undefined || fs.existsSync(dir)) return (other ?? dir) === root;
		if (dir === root) return true;
		const folder = /^(.+?)[\\/]\.?worktrees[\\/][^\\/]/.exec(dir)?.[1];
		if (!folder || folder === os.homedir()) return false;
		return here === folder || here.startsWith(folder + path.sep);
	};
	return (sessionCwd) => {
		// An unknown cwd must fail the check, never match by accident.
		if (sessionCwd === undefined) return false;
		const dir = toLocal(sessionCwd);
		let result = cache.get(dir);
		if (result === undefined) cache.set(dir, (result = matches(dir)));
		return result;
	};
}
