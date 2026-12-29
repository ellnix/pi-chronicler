import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { faker } from "@faker-js/faker";
import { describe, expect, test } from "vitest";
import { readRemotes } from "../src/core/git.ts";
import {
	addAlias,
	createProject,
	matchProject,
	normaliseRemote,
	removeAlias,
	updateProject,
	type ProjectInput,
} from "../src/core/projects.ts";
import { memoryChronicle, temporaryDir } from "./helpers/databases.ts";
import { createProject as seedProject, insert } from "./helpers/factories.ts";

function newProject(db: Parameters<typeof createProject>[0], overrides: Partial<ProjectInput> = {}) {
	return createProject(db, {
		name: `${faker.word.noun()} ${faker.string.alphanumeric(8)}`,
		description: faker.lorem.sentence(),
		...overrides,
	});
}

function randomRemote() {
	const host = faker.internet.domainName().toLowerCase();
	const owner = faker.string.alphanumeric(8).toLowerCase();
	const repo = faker.string.alphanumeric(8).toLowerCase();
	return { host, owner, repo, key: `${host}/${owner}/${repo}` };
}

function withEnv(changes: Record<string, string | undefined>, work: () => void): void {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(changes)) {
		saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		work();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function testGitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined || key.toUpperCase().startsWith("GIT_")) continue;
		env[key] = value;
	}
	return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: testGitEnv(),
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function initRepo(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
	git(dir, ["init", "-q"]);
}

function initRepoWithCommit(dir: string): void {
	initRepo(dir);
	git(dir, ["config", "user.name", faker.person.fullName()]);
	git(dir, ["config", "user.email", faker.internet.email()]);
	git(dir, ["config", "commit.gpgsign", "false"]);
	git(dir, ["commit", "--allow-empty", "-q", "-m", faker.git.commitMessage()]);
}

describe("normaliseRemote", () => {
	test("gives one host/owner/repo for SSH and HTTPS forms, in lowercase", () => {
		const { host, owner, repo, key } = randomRemote();
		const forms = [
			`git@${host.toUpperCase()}:${owner}/${repo}.git`,
			`git@${host}:${owner}/${repo}`,
			`${host}:${owner}/${repo}.git`,
			`ssh://git@${host}/${owner}/${repo}.git`,
			`ssh://git@${host}:2222/${owner}/${repo}.git`,
			`https://${host}/${owner}/${repo}`,
			`https://${host}:8443/${owner}/${repo}/`,
			`https://${host}/${owner}/${repo}.git/`,
			`https://${host}//${owner}//${repo}.git/`,
			`git@${host}:/${owner}/${repo}`,
			`https://${host.toUpperCase()}/${owner.toUpperCase()}/${repo.toUpperCase()}.git`,
		];
		for (const form of forms) expect(normaliseRemote(form), form).toBe(key);
	});

	test("keeps every nested group segment", () => {
		const { host, owner, repo } = randomRemote();
		const group = faker.string.alphanumeric(6).toLowerCase();
		const expected = `${host}/${owner}/${group}/${repo}`;
		expect(normaliseRemote(`git@${host}:${owner}/${group}/${repo}.git`)).toBe(expected);
		expect(normaliseRemote(`https://${host}/${owner}/${group}/${repo}/`)).toBe(expected);
	});

	test("handles IPv6 hosts", () => {
		const { owner, repo } = randomRemote();
		const expected = `[::1]/${owner}/${repo}`;
		for (const form of [
			`ssh://git@[::1]:2222/${owner}/${repo}.git`,
			`https://[::1]:8443/${owner}/${repo}/`,
			`git@[::1]:${owner}/${repo}`,
		]) {
			expect(normaliseRemote(form), form).toBe(expected);
		}
	});

	test("decodes path escapes and puts hosts through the URL parser", () => {
		const { host, owner, repo } = randomRemote();
		const spaced = `${host}/${owner}/my repo`;
		const unicode = `é${faker.string.alphanumeric(6).toLowerCase()}`;
		expect(normaliseRemote(`https://${host}/${owner}/my%20repo`)).toBe(spaced);
		expect(normaliseRemote(`git@${host}:${owner}/my repo`)).toBe(spaced);
		expect(normaliseRemote(`https://${host}/${owner}/${unicode}`)).toBe(`${host}/${owner}/${unicode}`);
		expect(normaliseRemote(`git@${host}:${owner}/${unicode}`)).toBe(`${host}/${owner}/${unicode}`);
		for (const bad of [
			`https://${host}/${owner}/bad%ZZrepo`,
			`https://${host}/${owner}/a%2Fb`,
			`https://${host}/${owner}/a%5Cb`,
			`https://${host}/${owner}/a%40b`,
		]) {
			expect(normaliseRemote(bad), bad).toBeNull();
		}
		expect(normaliseRemote(`git@[0:0:0:0:0:0:0:1]:${owner}/${repo}`)).toBe(`[::1]/${owner}/${repo}`);
		expect(normaliseRemote(`ssh://[0:0:0:0:0:0:0:1]/${owner}/${repo}`)).toBe(`[::1]/${owner}/${repo}`);
	});

	test("drops credentials, queries and fragments, and never guesses at malformed URLs", () => {
		const { host, owner, repo, key } = randomRemote();
		const user = faker.string.alphanumeric(12);
		const token = faker.string.alphanumeric(24);
		const urls = [
			`https://${user}:${token}@${host}/${owner}/${repo}.git`,
			`https://${token}@${host}/${owner}/${repo}.git`,
			`ssh://${user}:${token}@${host}:22/${owner}/${repo}.git`,
			`https://${host}/${owner}/${repo}.git?private_token=${token}`,
			`https://${host}/${owner}/${repo}.git#${token}`,
			`https://${user}:p@ss${token}@${host}/${owner}/${repo}.git`,
		];
		for (const url of urls) {
			const result = normaliseRemote(url);
			expect(result, url).toBe(key);
			expect(result).not.toContain(user);
			expect(result).not.toContain(token);
		}
		const malformed = [
			`https://${user}:${token}#x@${host}/${owner}/${repo}`,
			`https://${user}:123/${token}@${host}/${owner}/${repo}`,
			`https://${user}:p/${token}@${host}/${owner}/${repo}`,
			`ssh://${user}:${token}#x@${host}/${owner}/${repo}`,
			`https://tokhead/abc/def#x@${host}/${owner}/${repo}`,
			`https://tokhead/abc/def?x@${host}/${owner}/${repo}`,
			`user:to/k#x@${host}/${owner}/${repo}`,
		];
		for (const url of malformed) {
			expect(() => normaliseRemote(url)).not.toThrow();
			expect(normaliseRemote(url)).toBeNull();
		}
	});

	test("gives null for local paths and URLs without a repository path", () => {
		const { host, owner, repo } = randomRemote();
		for (const value of [
			"",
			"   ",
			`/srv/${repo}`,
			`./${repo}`,
			`../${repo}`,
			`~/${repo}`,
			"./a:b",
			`C:\\${repo}\\nested`,
			`C:/${repo}/nested`,
			`file:///srv/${repo}`,
			`file://${host}/srv/${repo}`,
			`file:/srv/${repo}`,
			`ftp://${host}/${owner}/${repo}`,
			`https://${host}`,
			`https://${host}/${owner}`,
			`${host}:`,
			`git@${host}:${owner}/bad@repo`,
			`git@${host}:${owner}/bad\\repo`,
			`[git@${host}:22]:${owner}/${repo}`,
		]) {
			expect(normaliseRemote(value), value).toBeNull();
		}
	});
});

