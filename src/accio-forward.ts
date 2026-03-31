import { parseSSEDataLine } from "./shared.js";
import {
	createAccioToOpenAIStream,
	toAccioRequest,
	toOpenAIResponse,
} from "./accio.js";
import {
	pipeAccioToAnthropicStream,
	toAccioFromAnthropic,
	toAnthropicMessageResponse,
} from "./anthropic.js";

export const DEFAULT_ACCIO_GATEWAY_URL =
	"https://phoenix-gw.alibaba.com/api/adk/llm/generateContent";

function extractSseFrames(text: string): Record<string, unknown>[] {
	const frames: Record<string, unknown>[] = [];
	for (const block of text.split("\n\n")) {
		for (const line of block.split("\n")) {
			const dataStr = parseSSEDataLine(line);
			if (dataStr === null) continue;
			try {
				frames.push(JSON.parse(dataStr) as Record<string, unknown>);
			} catch {
				/* skip */
			}
		}
	}
	return frames;
}

export type ForwardFormat = "openai" | "anthropic";

export async function forwardAccioGenerate(
	accioBody: Record<string, unknown>,
	opts: {
		streaming: boolean;
		model: string;
		format: ForwardFormat;
		/** 覆盖默认网关；未传则用 {@link DEFAULT_ACCIO_GATEWAY_URL} */
		gatewayUrl?: string;
	},
): Promise<Response> {
	const apiUrl = opts.gatewayUrl?.trim() || DEFAULT_ACCIO_GATEWAY_URL;

	const upstream = await fetch(apiUrl, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "text/event-stream",
		},
		body: JSON.stringify(accioBody),
	});

	if (!upstream.ok) {
		const errText = await upstream.text();
		if (opts.format === "anthropic") {
			return new Response(
				JSON.stringify({
					type: "error",
					error: {
						type: "api_error",
						message: errText || `Accio upstream error: ${upstream.status}`,
					},
				}),
				{
					status: upstream.status,
					headers: { "Content-Type": "application/json" },
				},
			);
		}
		return new Response(
			JSON.stringify({
				error: {
					message: errText || `Accio upstream error: ${upstream.status}`,
					type: "api_error",
					code: "upstream_error",
				},
			}),
			{
				status: upstream.status,
				headers: { "Content-Type": "application/json" },
			},
		);
	}

	const { model, streaming, format } = opts;

	if (streaming) {
		if (!upstream.body) return new Response("", { status: 502 });

		const stream =
			format === "openai"
				? upstream.body.pipeThrough(createAccioToOpenAIStream(model))
				: pipeAccioToAnthropicStream(upstream.body, model);

		return new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
			},
		});
	}

	const text = await upstream.text();
	const frames = extractSseFrames(text);

	if (format === "openai") {
		return new Response(JSON.stringify(toOpenAIResponse(frames, model)), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}

	return new Response(JSON.stringify(toAnthropicMessageResponse(frames, model)), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

export async function forwardAccioChat(
	token: string,
	body: Record<string, unknown>,
	gatewayUrl?: string,
): Promise<Response> {
	const accioBody = toAccioRequest(body, token);
	return forwardAccioGenerate(accioBody, {
		streaming: body.stream === true,
		model: body.model as string,
		format: "openai",
		gatewayUrl,
	});
}

export async function forwardAccioAnthropicMessages(
	token: string,
	body: Record<string, unknown>,
	gatewayUrl?: string,
): Promise<Response> {
	const accioBody = toAccioFromAnthropic(body, token);
	return forwardAccioGenerate(accioBody, {
		streaming: body.stream === true,
		model: body.model as string,
		format: "anthropic",
		gatewayUrl,
	});
}
