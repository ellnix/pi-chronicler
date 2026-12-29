/** Run as a separate process: opens the chronicle in argv[2] and adds a project. */

import { openChronicle } from "../../src/core/chronicle.ts";

const [dir, name] = process.argv.slice(2);
const chronicle = await openChronicle({ dir });
chronicle.write((db) => db.prepare("INSERT INTO projects (name, description) VALUES (?, '')").run(String(name)));
chronicle.close();
