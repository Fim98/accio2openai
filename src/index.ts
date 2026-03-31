import { Hono } from "hono";
import { cors } from "hono/cors";
import { ACCIO_MODEL_IDS } from "./accio.js";
import { forwardAccioAnthropicMessages, forwardAccioChat } from "./accio-forward.js";
import type { Env } from "./env.js";
import { normalizeAccioSecret } from "./accio-token.js";

function loadAccioToken(env: Env): string {
	const raw =
		env.ACCIO_SECRET?.trim() ||
		env.ACCIO_ACCESS_TOKEN?.trim() ||
		env.ACCIO_PHOENIX_COOKIE?.trim();
	if (!raw) {
		throw new Error(
			"Set ACCIO_SECRET (or ACCIO_ACCESS_TOKEN) with accessToken, phoenix_cookie, or JSON.",
		);
	}
	return normalizeAccioSecret(raw);
}

function gatewayUrlFromEnv(env: Env): string | undefined {
	return env.ACCIO_GATEWAY_URL?.trim();
}

function normalizeReasoning(body: Record<string, unknown>): void {
	if (body.reasoning_effort) return;
	const r = body.reasoning as { effort?: string } | undefined;
	if (r?.effort) {
		body.reasoning_effort = r.effort;
		delete body.reasoning;
	}
}

const app = new Hono<{ Bindings: Env }>();

app.use(
	"*",
	cors({
		origin: "*",
		allowMethods: ["GET", "POST", "OPTIONS"],
		allowHeaders: [
			"Content-Type",
			"Authorization",
			"x-api-key",
			"anthropic-version",
			"anthropic-beta",
		],
	}),
);

app.use("*", async (c, next) => {
	const required = c.env.OPENAI_API_KEY?.trim();
	if (!required) return next();

	const auth =
		c.req.header("Authorization")?.replace(/^Bearer\s+/i, "").trim() ||
		c.req.header("x-api-key")?.trim();
	if (!auth || auth !== required) {
		if (c.req.path.startsWith("/v1/messages")) {
			return c.json(
				{
					type: "error",
					error: {
						type: "authentication_error",
						message: "Incorrect API key provided",
					},
				},
				401,
			);
		}
		return c.json(
			{
				error: {
					message: "Incorrect API key provided",
					type: "invalid_request_error",
					code: "invalid_api_key",
				},
			},
			401,
		);
	}
	return next();
});

app.get("/health", (c) => c.json({ status: "ok" }));

app.get("/v1/models", (c) => {
	const data = ACCIO_MODEL_IDS.map((id) => ({
		id,
		object: "model",
		created: 0,
		owned_by: "accio",
	}));
	return c.json({ object: "list", data });
});

app.post("/v1/chat/completions", async (c) => {
	let body: Record<string, unknown>;
	try {
		body = await c.req.json();
	} catch {
		return c.json(
			{
				error: {
					message: "Invalid JSON body",
					type: "invalid_request_error",
					code: "invalid_json",
				},
			},
			400,
		);
	}

	const model = body.model as string | undefined;
	if (!model) {
		return c.json(
			{
				error: {
					message: "Missing required parameter: model",
					type: "invalid_request_error",
					param: "model",
				},
			},
			400,
		);
	}

	const messages = body.messages;
	if (!Array.isArray(messages) || messages.length === 0) {
		return c.json(
			{
				error: {
					message: "messages is required and must be a non-empty array",
					type: "invalid_request_error",
					param: "messages",
				},
			},
			400,
		);
	}

	normalizeReasoning(body);

	if ("provider" in body) delete body.provider;

	let token: string;
	try {
		token = loadAccioToken(c.env);
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		return c.json(
			{
				error: {
					message: msg,
					type: "invalid_request_error",
					code: "configuration_error",
				},
			},
			500,
		);
	}

	return forwardAccioChat(token, body, gatewayUrlFromEnv(c.env));
});

app.post("/v1/messages", async (c) => {
	let body: Record<string, unknown>;
	try {
		body = await c.req.json();
	} catch {
		return c.json(
			{
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "Invalid JSON body",
				},
			},
			400,
		);
	}

	const model = body.model as string | undefined;
	if (!model) {
		return c.json(
			{
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "Missing required parameter: model",
				},
			},
			400,
		);
	}

	const messages = body.messages;
	if (!Array.isArray(messages) || messages.length === 0) {
		return c.json(
			{
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "messages: Field required",
				},
			},
			400,
		);
	}

	if (body.max_tokens == null) {
		body.max_tokens = 8192;
	}

	if ("provider" in body) delete body.provider;

	let token: string;
	try {
		token = loadAccioToken(c.env);
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		return c.json(
			{
				type: "error",
				error: {
					type: "invalid_request_error",
					message: msg,
				},
			},
			500,
		);
	}

	try {
		return await forwardAccioAnthropicMessages(
			token,
			body,
			gatewayUrlFromEnv(c.env),
		);
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		return c.json(
			{
				type: "error",
				error: { type: "invalid_request_error", message: msg },
			},
			400,
		);
	}
});

export default app;
