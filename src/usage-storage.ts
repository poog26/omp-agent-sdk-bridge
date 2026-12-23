// The usage panel and ledger are shared by all OMP processes for one agent dir.
// Use OMP's process-owned lock so a crash cannot strand either writer.
import { acquireFileLock, tryAcquireFileLock, withFileLock, withFileLockSync } from "@oh-my-pi/pi-utils";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { parseLedger, type LedgerEntry } from "./usage-ledger.js";
import { emptyUsageState, loadUsageState, type UsageState } from "./usage-report.js";

const failedPaths = new Set<string>();
const MAX_LEDGER_BYTES = 8 * 1024 * 1024;
const LOCK_WAIT = { retries: 25, retryDelayMs: 10 };
const WIN_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const lastByte = Buffer.allocUnsafe(1); // accessed only inside synchronous writes
const pendingAppends = new Map<string, string[]>();
const failedAppends = new Map<string, string[]>();
const MAX_FAILED_ROWS = 500;

function renameWithRetry(from: string, to: string): void {
	const attempts = process.platform === "win32" ? 5 : 1;
	for (let i = 0; ; i++) {
		try {
			renameSync(from, to);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (i + 1 >= attempts || !code || !WIN_RETRY_CODES.has(code)) throw error;
			Atomics.wait(sleepCell, 0, 0, 10);
		}
	}
}

function warnWriteFailure(path: string): void {
	if (failedPaths.has(path)) return;
	failedPaths.add(path);
	console.error(`claude-bridge: could not update ${path}; usage on disk may be stale`);
}

function writeUsage(path: string, write: () => void): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		withFileLockSync(path, write, LOCK_WAIT);
		failedPaths.delete(path);
	} catch {
		warnWriteFailure(path);
	}
}

export function updateUsageState(path: string, update: (state: UsageState) => boolean): void {
	writeUsage(path, () => {
		const state = loadUsageState(path);
		if (!update(state)) return;
		const tmp = `${path}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
			renameWithRetry(tmp, path);
		} catch (error) {
			rmSync(tmp, { force: true });
			throw error;
		}
	});
}

/** Read usage state under the writer's lock so concurrent Windows renames cannot collide. */
export async function readUsageState(path: string): Promise<UsageState> {
	if (!statSync(dirname(path), { throwIfNoEntry: false }) || !statSync(path, { throwIfNoEntry: false })) {
		return emptyUsageState();
	}
	return withFileLock(path, async () => loadUsageState(path), LOCK_WAIT);
}

function writeLedgerLine(path: string, line: string): void {
	let size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
	if (size > MAX_LEDGER_BYTES) {
		renameWithRetry(path, `${path}.1`);
		size = 0;
	}
	const fd = openSync(path, "a+", 0o600);
	try {
		let prefix = "";
		if (size > 0 && readSync(fd, lastByte, 0, 1, size - 1) === 1 && lastByte[0] !== 0x0a) {
			prefix = "\n";
		}
		writeFileSync(fd, prefix + line);
	} finally {
		closeSync(fd);
	}
}

/** Remove each row as it is written, so a retry never repeats one already on disk. */
function writeLedgerLines(path: string, lines: string[]): void {
	while (lines.length) {
		writeLedgerLine(path, lines[0]);
		lines.shift();
	}
}

/** Keep the newest unwritten rows for the next append to write first. */
function keepForRetry(path: string, lines: string[]): void {
	if (lines.length) failedAppends.set(path, lines.slice(-MAX_FAILED_ROWS));
	warnWriteFailure(path);
}

async function flushLedger(path: string, lines: string[]): Promise<void> {
	try {
		const lock = await acquireFileLock(path);
		try {
			writeLedgerLines(path, lines);
		} finally {
			lock.release();
		}
		failedPaths.delete(path);
	} catch {
		keepForRetry(path, lines);
	} finally {
		pendingAppends.delete(path);
	}
}

export function appendLedger(path: string, entry: LedgerEntry): void {
	const line = `${JSON.stringify(entry)}\n`;
	const pending = pendingAppends.get(path);
	if (pending) {
		pending.push(line);
		return;
	}
	const lines = [...(failedAppends.get(path) ?? []), line];
	failedAppends.delete(path);
	try {
		mkdirSync(dirname(path), { recursive: true });
		const lock = tryAcquireFileLock(path);
		if (!lock) {
			// Give the reader time to finish without blocking the provider or
			// letting later rows overtake this one in the same process.
			pendingAppends.set(path, lines);
			void flushLedger(path, lines);
			return;
		}
		try {
			writeLedgerLines(path, lines);
		} finally {
			lock.release();
		}
		failedPaths.delete(path);
	} catch {
		keepForRetry(path, lines);
	}
}

/** Read the generations under the writer's lock so rollover cannot hide either one. */
export function readLedger(path: string, sinceMs = 0): LedgerEntry[] {
	if (!statSync(dirname(path), { throwIfNoEntry: false })) return [];
	const snapshots = withFileLockSync(path, () => {
		const texts: string[] = [];
		for (const file of [`${path}.1`, path]) {
			try {
				texts.push(readFileSync(file, "utf8"));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		return texts;
	}, LOCK_WAIT);
	return parseLedger(snapshots, sinceMs);
}
