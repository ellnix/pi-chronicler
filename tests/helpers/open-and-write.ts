/**
 * Run as a separate process: waits for the moment in argv[4], opens the
 * chronicle in argv[2] and adds the project in argv[3].
 */

import { openChronicle } from "../../src/core/chronicle.ts";

const [dir, name, start] = process.argv.slice(2);
while (Date.now() < Number(start)); // Exact, unlike a timer.
const chronicle = await openChronicle({ dir });
chronicle.write((db) => db.prepare("INSERT INTO projects (name, description) VALUES (?, '')").run(String(name)));
chronicle.close();
