/** Decode one JSON document, rejecting repeated fields at every depth. */
export function strictJson(text: string): unknown {
	const data: unknown = JSON.parse(text);
	// JSON.parse validates syntax, but collapses duplicate keys. Walk the original string tokens to reject ambiguity.
	const scopes: Set<string>[] = [];
	for (const [token, key] of text.matchAll(/("(?:\\.|[^"\\])*")\s*:|"(?:\\.|[^"\\])*"|[{}]/g)) {
		if (key !== undefined) {
			const keys = scopes.at(-1);
			const name = JSON.parse(key) as string;
			if (keys?.has(name)) throw new Error("duplicate JSON keys");
			keys?.add(name);
		} else if (token === "{") scopes.push(new Set());
		else if (token === "}") scopes.pop();
	}
	return data;
}