describe("projects and aliases", () => {
	test("creates and updates projects, changing only the fields given", async () => {
		const { chronicle } = await memoryChronicle();
		const name = `${faker.word.noun()} ${faker.string.alphanumeric(8)}`;
		const project = chronicle.write((db) => createProject(db, { name, description: "before", private: true }));
		expect(project).toEqual({ id: project.id, name, description: "before", private: true });

		const described = chronicle.write((db) => updateProject(db, project.id, { description: "after" }));
		expect(described).toEqual({ id: project.id, name, description: "after", private: true });

		const renamed = chronicle.write((db) =>
			updateProject(db, project.id, { name: `${faker.word.noun()} ${faker.string.alphanumeric(8)}`, private: false }),
		);
		expect(renamed).toMatchObject({ id: project.id, description: "after", private: false });
		expect(renamed.name).not.toBe(name);
		expect(() => chronicle.write((db) => updateProject(db, project.id + 1000, { description: "x" }))).toThrow(/No project with id/);
	});

	test("stores path aliases absolute, treats dot variants as one alias, and rejects relatives", async () => {
		const { db } = await memoryChronicle();
		const root = fs.realpathSync(temporaryDir());
		const [first, second] = [newProject(db), newProject(db)];
		const folder = path.join(root, "foo");

		const added = addAlias(db, first.id, { kind: "path", value: `${folder}/` });
		expect(added).toEqual({ kind: "path", value: folder });
		expect(addAlias(db, first.id, { kind: "path", value: `${folder}/.` })).toEqual(added);
		expect(() => addAlias(db, second.id, { kind: "path", value: `${root}/bar/../foo` })).toThrow(first.name);
		expect(db.prepare("SELECT value FROM project_aliases WHERE kind = ?").all("path")).toEqual([{ value: folder }]);

		for (const value of [`relative/${faker.string.alphanumeric(6)}`, `./${faker.string.alphanumeric(6)}`, `~other/${faker.string.alphanumeric(6)}`]) {
			expect(() => addAlias(db, second.id, { kind: "path", value })).toThrow(/absolute|~/);
		}
		expect(db.prepare("SELECT count(*) AS n FROM project_aliases WHERE project_id = ?").get(second.id)).toEqual({ n: 0 });
	});

	test("treats paths differing only in case as different folders", async () => {
		const { db } = await memoryChronicle();
		const root = fs.realpathSync(temporaryDir());
		const [upperProject, lowerProject] = [newProject(db), newProject(db)];
		const stem = `Case-${faker.string.alphanumeric(8)}`;
		const upper = path.join(root, stem.toUpperCase());
		const lower = path.join(root, stem.toLowerCase());
		addAlias(db, upperProject.id, { kind: "path", value: upper });
		addAlias(db, lowerProject.id, { kind: "path", value: lower });
		expect(matchProject(db, { dir: path.join(upper, "sub"), remotes: [] })?.project.id).toBe(upperProject.id);
		expect(matchProject(db, { dir: path.join(lower, "sub"), remotes: [] })?.project.id).toBe(lowerProject.id);
	});

	test("expands ~ as a path alias", async () => {
		const { db } = await memoryChronicle();
		const project = newProject(db);
		const added = addAlias(db, project.id, { kind: "path", value: "~" });
		expect(path.isAbsolute(added.value)).toBe(true);
		const below = path.join(os.homedir(), `chronicler-test-${faker.string.alphanumeric(10)}`, "below");
		const match = matchProject(db, { dir: below, remotes: [] });
		expect(match).toMatchObject({ project: { id: project.id }, alias: { kind: "path", value: added.value } });
		expect(matchProject(db, { dir: "~", remotes: [] })?.project.id).toBe(project.id);
		expect(matchProject(db, { dir: `~/sub-${faker.string.alphanumeric(8)}`, remotes: [] })?.project.id).toBe(project.id);
	});

	test("expands ~ in the directory passed to matchProject too", async () => {
		const { db } = await memoryChronicle();
		const project = newProject(db);
		const name = `project-${faker.string.alphanumeric(8)}`;
		const added = addAlias(db, project.id, { kind: "path", value: `~/${name}` });
		expect(matchProject(db, { dir: `~/${name}/child`, remotes: [] })).toEqual({
			project: expect.objectContaining({ id: project.id }),
			alias: added,
		});
	});

	test("stores remote aliases normalised, drops credentials, and removes by any URL form", async () => {
		const { db } = await memoryChronicle();
		const project = newProject(db);
		const { host, owner, repo, key } = randomRemote();
		const secret = faker.string.alphanumeric(24);
		const raw = `https://cred:${secret}@${host}/${owner}/${repo}.git`;

		const added = addAlias(db, project.id, { kind: "remote", value: raw });
		expect(added).toEqual({ kind: "remote", value: key });
		const stored = db.prepare("SELECT value FROM project_aliases").all() as { value: string }[];
		expect(stored).toEqual([{ value: key }]);
		expect(stored.map((row) => row.value).join("\n")).not.toContain(secret);

		const otherDir = fs.realpathSync(temporaryDir());
		expect(matchProject(db, { dir: otherDir, remotes: [`git@${host.toUpperCase()}:${owner}/${repo}.git`] })?.project.id).toBe(project.id);
		expect(addAlias(db, project.id, { kind: "remote", value: `https://${host}/${owner}/${repo}` })).toEqual(added);
		expect(removeAlias(db, project.id, added)).toEqual(added);
		expect(addAlias(db, project.id, { kind: "remote", value: `git@${host}:${owner}/${repo}.git` })).toEqual(added);
		expect(removeAlias(db, project.id, { kind: "remote", value: `https://${host}/${owner}/${repo}` })).toEqual(added);
		expect(matchProject(db, { dir: otherDir, remotes: [raw] })).toBeNull();

		const badUrl = `https://cred:${secret}#x@${host}/${owner}/${repo}`;
		let message = "";
		try {
			addAlias(db, project.id, { kind: "remote", value: badUrl });
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toMatch(/remote URL/);
		expect(message).not.toContain(secret);
	});

	test("normalises bare host/owner/repo aliases too, dropping .git and queries", async () => {
		const { db } = await memoryChronicle();
		const project = newProject(db);
		const { host, owner, repo, key } = randomRemote();
		const secret = faker.string.alphanumeric(20);
		const upperOwner = owner.toUpperCase();
		const upperRepo = repo.toUpperCase();
		const added = addAlias(db, project.id, { kind: "remote", value: `${host.toUpperCase()}/${upperOwner}/${upperRepo}.git` });
		expect(added).toEqual({ kind: "remote", value: key });
		expect(addAlias(db, project.id, { kind: "remote", value: `${host}/${owner}/${repo}/` })).toEqual(added);
		const queried = addAlias(db, project.id, {
			kind: "remote",
			value: `${host}/${owner}/${faker.string.alphanumeric(8)}?private_token=${secret}`,
		});
		expect(queried.value).not.toContain(secret);
		expect(queried.value).not.toContain("?");
		expect(matchProject(db, { dir: fs.realpathSync(temporaryDir()), remotes: [`git@${host}:${owner}/${repo}.git`] })?.project.id).toBe(project.id);
	});

	test("removes the exact stored remote alias first, even when its stored form normalises elsewhere", async () => {
		const { db } = await memoryChronicle();
		const project = newProject(db);
		const { host, owner, repo, key } = randomRemote();
		const first = addAlias(db, project.id, { kind: "remote", value: `https://${host}/${owner}/${repo}` });
		expect(first.value).toBe(key);
		const second = addAlias(db, project.id, { kind: "remote", value: `https://${host}/${owner}/${repo}.git.git` });
		expect(second.value).toBe(`${key}.git`);
		expect(removeAlias(db, project.id, second)).toEqual(second);
		expect(db.prepare("SELECT value FROM project_aliases WHERE kind = ?").all("remote")).toEqual([{ value: first.value }]);

		for (const encoded of ["a%2520b", "a%23b"]) {
			const added = addAlias(db, project.id, { kind: "remote", value: `https://${host}/${owner}/${encoded}` });
			expect(removeAlias(db, project.id, added)).toEqual(added);
		}
	});

	test("refuses local paths, password fragments and unsupported schemes as remote aliases", async () => {
		const { db } = await memoryChronicle();
		const project = newProject(db);
		const { host, owner, repo } = randomRemote();
		const token = faker.string.alphanumeric(16);
		const inputs = [
			`/srv/a/${token}`,
			`../a/b/${token}`,
			`~/a/b/${token}`,
			`tok/a/b#x@${host}/${owner}/${repo}`,
			`ftp://${host}/${owner}/${repo}`,
		];
		for (const value of inputs) {
			expect(() => addAlias(db, project.id, { kind: "remote", value }), value).toThrow(/remote URL/);
		}
		expect(db.prepare("SELECT count(*) AS n FROM project_aliases").get()).toEqual({ n: 0 });
	});

	test("keeps name aliases and project names from colliding in either direction", async () => {
		const { db } = await memoryChronicle();
		const first = newProject(db);
		const second = newProject(db);
		const aliasName = `Alias-${faker.string.alphanumeric(10)}`;

		expect(addAlias(db, first.id, { kind: "name", value: aliasName })).toEqual({ kind: "name", value: aliasName });
		expect(() => addAlias(db, second.id, { kind: "name", value: aliasName.toUpperCase() })).toThrow(first.name);
		expect(() => createProject(db, { name: aliasName.toLowerCase(), description: "x" })).toThrow(first.name);
		expect(() => updateProject(db, second.id, { name: aliasName.toLowerCase() })).toThrow(first.name);
		expect(() => addAlias(db, second.id, { kind: "name", value: first.name.toUpperCase() })).toThrow(first.name);

		expect(addAlias(db, first.id, { kind: "name", value: aliasName.toLowerCase() })).toEqual({ kind: "name", value: aliasName });
		expect(removeAlias(db, first.id, { kind: "name", value: aliasName.toLowerCase() })).toEqual({ kind: "name", value: aliasName });
	});

	test("trims project names and name aliases before checking and storing", async () => {
		const { db } = await memoryChronicle();
		const base = `Name-${faker.string.alphanumeric(10)}`;
		const first = createProject(db, { name: `  ${base}  `, description: "x" });
		expect(first.name).toBe(base);
		expect(() => createProject(db, { name: ` ${base.toUpperCase()} `, description: "x" })).toThrow(first.name);
		const second = newProject(db);
		expect(() => addAlias(db, second.id, { kind: "name", value: ` ${base} ` })).toThrow(first.name);
		const aliasName = `Alias-${faker.string.alphanumeric(10)}`;
		const added = addAlias(db, second.id, { kind: "name", value: `  ${aliasName}  ` });
		expect(added).toEqual({ kind: "name", value: aliasName });
		expect(removeAlias(db, second.id, { kind: "name", value: ` ${aliasName} ` })).toEqual(added);
	});

	test("errors on duplicate project names with the existing project's name", async () => {
		const { db } = await memoryChronicle();
		const first = createProject(db, { name: `Dup-${faker.string.alphanumeric(10)}`, description: "one" });
		expect(() => createProject(db, { name: first.name.toUpperCase(), description: "two" })).toThrow(first.name);
		const second = newProject(db);
		expect(() => updateProject(db, second.id, { name: first.name.toUpperCase() })).toThrow(first.name);
	});

	test("lets a project take its own alias as its name, and its own name as a name alias", async () => {
		const { db } = await memoryChronicle();
		const project = newProject(db);
		const aliasName = `Own-${faker.string.alphanumeric(10)}`;
		addAlias(db, project.id, { kind: "name", value: aliasName });
		expect(updateProject(db, project.id, { name: ` ${aliasName} ` }).name).toBe(aliasName);
		const second = newProject(db);
		expect(addAlias(db, second.id, { kind: "name", value: ` ${second.name} ` })).toEqual({ kind: "name", value: second.name });
	});

	test("errors on removing an alias that does not exist or belongs to another project", async () => {
		const { db } = await memoryChronicle();
		const [first, second] = [newProject(db), newProject(db)];
		const folder = path.join(fs.realpathSync(temporaryDir()), faker.string.alphanumeric(8));

		expect(() => removeAlias(db, first.id, { kind: "path", value: folder })).toThrow(/has no path alias/);
		expect(() => addAlias(db, first.id + 1000, { kind: "path", value: folder })).toThrow(/No project with id/);
		addAlias(db, first.id, { kind: "path", value: folder });
		expect(() => removeAlias(db, second.id, { kind: "path", value: folder })).toThrow(first.name);
		expect(matchProject(db, { dir: folder, remotes: [] })?.project.id).toBe(first.id);
	});

	test("takes part in the caller's transaction, and read-only matching works in read", async () => {
		const { chronicle } = await memoryChronicle();
		const root = fs.realpathSync(temporaryDir());
		const { host, owner, repo } = randomRemote();
		const remote = `git@${host}:${owner}/${repo}.git`;

		expect(() =>
			chronicle.write((db) => {
				const project = newProject(db, { name: `${faker.word.noun()} ${faker.string.alphanumeric(8)}` });
				addAlias(db, project.id, { kind: "remote", value: remote });
				throw new Error("undo");
			}),
		).toThrow("undo");
		const counts = chronicle.read((db) => ({
			projects: (db.prepare("SELECT count(*) AS n FROM projects").get() as { n: number }).n,
			aliases: (db.prepare("SELECT count(*) AS n FROM project_aliases").get() as { n: number }).n,
		}));
		expect(counts).toEqual({ projects: 0, aliases: 0 });

		const project = chronicle.write((db) => {
			const created = newProject(db);
			addAlias(db, created.id, { kind: "path", value: root });
			return created;
		});
		const match = chronicle.read((db) => matchProject(db, { dir: path.join(root, "sub"), remotes: [] }));
		expect(match?.project.id).toBe(project.id);
	});
});

describe("matchProject", () => {
	test("remotes win over paths, remotes are tried in the given order, and only exact values match", async () => {
		const { chronicle, db } = await memoryChronicle();
		const root = fs.realpathSync(temporaryDir());
		const { host, owner, repo } = randomRemote();
		const firstUrl = `git@${host}:${owner}/${repo}.git`;
		const secondRepo = faker.string.alphanumeric(8).toLowerCase();
		const secondUrl = `https://${host}:443/${owner}/${secondRepo}.git`;
		const [byPath, byFirst, bySecond] = [newProject(db), newProject(db), newProject(db)];
		addAlias(db, byPath.id, { kind: "path", value: root });
		addAlias(db, byFirst.id, { kind: "remote", value: firstUrl });
		addAlias(db, bySecond.id, { kind: "remote", value: secondUrl });

		const match = chronicle.read((db) => matchProject(db, { dir: path.join(root, "child"), remotes: [secondUrl, firstUrl] }));
		expect(match).toEqual({
			project: expect.objectContaining({ id: bySecond.id }),
			alias: { kind: "remote", value: `${host}/${owner}/${secondRepo}` },
		});
		const fallback = chronicle.read((db) =>
			matchProject(db, { dir: path.join(root, "child"), remotes: [`https://${host}/${owner}/${faker.string.alphanumeric(8)}`] }),
		);
		expect(fallback?.project.id).toBe(byPath.id);

		const outside = fs.realpathSync(temporaryDir());
		for (const near of [`https://${host}/${owner}/${repo}-extra`, `https://${host}/${owner}/${repo}/sub`]) {
			expect(matchProject(db, { dir: outside, remotes: [near] })).toBeNull();
		}
		const relativeProject = newProject(db);
		addAlias(db, relativeProject.id, { kind: "remote", value: "vendor/libs/thing" });
		expect(matchProject(db, { dir: outside, remotes: ["vendor/libs/thing"] })).toBeNull();
	});

	test("matches nested path aliases by segment, most specific first, and root covers everything", async () => {
		const { chronicle, db } = await memoryChronicle();
		const root = fs.realpathSync(temporaryDir());
		const [wide, narrow] = [seedProject(db), seedProject(db)];
		addAlias(db, wide.id, { kind: "path", value: path.join(root, "a") });
		addAlias(db, narrow.id, { kind: "path", value: path.join(root, "a", "foo") });
		const match = (dir: string) => chronicle.read((db) => matchProject(db, { dir, remotes: [] }));

		expect(match(path.join(root, "a", "foo", "deep"))?.project.id).toBe(narrow.id);
		expect(match(path.join(root, "a", "foo"))?.project.id).toBe(narrow.id);
		expect(match(path.join(root, "a", "foobar"))?.project.id).toBe(wide.id);
		expect(match(path.join(root, "a", "..foo"))?.project.id).toBe(wide.id);
		expect(match(root)).toBeNull();

		const { db: secondDb } = await memoryChronicle();
		const everything = seedProject(secondDb);
		addAlias(secondDb, everything.id, { kind: "path", value: "/" });
		expect(matchProject(secondDb, { dir: path.join(root, "deep", "down"), remotes: [] })?.project.id).toBe(everything.id);
		expect(matchProject(secondDb, { dir: "/", remotes: [] })?.project.id).toBe(everything.id);
	});

	test("matches symlinked folders both ways, after folders disappear, and with dead aliases present", async () => {
		const { db } = await memoryChronicle();
		const root = fs.realpathSync(temporaryDir());
		const real = path.join(root, `real-${faker.string.alphanumeric(8)}`);
		fs.mkdirSync(path.join(real, "sub"), { recursive: true });
		const link = path.join(root, `link-${faker.string.alphanumeric(8)}`);
		fs.symlinkSync(real, link, "dir");

		const viaLink = newProject(db);
		const added = addAlias(db, viaLink.id, { kind: "path", value: link });
		expect(added.value).toBe(real);
		expect(matchProject(db, { dir: real, remotes: [] })?.project.id).toBe(viaLink.id);
		expect(matchProject(db, { dir: path.join(real, "sub"), remotes: [] })?.project.id).toBe(viaLink.id);

		const other = newProject(db);
		expect(() => addAlias(db, other.id, { kind: "path", value: real })).toThrow(viaLink.name);

		const real2 = path.join(root, `real2-${faker.string.alphanumeric(8)}`);
		fs.mkdirSync(real2, { recursive: true });
		const link2 = path.join(root, `link2-${faker.string.alphanumeric(8)}`);
		fs.symlinkSync(real2, link2, "dir");
		const second = seedProject(db);
		addAlias(db, second.id, { kind: "path", value: real2 });
		expect(matchProject(db, { dir: path.join(link2, "sub"), remotes: [] })?.project.id).toBe(second.id);

		fs.rmSync(real2, { recursive: true });
		expect(matchProject(db, { dir: path.join(real2, "gone"), remotes: [] })?.project.id).toBe(second.id);

		fs.unlinkSync(link);
		const dead = seedProject(db);
		addAlias(db, dead.id, { kind: "path", value: path.join(root, `gone-${faker.string.alphanumeric(8)}`) });
		expect(matchProject(db, { dir: path.join(real, "sub"), remotes: [] })?.project.id).toBe(viaLink.id);
	});

	test("keeps a moved path alias removable and detects it through the new folder too", async () => {
		const { db } = await memoryChronicle();
		const root = fs.realpathSync(temporaryDir());
		const oldFolder = path.join(root, "old");
		fs.mkdirSync(oldFolder);
		const first = newProject(db);
		const second = newProject(db);
		const added = addAlias(db, first.id, { kind: "path", value: oldFolder });
		const newFolder = path.join(root, "new");
		fs.renameSync(oldFolder, newFolder);
		fs.symlinkSync(newFolder, oldFolder, "dir");

		expect(matchProject(db, { dir: path.join(oldFolder, "sub"), remotes: [] })).toMatchObject({
			project: { id: first.id },
			alias: { kind: "path", value: added.value },
		});
		expect(() => addAlias(db, second.id, { kind: "path", value: oldFolder })).toThrow(first.name);
		expect(() => addAlias(db, second.id, { kind: "path", value: newFolder })).toThrow(first.name);
		expect(addAlias(db, first.id, { kind: "path", value: oldFolder })).toEqual(added);
		expect(removeAlias(db, first.id, { kind: "path", value: oldFolder })).toEqual(added);
		expect(matchProject(db, { dir: path.join(oldFolder, "sub"), remotes: [] })).toBeNull();

		const otherRoot = fs.realpathSync(temporaryDir());
		const otherOld = path.join(otherRoot, "old");
		fs.mkdirSync(otherOld);
		const third = newProject(db);
		addAlias(db, third.id, { kind: "path", value: otherOld });
		const otherNew = path.join(otherRoot, "new");
		fs.renameSync(otherOld, otherNew);
		fs.symlinkSync(otherNew, otherOld, "dir");
		expect(removeAlias(db, third.id, { kind: "path", value: otherNew })).toEqual({ kind: "path", value: otherOld });
	});

	test("resolves symlinks above an unreadable folder", async () => {
		const { db } = await memoryChronicle();
		const root = fs.realpathSync(temporaryDir());
		const real = path.join(root, `real-${faker.string.alphanumeric(8)}`);
		const locked = path.join(real, "locked");
		fs.mkdirSync(locked, { recursive: true });
		const link = path.join(root, `link-${faker.string.alphanumeric(8)}`);
		fs.symlinkSync(real, link, "dir");
		const project = seedProject(db);
		addAlias(db, project.id, { kind: "path", value: link });
		fs.chmodSync(locked, 0o000);
		try {
			expect(matchProject(db, { dir: path.join(link, "locked", "inside"), remotes: [] })?.project.id).toBe(project.id);
		} finally {
			fs.chmodSync(locked, 0o755);
		}
	});

	test("removes each stored path alias by its own value when one now links to the other", async () => {
		for (const removeFirst of ["a", "b"] as const) {
			const { db } = await memoryChronicle();
			const root = fs.realpathSync(temporaryDir());
			const dirA = path.join(root, "a");
			const dirB = path.join(root, "b");
			fs.mkdirSync(dirA);
			fs.mkdirSync(dirB);
			const projectA = newProject(db);
			const projectB = newProject(db);
			const addedA = addAlias(db, projectA.id, { kind: "path", value: dirA });
			const addedB = addAlias(db, projectB.id, { kind: "path", value: dirB });
			fs.rmdirSync(dirA);
			fs.symlinkSync(dirB, dirA, "dir");

			expect(() => matchProject(db, { dir: path.join(dirB, "sub"), remotes: [] })).toThrow(projectA.name);
			expect(() => matchProject(db, { dir: path.join(dirB, "sub"), remotes: [] })).toThrow(projectB.name);
			if (removeFirst === "a") {
				expect(removeAlias(db, projectA.id, addedA)).toEqual(addedA);
				expect(matchProject(db, { dir: path.join(dirB, "sub"), remotes: [] })?.project.id).toBe(projectB.id);
			} else {
				expect(removeAlias(db, projectB.id, addedB)).toEqual(addedB);
				expect(matchProject(db, { dir: path.join(dirB, "sub"), remotes: [] })?.project.id).toBe(projectA.id);
			}
		}
	});

	test("refuses an ambiguous real folder claimed by two projects", async () => {
		const { db } = await memoryChronicle();
		const root = fs.realpathSync(temporaryDir());
		const real = path.join(root, `real-${faker.string.alphanumeric(8)}`);
		fs.mkdirSync(real, { recursive: true });
		const link = path.join(root, `link-${faker.string.alphanumeric(8)}`);
		fs.symlinkSync(real, link, "dir");
		const [first, second] = [seedProject(db), seedProject(db)];
		insert(db, "project_aliases", { project_id: first.id, kind: "path", value: real });
		insert(db, "project_aliases", { project_id: second.id, kind: "path", value: link });

		expect(() => matchProject(db, { dir: path.join(real, "sub"), remotes: [] })).toThrow(first.name);
		expect(() => matchProject(db, { dir: path.join(real, "sub"), remotes: [] })).toThrow(second.name);
	});
});

describe("readRemotes", () => {
	test("lists fetch URLs with origin first", () => {
		const dir = path.join(temporaryDir(), "repo");
		initRepo(dir);
		const { host, owner, repo } = randomRemote();
		const origin = `git@${host}:${owner}/${repo}.git`;
		const alpha = `https://${host}/${owner}/alpha-${faker.string.alphanumeric(8)}.git`;
		const zeta = `https://${host}/${owner}/zeta-${faker.string.alphanumeric(8)}.git`;
		git(dir, ["remote", "add", "zeta", zeta]);
		git(dir, ["remote", "add", "origin", origin]);
		git(dir, ["remote", "add", "alpha", alpha]);

		expect(readRemotes(dir)).toEqual([origin, alpha, zeta]);
	});

	test("uses expanded fetch URLs from insteadOf, and match normalises credentials away", async () => {
		const { chronicle, db } = await memoryChronicle();
		const dir = path.join(temporaryDir(), "repo");
		initRepo(dir);
		const { host, owner, repo, key } = randomRemote();
		const prefix = `zz${faker.string.alphanumeric(8)}:`;
		const base = `https://${host}/`;
		git(dir, ["config", `url.${base}.insteadOf`, prefix]);
		git(dir, ["remote", "add", "origin", `${prefix}${owner}/${repo}.git`]);
		expect(readRemotes(dir)).toEqual([`${base}${owner}/${repo}.git`]);

		const token = faker.string.alphanumeric(24);
		const credPrefix = `yy${faker.string.alphanumeric(8)}:`;
		const credBase = `https://user:${token}@${host}/`;
		git(dir, ["config", `url.${credBase}.insteadOf`, credPrefix]);
		git(dir, ["remote", "set-url", "origin", `${credPrefix}${owner}/${repo}.git`]);
		const project = newProject(db);
		addAlias(db, project.id, { kind: "remote", value: `https://${host}/${owner}/${repo}.git` });

		const match = chronicle.read((db) => matchProject(db, { dir, remotes: readRemotes(dir) }));
		expect(match).toMatchObject({ project: { id: project.id }, alias: { kind: "remote", value: key } });
		const stored = db.prepare("SELECT value FROM project_aliases").all() as { value: string }[];
		expect(stored).toEqual([{ value: key }]);
		expect(stored.map((row) => row.value).join("\n")).not.toContain(token);
	});

	test("gives no remotes outside a repository, for a missing folder, without git, or from global config", () => {
		const folder = fs.realpathSync(temporaryDir());
		expect(readRemotes(folder)).toEqual([]);
		expect(readRemotes(path.join(folder, "missing"))).toEqual([]);

		const home = temporaryDir();
		const xdg = path.join(home, ".config");
		fs.mkdirSync(path.join(xdg, "git"), { recursive: true });
		const { host, owner, repo } = randomRemote();
		fs.writeFileSync(path.join(xdg, "git", "config"), `[remote "origin"]\n\turl = https://${host}/${owner}/${repo}.git\n`);
		withEnv({ HOME: home, XDG_CONFIG_HOME: xdg }, () => {
			expect(readRemotes(folder)).toEqual([]);
		});

		withEnv({ PATH: temporaryDir() }, () => {
			expect(readRemotes(folder)).toEqual([]);
		});
	});

	test("recognises a non-repository only when git runs in the C locale", () => {
		const bin = temporaryDir();
		const fakeGit = path.join(bin, "git");
		fs.writeFileSync(
			fakeGit,
			`#!/bin/sh\nif [ "$LC_ALL" = "C" ]; then echo "fatal: not a git repository" >&2; else echo "fatal: pas un depot git" >&2; fi\nexit 128\n`,
			{ mode: 0o755 },
		);
		withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, LC_ALL: "fr_FR.UTF-8" }, () => {
			expect(readRemotes(temporaryDir())).toEqual([]);
		});
	});

	test("ignores inherited GIT_* settings that point at another repository", () => {
		const parent = temporaryDir();
		const first = path.join(parent, "first");
		const second = path.join(parent, "second");
		initRepo(first);
		initRepo(second);
		const one = randomRemote();
		const two = randomRemote();
		const firstUrl = `git@${one.host}:${one.owner}/${one.repo}.git`;
		const secondUrl = `git@${two.host}:${two.owner}/${two.repo}.git`;
		git(first, ["remote", "add", "origin", firstUrl]);
		git(second, ["remote", "add", "origin", secondUrl]);

		withEnv(
			{
				GIT_DIR: path.join(first, ".git"),
				GIT_WORK_TREE: first,
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "remote.origin.url",
				GIT_CONFIG_VALUE_0: firstUrl,
			},
			() => {
				expect(readRemotes(second)).toEqual([secondUrl]);
			},
		);
	});

	test("reads remotes with a partial-clone filter suffix", () => {
		const dir = path.join(temporaryDir(), "repo");
		initRepo(dir);
		const { host, owner, repo } = randomRemote();
		const url = `https://${host}/${owner}/${repo}.git`;
		git(dir, ["remote", "add", "origin", url]);
		git(dir, ["config", "remote.origin.partialclonefilter", "blob:none"]);
		expect(readRemotes(dir)).toEqual([url]);
	});

	test("lists one fetch URL per remote when a remote has two URLs", () => {
		const dir = path.join(temporaryDir(), "repo");
		initRepo(dir);
		const { host, owner, repo } = randomRemote();
		const first = `https://${host}/${owner}/${repo}.git`;
		const second = `https://${host}/${owner}/second-${faker.string.alphanumeric(8)}.git`;
		git(dir, ["remote", "add", "origin", first]);
		git(dir, ["remote", "set-url", "--add", "origin", second]);
		expect(readRemotes(dir)).toEqual([first]);
	});

	test(
		"throws on a git that hangs instead of pretending there are no remotes",
		() => {
			const bin = temporaryDir();
			const fakeGit = path.join(bin, "git");
			fs.writeFileSync(fakeGit, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
			const started = Date.now();
			withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` }, () => {
				expect(() => readRemotes(temporaryDir())).toThrow(/Could not read this folder's git remotes/);
			});
			expect(Date.now() - started).toBeLessThan(5000);
		},
		10_000,
	);

	test("throws a fixed error for a broken repository config without leaking git output", () => {
		const dir = path.join(temporaryDir(), "repo");
		initRepo(dir);
		const secret = faker.string.alphanumeric(20);
		fs.writeFileSync(path.join(dir, ".git", "config"), `[bad\n# ${secret}\n`);
		let error: unknown;
		try {
			readRemotes(dir);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toMatch(/Could not read this folder's git remotes/);
		expect(message).not.toContain(secret);
		expect((error as Error).cause).toBeUndefined();
	});

	test("does not let git's stderr reach the terminal", () => {
		const bin = temporaryDir();
		const marker = `SECRET-${faker.string.alphanumeric(20)}`;
		const fakeGit = path.join(bin, "git");
		fs.writeFileSync(fakeGit, `#!/bin/sh\necho "${marker}" >&2\nexit 1\n`, { mode: 0o755 });
		const moduleUrl = new URL("../src/core/git.ts", import.meta.url).href;
		const script = `import { readRemotes } from ${JSON.stringify(moduleUrl)}; try { readRemotes(process.argv[1]); } catch {}`;
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, temporaryDir()], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
			stdio: ["ignore", "pipe", "pipe"],
		});
		expect(result.status).toBe(0);
		expect(result.stdout).not.toContain(marker);
		expect(result.stderr).not.toContain(marker);
	});

	test("finds the same repository through a clone and a worktree", async () => {
		const { chronicle, db } = await memoryChronicle();
		const parent = temporaryDir();
		const main = path.join(parent, "main");
		initRepoWithCommit(main);
		const { host, owner, repo, key } = randomRemote();
		const ssh = `git@${host}:${owner}/${repo}.git`;
		const https = `https://${host}/${owner}/${repo}.git`;
		git(main, ["remote", "add", "origin", ssh]);
		const worktree = path.join(parent, "worktree");
		git(main, ["worktree", "add", "-q", worktree]);
		const clone = path.join(parent, "clone");
		git(parent, ["clone", "-q", main, clone]);
		git(clone, ["remote", "set-url", "origin", https]);

		const project = newProject(db);
		addAlias(db, project.id, { kind: "remote", value: ssh });
		for (const dir of [main, worktree, clone]) {
			const remotes = readRemotes(dir);
			expect(remotes).toHaveLength(1);
			const match = chronicle.read((db) => matchProject(db, { dir, remotes }));
			expect(match).toMatchObject({ project: { id: project.id }, alias: { kind: "remote", value: key } });
		}
	});
});
