// Cross-process storage checks, using the same Bun/OMP file lock as the bridge.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readLedger } from "../src/usage-ledger.ts";
import { loadUsageState, recordUsageObservation } from "../src/usage-report.ts";
import { appendLedger, updateUsageState } from "../src/usage-storage.ts";

const root = process.env.OCB_CONTRACT_DIR;
if (!root) throw new Error("Run through tests/run-contract.mjs");
const dir = join(root, "usage-storage");
const panel = join(dir, "usage.json");
const ledger = join(dir, "usage-ledger.jsonl");
const entry = (ts) => ({ ts, kind: "turn", model: "fixture", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
const gate = join(dir, "go");
const writers = ["five_hour", "seven_day", "seven_day_opus"];
const account = { apiProvider: "firstParty", apiKeySource: "none", email: "fixture@example.invalid", subscriptionType: "max" };

if (process.argv[2] === "writer") {
	const id = Number(process.argv[3]);
	writeFileSync(join(dir, `ready-${id}`), "");
	for (let i = 0; !existsSync(gate); i++) {
		assert.ok(i < 400, "storage start gate timed out");
		await Bun.sleep(5);
	}
	updateUsageState(panel, (state) => {
		// Hold the read–modify–write window open long enough for peer writers to overlap.
		Bun.sleepSync(20);
		return recordUsageObservation(state, { rateLimitType: writers[id], utilization: (id + 1) / 10 }, account);
	});
	appendLedger(ledger, entry(10 + id));
} else {
	mkdirSync(dir);
	appendLedger(ledger, entry(1));
	appendFileSync(ledger, '{"ts":2,"kind":"tu');
	appendLedger(ledger, entry(3));
	assert.deepEqual(readLedger(ledger).map(({ ts }) => ts), [1, 3]);
	console.log("ok   a torn ledger tail cannot swallow the next valid entry");

	writeFileSync(`${ledger}.1`, "stale generation\n");
	truncateSync(ledger, 8 * 1024 * 1024 + 1);
	appendFileSync(ledger, "\n");
	const children = writers.map((_, id) => Bun.spawn([
		process.execPath, import.meta.path, "writer", String(id),
	], { stdout: "inherit", stderr: "inherit" }));
	try {
		for (let i = 0; writers.some((_, id) => !existsSync(join(dir, `ready-${id}`))); i++) {
			assert.ok(i < 400, "storage writers did not become ready");
			await Bun.sleep(5);
		}
		writeFileSync(gate, "");
		// The operator may open the report while a writer is rolling the ledger.
		while (children.some((child) => child.exitCode === null)) {
			const current = readLedger(ledger).map(({ ts }) => ts);
			assert.ok(current.every((ts) => [1, 3, 10, 11, 12].includes(ts)));
			assert.equal(new Set(current).size, current.length);
			await Bun.sleep(5);
		}
		assert.deepEqual(await Promise.all(children.map((child) => child.exited)), [0, 0, 0]);
	} finally {
		for (const child of children) if (child.exitCode === null) child.kill();
		await Promise.all(children.map((child) => child.exited));
	}
	const state = loadUsageState(panel);
	assert.equal(state.account?.email, "fixture@example.invalid");
	assert.deepEqual(writers.map((key) => state.windows[key]?.utilization), [0.1, 0.2, 0.3]);
	console.log("ok   concurrent panel writers retain disjoint windows and account labels");
	assert.deepEqual(readLedger(ledger).map(({ ts }) => ts).sort((a, b) => a - b), [1, 3, 10, 11, 12]);
	console.log("ok   competing ledger writers preserve every entry through rollover");
}
