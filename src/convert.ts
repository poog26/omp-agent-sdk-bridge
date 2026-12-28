// Pure pi→Anthropic message conversion helpers.
// Extracted so they can be tested without pulling in the full extension runtime.

import type { AssistantMessage, Message as PiMessage } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import type { Message as SessionMessage, ToolResultBlock } from "cc-session-io";
import { pascalCase } from "change-case";
import { parseVariantId } from "./models.js";

export const PROVIDER_ID = "claude-bridge";

export const PI_TO_SDK_TOOL_NAME: Record<string, string> = {
	read: "Read", write: "Write", edit: "Edit", bash: "Bash",
};

const MAX_TOOL_ID_LENGTH = 64;
const INVALID_TOOL_ID_CHARS = /[^a-zA-Z0-9_-]/g;

function* nativeToolIds(messages: readonly PiMessage[]) {
	for (const msg of messages) {
		if (msg.role !== "assistant") continue;
		for (const block of msg.content) {
			if (block.type === "toolCall" && block.id.length > 0 && block.id.length <= MAX_TOOL_ID_LENGTH &&
				!/[^a-zA-Z0-9_-]/.test(block.id)) yield block.id;
		}
	}
}

export function mapPiToolNameToSdk(name: string, customToolNameToSdk?: Map<string, string>): string {
	if (!name) return "";
	const normalized = name.toLowerCase();
	if (customToolNameToSdk) {
		const mapped = customToolNameToSdk.get(name) ?? customToolNameToSdk.get(normalized);
		if (mapped) return mapped;
	}
	if (PI_TO_SDK_TOOL_NAME[normalized]) return PI_TO_SDK_TOOL_NAME[normalized];
	return pascalCase(name);
}

export function messageContentToText(
	content: string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	let hasText = false;
	for (const block of content) {
		if (block.type === "text" && block.text) { parts.push(block.text); hasText = true; }
		else if (block.type !== "text" && block.type !== "image") { parts.push(`[${block.type}]`); }
	}
	return hasText ? parts.join("\n") : "";
}

export function isProtectedThinking(block: AssistantMessage["content"][number]): boolean {
	return block.type === "redactedThinking" || (block.type === "thinking" && Boolean(block.thinkingSignature));
}

/** Claude Code discards a thinking-only record on resume, and OMP drops a failed or cancelled reply without
 * visible output, so neither can separate two prompts. */
export function isInvisibleReply(message: PiMessage): boolean {
	return message.role === "assistant" && Array.isArray(message.content) &&
		message.content.every(block => block.type === "thinking" || block.type === "redactedThinking" ||
			(block.type === "text" && !block.text.trim()));
}

/** The Anthropic model whose protected blocks can be replayed from this turn. */
export function protectedThinkingModel(message: AssistantMessage): string | undefined {
	if (message.stopReason === "aborted" || message.stopReason === "error" || message.elidedOutputTokens ||
		message.content.some((block) => block.type === "fallback")) return undefined;
	const model = message.upstreamModel ?? message.model;
	if (message.provider === PROVIDER_ID) return parseVariantId(model).baseId;
	if (message.provider === "anthropic" && message.api === "anthropic-messages") return model;
	return undefined;
}

export function thinkingRewriteAt(message: PiMessage): number | undefined {
	const marks = [message.shakeRewriteAt];
	if (message.role === "user") marks.push(message.historyRewriteAt);
	if (message.role === "toolResult") marks.push(message.prunedAt, message.compactedAt);
	return Math.max(...marks.map(at => at ?? 0)) || undefined;
}

type ReplayBlock = Exclude<SessionMessage["content"], string>[number]
	| { type: "redacted_thinking"; data: string };

interface ReplayOptions {
	customToolNameToSdk?: Map<string, string>;
	retainedToolIds?: Iterable<string>;
	modelId?: string;
	rewriteAt?: number;
}

