/**
 * Anthropic Messages API ↔ Accio ADK (same upstream as OpenAI route).
 */

import { createAccioToOpenAIStream, toOpenAIResponse, type OpenAIToolCall } from "./accio.js";
import { parseSSEDataLine } from "./shared.js";

interface AccioPart {
	text?: string;
	function_call?: { id: string; name: string; args_json: string };
	function_response?: { id: string; name: string; response_json: string };
}

interface AccioContent {
	role: "user" | "model" | "tool";
	parts: AccioPart[];
}

function extractSystemBlocks(system: unknown): string[] {
	if (system == null) return [];
	if (typeof system === "string") return system.trim() ? [system] : [];
	if (!Array.isArray(system)) return [];
	const out: string[] = [];
	for (const b of system) {
		const block = b as { type?: string; text?: string };
		if (block?.type === "text" && typeof block.text === "string") out.push(block.text);
	}
	return out;
}

/** Expand one Anthropic message into Accio contents (ordered). */
function expandAnthropicMessage(m: {
	role: string;
	content: unknown;
}): AccioContent[] {
	const role = m.role;
	if (role === "user") {
		if (typeof m.content === "string") {
			return [{ role: "user", parts: [{ text: m.content }] }];
		}
		if (!Array.isArray(m.content)) {
			return [{ role: "user", parts: [{ text: String(m.content ?? "") }] }];
		}
		const out: AccioContent[] = [];
		const textAccum: string[] = [];
		const flushText = () => {
			if (textAccum.length) {
				out.push({
					role: "user",
					parts: [{ text: textAccum.join("\n") }],
				});
				textAccum.length = 0;
			}
		};
		for (const block of m.content) {
			const b = block as Record<string, unknown>;
			if (b.type === "text") {
				textAccum.push(String(b.text ?? ""));
			} else if (b.type === "tool_result") {
				flushText();
				const rawContent = b.content;
				const resultStr =
					typeof rawContent === "string"
						? rawContent
						: JSON.stringify(rawContent ?? null);
				out.push({
					role: "tool",
					parts: [
						{
							function_response: {
								id: String(b.tool_use_id ?? ""),
								name: String(b.name ?? ""),
								response_json: JSON.stringify({
									content: resultStr,
									is_error: Boolean(b.is_error),
								}),
							},
						},
					],
				});
			}
		}
		flushText();
		return out;
	}

	if (role === "assistant") {
		if (typeof m.content === "string") {
			return [{ role: "model", parts: [{ text: m.content }] }];
		}
		if (!Array.isArray(m.content)) {
			return [{ role: "model", parts: [{ text: String(m.content ?? "") }] }];
		}
		const parts: AccioPart[] = [];
		for (const block of m.content) {
			const b = block as Record<string, unknown>;
			if (b.type === "text") {
				parts.push({ text: String(b.text ?? "") });
			} else if (b.type === "tool_use") {
				const input = b.input;
				const argsJson =
					typeof input === "string"
						? input
						: JSON.stringify(input ?? {});
				parts.push({
					function_call: {
						id: String(b.id ?? ""),
						name: String(b.name ?? ""),
						args_json: argsJson,
					},
				});
			}
		}
		return [{ role: "model", parts }];
	}

	return [];
}

export function toAccioFromAnthropic(
	body: Record<string, unknown>,
	token: string,
): Record<string, unknown> {
	const rawMessages = body.messages;
	if (!Array.isArray(rawMessages)) {
		throw new Error("messages must be an array");
	}

	const systemTexts = extractSystemBlocks(body.system);
	const contents: AccioContent[] = [];

	for (const m of rawMessages) {
		const msg = m as { role: string; content: unknown };
		contents.push(...expandAnthropicMessage(msg));
	}

	const model = body.model as string;

	const request: Record<string, unknown> = {
		model,
		token,
		empid: "",
		tenant: "",
		iai_tag: "",
		request_id: `req-${Date.now()}`,
		message_id: "",
		contents,
		include_thoughts: false,
		stop_sequences: (body.stop_sequences as string[] | undefined) ?? [],
		properties: {},
	};

	if (systemTexts.length > 0) {
		const systemBlock = systemTexts.join("\n\n");
		const firstUserIdx = contents.findIndex((c) => c.role === "user");
		if (firstUserIdx >= 0) {
			const firstUser = contents[firstUserIdx];
			const existingText =
				firstUser.parts.map((p) => p.text ?? "").join("") || "";
			contents[firstUserIdx] = {
				role: "user",
				parts: [{ text: `${systemBlock}\n\n${existingText}` }],
			};
		} else {
			contents.unshift({
				role: "user",
				parts: [{ text: systemBlock }],
			});
		}
	}

	if (body.temperature != null) {
		request.temperature = body.temperature;
	} else if (body.top_p != null) {
		request.top_p = body.top_p;
	}
	if (body.max_tokens != null) request.max_output_tokens = body.max_tokens;

	if (request.max_output_tokens == null) request.max_output_tokens = 8192;

	if (body.response_format != null)
		request.response_format = body.response_format;

	const tools = body.tools as
		| {
				name: string;
				description?: string;
				input_schema?: unknown;
		  }[]
		| undefined;
	if (tools?.length) {
		request.tools = tools.map((t) => ({
			name: t.name,
			description: t.description ?? "",
			parameters_json: JSON.stringify(t.input_schema ?? {}),
		}));
	}

	if (body.tool_choice != null) {
		const choice = body.tool_choice;
		if (typeof choice === "string") {
			request.tool_choice = choice;
		} else if (typeof choice === "object") {
			request.tool_choice = choice;
		}
	}

	return request;
}

