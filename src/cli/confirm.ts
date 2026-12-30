/** Nothing is deleted or merged without an explicit yes to what was shown. */
import { print, type Io } from "./command.ts";

/** There is no way round this, so that an agent with a shell does not delete by accident. */
export function requireTerminal(io: Io): void {
	if (io.input.isTTY && io.output.isTTY) return;
	throw new Error("This asks before it changes anything, and there is no terminal to ask in. Run it yourself in a terminal.");
}

/** Anything but yes means no, and so does no answer at all. */
export async function confirmed(io: Io, question: string): Promise<boolean> {
	const answer = await io.ask(`${question} [y/N] `);
	if (answer === undefined) print(io, "");
	return /^y(es)?$/i.test(answer?.trim() ?? "");
}
