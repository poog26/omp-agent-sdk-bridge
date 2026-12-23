// Status-line rendering helpers for the AskClaude tool.
//
// While Claude Code runs inside an AskClaude call, the OMP TUI can't surface
// each tool_use individually — there's only one status row for the whole
// delegation. These helpers shape a tool_use record into a short, path-aware
// label (e.g. "Read(src/foo.ts)", "Bash(git log --oneline…)") and collapse
// runs of the same tool so the line doesn't flicker. Used only by
// promptAndWait; the provider path exposes tools directly through OMP's TUI
// and doesn't need this.

import { isAbsolute, relative } from "path";

export interface ToolCallState {
	name: string;
	status: string;
	rawInput?: unknown;
}

export function extractPath(rawInput: unknown): string | undefined {
	if (!rawInput || typeof rawInput !== "object") return undefined;
	const input = rawInput as Record<string, unknown>;
	if (typeof input.file_path === "string") return input.file_path;
	if (typeof input.path === "string") return input.path;
	if (typeof input.command === "string") return input.command.substring(0, 80);
	return undefined;
}

// Path relative to cwd when inside it, else the last two segments. Handles both
// separators so Windows paths shorten too.
export function shortPath(p: string, cwd: string = process.cwd()): string {
	const rel = relative(cwd, p);
	if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.replace(/\\/g, "/");
	const parts = p.split(/[\\/]+/).filter(Boolean);
	return parts.length > 3 ? parts.slice(-2).join("/") : p;
}

export function formatToolAction(tc: ToolCallState, cwd: string = process.cwd()): string | undefined {
	const path = extractPath(tc.rawInput);
	const verb = tc.name.toLowerCase().split(/\s/)[0];
	if (verb === "read" || verb === "readfile") {
		return path ? `Read(${shortPath(path, cwd)})` : "Read";
	} else if (verb === "glob") {
		const input = tc.rawInput as Record<string, unknown> | undefined;
		const pat = typeof input?.pattern === "string" ? input.pattern.slice(0, 40) : "";
		return pat ? `Glob(${pat})` : "Glob";
	} else if (verb === "edit" || verb === "write" || verb === "writefile" || verb === "multiedit") {
		return path ? `Edit(${shortPath(path, cwd)})` : "Edit";
	} else if (verb === "bashoutput") {
		return undefined; // redundant with preceding Bash call
	} else if (verb === "bash" || verb === "terminal") {
		return path ? `Bash(${path})` : "Bash";
	} else if (verb === "agent") {
		const input = tc.rawInput as Record<string, unknown> | undefined;
		const desc = typeof input?.description === "string" ? input.description.slice(0, 40) : "";
		return desc ? `Agent(${desc})` : "Agent";
	} else if (verb === "grep") {
		const input = tc.rawInput as Record<string, unknown> | undefined;
		const pat = typeof input?.pattern === "string" ? input.pattern.slice(0, 40) : "";
		return pat ? `Grep(${pat})` : "Grep";
	} else if (verb === "skill") {
		const input = tc.rawInput as Record<string, unknown> | undefined;
		const name = typeof input?.skill === "string" ? input.skill.slice(0, 40) : "";
		return name ? `Skill(${name})` : "Skill";
	} else if (verb === "todowrite" || verb === "taskcreate" || verb === "taskupdate") {
		const input = tc.rawInput as { todos?: unknown } | undefined;
		if (!Array.isArray(input?.todos)) return undefined;
		let pending: string | undefined;
		for (const entry of input.todos) {
			if (!entry || typeof entry.content !== "string" || !entry.content) continue;
			if (entry.status === "in_progress") return entry.content.slice(0, 40);
			if (entry.status === "pending") pending ??= entry.content;
		}
		return pending?.slice(0, 40);
	} else if (verb === "askclaude") {
		// Recursive — don't show AskClaude in its own action summary
		return undefined;
	}
	return tc.name;
}

export function buildActionSummary(calls: Map<string, ToolCallState>, cwd: string = process.cwd()): string {
	const parts: string[] = [];
	let prevVerb = "";
	for (const [, tc] of calls) {
		const action = formatToolAction(tc, cwd);
		if (!action) continue;
		const verb = tc.name.toLowerCase().split(/\s/)[0];
		// Collapse consecutive calls to the same tool — keep only the latest
		if (verb === prevVerb) {
			parts[parts.length - 1] = action;
		} else {
			parts.push(action);
		}
		prevVerb = verb;
	}
	return parts.join("; ");
}
