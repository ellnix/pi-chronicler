/** Keeps stored text from steering the terminal, and puts errors in the command line's words. */

// Text that may run over several lines. Anywhere else, a line break could pass for a new row.
const MULTILINE = new Set(["why", "detail"]);

function visible(text: string, multiline: boolean): string {
	const lines = multiline ? text.replaceAll("\r\n", "\n") : text;
	return lines.replace(/\p{Cc}/gu, (char) => {
		if (multiline && (char === "\n" || char === "\t")) return char;
		return `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`;
	});
}

/** A copy of what was read, with the control characters in its text spelled out. */
export function printable<T>(value: T, key = ""): T {
	if (typeof value === "string") return visible(value, MULTILINE.has(key)) as T;
	if (Array.isArray(value)) return value.map((item) => printable(item, key)) as T;
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, printable(item, name)])) as T;
}

/** The values as stored. JSON escapes most control characters itself, but not DEL to U+009F. */
export function json(value: unknown): string {
	return JSON.stringify(value, null, 2).replace(/[\u007f-\u009f]/g, (char) => `\\u00${char.charCodeAt(0).toString(16)}`);
}

// The core's messages speak of its functions and fields.
const WORDING: [RegExp, string][] = [
	[/Reopen it with updateThread\(db, (\d+), \{ status: "open" \}\)( or start another thread)?/g, 'Reopen it with "chronicle thread reopen $1"'],
	[/The update to thread (\d+) changes nothing;.*/g, "Thread $1 is already like that; nothing was changed."],
	[/Reopen it in the same call with updateThread\(db, (\d+), \{[^}]*\}\), or start another thread/g, 'Reopen it first with "chronicle thread reopen $1"'],
	[/Omit projectId, pass (\d+), or move the thread with updateThread/g, "Leave out --project, or pass $1"],
	[/Find the (thread|entry)'s id first, or create one/g, '"chronicle $1s" lists the ids'],
	[/Move a thread first with updateThread/g, 'Move one first with "chronicle thread move <thread> <project>"'],
	[/; "yesterday" is for the agent to resolve first/g, ""],
	[/^status "/, '--status "'],
	[/^Chronicler was updated while.*(\(Unknown migrations: .*\))/g,
		"This copy of chronicler is older than the one that last updated the database, so nothing was read or written. Update it. $1"],
	[/Create it, or pass an id that exists|Check the id, or create the project first|Search for the project to get its id, or leave it out( to search all projects)?/g,
		'"chronicle projects" lists the ids'],
	[/Search for the thread to get its id, or leave it out/g, '"chronicle threads" lists the ids'],
	[/List the entry's assets to see the ids/g, '"chronicle show <entry>" shows an entry\'s asset ids'],
	[/^from (\S+) is after to (\S+)\. Swap them/, "--from $1 is after --to $2. Swap them"],
];

export function errorLine(message: string): string {
	const worded = WORDING.reduce((result, [from, to]) => result.replace(from, to), message);
	return visible(worded.replaceAll("\n", " "), false);
}
