/** Recreates the throwaway chronicle in .dev/, never the real one. */

import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { openChronicle } from "../src/core/chronicle.ts";

const dir = fileURLToPath(new URL("../.dev", import.meta.url));
fs.rmSync(dir, { recursive: true, force: true });
(await openChronicle({ dir })).close();
console.log(`Fresh chronicle in ${dir}`);