function finishToAnthropicStopReason(
	fr: string | null | undefined,
): string {
	switch (fr) {
		case "stop":
			return "end_turn";
		case "length":
			return "max_tokens";
		case "tool_calls":
			return "tool_use";
		case "content_filter":
			return "content_filter";
		default:
			return "end_turn";
	}
}

export function toAnthropicMessageResponse(
	frames: Record<string, unknown>[],
	model: string,
): Record<string, unknown> {
	const openAi = toOpenAIResponse(frames, model) as {
		choices?: {
			message?: {
				content?: string | null;
				tool_calls?: OpenAIToolCall[];
			};
			finish_reason?: string | null;
		}[];
		usage?: {
			prompt_tokens: number;
			completion_tokens: number;
			total_tokens: number;
		};
		id?: string;
	};

	const choice = openAi.choices?.[0];
	const msg = choice?.message;
	const text = (msg?.content ?? "") || "";
	const toolCalls = msg?.tool_calls ?? [];
	const stopReason = finishToAnthropicStopReason(choice?.finish_reason);

	const content: Record<string, unknown>[] = [];
	if (text) {
		content.push({ type: "text", text });
	}
	for (const tc of toolCalls) {
		let input: unknown;
		try {
			input = JSON.parse(tc.function.arguments);
		} catch {
			input = { raw: tc.function.arguments };
		}
		content.push({
			type: "tool_use",
			id: tc.id,
			name: tc.function.name,
			input,
		});
	}

	const u = openAi.usage;
	const usage = u
		? {
				input_tokens: u.prompt_tokens,
				output_tokens: u.completion_tokens,
			}
		: undefined;

	const id = `msg_${(openAi.id ?? "").replace(/^chatcmpl-/, "")}`;

	return {
		id,
		type: "message",
		role: "assistant",
		content,
		model,
		stop_reason: stopReason,
		...(usage && { usage }),
	};
}

/**
 * OpenAI chat.completion.chunk SSE → Anthropic Messages SSE (event + data lines).
 * Pairs with {@link createAccioToOpenAIStream} on the same Accio upstream.
 */
