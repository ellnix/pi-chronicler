import type { AssetDeletionFailure } from "../core/assets.ts";
import type { Chronicle } from "../core/chronicle.ts";
import { leftovers } from "../shared/format.ts";
import { printable } from "./output.ts";

/** What the command line is given of the outside world. */
export interface Io {
	input: { isTTY?: boolean };
	output: { isTTY?: boolean; write(text: string): unknown };
	error: { write(text: string): unknown };
	/** Undefined when there is no answer: input ended, or Ctrl-C. */
	ask(question: string): Promise<string | undefined>;
	cwd: string;
}

export interface Option {
	type: "boolean" | "string";
	multiple?: boolean;
	/** What stands for the value in the help. */
	value?: string;
	help: string;
}

export interface Call {
	args: string[];
	options: Record<string, string | boolean | string[] | undefined>;
	io: Io;
	/** Opens the chronicle, so that a call refused for its arguments creates nothing. */
	open(): Promise<Chronicle>;
}

export interface Command {
	/** The words that name it, such as "thread archive". */
	name: string;
	/** Its arguments as the help shows them: <required>, [optional], words... */
	usage: string;
	summary: string;
	options: Record<string, Option>;
	/** May return an exit code other than 0. */
	run(call: Call): Promise<number | void>;
}

export function print(io: Io, text: string): void {
	io.output.write(`${text}\n`);
}

/** Says which files are left that should be gone. The exit code: 1 if any are. */
export function warn(io: Io, undeleted: AssetDeletionFailure[]): number {
	if (undeleted.length === 0) return 0;
	io.error.write(`${leftovers(printable(undeleted))}\n`);
	return 1;
}

export function text(call: Call, name: string): string | undefined {
	return call.options[name] as string | undefined;
}

export function list(call: Call, name: string): string[] {
	return (call.options[name] as string[] | undefined) ?? [];
}

/** An id or a count. The core checks the rest, but cannot say what was typed. */
export function number(given: string, label: string): number {
	if (/^\d+$/.test(given) && Number(given) > 0) return Number(given);
	throw new Error(`${label} must be a whole number of at least 1, not "${given}".`);
}

export function optionalNumber(call: Call, name: string): number | undefined {
	const given = text(call, name);
	return given === undefined ? undefined : number(given, `--${name}`);
}

/** Splits "kind:value" at the first colon, as values such as URLs have their own. */
export function pair(given: string, name: string): { kind: string; value: string } {
	const colon = given.indexOf(":");
	if (colon < 1) throw new Error(`--${name} takes kind:value, not "${given}".`);
	return { kind: given.slice(0, colon), value: given.slice(colon + 1) };
}
