/** The UTC format every timestamp column requires: 2026-12-29T13:30:00Z. */
export function utcTimestamp(date: Date = new Date()): string {
	return `${date.toISOString().slice(0, 19)}Z`;
}

/** The user's clock. Both default to the system's, and can be set by tests. */
export interface TimeOptions {
	/** An IANA time zone, such as "Europe/Berlin". */
	timeZone?: string;
	now?: Date | (() => Date);
}

export interface Clock extends TimeOptions {
	readonly timeZone: string;
	readonly now: () => Date;
}

export interface LocalMoment {
	/** UTC, for happened_at. */
	happenedAt: string;
	/** The user's calendar day of happened_at, for local_date. */
	localDate: string;
	/** The user's calendar day now. */
	today: string;
}

export function clock(options: TimeOptions = {}): Clock {
	const system = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const chosen = options.timeZone ?? system ?? "UTC";
	// POSIX: an empty TZ means UTC, which Intl reports as the unusable "Etc/Unknown".
	const timeZone = chosen === "Etc/Unknown" ? "UTC" : chosen;
	formatter(timeZone); // An unknown zone is reported before anything is written.
	const now = options.now;
	return {
		timeZone,
		now: () => {
			const date = typeof now === "function" ? now() : now ?? new Date();
			if (Number.isNaN(date.getTime())) throw new Error("The clock gave an invalid date; give now a valid Date.");
			return date;
		},
	};
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
	const cached = formatters.get(timeZone);
	if (cached) return cached;
	let made: Intl.DateTimeFormat;
	try {
		made = new Intl.DateTimeFormat("en-US", {
			timeZone,
			calendar: "gregory",
			numberingSystem: "latn",
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		});
	} catch {
		throw new Error(`Unknown time zone "${timeZone}". Give an IANA name such as "Europe/Berlin", or omit timeZone for the system's.`);
	}
	formatters.set(timeZone, made);
	return made;
}

/** The wall clock in the zone, comparable as a string: 2026-12-29T13:30:00. */
function wallClock(date: Date, timeZone: string): string {
	const parts = formatter(timeZone).formatToParts(date);
	const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
	return `${value("year").padStart(4, "0")}-${value("month")}-${value("day")}T${value("hour")}:${value("minute")}:${value("second")}`;
}

function offsetMinutes(date: Date, timeZone: string): number {
	return (Date.parse(`${wallClock(date, timeZone)}Z`) - date.getTime()) / 60_000;
}

export function localDay(at: string | Date, options: TimeOptions = {}): string {
	const date = typeof at === "string" ? new Date(at) : at;
	if (Number.isNaN(date.getTime())) throw new Error(`"${at}" is not a UTC timestamp or a Date.`);
	return wallClock(date, clock(options).timeZone).slice(0, 10);
}

const LOCAL_INPUT = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const DAY_FORMAT = `Give a local day as YYYY-MM-DD, optionally with a time as YYYY-MM-DDTHH:MM; "yesterday" is for the agent to resolve first.`;

/**
 * The first UTC instant whose wall clock is the one asked for, or, when a
 * clock change skips that time, the same clock reading shifted forward by the
 * gap (02:30 -> 03:30). A repeated time takes its first occurrence, so both
 * answers are stable.
 */
function localToUtc(wall: string, timeZone: string, input: string): Date {
	const wallAsUtc = Date.parse(`${wall}Z`);
	// Offsets on either side of a clock change near the day are both candidates.
	const offsets = new Set<number>();
	for (const hours of [-48, -24, 0, 24, 48]) offsets.add(offsetMinutes(new Date(wallAsUtc + hours * 3_600_000), timeZone));
	const candidates = [...offsets].map((offset) => new Date(wallAsUtc - offset * 60_000)).sort((a, b) => a.getTime() - b.getTime());
	const walls = candidates.map((date) => wallClock(date, timeZone));
	const exact = candidates.find((_, i) => walls[i] === wall);
	if (exact) return exact;
	const afterGap = candidates.find((_, i) => walls[i]! > wall);
	if (afterGap) return afterGap;
	throw new Error(`"${input}" does not exist in ${timeZone}: the clock skipped it. Give a local time that exists, or a day and let noon be chosen. ${DAY_FORMAT}`);
}

/** Turns the local day the work was done on into the two columns that record it. */
export function resolveWorkedAt(workedAt: string | undefined, options: TimeOptions = {}): LocalMoment {
	const zone = clock(options);
	const now = zone.now();
	const today = wallClock(now, zone.timeZone).slice(0, 10);
	const current = { happenedAt: utcTimestamp(now), localDate: today, today };
	if (workedAt === undefined) return current;

	const match = LOCAL_INPUT.exec(workedAt);
	if (!match) throw new Error(`"${workedAt}" is not a local day, with or without a time. ${DAY_FORMAT}`);
	const day = match[1]!;
	const date = new Date(`${day}T00:00:00Z`);
	if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
		throw new Error(`"${day}" is not a calendar day; "yesterday" is for the agent to resolve first. ${DAY_FORMAT}`);
	}
	if (day > today) {
		throw new Error(`${day} is in the future in ${zone.timeZone}, where today is ${today}. Log work once it has happened, or give today or an earlier day.`);
	}
	const [hour, minute, second] = [match[2], match[3], match[4]];
	if (hour !== undefined && (Number(hour) > 23 || Number(minute) > 59 || Number(second ?? "0") > 59)) {
		throw new Error(`"${workedAt}" is not a local time; hours are 00-23 and minutes and seconds 00-59. ${DAY_FORMAT}`);
	}

	// A bare today is now. A bare past day is local noon, far from the night
	// hours when clocks usually change, so it reads back as the day given.
	if (hour === undefined && day === today) return current;
	const wall = `${day}T${hour ?? "12"}:${minute ?? "00"}:${second ?? "00"}`;
	const happened = localToUtc(wall, zone.timeZone, workedAt);
	const localDate = wallClock(happened, zone.timeZone).slice(0, 10);
	if (localDate !== day) {
		throw new Error(`"${workedAt}" has no local time on ${day} in ${zone.timeZone}: the clock change puts it on ${localDate}. Give that day instead, or a local time that exists. ${DAY_FORMAT}`);
	}
	if (happened.getTime() > now.getTime()) {
		throw new Error(`"${workedAt}" is later than now in ${zone.timeZone} (now is ${utcTimestamp(now)}). Give an earlier local time, or the bare day.`);
	}
	return { happenedAt: utcTimestamp(happened), localDate, today };
}
