// Projection of OMP's system prompt onto Claude Code's.
//
// Claude Code keeps its own `claude_code` preset as the agent framework; the
// bridge appends only the parts of OMP's prompt that belong to the user:
//
//   - the personality block (PERSONALITY.md or the configured preset)
//   - skills, always-apply rules and domain rules
//   - the <project-context> block (workstation, AGENTS.md / context files,
//     workspace tree) and the user's append text (APPEND_SYSTEM.md, --append)
//
// OMP's own harness instructions (role, tool policy, workflow) are left out:
// they describe OMP's agent loop, and two competing frameworks in one prompt
// make the model worse. User content is forwarded verbatim — no rewriting of
// names or paths — so requests stay an honest description of what is running.
//
// Markers come from OMP's prompts/system/{system,project}-prompt.md;
// tests/contract-omp.ts renders OMP's real builder and checks them.

import { MCP_TOOL_PREFIX } from "./skills.js";

export interface OmpPromptParts {
	customText?: string;
	personality?: string;
	skillsAndRules?: string;
	projectContext?: string;
	appendText?: string;
}

export interface ProjectionOptions {
	personality?: boolean;
	skills?: boolean;
	projectContext?: boolean;
	appendText?: boolean;
}

// OMP's top-level section lines: "§ Runtime" until 18.18.1, "⁂ Runtime" since 18.18.2.
const SECTION_ENDS = ["\n§ ", "\n⁂ "];
const HARNESS_ROLE = "You are omp's trusted coding assistant.";
const PROJECT_START = "<project-context>";
const PROJECT_END = "</project-context>";

function projectBlock(blocks: readonly string[]): string | undefined {
	for (let i = blocks.length - 1; i >= 0; i--) {
		const block = blocks[i];
		if (block.startsWith(PROJECT_START) && block.includes(PROJECT_END)) return block;
	}
	return undefined;
}

function isHarnessBlock(head: string): boolean {
	return SECTION_ENDS.some((section) => head.includes(`${section}Runtime`)) &&
		(head.startsWith(`${HARNESS_ROLE}\n`) || SECTION_ENDS.some((section) => head.includes(`${section}Role\n${HARNESS_ROLE}`)));
}

/** Text from `start` up to (not including) the first of `ends` found after it. */
function sliceSection(text: string, start: string, ends: string[]): string | undefined {
	const from = text.indexOf(start);
	if (from === -1) return undefined;
	let to = text.length;
	for (const end of ends) {
		const at = text.indexOf(end, from + start.length);
		if (at !== -1 && at < to) to = at;
	}
	const section = text.slice(from, to).trim();
	return section.length > start.length ? section : undefined;
}

export function extractOmpPromptParts(systemPrompt: string[] | string | undefined): OmpPromptParts {
	const blocks = Array.isArray(systemPrompt) ? systemPrompt : systemPrompt ? [systemPrompt] : [];
	const parts: OmpPromptParts = {};
	// OMP renders the harness (or the explicit custom prompt) first and the
	// project/append block later. Headings in user text do not define sections.
	const head = blocks[0];
	const project = projectBlock(blocks);
	if (head && head !== project) {
		if (isHarnessBlock(head)) {
			// PERSONALITY.md may have its own Markdown headings.
			parts.personality = sliceSection(head, "# Personality\n", SECTION_ENDS);
			parts.skillsAndRules = sliceSection(head, "# Skills & Rules\n", [...SECTION_ENDS, "\n# "]);
		} else if (project) {
			parts.customText = head;
		}
	}
	if (project) {
		const end = project.indexOf(PROJECT_END) + PROJECT_END.length;
		parts.projectContext = project.slice(0, end);
		// OMP's <critical> reminders precede the user's append in this block.
		const tail = project.slice(end);
		const criticalEnd = tail.indexOf("</critical>");
		const append = (criticalEnd === -1 ? tail : tail.slice(criticalEnd + "</critical>".length)).trim();
		if (append) parts.appendText = append;
	}
	return parts;
}

const READ_TOOL = `${MCP_TOOL_PREFIX}read`;

/** Compose the text appended to Claude Code's preset. Undefined when nothing applies. */
export function composeAppend(parts: OmpPromptParts, opts: ProjectionOptions = {}): string | undefined {
	const sections: string[] = [];
	if (parts.customText) sections.push(parts.customText);
	if (opts.personality !== false && parts.personality) sections.push(parts.personality);
	if (opts.skills !== false && parts.skillsAndRules) {
		sections.push(
			`${parts.skillsAndRules}\n\n` +
			`Read \`skill://<name>\` and \`rule://<name>\` URIs with the \`${READ_TOOL}\` tool; it resolves them.`,
		);
	}
	if (opts.projectContext !== false && parts.projectContext) sections.push(parts.projectContext);
	if (opts.appendText !== false && parts.appendText) sections.push(parts.appendText);
	return sections.length ? sections.join("\n\n") : undefined;
}

/** True when the prompt is OMP's main agent prompt rather than a one-off (summary, title…). */
export function isAgentPrompt(systemPrompt: string[] | string | undefined): boolean {
	const blocks = Array.isArray(systemPrompt) ? systemPrompt : systemPrompt ? [systemPrompt] : [];
	return projectBlock(blocks) !== undefined;
}
