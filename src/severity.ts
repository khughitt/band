export const LEVELS = ["P1", "P2", "P3"] as const;
export type Level = (typeof LEVELS)[number];
export type LevelCounts = Record<Level, number>;

/** P1 and P2 block merging; P3 does not. */
export function isBlocking(level: Level): boolean {
	return level === "P1" || level === "P2";
}

const STORED: Record<string, Level> = { Critical: "P1", Important: "P2", Minor: "P3" };

/**
 * The one place the pre-P-level labels are mapped. Attempt records written before the
 * change keep Critical, Important and Minor; a new review reply must use P1-P3.
 */
export function storedLevel(label: string): Level {
	if ((LEVELS as readonly string[]).includes(label)) return label as Level;
	const mapped = STORED[label];
	if (!mapped) throw new Error(`unknown severity ${label}`);
	return mapped;
}

export function countLevels(levels: Iterable<Level>): LevelCounts {
	const counts: LevelCounts = { P1: 0, P2: 0, P3: 0 };
	for (const l of levels) counts[l]++;
	return counts;
}
