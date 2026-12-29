/** The UTC format every timestamp column requires: 2026-12-29T13:30:00Z. */
export function utcTimestamp(date: Date = new Date()): string {
	return `${date.toISOString().slice(0, 19)}Z`;
}
