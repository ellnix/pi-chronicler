import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));

export const migrationsDir = path.join(packageRoot, "migrations");
export const schemaDoc = path.join(packageRoot, "SCHEMA.md");

/**
 * Where the chronicle lives. Outside pi's own directory, because the log is
 * readable without pi and outlives it.
 */
export function chronicleDir(env: NodeJS.ProcessEnv = process.env): string {
	if (env.CHRONICLER_DIR) return path.resolve(env.CHRONICLER_DIR);
	// The XDG spec says to ignore a relative XDG_DATA_HOME.
	const xdg = env.XDG_DATA_HOME;
	const data = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".local", "share");
	return path.join(data, "chronicler");
}
