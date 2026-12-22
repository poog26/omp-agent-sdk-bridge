import test from "node:test";
import assert from "node:assert/strict";
import { convertPiMessages } from "../src/convert.ts";

const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
const convertedImage = { type: "image", source: { type: "base64", media_type: "image/png", data: image.data } };

function convertResult(content, isError = false) {
	return convertPiMessages([
		{ role: "assistant", content: [{ type: "toolCall", id: "call:1", name: "read", arguments: { path: "image.png" } }] },
		{ role: "toolResult", toolCallId: "call:1", content, isError },
	]);
}

test("tool results preserve interleaved text and base64 images with matching sanitized IDs", () => {
	const { anthropicMessages, sanitizedIds } = convertResult([
		{ type: "text", text: "before the image" }, image,
		{ type: "text", text: "after the image" },
	], true);
	assert.equal(sanitizedIds.get("call:1"), "call_1");
	assert.equal(anthropicMessages[0].content[0].id, "call_1");
	assert.deepEqual(anthropicMessages[1], {
		role: "user",
		content: [{ type: "tool_result", tool_use_id: "call_1", is_error: true, content: [
			{ type: "text", text: "before the image" }, convertedImage,
			{ type: "text", text: "after the image" },
		] }],
	});
});

test("image-only tool results remain visible to the model", () => {
	const { anthropicMessages } = convertResult([image]);
	assert.deepEqual(anthropicMessages[1].content[0].content, [convertedImage]);
	assert.equal(anthropicMessages[1].content[0].is_error, false);
});

test("empty text blocks paired with images are omitted from tool_result arrays", () => {
	const { anthropicMessages } = convertResult([{ type: "text", text: "" }, image]);
	assert.deepEqual(anthropicMessages[1].content[0].content, [convertedImage]);
});

test("text-only and empty tool results retain their supported string shape", () => {
	for (const [input, expected] of [
		["plain text", "plain text"],
		[[{ type: "text", text: "first" }, { type: "text", text: "second" }], "first\nsecond"],
		[[], ""],
		["", ""],
	]) {
		assert.equal(convertResult(input).anthropicMessages[1].content[0].content, expected);
	}
});

test("thinking-only unreplayable tail is dropped instead of emitting a placeholder", () => {
	const { anthropicMessages: foreign } = convertPiMessages([
		{ role: "user", content: "go" },
		{ role: "assistant", provider: "deepseek", stopReason: "aborted", content: [{ type: "thinking", thinking: "deep thoughts" }] },
	]);
	assert.deepEqual(foreign, [{ role: "user", content: "go" }]);

	const { anthropicMessages: unsignedBridge } = convertPiMessages([
		{ role: "user", content: "go" },
		{ role: "assistant", provider: "claude-bridge", stopReason: "aborted", content: [{ type: "thinking", thinking: "cut off" }] },
	]);
	assert.deepEqual(unsignedBridge, [{ role: "user", content: "go" }]);

	// Invisible completed thinking-only reply after an unreplayable thinking-only
	// turn: the invisible reply is skipped, so the earlier turn is the real tail
	// and drops too.
	const { anthropicMessages: afterInvisible } = convertPiMessages([
		{ role: "user", content: "go" },
		{ role: "assistant", provider: "deepseek", stopReason: "aborted", content: [{ type: "thinking", thinking: "deep thoughts" }] },
		{ role: "assistant", provider: "claude-bridge", stopReason: "stop", content: [{ type: "thinking", thinking: "hidden" }] },
	]);
	assert.deepEqual(afterInvisible, [{ role: "user", content: "go" }]);
});

test("non-tail unreplayable thinking keeps its placeholder; tail with real text or tool call stays", () => {
	const { anthropicMessages: middle } = convertPiMessages([
		{ role: "assistant", provider: "deepseek", stopReason: "aborted", content: [{ type: "thinking", thinking: "deep thoughts" }] },
		{ role: "user", content: "next" },
		{ role: "assistant", content: [{ type: "text", text: "ok" }] },
	]);
	assert.equal(middle.length, 3);
	assert.equal(middle[0].content[0].text, "[incompatible content omitted]");

	const { anthropicMessages: withText } = convertPiMessages([
		{ role: "assistant", provider: "deepseek", content: [{ type: "thinking", thinking: "deep" }, { type: "text", text: "answer" }] },
	]);
	assert.deepEqual(withText[0].content, [{ type: "text", text: "answer" }]);

	const { anthropicMessages: withTool } = convertPiMessages([
		{ role: "assistant", provider: "deepseek", content: [
			{ type: "thinking", thinking: "deep" },
			{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
		] },
	]);
	assert.equal(withTool[0].content[0].type, "tool_use");
});
