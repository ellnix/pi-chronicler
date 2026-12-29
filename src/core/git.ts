import { execFileSync } from "node:child_process";

const GIT_TIMEOUT_MS = 2000;

/**
 * Fetch URLs of a folder's git remotes, origin first. Git runs with a timeout
 * and without inherited GIT_* settings, so a hook's GIT_DIR cannot point it at
 * another repository. Anything that is not a readable repository is no remotes.
 */
export function readRemotes(dir: string): string[] {
	let output: string;
	try {
		output = execFileSync("git", ["-C", dir, "remote", "-v"], {
			encoding: "utf8",
			env: gitEnv(),
			stdio: ["ignore", "pipe", "pipe"],
			timeout: GIT_TIMEOUT_MS,
			windowsHide: true,
		});
	} catch {
		return [];
	}
	return parseRemotes(output);
}

function gitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined || key.toUpperCase().startsWith("GIT_")) continue;
		env[key] = value;
	}
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_OPTIONAL_LOCKS = "0";
	return env;
}

function parseRemotes(output: string): string[] {
	const byName = new Map<string, string>();
	for (const line of output.split(/\r?\n/)) {
		const tab = line.indexOf("\t");
		if (tab <= 0) continue;
		const name = line.slice(0, tab);
		const rest = line.slice(tab + 1);
		if (!rest.endsWith(" (fetch)")) continue;
		const url = rest.slice(0, -" (fetch)".length);
		if (!byName.has(name)) byName.set(name, url);
	}
	const entries = [...byName];
	const origin = entries.find(([name]) => name === "origin");
	const others = entries
		.filter(([name]) => name !== "origin")
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, url]) => url);
	return origin ? [origin[1], ...others] : others;
}
