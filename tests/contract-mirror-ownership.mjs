// Two offline OMP processes, the same provider key/project/Claude config, and a
// writer that keeps its old mirror open while the successor builds its history.
import assert from "node:assert/strict";
import { appendFileSync, closeSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";

const cwd = process.env.OCB_CONTRACT_DIR;
if (!cwd) throw new Error("Run through tests/run-contract.mjs");
process.env.PI_CODING_AGENT_DIR = join(cwd, "bridge");
process.env.CLAUDE_CONFIG_DIR = join(cwd, "bridge", "cc");
const { __test } = await import("../src/index.ts");
const { sessionPath } = await import("../src/session-extend.ts");
// An answered exchange: consecutive user messages would all be the new prompt, leaving no mirror.
const mirror = (text) => __test.syncSharedSession([
	{ role: "user", content: text, timestamp: 1 },
	{ role: "assistant", api: "anthropic-messages", provider: "claude-bridge", model: "claude-haiku-5-5", stopReason: "stop", timestamp: 1,
		content: [{ type: "text", text: "answer" }],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
	{ role: "user", content: "next", timestamp: 2 },
], cwd, undefined, "claude-haiku-5-5", "shared-provider-session-key").sessionId;
if (process.argv[2] === "writer") {
	const id = mirror("first writer's history");
	const fd = openSync(sessionPath(id, cwd), "a");
	try {
		console.log(id);
		await once(process.stdin, "data");
		appendFileSync(fd, '{"type":"marker","note":"first writer was still closing"}\n');
	} finally {
		closeSync(fd);
		process.stdin.pause();
	}
} else {
	const child = spawn(process.execPath, [import.meta.path, "writer"], { stdio: ["pipe", "pipe", "inherit"] });
	const exit = once(child, "exit");
	try {
		const [chunk] = await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
		const first = chunk.toString().trim();
		const umask = process.platform === "win32" ? undefined : process.umask(0o022);
		let second;
		try {
			second = mirror("second writer's history");
		} finally {
			if (umask !== undefined) process.umask(umask);
		}
		if (umask !== undefined) assert.equal(statSync(sessionPath(second, cwd)).mode & 0o777, 0o600, "cold mirrors are private even under umask 022");
		assert.notEqual(first, second);
		child.stdin.end("close\n");
		assert.equal((await exit)[0], 0);
		assert.match(readFileSync(sessionPath(first, cwd), "utf8"), /first writer's history[\s\S]*first writer was still closing/);
		assert.match(readFileSync(sessionPath(second, cwd), "utf8"), /second writer's history/);
		assert.doesNotMatch(readFileSync(sessionPath(second, cwd), "utf8"), /first writer/);
	} finally {
		if (child.exitCode === null) child.kill();
		await exit;
	}
	console.log("ok   a cold writer cannot replace another process's still-open Claude mirror");
}
