import { createHash } from "node:crypto";
import type { Context } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import { isProtectedThinking, protectedThinkingModel, thinkingRewriteAt } from "./convert.js";

/** Hash outbound content, tool pairing, and metadata that affects replay. */
export function messageFingerprint(message: Context["messages"][number]): string {
	const hash = createHash("sha256");
	// OMP annotates retained calls with a display intent after dispatch. Only
	// the call ID, name and arguments affect the next Claude request.
	const content = message.role === "assistant" ? message.content.map((block) =>
		block.type === "toolCall" ? { type: block.type, id: block.id, name: block.name, arguments: block.arguments } : block
	) : message.content;
	hash.update(JSON.stringify([message.role, content]));
	if (message.role === "toolResult") hash.update(JSON.stringify([message.toolCallId, message.isError]));
	const rewriteAt = thinkingRewriteAt(message);
	if (rewriteAt !== undefined) hash.update(JSON.stringify(["thinking-rewrite", rewriteAt]));
	if (message.role === "assistant" && message.content.some(isProtectedThinking)) {
		hash.update(JSON.stringify([protectedThinkingModel(message), message.timestamp]));
	}
	return hash.digest("base64url");
}

export function historyMatches(previous: readonly string[], current: readonly string[], length: number): boolean {
	if (previous.length < length || current.length < length) return false;
	for (let i = 0; i < length; i++) if (previous[i] !== current[i]) return false;
	return true;
}
