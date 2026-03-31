/**
 * Cloudflare Worker bindings（`wrangler.toml` / Dashboard / `wrangler secret`）
 */
export interface Env {
	/** Accio：accessToken、phoenix_cookie 整段、或含 accessToken 的 JSON */
	ACCIO_SECRET?: string;
	ACCIO_ACCESS_TOKEN?: string;
	ACCIO_PHOENIX_COOKIE?: string;
	/** 可选：设置后要求 Authorization: Bearer 或 x-api-key 与此一致 */
	OPENAI_API_KEY?: string;
	/** 可选：覆盖默认 Phoenix 网关 URL */
	ACCIO_GATEWAY_URL?: string;
}
