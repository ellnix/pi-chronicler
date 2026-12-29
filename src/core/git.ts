import { execFileSync } from "node:child_process";
import * as fs from "node:fs";

const GIT_TIMEOUT_MS = 2000;
const REMOTE_ERROR =
	"Could not read this folder's git remotes because git failed or took too long. " +
	"Check that git works and that the repository's configuration is valid, then try again.";

/**
 * Fetch URLs of a folder's git remotes, origin first. Git runs with a timeout
 * and without inherited GIT_* settings, so a hook's GIT_DIR cannot point it at
 * another repository. No git or no repository is no remotes; other failures
 * throw, so a broken repository cannot silently turn into a path match.
 */
export function readRemotes(dir: string): string[] {
	if (!existingDirectory(dir)) return [];
	let output: string;
	try {
		output = execFileSync("git", ["-C", dir, "remote", "-v"], {
			encoding: "utf8",
			env: gitEnv(),
			stdio: ["ignore", "pipe", "pipe"],
			timeout: GIT_TIMEOUT_MS,
			windowsHide: true,
		});
	} catch (error) {
		const failure = error as NodeJS.ErrnoException & { stderr?: string | Buffer };
		if (failure.code === "ENOENT") return [];
		const stderr = typeof failure.stderr === "string" ? failure.stderr : failure.stderr?.toString("utf8") ?? "";
		if (stderr.toLowerCase().includes("not a git repository")) return [];
		throw new Error(REMOTE_ERROR);
	}
	return parseRemotes(output);
}

function existingDirectory(dir: string): boolean {
	try {
		return fs.statSync(dir).isDirectory();
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return false;
		throw new Error(REMOTE_ERROR);
	}
}

function gitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined || key.toUpperCase().startsWith("GIT_")) continue;
		env[key] = value;
	}
	env.GIT_TERMINAL_PROMPT = "0";
	env.LC_ALL = "C";
	return env;
}

function parseRemotes(output: string): string[] {
	const byName = new Map<string, string>();
	for (const line of output.split(/\r?\n/)) {
		const tab = line.indexOf("\t");
		if (tab <= 0) continue;
		const name = line.slice(0, tab);
		const rest = line.slice(tab + 1);
		const marker = " (fetch)";
		const at = rest.lastIndexOf(marker);
		if (at <= 0) continue;
		const suffix = rest.slice(at + marker.length);
		if (suffix !== "" && !/^ \[[^\]]*\]$/.test(suffix)) continue;
		byName.set(name, rest.slice(0, at));
	}
	const entries = [...byName];
	const origin = entries.find(([name]) => name === "origin");
	const others = entries
		.filter(([name]) => name !== "origin")
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, url]) => url);
	return origin ? [origin[1], ...others] : others;
}
