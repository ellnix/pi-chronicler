/** Ties `main` to the process: its arguments, streams and terminal. */
import { createInterface } from "node:readline";
import { main } from "./main.ts";

// A reader such as `head` may stop before the end of a long list.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
	if (error.code !== "EPIPE") throw error;
	process.exit();
});

/** Undefined when input ends or Ctrl-C is pressed instead of an answer. */
function ask(question: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		const lines = createInterface({ input: process.stdin, output: process.stdout });
		lines.on("close", () => resolve(undefined));
		lines.question(question, (answer) => {
			resolve(answer);
			lines.close();
		});
	});
}

process.exitCode = await main(process.argv.slice(2), {
	input: process.stdin,
	output: process.stdout,
	error: process.stderr,
	cwd: process.cwd(),
	ask,
});
