// Brings Claude Code's session file up to OMP's history without regenerating what
// Claude Code already wrote. Rebuilding from OMP's messages alone can't reproduce
// the records CC adds on its own (resume placeholders, environment/date/output-style
// attachments), so a rebuilt request diverged right after the system prompt and the
// whole conversation had to be written to the prompt cache again.

import { randomUUID } from "crypto";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from "fs";
import { dirname } from "path";
import { getSessionPath, normalizeProjectPath, openSession, serializeRecord, type Session } from "cc-session-io";
import { getEnvValue } from "./child-env.js";
import { convertPiMessages } from "./convert.js";

export function sessionPath(sessionId: string, cwd: string): string {
	return getSessionPath(sessionId, normalizeProjectPath(cwd), getEnvValue(process.env, "CLAUDE_CONFIG_DIR"));
}

function writeMirror(path: string, data: string, flag: "w" | "wx"): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data, { encoding: "utf-8", mode: 0o600, flag });
}

/** cc-session-io's save() has no mode option for a newly imported session. */
export function writeNewMirror(session: Session): void {
	const records = session.records;
	if (records.length > 0) writeMirror(session.jsonlPath, records.map(serializeRecord).join("\n") + "\n", "wx");
}

export function sessionFileBytes(sessionId: string, cwd: string): number | undefined {
	try {
		const path = sessionPath(sessionId, cwd);
		const stat = statSync(path);
		if (!stat.isFile()) throw new Error("Claude mirror path is not a regular file");
		// A stat can succeed for a regular file the SDK can't open (ACLs, mode bits).
		closeSync(openSync(path, "r"));
		return stat.size;
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

/** Whether Claude Code's session file already holds the transcript entry `uuid`. */
export function sessionFileHasEntry(sessionId: string, cwd: string, uuid: string): boolean {
	let text: string;
	try {
		text = readFileSync(sessionPath(sessionId, cwd), "utf8");
	} catch {
		return false;
	}
	return text.split("\n").some((line) => {
		if (!line.includes(uuid)) return false;
		try { return JSON.parse(line).uuid === uuid; } catch { return false; }
	});
}

/** A tool round of a running query, in OMP's messages and in Claude Code's records. */
export interface ToolRound {
	/** OMP messages through the assistant message whose tool calls the round answered. */
	cursor: number;
	toolUseIds: readonly string[];
}

/**
 * The newest of `rounds` whose tool_use records Claude Code has written, with the
 * byte offset just past the last of them. Searches complete lines from `from` (a
 * line boundary). Claude Code can write a round's records after the round's results
 * already reached the bridge, so this is only answered when rolling back, not at
 * the round itself.
 */
export function latestRoundOnDisk(data: Buffer, from: number, rounds: readonly ToolRound[]): { round: ToolRound; bytes: number } | undefined {
	const lineEnds = new Map<string, number>();
	let start = from;
	let lineEnd = data.indexOf(0x0a, start);
	// Complete lines only: Claude Code may be mid-write.
	while (lineEnd >= 0) {
		const line = data.subarray(start, lineEnd);
		if (line.includes('"tool_use"')) {
			for (const id of toolUseIdsIn(line.toString("utf-8"))) lineEnds.set(id, lineEnd + 1);
		}
		start = lineEnd + 1;
		lineEnd = data.indexOf(0x0a, start);
	}
	for (let i = rounds.length - 1; i >= 0; i--) {
		const ends = rounds[i].toolUseIds.map((id) => lineEnds.get(id));
		if (ends.length > 0 && ends.every((end) => end !== undefined)) return { round: rounds[i], bytes: Math.max(...ends) };
	}
	return undefined;
}

function toolUseIdsIn(line: string): string[] {
	try {
		const record = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
		const content = record.type === "assistant" ? record.message?.content : undefined;
		if (!Array.isArray(content)) return [];
		return content.filter((b) => b?.type === "tool_use" && typeof b.id === "string").map((b) => b.id as string);
	} catch {
		return [];
	}
}

export interface CleanState {
	sessionId: string;
	/** OMP messages the file mirrors. */
	cursor: number;
	/** OMP messages represented by cleanBytes; unlike cursor, this does not advance during a query. */
	cleanCursor?: number;
	/** Bytes of the file that mirror priors[0..cleanCursor) as CC wrote them. */
	cleanBytes?: number;
	/** Tool rounds of the running query after cleanCursor, oldest first. */
	toolRounds?: readonly ToolRound[];
	/** A query completed: the whole file is clean, through the final assistant message after `cursor`. */
	completed?: boolean;
	needsRebuild?: boolean;
	/** An aborted CC process may still be writing to the old file. */
	forceRotate?: boolean;
}

export interface Extended {
	sessionId: string;
	cleanBytes: number | undefined;
	keptRecords: number;
	totalRecords: number;
	convertedMessages: number;
}

/**
 * After a completed query the file is extended in place. After an aborted or
 * failed one, CC's records are kept verbatim through the newest tool round it has
 * written, or else through the bytes measured when the query started (into a fresh
 * id when an orphan writer may still be flushing), and OMP's later messages are
 * converted after them. Undefined when there is no clean prefix to keep; the
 * caller then rebuilds from OMP's history.
 */
export function extendCleanSession<M extends { role?: string }>(
	state: CleanState,
	priorMessages: readonly M[],
	cwd: string,
	importTail: (session: Session, messages: M[], answeredResults?: M[]) => void,
): Extended | undefined {
	let tail = priorMessages.slice(state.cursor);
	let targetId = state.sessionId;
	if (state.completed && !state.needsRebuild) {
		// CC already wrote the final assistant message that follows `cursor`.
		if (tail[0]?.role === "assistant") tail = tail.slice(1);
	} else if (state.cleanBytes !== undefined && state.cleanBytes > 0) {
		const cleanCursor = state.cleanCursor;
		if (cleanCursor === undefined || !Number.isSafeInteger(cleanCursor) || cleanCursor < 0 || cleanCursor > priorMessages.length) return undefined;
		const file = readFileSync(sessionPath(state.sessionId, cwd));
		// Keeping CC's records for the query's tool rounds keeps the requests it sent
		// for them: converting those rounds from OMP's messages diverged from what was
		// sent, and past the API's 20-block cache lookback nothing after the system
		// prompt was read.
		const rounds = (state.toolRounds ?? []).filter((r) => r.cursor > cleanCursor && r.cursor <= priorMessages.length && priorMessages[r.cursor - 1]?.role === "assistant");
		const latest = latestRoundOnDisk(file, state.cleanBytes, rounds);
		tail = priorMessages.slice(latest?.round.cursor ?? cleanCursor);
		const bytes = file.subarray(0, latest?.bytes ?? state.cleanBytes);
		const end = bytes.lastIndexOf(0x0a);
		if (end < 0) return undefined;
		targetId = state.forceRotate ? randomUUID() : state.sessionId;
		const lines = bytes.subarray(0, end).toString("utf-8").split("\n").filter(Boolean).map((line) => {
			const record = JSON.parse(line) as Record<string, unknown>;
			if ("sessionId" in record) record.sessionId = targetId;
			return JSON.stringify(record);
		});
		writeMirror(sessionPath(targetId, cwd), lines.join("\n") + "\n", state.forceRotate ? "wx" : "w");
	} else {
		return undefined;
	}
	const session = openSession({ sessionId: targetId, projectPath: cwd, claudeDir: getEnvValue(process.env, "CLAUDE_CONFIG_DIR") });
	const keptRecords = session.records.length;
	// A clean point taken at a tool round ends on Claude Code's tool_use records. Collect
	// every toolResult before the next assistant turn (even across interleaved steers),
	// since importMessages would drop results whose tool_use lives in the kept CC records.
	const nextAssistant = tail.findIndex((m) => m.role === "assistant");
	const roundSlice = nextAssistant < 0 ? tail : tail.slice(0, nextAssistant);
	const results = roundSlice.filter((m) => m.role === "toolResult");
	const rest = [
		...roundSlice.filter((m) => m.role !== "toolResult"),
		...(nextAssistant < 0 ? [] : tail.slice(nextAssistant)),
	];
	if (results.length > 0) {
		const [message] = convertPiMessages(results as never[]).anthropicMessages;
		const blocks = Array.isArray(message?.content) ? message.content : [];
		session.addToolResults(blocks.flatMap((b) => b.type === "tool_result" ? [{ toolUseId: b.tool_use_id, content: b.content, isError: b.is_error }] : []));
	}
	importTail(session, rest, results);
	session.save();
	return { sessionId: targetId, cleanBytes: sessionFileBytes(targetId, cwd), keptRecords, totalRecords: session.records.length, convertedMessages: tail.length };
}