/** Convert OMP message array to Anthropic API format. */
export function convertPiMessages(
	messages: PiMessage[],
	{ customToolNameToSdk, retainedToolIds, modelId, rewriteAt = -Infinity }: ReplayOptions = {},
): { anthropicMessages: SessionMessage[]; sanitizedIds: Map<string, string> } {
	const anthropicMessages: SessionMessage[] = [];
	const sanitizedIds = new Map<string, string>();
	let used: Set<string> | undefined;
	let reserved: Set<string> | undefined;
	const replayId = (id: string) => {
		const existing = sanitizedIds.get(id);
		if (existing !== undefined) return existing;
		used ??= new Set(retainedToolIds);
		// A normalized ID must not take an unchanged ID from a later call.
		reserved ??= new Set(nativeToolIds(messages));
		const base = id.replace(INVALID_TOOL_ID_CHARS, "_").slice(0, MAX_TOOL_ID_LENGTH) || "toolu";
		let candidate = base;
		for (let n = 1; used.has(candidate) || (candidate !== id && reserved.has(candidate)); n++) {
			const suffix = `_${n}`;
			candidate = base.slice(0, MAX_TOOL_ID_LENGTH - suffix.length) + suffix;
		}
		used.add(candidate);
		sanitizedIds.set(id, candidate);
		return candidate;
	};
	let afterAssistant = 0;
	let toolResults: ToolResultBlock[] | undefined;
	const replayModel = modelId?.replace(/\[1m\]$/, "");
	// The last assistant message that can land as a content-free tail and make
	// every resume request 400. Invisible thinking-only replies are
	// skipped below, so they never land at the tail.
	let lastAssistantIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== "assistant" || isInvisibleReply(m)) continue;
		lastAssistantIdx = i;
		break;
	}

	for (const [msgIndex, msg] of messages.entries()) {
		// The marker changes the prefix of later replies, not the thinking that led this one.
		const prefixRewriteAt = rewriteAt;
		const marker = thinkingRewriteAt(msg);
		if (marker !== undefined) rewriteAt = Math.max(rewriteAt, marker);
		// OMP 18 "developer" messages (auto-continue, injected notes) have no Claude Code
		// counterpart; they reach the model as user-turn text rather than vanishing.
		if (msg.role === "user" || msg.role === "developer") {
			if (typeof msg.content === "string") {
				anthropicMessages.push({ role: "user", content: msg.content || "[empty]" });
			} else if (Array.isArray(msg.content)) {
				const parts = [];
				for (const block of msg.content) {
					if (block.type === "text" && block.text) parts.push({ type: "text", text: block.text });
					else if (block.type === "image" && block.data && block.mimeType) {
						parts.push({ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } });
					}
				}
				anthropicMessages.push({ role: "user", content: parts.length ? parts : "[image]" });
			} else {
				anthropicMessages.push({ role: "user", content: "[empty]" });
			}
		} else if (msg.role === "assistant") {
			if (isInvisibleReply(msg)) continue;
			const content = Array.isArray(msg.content) ? msg.content : [];
			const blocks: ReplayBlock[] = [];
			let keepThinking: boolean | undefined;
			for (const block of content) {
				if (block.type === "text" && block.text) {
					blocks.push({ type: "text", text: block.text });
				} else if (block.type === "thinking" || block.type === "redactedThinking") {
					if (!isProtectedThinking(block)) continue;
					keepThinking ??= replayModel !== undefined && msg.timestamp > prefixRewriteAt && protectedThinkingModel(msg) === replayModel;
					if (!keepThinking) continue;
					if (block.type === "redactedThinking") blocks.push({ type: "redacted_thinking", data: block.data });
					else blocks.push({ type: "thinking", thinking: block.thinking, signature: block.thinkingSignature! });
				} else if (block.type === "toolCall") {
					const toolName = mapPiToolNameToSdk(block.name, customToolNameToSdk);
					blocks.push({ type: "tool_use", id: replayId(block.id), name: toolName, input: block.arguments ?? {} });
				}
			}
			// Filtering can leave nothing at the tail when the last turn held only
			// thinking we cannot replay (foreign provider, unsigned mid-thought abort,
			// or incompatible model), which Anthropic rejects in a 400 loop. Drop that
			// tail instead of emitting a placeholder; earlier turns keep their slot.
			if (!blocks.length) {
				if (msgIndex === lastAssistantIdx && content.some((block) => block.type === "thinking" || block.type === "redactedThinking")) continue;
				blocks.push({ type: "text", text: "[incompatible content omitted]" });
			}
			// cc-session-io's types omit redacted_thinking, but import and JSONL
			// serialization pass all assistant blocks through unchanged.
			anthropicMessages.push({ role: "assistant", content: blocks as SessionMessage["content"] });
			afterAssistant = anthropicMessages.length;
			toolResults = undefined;
		} else if (msg.role === "toolResult") {
			const blocks = [];
			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (block.type === "text" && typeof block.text === "string" && block.text) blocks.push({ type: "text", text: block.text });
					else if (block.type === "image" && block.data && block.mimeType) {
						blocks.push({ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } });
					}
				}
			}
			const content = blocks.some((block) => block.type === "image") ? blocks
				: typeof msg.content === "string" ? msg.content : messageContentToText(msg.content);
			// Claude expects all results for a parallel tool call in one user
			// message, before any user steering that arrived during the tools.
			if (!toolResults) {
				toolResults = [];
				const userMessage: SessionMessage = { role: "user", content: toolResults };
				if (afterAssistant === anthropicMessages.length) anthropicMessages.push(userMessage);
				else anthropicMessages.splice(afterAssistant, 0, userMessage);
			}
			toolResults.push({ type: "tool_result", tool_use_id: replayId(msg.toolCallId), content: content || (msg.isError ? "Command failed with no output" : ""), is_error: msg.isError });
		}
	}

	return { anthropicMessages, sanitizedIds };
}
