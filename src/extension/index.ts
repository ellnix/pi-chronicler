import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { retryPendingDeletions } from "../core/assets.ts";
import { openChronicle, type Chronicle } from "../core/chronicle.ts";
import { chronicleDir } from "../core/paths.ts";
import { sessionContext } from "./context.ts";
import { errorMessage, leftovers } from "../shared/format.ts";
import { notify } from "./format.ts";
import { registerTools } from "./tools.ts";

const skillsDir = fileURLToPath(new URL("../../skills", import.meta.url));

export default function chronicler(pi: ExtensionAPI): void {
	// Set by pi-quartermaster only while a crew member's extensions load, and
	// gone again afterwards, so it has to be read here.
	if (process.env.QM_CHILD) return;

	let opening: Promise<Chronicle> | undefined;
	const open = (): Promise<Chronicle> => {
		opening ??= openChronicle().catch((error) => {
			opening = undefined; // The next call tries again.
			const message = `Could not open the chronicle at ${chronicleDir()}; nothing was read or written: ${errorMessage(error)}`;
			throw new Error(message, { cause: error });
		});
		return opening;
	};
	// Fixed for the session, to keep the prompt cache.
	let context = "";

	pi.on("session_start", async (_event, ctx) => {
		let chronicle: Chronicle | Error;
		try {
			chronicle = await open();
			const left = retryPendingDeletions(chronicle);
			if (left.length > 0) notify(ctx, leftovers(left), "warning");
		} catch (error) {
			chronicle = new Error(errorMessage(error));
			notify(ctx, errorMessage(error), "warning");
		}
		context = sessionContext(chronicle, ctx.cwd);
	});

	pi.on("before_agent_start", (event) => {
		if (context) (event.systemPromptOptions.sections ??= {}).chronicler = context;
	});

	pi.on("resources_discover", () => (fs.existsSync(skillsDir) ? { skillPaths: [skillsDir] } : undefined));

	pi.on("session_shutdown", async () => {
		const pending = opening;
		opening = undefined;
		(await pending?.catch(() => undefined))?.close();
	});

	registerTools(pi, open);
}
