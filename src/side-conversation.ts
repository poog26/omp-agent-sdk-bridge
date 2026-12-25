import type { Context } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import * as blockSymbols from "@oh-my-pi/pi-ai/utils/block-symbols";
import { isProtectedThinking } from "./convert.js";

// OMP side requests (/btw and the like) carry the whole main conversation followed by
// their own exchange. Most are one-shot, but a side request with a conversation key
// (/btw follow-ups) is continued: OMP sends the next question under the same session
// id and keeps provider state for it. Its mirror is kept between those turns so Claude
// Code resumes it and reads the cached conversation instead of writing it all again.
/** OMP's session id for a continued side conversation: `<session>:side:conversation:<key>`. */
export function isSideConversation(sessionKey: string): boolean {
	return sessionKey.includes(":side:conversation:");
}

// Absent before OMP marked where a side request starts. A named import would fail to load there.
const { isSideRequestStart = () => false } = blockSymbols as Partial<typeof blockSymbols>;

/**
 * A working aside copies the main conversation mid-batch, so its last reply can hold calls
 * without results: leave those out. Signed thinking from `unsignedFrom` on was signed over
 * another history and cannot be imported.
 */
export function sideSnapshot(messages: Context["messages"]) {
	const boundary = messages.findIndex(message => isSideRequestStart(message));
	const end = boundary < 0 ? messages.length : boundary;
	let last = end - 1;
	while (last >= 0 && messages[last].role !== "assistant") last--;
	const reply = messages[last];
	if (reply?.role !== "assistant") return { messages, unsignedFrom: end };
	const answered = new Set(messages.slice(last + 1, end).map(message => message.role === "toolResult" && message.toolCallId));
	const content = reply.content.filter(block => block.type !== "toolCall" || answered.has(block.id));
	if (content.length === reply.content.length) return { messages, unsignedFrom: end };
	const snapshot = messages.slice();
	snapshot[last] = { ...reply, content };
	return { messages: snapshot, unsignedFrom: last };
}

/** For import only: history matching compares the signed replies OMP holds. */
export function withoutSignedThinking(messages: Context["messages"], from: number): Context["messages"] {
	return messages.map((message, i) => i < from || message.role !== "assistant" ? message
		: { ...message, content: message.content.filter(block => !isProtectedThinking(block)) });
}
