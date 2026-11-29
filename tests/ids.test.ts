import { describe, expect, it } from "vitest";
import { shortId, ulid } from "../src/ids.ts";

describe("ulid", () => {
	it("is 26 Crockford base-32 characters, time-ordered", () => {
		const a = ulid(1_000, () => new Uint8Array(16));
		const b = ulid(2_000, () => new Uint8Array(16));
		expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
		expect(a < b).toBe(true);
	});
	it("refuses a time outside 48 bits", () => {
		expect(() => ulid(-1)).toThrow(/bad time/);
		expect(() => ulid(2 ** 48)).toThrow(/bad time/);
	});
	it("shortId is the last 8 characters, lower-cased", () => {
		expect(shortId("01JABCDEFGHJKMNPQRSTVWXYZ0")).toBe("stvwxyz0");
	});
});
