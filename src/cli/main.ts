import { parseArgs } from "node:util";
import { openChronicle, type Chronicle } from "../core/chronicle.ts";
import { errorMessage } from "../shared/format.ts";
import { print, type Command, type Io } from "./command.ts";
import { mergeCommands } from "./merge.ts";
import { errorLine } from "./output.ts";
import { readCommands } from "./read.ts";
import { removeCommands } from "./remove.ts";
import { writeCommands } from "./write.ts";

const commands: Command[] = [...readCommands, ...writeCommands, ...removeCommands, ...mergeCommands];

/** Runs one command line and returns its exit code. Errors become one line on `io.error`. */
export async function main(args: string[], io: Io): Promise<number> {
	let chronicle: Chronicle | undefined;
	try {
		if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
			print(io, overview(commands));
			return 0;
		}
		const command = commands.find(({ name }) => name.split(" ").every((word, i) => args[i] === word));
		if (!command) {
			const group = commands.filter(({ name }) => name.startsWith(`${args[0]} `));
			if (group.length > 0 && (args[1] === undefined || args[1] === "--help" || args[1] === "-h")) {
				print(io, overview(group));
				return 0;
			}
			const given = args.slice(0, group.length > 0 ? 2 : 1).join(" ");
			throw new Error(`There is no command "${given}". "chronicle --help" lists them.`);
		}
		const parsed = parseArgs({
			args: args.slice(command.name.split(" ").length),
			options: { ...command.options, help: { type: "boolean", short: "h" } },
			allowPositionals: true,
			allowNegative: true,
		});
		if (parsed.values.help) {
			print(io, help(command));
			return 0;
		}
		checkArguments(command, parsed.positionals);
		const code = await command.run({
			args: parsed.positionals,
			options: parsed.values as Record<string, string | boolean | string[] | undefined>,
			io,
			open: async () => (chronicle ??= await openChronicle()),
		});
		return code ?? 0;
	} catch (error) {
		io.error.write(`chronicle: ${errorLine(errorMessage(error))}\n`);
		return 1;
	} finally {
		chronicle?.close();
	}
}

function checkArguments({ name, usage }: Command, given: string[]): void {
	if (usage.includes("...")) return;
	const required = usage.split("<").length - 1;
	if (given.length === required) return;
	const takes = required === 0 ? "no arguments" : usage;
	throw new Error(`"chronicle ${name}" takes ${takes}; got ${given.length}. Quote text that has spaces.`);
}

function overview(of: Command[]): string {
	return [
		"Usage: chronicle <command> [options]",
		"",
		"Commands:",
		...columns(of.map((command) => [`${command.name} ${command.usage}`, command.summary])),
		"",
		'"chronicle <command> --help" shows its options.',
	].join("\n");
}

function help({ name, usage, summary, options }: Command): string {
	const rows: [string, string][] = Object.entries(options).map(([option, { value, help }]) => [
		value ? `--${option} <${value}>` : `--${option}`,
		help,
	]);
	rows.push(["-h, --help", "Show this."]);
	return [`Usage: chronicle ${name} ${usage}`.trimEnd() + " [options]", "", summary, "", "Options:", ...columns(rows)].join("\n");
}

function columns(rows: [string, string][]): string[] {
	const width = Math.max(...rows.map(([left]) => left.length));
	return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`);
}
