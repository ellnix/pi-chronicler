import type { Chronicle } from "../core/chronicle.ts";
import { readRemotes } from "../core/git.ts";
import { matchProject, normaliseRemote } from "../core/projects.ts";
import { errorMessage } from "../shared/format.ts";
import { today } from "./format.ts";

/** What every run is told. It says nothing about when to log: the skill does. */
export function sessionContext(chronicle: Chronicle | Error, dir: string): string {
	return [
		"Chronicler (the chronicle_* tools) keeps the user's log of work done.",
		`At the start of this session, today was ${today()}.`,
		matchLine(chronicle, dir),
	].join("\n");
}

function matchLine(chronicle: Chronicle | Error, dir: string): string {
	try {
		if (chronicle instanceof Error) throw chronicle;
		// Before the read: git may take seconds, and its URLs may hold credentials.
		const remotes = readRemotes(dir);
		const match = chronicle.read((db) => matchProject(db, { dir, remotes }));
		if (!match) return noMatch(remotes);
		const { project, alias } = match;
		return (
			`The current directory matches project ${project.id} "${project.name}"${project.private ? " (private: ask the user before showing its work to others)" : ""} ` +
			`through its ${alias.kind} alias ${alias.value}. That is a default, not a rule: use the project the work belongs to.`
		);
	} catch (error) {
		return `The project of the current directory could not be determined: ${errorMessage(error)}`;
	}
}

/** Names the remote, so that a project made for it is found from other clones too. */
function noMatch(remotes: string[]): string {
	const none = "No project in the chronicle matches the current directory";
	// Only ever the normalised form: a raw URL may hold credentials.
	const remote = remotes.map(normaliseRemote).find((value) => value !== null);
	return remote ? `${none}, whose git remote is ${remote}. If you create one for it, give that remote as an alias.` : `${none}.`;
}
