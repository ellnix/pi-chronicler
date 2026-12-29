import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";

export type AliasKind = "remote" | "path" | "name";

export interface Project {
	id: number;
	name: string;
	description: string;
	private: boolean;
}

export interface ProjectInput {
	name: string;
	description?: string;
	private?: boolean;
}

export type ProjectChanges = Partial<ProjectInput>;

export interface ProjectAlias {
	kind: AliasKind;
	value: string;
}

export interface MatchInput {
	dir: string;
	remotes: readonly string[];
}

export interface ProjectMatch {
	project: Project;
	alias: ProjectAlias;
}

interface ProjectRow {
	id: number;
	name: string;
	description: string;
	private: number;
}

interface AliasOwnerRow {
	project_id: number;
	value: string;
	name: string;
}

interface AliasProjectRow extends ProjectRow {
	kind: AliasKind;
	value: string;
}

const REMOTE_SCHEMES = new Set(["git", "http", "https", "ssh"]);

/** `host/owner/repo`, lowercased, without credentials or `.git`; local paths are null. */
export function normaliseRemote(url: string): string | null {
	const raw = url.trim();
	if (raw === "" || /^[A-Za-z]:[\\/]/.test(raw) || /^file:/i.test(raw)) return null;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) return normaliseUrl(raw);
	return normaliseScp(raw);
}

