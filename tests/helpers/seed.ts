import { faker } from "@faker-js/faker";
import { beforeEach } from "vitest";

const seed = Number(process.env.SEED ?? Math.floor(Math.random() * 1e9));

// Seeded per test, so one test run on its own gets the same data as in the suite.
beforeEach(({ onTestFailed }) => {
	faker.seed(seed);
	onTestFailed(() => console.error(`Repeat with SEED=${seed}`));
});
