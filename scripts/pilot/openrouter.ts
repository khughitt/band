// The pilot key's metered usage: the only invoice-side figure (records crew/docs/specs/2026-10-15-cheap-model-pilot-design.md, "Spending"). A read; it spends nothing.
export async function keyUsage(key: string, fetcher: typeof fetch = fetch): Promise<number> {
	const res = await fetcher("https://openrouter.ai/api/v1/key", { headers: { Authorization: `Bearer ${key}` } });
	if (!res.ok) throw new Error(`OpenRouter key read failed: HTTP ${res.status}`);
	const body = (await res.json()) as { data?: { usage?: unknown } };
	const usage = body.data?.usage;
	if (typeof usage !== "number" || !Number.isFinite(usage) || usage < 0)
		throw new Error("OpenRouter key read: no non-negative numeric usage");
	return usage;
}