function normaliseUrl(raw: string): string | null {
	const afterScheme = raw.slice(raw.indexOf("://") + 3);
	const delimiter = afterScheme.search(/[/?#]/);
	if (delimiter >= 0 && afterScheme.slice(delimiter).includes("@")) return null;
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	const scheme = parsed.protocol.slice(0, -1).toLowerCase();
	if (!REMOTE_SCHEMES.has(scheme)) return null;
	return remoteFrom(parsed.hostname, parsed.pathname);
}

function normaliseScp(raw: string): string | null {
	const match = /^(?:([^@/\\\s:\[\]]+)@)?(\[[^\[\]/\s]+\]|[^@:/\\\s]+):(.+)$/.exec(raw);
	if (!match) return null;
	const host = match[2];
	const fullPath = match[3];
	if (!host || !fullPath || fullPath.includes("@") || fullPath.includes("\\")) return null;
	const repoPath = fullPath.split(/[?#]/, 1)[0];
	if (!repoPath) return null;
	return remoteFrom(host, repoPath);
}

function normaliseBareRemote(value: string): string | null {
	const raw = value.trim();
	if (raw === "" || raw.includes("@")) return null;
	if (/^[/.~\\]/.test(raw) || /^[A-Za-z]:[\\/]/.test(raw) || /^file:/i.test(raw)) return null;
	const slash = raw.indexOf("/");
	if (slash <= 0) return null;
	const host = raw.slice(0, slash);
	const bracketed = host.startsWith("[") && host.endsWith("]");
	if (/\s/.test(host) || host.includes("\\") || host.includes("?") || host.includes("#")) return null;
	if (!bracketed && host.includes(":")) return null;
	const repoPath = raw.slice(slash + 1).split(/[?#]/, 1)[0] ?? "";
	if (repoPath === "" || repoPath.includes("\\")) return null;
	return remoteFrom(host, repoPath);
}

function remoteFrom(host: string, repoPath: string): string | null {
	const hostname = normaliseHost(host);
	if (hostname === null) return null;
	const segments: string[] = [];
	for (const part of repoPath.split("/")) {
		if (part === "") continue;
		let decoded: string;
		try {
			decoded = decodeURIComponent(part);
		} catch {
			return null;
		}
		if (decoded.includes("@") || decoded.includes("/") || decoded.includes("\\")) return null;
		segments.push(decoded);
	}
	if (segments.length < 2) return null;
	const last = segments[segments.length - 1];
	if (last === undefined) return null;
	const repo = last.replace(/\.git$/i, "");
	if (repo === "") return null;
	segments[segments.length - 1] = repo;
	return `${hostname}/${segments.join("/")}`.toLowerCase();
}

function normaliseHost(host: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(`https://${host}/`);
	} catch {
		return null;
	}
	if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "" || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
		return null;
	}
	return parsed.hostname.toLowerCase();
}

function canonicalRemote(value: string): string | null {
	return normaliseRemote(value) ?? normaliseBareRemote(value);
}

export function createProject(db: DatabaseSync, input: ProjectInput): Project {
	const name = input.name.trim();
	if (name === "") throw new Error("A project needs a non-empty name.");
	const alias = findNameAlias(db, name);
	if (alias) {
		throw new Error(
			`The name "${name}" is already a name alias of project "${alias.name}" (id ${alias.project_id}). ` +
				`Remove that alias first, or choose another name.`,
		);
	}
	const existing = findProjectByName(db, name);
	if (existing) {
		throw new Error(`A project named "${existing.name}" already exists (id ${existing.id}). Use updateProject to change it, or choose another name.`);
	}
	const row = db
		.prepare("INSERT INTO projects (name, description, private) VALUES (?, ?, ?) RETURNING id, name, description, private")
		.get(name, input.description ?? "", input.private ? 1 : 0) as unknown as ProjectRow;
	return toProject(row);
}

export function updateProject(db: DatabaseSync, id: number, changes: ProjectChanges): Project {
	const current = requireProject(db, id);
	let name = current.name;
	if (changes.name !== undefined) {
		name = changes.name.trim();
		if (name === "") throw new Error("A project needs a non-empty name.");
		if (name !== current.name) {
			const alias = findNameAlias(db, name);
			if (alias && alias.project_id !== id) {
				throw new Error(
					`Cannot rename project ${id} to "${name}": that name is already a name alias of project ` +
						`"${alias.name}" (id ${alias.project_id}). Remove that alias first, or choose another name.`,
				);
			}
			const existing = findProjectByName(db, name, id);
			if (existing) {
				throw new Error(`Cannot rename project ${id} to "${name}": project "${existing.name}" (id ${existing.id}) already has that name. Choose another name.`);
			}
		}
	}
	const description = changes.description ?? current.description;
	const isPrivate = changes.private ?? current.private === 1;
	const row = db
		.prepare("UPDATE projects SET name = ?, description = ?, private = ? WHERE id = ? RETURNING id, name, description, private")
		.get(name, description, isPrivate ? 1 : 0, id) as unknown as ProjectRow;
	return toProject(row);
}

export function addAlias(db: DatabaseSync, projectId: number, alias: ProjectAlias): ProjectAlias {
	requireProject(db, projectId);
	const value = canonicalAlias(alias.kind, alias.value);
	if (alias.kind === "name") {
		const named = findProjectByName(db, value);
		if (named && named.id !== projectId) {
			throw new Error(
				`The name "${value}" is already the name of project "${named.name}" (id ${named.id}). ` +
					`A name alias cannot be the name of another project; choose another name or rename that project.`,
			);
		}
	}
	const owner = alias.kind === "path" ? findPathAliasOwner(db, value) : findAliasOwner(db, alias.kind, value);
	if (owner) {
		if (owner.project_id === projectId) return { kind: alias.kind, value: owner.value };
		throw new Error(
			`The ${alias.kind} alias "${value}" is already used by project "${owner.name}" (id ${owner.project_id}). ` +
				`Remove it from that project first, or choose another alias.`,
		);
	}
	db.prepare("INSERT INTO project_aliases (project_id, kind, value) VALUES (?, ?, ?)").run(projectId, alias.kind, value);
	return { kind: alias.kind, value };
}

export function removeAlias(db: DatabaseSync, projectId: number, alias: ProjectAlias): ProjectAlias {
	const project = requireProject(db, projectId);
	let value: string;
	let owner: AliasOwnerRow | undefined;
	if (alias.kind === "path") {
		const forms = pathAliasForms(alias.value);
		value = forms.absolute;
		owner = findPathAliasForRemoval(db, forms);
	} else {
		const exact = alias.kind === "remote" ? findAliasOwner(db, "remote", alias.value) : undefined;
		if (exact) {
			value = alias.value;
			owner = exact;
		} else {
			value = canonicalAlias(alias.kind, alias.value);
			owner = findAliasOwner(db, alias.kind, value);
		}
	}
	if (!owner) {
		throw new Error(`Project "${project.name}" (id ${projectId}) has no ${alias.kind} alias "${value}". Check the alias value; nothing was removed.`);
	}
	if (owner.project_id !== projectId) {
		throw new Error(
			`The ${alias.kind} alias "${value}" belongs to project "${owner.name}" (id ${owner.project_id}), ` +
				`not project "${project.name}" (id ${projectId}). Nothing was removed.`,
		);
	}
	db.prepare("DELETE FROM project_aliases WHERE project_id = ? AND kind = ? AND value = ?").run(projectId, alias.kind, owner.value);
	return { kind: alias.kind, value: owner.value };
}

export function matchProject(db: DatabaseSync, { dir, remotes }: MatchInput): ProjectMatch | null {
	for (const remote of remotes) {
		const value = normaliseRemote(remote);
		if (value === null) continue;
		const row = db
			.prepare(
				`SELECT p.id, p.name, p.description, p.private, pa.kind, pa.value
				 FROM project_aliases pa JOIN projects p ON p.id = pa.project_id
				 WHERE pa.kind = ? AND pa.value = ?`,
			)
			.get("remote", value) as unknown as AliasProjectRow | undefined;
		if (row) return { project: toProject(row), alias: { kind: "remote", value: row.value } };
	}

	const target = canonicalPath(expandHome(dir));
	const rows = db
		.prepare(
			`SELECT p.id, p.name, p.description, p.private, pa.kind, pa.value
			 FROM project_aliases pa JOIN projects p ON p.id = pa.project_id
			 WHERE pa.kind = ?
			 ORDER BY pa.value`,
		)
		.all("path") as unknown as AliasProjectRow[];

	let best: { row: AliasProjectRow; canonical: string; depth: number } | undefined;
	let ties: AliasProjectRow[] = [];
	for (const row of rows) {
		const canonical = canonicalPath(row.value);
		if (!isInside(canonical, target)) continue;
		const depth = pathDepth(canonical);
		if (!best || depth > best.depth) {
			best = { row, canonical, depth };
			ties = [row];
		} else if (depth === best.depth && canonical === best.canonical) {
			ties.push(row);
		}
	}
	if (best) {
		const projects = new Map(ties.map((row) => [row.id, row]));
		if (projects.size > 1) {
			const names = [...projects.values()].map((row) => `"${row.name}" (id ${row.id})`).join(", ");
			throw new Error(
				`The folder "${target}" matches path aliases of more than one project: ${names}. ` +
					`Remove the duplicate path alias, then try again.`,
			);
		}
		return { project: toProject(best.row), alias: { kind: "path", value: best.row.value } };
	}
	return null;
}

function canonicalAlias(kind: AliasKind, value: string): string {
	if (kind === "remote") {
		// Also accept the stored host/owner/repo form, so a returned alias can
		// be removed or added again unchanged.
		const remote = canonicalRemote(value);
		if (remote === null) {
			throw new Error(
				"That is not a usable git remote URL. Use an SSH or HTTPS URL such as git@host:owner/repo.git or " +
					"https://host/owner/repo.git; for a local folder use a path alias. Credentials and malformed URLs are never guessed at.",
			);
		}
		return remote;
	}
	if (kind === "path") return pathAliasForms(value).canonical;
	if (kind === "name") {
		const name = value.trim();
		if (name === "") throw new Error("An alias cannot be empty. Give a non-empty name, remote URL or path.");
		return name;
	}
	throw new Error(`Unknown alias kind: ${String(kind)}. Use "remote", "path" or "name".`);
}

function pathAliasForms(value: string): { absolute: string; canonical: string } {
	const expanded = expandHome(value);
	if (!path.isAbsolute(expanded)) {
		throw new Error(
			"Path aliases must be absolute or start with ~ so they mean the same folder from any working directory. " +
				"Give an absolute path or ~/... instead.",
		);
	}
	const absolute = path.resolve(expanded);
	return { absolute, canonical: canonicalPath(absolute) };
}

function expandHome(value: string): string {
	if (value === "~") return os.homedir();
	if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(os.homedir(), value.slice(2));
	return value;
}

/**
 * Resolves symlinks in the path and its existing parents, keeping any missing
 * or unreadable tail as given. A folder that was deleted still compares by its
 * last real location, and a dead alias never throws at match time.
 */
function canonicalPath(target: string): string {
	const absolute = path.resolve(target);
	let current = absolute;
	const missing: string[] = [];
	while (true) {
		try {
			const real = fs.realpathSync(current);
			return missing.length === 0 ? real : path.join(real, ...missing);
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return absolute;
			missing.unshift(path.basename(current));
			current = parent;
		}
	}
}

function isInside(folder: string, dir: string): boolean {
	const relative = path.relative(folder, dir);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function pathDepth(canonical: string): number {
	return canonical.split(path.sep).filter((segment) => segment !== "").length;
}

function toProject(row: ProjectRow): Project {
	return { id: row.id, name: row.name, description: row.description, private: row.private === 1 };
}

function findProjectByName(db: DatabaseSync, name: string, exceptId?: number): { id: number; name: string } | undefined {
	const sql =
		exceptId === undefined
			? "SELECT id, name FROM projects WHERE name = ? COLLATE NOCASE"
			: "SELECT id, name FROM projects WHERE name = ? COLLATE NOCASE AND id <> ?";
	const statement = db.prepare(sql);
	const row = (exceptId === undefined ? statement.get(name) : statement.get(name, exceptId)) as { id: number; name: string } | undefined;
	return row;
}

function findNameAlias(db: DatabaseSync, name: string): AliasOwnerRow | undefined {
	return db
		.prepare(
			`SELECT pa.project_id, pa.value, p.name
			 FROM project_aliases pa JOIN projects p ON p.id = pa.project_id
			 WHERE pa.kind = ? AND pa.value COLLATE NOCASE = ?`,
		)
		.get("name", name) as AliasOwnerRow | undefined;
}

function findAliasOwner(db: DatabaseSync, kind: AliasKind, value: string): AliasOwnerRow | undefined {
	const comparison = kind === "name" ? "pa.value COLLATE NOCASE = ?" : "pa.value = ?";
	return db
		.prepare(
			`SELECT pa.project_id, pa.value, p.name
			 FROM project_aliases pa JOIN projects p ON p.id = pa.project_id
			 WHERE pa.kind = ? AND ${comparison}`,
		)
		.get(kind, value) as AliasOwnerRow | undefined;
}

function findPathAliasOwner(db: DatabaseSync, canonical: string): AliasOwnerRow | undefined {
	const rows = db
		.prepare(
			`SELECT pa.project_id, pa.value, p.name
			 FROM project_aliases pa JOIN projects p ON p.id = pa.project_id
			 WHERE pa.kind = ?
			 ORDER BY pa.value`,
		)
		.all("path") as unknown as AliasOwnerRow[];
	return rows.find((row) => canonicalPath(row.value) === canonical);
}

function findPathAliasForRemoval(db: DatabaseSync, forms: { absolute: string; canonical: string }): AliasOwnerRow | undefined {
	const exact = findAliasOwner(db, "path", forms.absolute) ?? findAliasOwner(db, "path", forms.canonical);
	if (exact) return exact;
	const rows = db
		.prepare(
			`SELECT pa.project_id, pa.value, p.name
			 FROM project_aliases pa JOIN projects p ON p.id = pa.project_id
			 WHERE pa.kind = ?
			 ORDER BY pa.value`,
		)
		.all("path") as unknown as AliasOwnerRow[];
	return rows.find((row) => {
		const stored = canonicalPath(row.value);
		const lexical = path.resolve(row.value);
		return stored === forms.canonical || stored === forms.absolute || lexical === forms.absolute;
	});
}

function requireProject(db: DatabaseSync, id: number): ProjectRow {
	const row = db.prepare("SELECT id, name, description, private FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
	if (!row) throw new Error(`No project with id ${id}. Check the id, or create the project first.`);
	return row;
}
