// Pure pi→Anthropic message conversion helpers.
// Extracted so they can be tested without pulling in the full extension runtime.

import type { Message as PiMessage } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import type { Message as SessionMessage, ToolResultBlock } from "cc-session-io";
import { pascalCase } from "change-case";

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

/** Convert OMP message array to Anthropic API format. */
export function convertPiMessages(
	messages: PiMessage[],
	customToolNameToSdk?: Map<string, string>,
	retainedToolIds?: Iterable<string>,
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

	for (const msg of messages) {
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
			const content = Array.isArray(msg.content) ? msg.content : [];
			const blocks = [];
			for (const block of content) {
				if (block.type === "text" && block.text) {
					blocks.push({ type: "text", text: block.text });
				} else if (block.type === "thinking") {
					const sig = block.thinkingSignature;
					const isAnthropicProvider = msg.provider === PROVIDER_ID || msg.api === "anthropic";
					if (isAnthropicProvider && sig) {
						blocks.push({ type: "thinking", thinking: block.thinking ?? "", signature: sig });
					}
				} else if (block.type === "toolCall") {
					const toolName = mapPiToolNameToSdk(block.name, customToolNameToSdk);
					blocks.push({ type: "tool_use", id: replayId(block.id), name: toolName, input: block.arguments ?? {} });
				}
			}
			if (!blocks.length) blocks.push({ type: "text", text: "[incompatible content omitted]" });
			anthropicMessages.push({ role: "assistant", content: blocks });
			afterAssistant = anthropicMessages.length;
			toolResults = undefined;
		} else if (msg.role === "toolResult") {
			const blocks = [];
			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (block.type === "text" && typeof block.text === "string") blocks.push({ type: "text", text: block.text });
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
			toolResults.push({ type: "tool_result", tool_use_id: replayId(msg.toolCallId), content: content || "", is_error: msg.isError });
		}
	}

	return { anthropicMessages, sanitizedIds };
}
