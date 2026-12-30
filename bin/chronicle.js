#!/usr/bin/env node
// Nothing is built. Node refuses to strip types under node_modules, where npm
// installs packages, so our own sources are stripped here.
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

const printers = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (warning) => {
	const expected = /^(SQLite|stripTypeScriptTypes) is an experimental feature/;
	if (warning.name === "ExperimentalWarning" && expected.test(warning.message)) return;
	for (const print of printers) print(warning);
});

const sources = new URL("../src/", import.meta.url).href;
registerHooks({
	load(url, context, nextLoad) {
		if (!url.startsWith(sources) || !url.endsWith(".ts")) return nextLoad(url, context);
		const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"));
		return { format: "module", shortCircuit: true, source };
	},
});

await import("../src/cli/run.ts");
