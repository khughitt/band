import { describe, expect, it } from "vitest";
import { LEVELS, countLevels, isBlocking, storedLevel } from "../src/severity.ts";

describe("severity", () => {
	it("maps old labels once and keeps P-levels", () => {
		expect(["Critical", "Important", "Minor", "P1", "P2", "P3"].map(storedLevel)).toEqual([
			"P1",
			"P2",
			"P3",
			"P1",
			"P2",
			"P3",
		]);
		expect(() => storedLevel("Huge")).toThrow("unknown severity Huge");
		expect(LEVELS.filter(isBlocking)).toEqual(["P1", "P2"]);
		expect(countLevels(["P2", "P3", "P2"])).toEqual({ P1: 0, P2: 2, P3: 1 });
	});
});
