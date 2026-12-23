// Cross-process storage checks, using the same Bun/OMP file lock as the bridge.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { appendFileSync, existsSync, mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spyOn } from "bun:test";
import { acquireFileLock, isFileLockHeld } from "@oh-my-pi/pi-utils";
import { loadUsageState, recordUsageObservation } from "../src/usage-report.ts";
import { appendLedger, readLedger, updateUsageState } from "../src/usage-storage.ts";

const root = process.env.OCB_CONTRACT_DIR;
if (!root) throw new Error("Run through tests/run-contract.mjs");
const dir = join(root, "usage-storage");
const panel = join(dir, "usage.json");
const ledger = join(dir, "usage-ledger.jsonl");
const entry = (ts) => ({ ts, kind: "turn", model: "fixture", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
const gate = join(dir, "go");
const writers = ["five_hour", "seven_day", "seven_day_opus"];
const account = { apiProvider: "firstParty", apiKeySource: "none", email: "fixture@example.invalid", subscriptionType: "max" };

const slowLedger = join(dir, "slow-reader.jsonl");
const appendReturned = join(dir, "append-returned");

if (process.argv[2] === "contending-writer") {
	appendLedger(slowLedger, entry(201));
	appendLedger(slowLedger, entry(202));
	writeFileSync(appendReturned, "");
} else if (process.argv[2] === "writer") {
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
	assert.deepEqual(readLedger(join(dir, "missing", "usage-ledger.jsonl")), []);
	const boundaryLedger = join(dir, "rollover-boundary.jsonl");
	writeFileSync(`${boundaryLedger}.1`, `${JSON.stringify(entry(101))}\n`);
	appendLedger(boundaryLedger, entry(102));
	truncateSync(boundaryLedger, 8 * 1024 * 1024 + 1);
	appendFileSync(boundaryLedger, "\n");
	const read = fs.readFileSync;
	// At the old between-opens boundary, a writer can rotate only if the
	// snapshot isn't holding its lease. Rotate after the snapshot otherwise.
	let rolled = false;
	let openedRotated = false;
	const roll = () => { appendLedger(boundaryLedger, entry(103)); rolled = true; };
	const spy = spyOn(fs, "readFileSync").mockImplementation((file, ...args) => {
		const text = read(file, ...args);
		if (file === `${boundaryLedger}.1`) {
			openedRotated = true;
			if (!isFileLockHeld(boundaryLedger)) roll();
		}
		return text;
	});
	try {
		assert.equal(readLedger(boundaryLedger).filter(({ ts }) => ts === 102).length, 1,
			"the generation active at the first open must not vanish");
		assert.ok(openedRotated, "the fixture intercepted the rotated generation");
	} finally {
		spy.mockRestore();
	}
	if (!rolled) roll();
	assert.deepEqual(readLedger(boundaryLedger).map(({ ts }) => ts), [102, 103]);
	console.log("ok   rollover between generation opens cannot hide the previously active file");

	// Hold the same lease as a ledger reader until the writer has submitted
	// its rows, then keep holding it past the old synchronous retry window.
	const lease = await acquireFileLock(slowLedger);
	const contending = Bun.spawn([process.execPath, import.meta.path, "contending-writer"], {
		stdout: "inherit", stderr: "inherit",
	});
	try {
		try {
			for (let i = 0; !existsSync(appendReturned); i++) {
				assert.ok(i < 400 && contending.exitCode === null, "contending writer did not return");
				await Bun.sleep(5);
			}
			await Bun.sleep(300);
		} finally {
			lease.release();
		}
		assert.equal(await contending.exited, 0);
		assert.deepEqual(readLedger(slowLedger).map(({ ts }) => ts), [201, 202]);
	} finally {
		if (contending.exitCode === null) contending.kill();
		await contending.exited;
	}
	console.log("ok   a slow ledger reader does not lose or duplicate a competing writer's rows");

	appendLedger(ledger, entry(1));
	appendFileSync(ledger, '{"ts":2,"kind":"tu');
	appendLedger(ledger, entry(3));
	assert.deepEqual(readLedger(ledger).map(({ ts }) => ts), [1, 3]);
	console.log("ok   a torn ledger tail cannot swallow the next valid entry");

	// Failed rows wait for the next append: none lost, repeated or reordered, even
	// when a batch fails partway or on the asynchronous lock-wait path.
	const flaky = join(dir, "flaky.jsonl");
	const write = fs.writeFileSync;
	let allowed = 0;
	const failing = spyOn(fs, "writeFileSync").mockImplementation((...args) => {
		if (allowed-- <= 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
		return write(...args);
	});
	const rows = () => readLedger(flaky).map(({ ts }) => ts);
	try {
		appendLedger(flaky, entry(1));
		appendLedger(flaky, entry(2));
		assert.deepEqual(rows(), []);
		allowed = 1;
		appendLedger(flaky, entry(3));
		assert.deepEqual(rows(), [1], "the batch failed after its first row");
		allowed = Infinity;
		appendLedger(flaky, entry(4));
		assert.deepEqual(rows(), [1, 2, 3, 4]);

		const held = await acquireFileLock(flaky);
		allowed = 1;
		appendLedger(flaky, entry(5));
		appendLedger(flaky, entry(6));
		held.release();
		for (let i = 0; allowed >= 0; i++) {
			assert.ok(i < 400, "the queued flush did not run");
			await Bun.sleep(5);
		}
		assert.deepEqual(rows(), [1, 2, 3, 4, 5]);
		allowed = Infinity;
		appendLedger(flaky, entry(7));
		assert.deepEqual(rows(), [1, 2, 3, 4, 5, 6, 7]);

		allowed = 0;
		for (let ts = 1000; ts < 1510; ts++) appendLedger(flaky, entry(ts));
		allowed = Infinity;
		appendLedger(flaky, entry(1510));
		assert.deepEqual(rows().slice(7), Array.from({ length: 501 }, (_, i) => 1010 + i), "the queue keeps the newest 500 rows");
	} finally {
		failing.mockRestore();
	}
	console.log("ok   failed ledger rows are retried once each, in order, and bounded");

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
			assert.ok(current.includes(1) && current.includes(3), "rollover must not hide the active generation");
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
