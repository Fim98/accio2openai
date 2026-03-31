/**
 * Normalize Accio credential input (from Keyaos AccioAdapter):
 * full cookie string, phoenix_cookie value, JSON, or raw accessToken.
 */
export function normalizeAccioSecret(raw: string): string {
	let trimmed = raw.trim();

	if (trimmed.includes("phoenix_cookie=")) {
		const match = trimmed.match(/phoenix_cookie=.*?accessToken=([^&;\s]+)/);
		if (match?.[1]) return match[1];
	}

	if (trimmed.includes("accessToken=")) {
		const match = trimmed.match(/accessToken=([^&;\s]+)/);
		if (match?.[1]) return match[1];
	}

	if (trimmed.startsWith("{")) {
		let parsed: Record<string, unknown>;
		try {
			const lastBrace = trimmed.lastIndexOf("}");
			if (lastBrace !== -1) trimmed = trimmed.slice(0, lastBrace + 1);
			parsed = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			throw new Error(
				"Invalid JSON in ACCIO_SECRET. Paste phoenix_cookie value or accessToken.",
			);
		}

		const at =
			(parsed.accessToken as string) ?? (parsed.access_token as string);
		if (at) return at;

		throw new Error(
			'JSON in ACCIO_SECRET must contain "accessToken" or "access_token".',
		);
	}

	return trimmed;
}
