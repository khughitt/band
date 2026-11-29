import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A ULID: 48-bit millisecond time then 80 random bits, in Crockford base 32. */
export function ulid(now: number = Date.now(), rand: (n: number) => Uint8Array = randomBytes): string {
	if (!Number.isInteger(now) || now < 0 || now > 2 ** 48 - 1) throw new Error(`ulid: bad time ${now}`);
	let time = "";
	let t = now;
	for (let i = 0; i < 10; i++) {
		time = ALPHABET[t % 32] + time;
		t = Math.floor(t / 32);
	}
	const bytes = rand(16);
	let random = "";
	for (let i = 0; i < 16; i++) random += ALPHABET[bytes[i] % 32];
	return time + random;
}

export function shortId(id: string): string {
	return id.slice(-8).toLowerCase();
}