export function createOpenAiSseToAnthropicSseTransform(
	model: string,
): TransformStream<Uint8Array, Uint8Array> {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	let buffer = "";
	const msgId = `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;

	let messageStarted = false;
	let textBlockOpen = false;
	const textBlockIndex = 0;
	let hasTextBlock = false;
	let toolStartedCount = 0;
	const toolIndexToBlockIndex = new Map<number, number>();
	const openedToolBlockIndices: number[] = [];

	let finishedEmitted = false;

	const emit = (
		controller: TransformStreamDefaultController<Uint8Array>,
		event: string,
		data: Record<string, unknown>,
	) => {
		controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
	};

	const ensureMessageStart = (
		controller: TransformStreamDefaultController<Uint8Array>,
	) => {
		if (messageStarted) return;
		messageStarted = true;
		emit(controller, "message_start", {
			type: "message_start",
			message: {
				id: msgId,
				type: "message",
				role: "assistant",
				model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 0, output_tokens: 0 },
			},
		});
	};

	const closeTextBlockIfOpen = (
		controller: TransformStreamDefaultController<Uint8Array>,
	) => {
		if (textBlockOpen) {
			emit(controller, "content_block_stop", {
				type: "content_block_stop",
				index: textBlockIndex,
			});
			textBlockOpen = false;
		}
	};

	const nextToolBlockIndex = (): number => {
		const idx = hasTextBlock ? 1 + toolStartedCount : toolStartedCount;
		toolStartedCount++;
		openedToolBlockIndices.push(idx);
		return idx;
	};

	const processOpenAiChunk = (
		controller: TransformStreamDefaultController<Uint8Array>,
		chunk: Record<string, unknown>,
	) => {
		const choices = chunk.choices as Record<string, unknown>[] | undefined;
		if (!choices?.length) return;
		const choice = choices[0];
		const delta = choice.delta as Record<string, unknown> | undefined;
		const finishReason = choice.finish_reason as string | null | undefined;

		const hasDelta =
			(delta &&
				(delta.content ||
					delta.tool_calls ||
					delta.role)) ||
			finishReason;
		if (!hasDelta) return;

		ensureMessageStart(controller);

		const content = delta?.content as string | undefined;
		if (content) {
			if (!textBlockOpen) {
				emit(controller, "content_block_start", {
					type: "content_block_start",
					index: textBlockIndex,
					content_block: { type: "text", text: "" },
				});
				textBlockOpen = true;
				hasTextBlock = true;
			}
			emit(controller, "content_block_delta", {
				type: "content_block_delta",
				index: textBlockIndex,
				delta: { type: "text_delta", text: content },
			});
		}

		const toolCalls = delta?.tool_calls as Record<string, unknown>[] | undefined;
		if (toolCalls?.length) {
			closeTextBlockIfOpen(controller);
			for (const tc of toolCalls) {
				const openAiIdx = (tc.index as number | undefined) ?? 0;
				const id = tc.id as string | undefined;
				const func = tc.function as { name?: string; arguments?: string } | undefined;

				let blockIdx = toolIndexToBlockIndex.get(openAiIdx);
				if (blockIdx === undefined && id != null && func?.name != null) {
					blockIdx = nextToolBlockIndex();
					toolIndexToBlockIndex.set(openAiIdx, blockIdx);
					emit(controller, "content_block_start", {
						type: "content_block_start",
						index: blockIdx,
						content_block: {
							type: "tool_use",
							id,
							name: func.name,
							input: {},
						},
					});
				}

				blockIdx = toolIndexToBlockIndex.get(openAiIdx);
				const args = func?.arguments;
				if (blockIdx !== undefined && args) {
					emit(controller, "content_block_delta", {
						type: "content_block_delta",
						index: blockIdx,
						delta: {
							type: "input_json_delta",
							partial_json: args,
						},
					});
				}
			}
		}

		if (finishReason != null && finishReason !== "") {
			closeTextBlockIfOpen(controller);
			for (const bi of openedToolBlockIndices) {
				emit(controller, "content_block_stop", {
					type: "content_block_stop",
					index: bi,
				});
			}
			openedToolBlockIndices.length = 0;

			const stop = finishToAnthropicStopReason(finishReason);
			const usage = chunk.usage as
				| {
						prompt_tokens?: number;
						completion_tokens?: number;
				  }
				| undefined;
			const outTok = usage?.completion_tokens ?? 0;
			const inTok = usage?.prompt_tokens ?? 0;

			emit(controller, "message_delta", {
				type: "message_delta",
				delta: {
					stop_reason: stop,
					stop_sequence: null,
				},
				usage: { output_tokens: outTok },
			});
			if (inTok > 0) {
				emit(controller, "message_delta", {
					type: "message_delta",
					delta: {},
					usage: { input_tokens: inTok },
				});
			}
			emit(controller, "message_stop", { type: "message_stop" });
			finishedEmitted = true;
		}
	};

	return new TransformStream({
		transform(chunk, controller) {
			buffer += decoder.decode(chunk, { stream: true });
			while (true) {
				const end = buffer.indexOf("\n\n");
				if (end === -1) break;
				const raw = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);

				for (const line of raw.split("\n")) {
					const dataStr = parseSSEDataLine(line);
					if (dataStr === null) continue;
					if (dataStr === "[DONE]") continue;
					try {
						const parsed = JSON.parse(dataStr) as Record<string, unknown>;
						processOpenAiChunk(controller, parsed);
					} catch {
						/* skip */
					}
				}
			}
		},
		flush(controller) {
			if (!finishedEmitted && messageStarted) {
				closeTextBlockIfOpen(controller);
				for (const bi of openedToolBlockIndices) {
					emit(controller, "content_block_stop", {
						type: "content_block_stop",
						index: bi,
					});
				}
				openedToolBlockIndices.length = 0;
				emit(controller, "message_delta", {
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 0 },
				});
				emit(controller, "message_stop", { type: "message_stop" });
			}
		},
	});
}

/** Compose Accio→OpenAI and OpenAI→Anthropic transforms (use in forwarder). */
export function pipeAccioToAnthropicStream(
	body: ReadableStream<Uint8Array>,
	model: string,
): ReadableStream<Uint8Array> {
	return body
		.pipeThrough(createAccioToOpenAIStream(model))
		.pipeThrough(createOpenAiSseToAnthropicSseTransform(model));
}
