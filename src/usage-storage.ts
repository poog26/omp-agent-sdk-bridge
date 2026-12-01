// The usage panel and ledger are shared by all OMP processes for one agent dir.
// Use OMP's process-owned lock so a crash cannot strand either writer.
import { acquireFileLock, tryAcquireFileLock, withFileLockSync } from "@oh-my-pi/pi-utils";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { parseLedger, type LedgerEntry } from "./usage-ledger.js";
import { loadUsageState, type UsageState } from "./usage-report.js";

const failedPaths = new Set<string>();
const MAX_LEDGER_BYTES = 8 * 1024 * 1024;
const LOCK_WAIT = { retries: 25, retryDelayMs: 10 };
const lastByte = Buffer.allocUnsafe(1); // accessed only inside synchronous writes
const pendingAppends = new Map<string, string[]>();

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
			renameSync(tmp, path);
		} catch (error) {
			rmSync(tmp, { force: true });
			throw error;
		}
	});
}

function writeLedgerLine(path: string, line: string): void {
	let size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
	if (size > MAX_LEDGER_BYTES) {
		renameSync(path, `${path}.1`);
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

async function flushLedger(path: string, lines: string[]): Promise<void> {
	try {
		const lock = await acquireFileLock(path);
		try {
			for (const line of lines) writeLedgerLine(path, line);
		} finally {
			lock.release();
		}
		failedPaths.delete(path);
	} catch {
		warnWriteFailure(path);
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
	try {
		mkdirSync(dirname(path), { recursive: true });
		const lock = tryAcquireFileLock(path);
		if (!lock) {
			// Give the reader time to finish without blocking the provider or
			// letting later rows overtake this one in the same process.
			const lines = [line];
			pendingAppends.set(path, lines);
			void flushLedger(path, lines);
			return;
		}
		try {
			writeLedgerLine(path, line);
		} finally {
			lock.release();
		}
		failedPaths.delete(path);
	} catch {
		warnWriteFailure(path);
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
