import { StringEnum, Type, calculateCost, getModels, type AssistantMessage, type AssistantMessageEventStream, type Context, type Model, type SimpleStreamOptions, type Tool, type Usage } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import * as piAi from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createModelManager } from "@oh-my-pi/pi-catalog";
import { anthropicModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import * as ompSettings from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSdkMcpServer, query, type McpSdkServerConfigWithInstance, type Query, type SDKMessage, type SDKRateLimitInfo, type SDKUserMessage, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import type { Base64ImageSource, ContentBlockParam, MessageParam } from "@anthropic-ai/sdk/resources";
import * as piTui from "@oh-my-pi/pi-tui";
import { getAgentDir, parseStreamingJsonThrottled } from "@oh-my-pi/pi-utils";
import { clearStreamingPartialJson, getStreamingPartialJson, kStreamingLastParseLen, setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { createSession, deleteSession, repairToolPairing } from "cc-session-io";
import { AsyncLocalStorage } from "node:async_hooks";
import { extendCleanSession as _extendCleanSession, sessionFileBytes, sessionPath, type ToolRound } from "./session-extend.js";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, statSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { createHash, randomUUID } from "crypto";
import { PROVIDER_ID, messageContentToText, convertPiMessages } from "./convert.js";
import { buildVariantModels, buildModels, claudeCodeModelId, parseVariantId, type LongContextSettings, resolveModel as _resolveModel } from "./models.js";
import { MCP_SERVER_NAME, MCP_TOOL_PREFIX } from "./skills.js";
import { verifyWrittenSession as _verifyWrittenSession } from "./session-verify.js";
import { firstChangedMessage, isSideConversation, messageFingerprints } from "./side-conversation.js";
import { extractAllToolResults as _extractAllToolResults, type McpResult } from "./extract-tool-results.js";
import { QueryContext } from "./query-state.js";
import { makePromptStream, userMessage } from "./prompt-stream.js";
import { loadConfig, type Config, type ForwardSettings } from "./config.js";
import { composeAppend, extractOmpPromptParts, isAgentPrompt } from "./omp-prompt.js";
import { ensurePersonaStyle, type PersonaStyle } from "./persona-style.js";
import { authRouteNotice, ccChildEnv, checkBillingRoute, promptCacheSeconds } from "./child-env.js";
import { planThinking, type ThinkingPlan } from "./effort.js";
import { askClaudeToolPolicy, resolveAskClaudeMode, type AskClaudeMode } from "./askclaude-tools.js";
import { jsonSchemaToZodSchema } from "./typebox-to-zod.js";
import { applyClaudeUsage, type UsageTarget } from "./usage.js";
import { subscriptionWarmingAction } from "./cache-warming.js";
import { cacheReadableAt } from "./cache-settle.js";
import { buildUsageReport, loadUsageState, recordAccount, recordRateLimit } from "./usage-report.js";
import { buildActionSummary, type ToolCallState } from "./askclaude-ui.js";
import { explainRateLimitFailure, isExtraUsage, isPlanLimitMessage, newRateLimitTracker, rateLimitNotice } from "./rate-limit.js";
import { QueryMeter, detectMiss, formatReport, formatTokens, promptTokens, readLedger, summarizeLedger, tokensFromReport, type Fingerprint, type LedgerEntry, type PrevCall, type SyncPath } from "./usage-ledger.js";
import { appendLedger, updateUsageState } from "./usage-storage.js";
import { instructionReader, INSTRUCTION_READ_TOOL } from "./instruction-reader.js";

// OMP 19.2 replaced pi-tui: `Text` is gone and renderers return rows objects instead.
// The width helpers exist only on 19.2+, so their absence selects the older `Text` path.
// The specifier must stay a string literal: OMP maps only literal imports of its own
// packages to the copy inside its binary, so a computed one fails to resolve there.
const widthHelpers: { wrap?: (text: string, width: number) => string[] } = await import("@oh-my-pi/pi-tui/text/width").catch(() => ({}));
// Older pi-tui's `Text` component, which the 19.2 types this builds against no longer declare.
const legacyTui = piTui as { Text?: new (text: string, paddingX: number, paddingY: number) => { render(width: number): string[] } };
const LegacyText = legacyTui.Text;

function textBlock(text: string): { render(width: number): string[] } {
	const wrap = widthHelpers.wrap;
	if (wrap) return { render: (width: number) => wrap(text, width) };
	if (LegacyText) return new LegacyText(text, 0, 0);
	return { render: () => text.split("\n") };
}

// Compat (#2): use factory if available (pi-ai ≥0.66), else fall back to constructor (gsd-pi etc.)
const _piAi = piAi as any;
const newAssistantMessageEventStream: () => AssistantMessageEventStream =
	typeof _piAi.createAssistantMessageEventStream === "function"
		? _piAi.createAssistantMessageEventStream
		: () => new _piAi.AssistantMessageEventStream();

// --- Debug logging ---
// CLAUDE_BRIDGE_DEBUG=1 enables debug logging to ~/.omp/agent/claude-bridge.log

const DEBUG = process.env.CLAUDE_BRIDGE_DEBUG === "1";
const CAPTURE_CLI_DEBUG = process.env.CLAUDE_BRIDGE_CLI_DEBUG === "1";
const DEBUG_LOG_PATH = process.env.CLAUDE_BRIDGE_DEBUG_PATH || join(getAgentDir(), "claude-bridge.log");
const DIAG_LOG_PATH = join(getAgentDir(), "claude-bridge-diag.log");

// Name + version for CLAUDE_AGENT_SDK_CLIENT_APP, so Claude Code's User-Agent says
// which app is driving it.
const BRIDGE_VERSION = (() => {
	try {
		const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
		return String(JSON.parse(readFileSync(pkgPath, "utf-8")).version ?? "dev");
	} catch {
		return "dev";
	}
})();
const CLIENT_APP = `omp-agent-sdk-bridge/${BRIDGE_VERSION}`;
const ISSUES_URL = "https://github.com/poog26/omp-agent-sdk-bridge/issues";

// Ensure log directories exist when debug is enabled
if (DEBUG) {
	try {
		mkdirSync(dirname(DEBUG_LOG_PATH), { recursive: true });
		mkdirSync(dirname(DIAG_LOG_PATH), { recursive: true });
	} catch {
		// If directory creation fails, debug functions will throw on first use
	}
}

// Unique per module evaluation — confirms whether subagents share module state
const moduleInstanceId = Math.random().toString(36).slice(2, 8);

function debug(...args: string[]) {
	if (!DEBUG) return;
	try { appendFileSync(DEBUG_LOG_PATH, `[${new Date().toISOString()}] [${moduleInstanceId}] ${args.join(" ")}\n`); } catch { /* diagnostics are best-effort */ }
}

// Raw SDK logs and stderr can include conversation content. Capture them only
// on separate, explicit opt-in, and never put them in the bridge metadata log.
let nextCliDebugSeq = 1;
function makeCliDebugOptions(tag: string): { debug?: boolean; debugFile?: string; stderr?: (data: string) => void } {
	if (!CAPTURE_CLI_DEBUG) return {};
	const seq = nextCliDebugSeq++;
	const ts = new Date().toISOString().replace(/[:.]/g, "-");
	const logDir = join(dirname(DEBUG_LOG_PATH), "cc-cli-logs");
	try { mkdirSync(logDir, { recursive: true }); } catch { /* ignore */ }
	const debugFile = join(logDir, `${ts}-${tag}-${seq}.log`);
	debug(`cli-debug: ${tag} #${seq} → ${debugFile}`);
	return {
		debug: true,
		debugFile,
		stderr: (data: string) => {
			try { appendFileSync(`${debugFile}.stderr`, data); } catch { /* diagnostics are best-effort */ }
		},
	};
}

/** Unconditional diagnostic dump — for "should never happen" paths */
function diagDump(label: string, data: Record<string, unknown>) {
	const ts = new Date().toISOString();
	const entry = { ts, moduleInstanceId, label, ...data };
	// Diagnostics must never take a turn down with them.
	try {
		mkdirSync(dirname(DIAG_LOG_PATH), { recursive: true });
		appendFileSync(DIAG_LOG_PATH, JSON.stringify(entry) + "\n");
	} catch { /* ignore */ }
	debug(`DIAG: ${label} (see ${DIAG_LOG_PATH})`);
}

// --- Constants ---


const SDK_TO_PI_TOOL_NAME: Record<string, string> = {
	read: "read", write: "write", edit: "edit", bash: "bash",
};

// Base (unsuffixed) models projected from OMP's Anthropic catalog: the bundled one until
// the extension loads, then OMP's live catalog as of its last refresh (liveAnthropicCatalog).
let MODELS = buildModels(getModels("anthropic"));
let providerSettings: NonNullable<Config["provider"]> = {};
let longContextSettings: LongContextSettings = { plan: "pro", longContextExtraUsage: false, contextWindow: "auto" };

function resolveModel(input: string) {
	return _resolveModel(MODELS, input);
}

/** Catalog window for a registered (possibly "-1m"/"-200k") id; decides the window of models the bridge has no measurement for. */
function catalogWindow(registeredId: string): number | undefined {
	const { baseId } = parseVariantId(registeredId);
	return MODELS.find((m) => m.id === baseId)?.contextWindow;
}

function cliModelFor(model: { id: string }): string {
	return claudeCodeModelId(model, longContextSettings, catalogWindow(model.id));
}

function childEnv(): NodeJS.ProcessEnv {
	return ccChildEnv({ billing: providerSettings.billing, clientApp: CLIENT_APP, promptCacheTtl: providerSettings.promptCacheTtl });
}

/** The SDK exposes initialization/account metadata independently of streaming input.
 * Keep every user message parked until the same subprocess reports its route. */
function startQuery(args: Parameters<typeof query>[0]) {
	const billing = providerSettings.billing ?? "inherit";
	if (billing === "inherit") return { sdkQuery: query(args), ready: undefined };
	const input = args.prompt;
	const gated = async function* () {
		// A transport may pull synchronously inside query(), before ready is assigned.
		await Promise.resolve();
		if (!await ready.catch(() => false)) return;
		if (typeof input === "string") yield userMessage(input);
		else yield* input;
	};
	const sdkQuery = query({ ...args, prompt: gated() });
	const ready = sdkQuery.accountInfo().catch(() => {
		throw new Error(`claude-bridge: billing "${billing}" could not be verified from SDK account metadata; no prompt was sent.`);
	}).then((account) => {
		checkBillingRoute(billing, args.options?.env ?? {}, account);
		return true;
	});
	// The consumer observes the rejection even if the SDK never pulls input.
	void ready.catch(() => {});
	return { sdkQuery, ready };
}

// Claude Code settings applied to every bridge-spawned process (flag tier, so they
// override ~/.claude/settings.json).
//   claudeMdExcludes: OMP already forwards its own context files; Claude Code loading
//     CLAUDE.md/AGENTS.md as well would duplicate them, and ~/.claude/CLAUDE.md is a
//     persona written for a different harness.
//   disableAllHooks: hooks in ~/.claude/settings.json are written for interactive
//     Claude Code (notifications, memory capture); OMP owns its own.
//   outputStyle: OMP owns persona; a Claude Code output style would stack on top.
//   includeGitInstructions: false keeps a git-status snapshot out of the cached
//     system block, so commits and staging don't bust the prompt cache.
const CLAUDE_MD_EXCLUDES = ["**/CLAUDE.md", "**/AGENTS.md", "**/.claude/rules/**"];
function claudeSettings(opts: { gitInstructions?: boolean; outputStyle?: string } = {}) {
	return {
		claudeMdExcludes: CLAUDE_MD_EXCLUDES,
		autoMemoryEnabled: providerSettings.autoMemoryEnabled ?? false,
		...(providerSettings.claudeHooks ? {} : { disableAllHooks: true }),
		...(opts.outputStyle ? { outputStyle: opts.outputStyle } : providerSettings.claudeOutputStyle ? {} : { outputStyle: "default" }),
		...(opts.gitInstructions ? {} : { includeGitInstructions: false }),
	};
}

// OMP's personality becomes Claude Code's output style (replacing the preset's
// terminal-tone section) unless the user opted into Claude Code's own style or
// into plain appending. Falls back to appending if the style can't be written.
const PERSONA_PLUGIN_DIR = join(getAgentDir(), "claude-bridge", "persona-plugin");
const USAGE_STATE_PATH = join(getAgentDir(), "claude-bridge", "usage.json");
let accountInfoRequested = false;
function personaStyleFor(personality: string | undefined, forward: ForwardSettings): PersonaStyle | undefined {
	if (!personality || forward.personality === false) return undefined;
	if (providerSettings.claudeOutputStyle || providerSettings.personaAs === "append") return undefined;
	try {
		return ensurePersonaStyle(personality, PERSONA_PLUGIN_DIR);
	} catch (e) {
		debug("persona style: could not write output style, appending persona instead");
		return undefined;
	}
}

function thinkingOptions(plan: ThinkingPlan): { effort?: ThinkingPlan["effort"]; thinking?: { type: "disabled" } } {
	if (plan.disabled) return { thinking: { type: "disabled" } };
	return plan.effort ? { effort: plan.effort } : {};
}

// --- Error handling ---

function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	if (err && typeof err === "object") {
		const obj = err as Record<string, unknown>;
		if (typeof obj.message === "string") return obj.message;
		if (typeof obj.error === "string") return obj.error;
		try { return JSON.stringify(err); } catch {}
	}
	return String(err);
}

// --- Session persistence ---

interface SessionState {
	sessionId: string;
	cursor: number;
	cwd: string;
	// Force the next syncSharedSession call down the REBUILD path. Set when
	// pi has mutated its messages array out from under us (compact, tree
	// navigation) or after an abort left the JSONL in an indeterminate state.
	// REBUILD wipes and rewrites the file to match pi's current history.
	needsRebuild?: boolean;
	// After an interrupted SDK query, never send a successor to the old writer's
	// path. The superseded ID is removed when the replacement owns its own file.
	forceRotate?: boolean;
	// Byte length of the leading part of CC's JSONL that mirrors OMP's
	// priors[0..cleanCursor) exactly as CC itself wrote it: measured when a query
	// starts, so it stays valid after that query is aborted or fails. A rebuild
	// keeps these bytes verbatim, plus CC's records through the newest tool round
	// of the query it has written (toolRounds), and converts only what follows.
	// Rebuilding from OMP's history alone can't reproduce the records CC adds on
	// its own (resume placeholders, environment/date/output-style attachments) or
	// its record format, so the rebuilt request diverged and every cached message
	// after the divergence had to be written again. Unset after a history rewrite.
	cleanBytes?: number;
	cleanCursor?: number;
	toolRounds?: ToolRound[];
	// Set when a query completed: the whole file is clean, including the final
	// assistant message that OMP's next context carries after `cursor`.
	completed?: boolean;
}

const DEFAULT_SESSION_KEY = "default";
class BridgeSession {
	sessions = new Map<string, SessionState>();
	sideConversationMessages = new Map<string, string[]>();
	pendingToolRecoveries = new Map<string, { toolIds: readonly string[]; error?: string }>();
	warmRecipes = new Map<string, WarmRecipe>();
	warmMessages = new WeakMap<object, Set<string>>();
	lastCalls = new Map<string, PrevCall>();
	rewrittenSessions = new Map<string, string>();
	rolledBackSessions = new Map<string, number>();
	activeQueryContexts = new Set<QueryContext>();
	stopQueries = new Set<() => void>();
	rateLimitTracker = newRateLimitTracker();
	ctx?: ExtensionContext;
	epoch = 0;
	closed = false;
}

const bridgeScope = new AsyncLocalStorage<BridgeSession>();
const detachedSession = new BridgeSession();
// Shared provider registration is dispatch only. The request's payload callback
// identifies its OMP runner even when the caller overrides the provider session ID.
const CLAIM_SESSION = Symbol.for("omp-agent-sdk-bridge:claim-session");
type SessionClaim = { [CLAIM_SESSION]: (owner: BridgeSession) => void };
const byProviderState = new WeakMap<object, BridgeSession>();

function bridgeSession(): BridgeSession {
	return bridgeScope.getStore() ?? detachedSession;
}

interface SessionSlot { s: SessionState | null }
function sessionSlot(key: string): SessionSlot {
	const { sessions } = bridgeSession();
	return {
		get s() { return sessions.get(key) ?? null; },
		set s(v: SessionState | null) { if (v) sessions.set(key, v); else sessions.delete(key); },
	};
}

/** Rebuild a side conversation whose already-mirrored messages changed since its last turn. */
function checkSideConversation(slot: SessionSlot, sessionKey: string, priorMessages: Context["messages"]): void {
	const state = slot.s;
	if (!state || state.needsRebuild) return;
	const { sideConversationMessages, lastCalls, rewrittenSessions } = bridgeSession();
	const known = sideConversationMessages.get(sessionKey);
	const changed = known ? firstChangedMessage(known, priorMessages, state.cursor) : 0;
	if (changed === undefined) return;
	debug(`side conversation ${sessionKey}: message ${changed} of ${state.cursor} changed since the last turn, rebuilding`);
	slot.s = { ...state, needsRebuild: true, cleanBytes: undefined, cleanCursor: undefined, completed: false };
	if (lastCalls.has(sessionKey)) rewrittenSessions.set(sessionKey, "the main conversation changed since this side conversation's last turn");
}

// Convert pi messages to Anthropic API format for session import.
// Lossy: non-Anthropic thinking blocks are dropped (no valid signature), and only
// text/image/toolCall block types are handled. If all blocks in an assistant message
// are filtered, the message is dropped — which can create invalid sequences (e.g.
// two user messages in a row, or tool_result without preceding tool_use).
function convertAndImportMessages(
	session: ReturnType<typeof createSession>,
	messages: Context["messages"],
	customToolNameToSdk?: Map<string, string>,
): void {
	const { anthropicMessages, sanitizedIds } = convertPiMessages(messages, customToolNameToSdk);

	debug(`convertAndImportMessages: ${messages.length} pi msgs → ${anthropicMessages.length} anthropic msgs`);
	debug(`convertAndImportMessages: imported roles:`, anthropicMessages.map((m, i) => {
		const c = m.content;
		if (typeof c === "string") return `[${i}]${m.role}:text`;
		if (Array.isArray(c)) return `[${i}]${m.role}:${(c).map((b) => b.type).join("+")}`;
		return `[${i}]${m.role}:?`;
	}).join(" "));
	if (sanitizedIds.size > 0) {
		debug(`convertAndImportMessages: sanitized ${sanitizedIds.size} tool IDs:`,
			[...sanitizedIds.entries()].map(([orig, clean]) => orig === clean ? orig : `${orig}→${clean}`).join(", "));
	}
	// Pre-repair for debug logging; importMessages also repairs internally (idempotent).
	const repaired = repairToolPairing(anthropicMessages);
	if (repaired.length !== anthropicMessages.length) {
		debug(`convertAndImportMessages: repairToolPairing ${anthropicMessages.length} → ${repaired.length} msgs`);
	}
	if (repaired.length) session.importMessages(repaired);
}

// Pi doesn't pass tool results directly — it appends them to the context and calls
// the provider again. Thin wrapper over extract-tool-results.js that adds per-turn
// debug logging at the extraction boundary.
function extractAllToolResults(context: Context): McpResult[] {
	const { results, stopIdx } = _extractAllToolResults(context.messages as unknown as Array<{ role: string; [key: string]: unknown }>);
	debug(`extractAllToolResults: ${results.length} results from ${context.messages.length} msgs, stopped at index ${stopIdx}`);
	return results;
}

const CAPTURE_OPENING = "Automated capture turn — not a user reply; user has not responded to your previous turn.";
const CAPTURE_SILENT_ENDING = "Then stop. Do not run other tools, resume prior work, answer pending questions, or produce a continuation reply. Yield; wait for the user's next prompt.";
const CAPTURE_COMPLETION = 'Do not run other tools, resume prior work, or answer pending questions. Then finish this private capture with exactly "Done." as the entire reply, whether or not you saved anything.';

/** Extract the last user message from context as a prompt string. Returns null if last message is not a user message. */
function extractUserPrompt(messages: Context["messages"]): string | null {
	const last = messages[messages.length - 1];
	if (!last || (last.role !== "user" && last.role !== "developer")) return null;
	if (typeof last.content === "string") return last.content;
	const text = messageContentToText(last.content);
	// OMP's hidden Auto-Learn message loses its custom type before reaching the provider,
	// but retains developer role and agent attribution. Match the known prompt's opening
	// and ending as well so user messages and future capture formats pass through.
	// Without a private acknowledgment, Claude Code may retry a thinking-only completion.
	if (last.role !== "developer" || last.attribution !== "agent" || !text.endsWith(CAPTURE_SILENT_ENDING)) return text;
	const isCapture = last.content.some((block) =>
		block.type === "text" && block.text.startsWith(CAPTURE_OPENING) && block.text.endsWith(CAPTURE_SILENT_ENDING),
	);
	return isCapture ? text.slice(0, -CAPTURE_SILENT_ENDING.length) + CAPTURE_COMPLETION : text;
}

/** Extract the last user message as ContentBlockParam[] (preserving images).
 *  Returns null if no images — caller should fall back to string prompt. */
function extractUserPromptBlocks(messages: Context["messages"]): ContentBlockParam[] | null {
	const last = messages[messages.length - 1];
	if (!last || (last.role !== "user" && last.role !== "developer")) return null;
	if (typeof last.content === "string") {
		debug(`extractUserPromptBlocks: content is string (length=${last.content.length})`);
		return null;
	}
	if (!Array.isArray(last.content)) {
		debug(`extractUserPromptBlocks: content is ${typeof last.content}`);
		return null;
	}
	debug(`extractUserPromptBlocks: ${last.content.length} blocks, types=${last.content.map((b: any) => b.type).join(",")}`);
	let hasImage = false;
	const blocks: ContentBlockParam[] = [];
	for (const block of last.content) {
		if (block.type === "text" && block.text) {
			blocks.push({ type: "text", text: block.text });
		} else if (block.type === "image") {
			debug(`image block: mimeType=${(block as any).mimeType}, data length=${((block as any).data ?? "").length}, keys=${Object.keys(block).join(",")}`);
			if (!(block as any).data || !(block as any).mimeType) {
				debug(`image block missing data or mimeType, skipping`);
				continue;
			}
			hasImage = true;
			blocks.push({
				type: "image",
				source: { type: "base64", media_type: block.mimeType as Base64ImageSource["media_type"], data: block.data },
			});
		}
	}
	return hasImage ? blocks : null;
}

function newAssistantOutput(model: Model<any>, text: string, stopReason: AssistantMessage["stopReason"], errorMessage?: string): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		timestamp: Date.now(),
	};
}

function systemPromptText(systemPrompt: Context["systemPrompt"] | string | undefined): string | undefined {
	if (!systemPrompt) return undefined;
	return Array.isArray(systemPrompt) ? systemPrompt.join("\n\n") : systemPrompt;
}


// --- One-shot calls (compaction, titles, recaps, handoffs, /btw) ---
//
// OMP makes tool-less side calls through the active model: compaction summaries
// (same sessionId as the live conversation), titles, idle recaps, handoffs. They
// must never touch the conversation's Claude Code session, so they run as an
// isolated, non-persisted, single-turn Claude Code query with OMP's own system
// prompt for that call. Routing them here replaces the old session_before_compact
// takeover, which raced OMP's extension-handler timeout.

/** True for calls that are not a turn of the main agent loop. */
function isOneShotCall(context: Context): boolean {
	return !context.tools?.length || !isAgentPrompt(context.systemPrompt);
}

/** The whole transcript as one prompt: the last user turn verbatim, earlier turns labelled. */
function oneShotPrompt(messages: Context["messages"]): string {
	const text = (m: Context["messages"][number]): string => {
		if (m.role === "assistant") {
			return (Array.isArray(m.content) ? m.content : [])
				.map((b: any) => b.type === "text" ? b.text : b.type === "toolCall" ? `[tool call ${b.name} ${JSON.stringify(b.arguments ?? {})}]` : "")
				.filter(Boolean).join("\n");
		}
		const content = (m as { content?: unknown }).content;
		return typeof content === "string" ? content : messageContentToText(content as any);
	};
	if (messages.length === 1) return text(messages[0]);
	const label: Record<string, string> = { user: "User", developer: "System note", assistant: "Assistant", toolResult: "Tool result" };
	return messages.map((m) => `## ${label[m.role] ?? m.role}\n${text(m)}`).join("\n\n");
}

function resultErrorText(message: SDKMessage): string {
	const result = message as SDKMessage & { subtype?: string; errors?: unknown; error?: unknown; result?: unknown };
	if (Array.isArray(result.errors) && result.errors.length) return result.errors.map(String).join("\n");
	if (typeof result.error === "string") return result.error;
	if (typeof result.result === "string" && result.result) return result.result;
	return `Claude Code failed: ${result.subtype ?? "unknown result"}`;
}

/** Claude Code flags failures with is_error on a result whose subtype may still be "success". */
function isErrorResult(message: SDKMessage): boolean {
	const r = message as SDKMessage & { subtype?: string; is_error?: boolean };
	return r.subtype !== "success" || r.is_error === true;
}

// --- Prompt-cache warming ---
//
// OMP's cache warmer (providers.cacheWarming) keeps a prompt-cache entry alive by
// re-sending the last request with maxTokens 1 shortly before the entry expires.
// Re-sent to the bridge as-is, it would be a new turn that writes into the session.
// The bridge answers it with a side request that leaves nothing behind: a fork of
// the session that is never saved (forkSession + persistSession: false), built with
// the same model, system prompt and tools. It waits for the result so an
// Extra Usage event that follows initial token counts can still stop it.

interface WarmRecipe {
	/** The last message of the request the entry belongs to; a replay carries the same one. */
	lastMessage: Context["messages"][number];
	mcpTools: Tool[];
	options: Omit<NonNullable<Parameters<typeof query>[0]["options"]>, "env">;
}

const WARM_PROMPT = "Prompt-cache refresh sent automatically by the OMP bridge. No reply is needed.";
const MAX_WARM_RECIPES = 32;

function rememberWarmMessage(sessionKey: string, message: Context["messages"][number] | undefined): void {
	if (!message) return;
	const { warmMessages } = bridgeSession();
	const keys = warmMessages.get(message);
	if (keys) keys.add(sessionKey);
	else warmMessages.set(message, new Set([sessionKey]));
}

function isWarmReplay(context: Context, options: SimpleStreamOptions | undefined, sessionKey: string): boolean {
	if (options?.maxTokens !== 1) return false;
	const message = context.messages[context.messages.length - 1];
	return message !== undefined && bridgeSession().warmMessages.get(message)?.has(sessionKey) === true;
}

function cacheWarmStream(model: Model<any>, context: Context, sessionKey: string, options: SimpleStreamOptions | undefined, stream: AssistantMessageEventStream): AssistantMessageEventStream {
	const recipe = bridgeSession().warmRecipes.get(sessionKey);
	void runCacheWarm(model, sessionKey, recipe?.lastMessage === context.messages[context.messages.length - 1] ? recipe : undefined, options, stream);
	return stream;
}

async function runCacheWarm(
	model: Model<any>,
	sessionKey: string,
	recipe: WarmRecipe | undefined,
	options: SimpleStreamOptions | undefined,
	stream: AssistantMessageEventStream,
): Promise<void> {
	const owner = bridgeSession();
	const epoch = owner.epoch;
	const state = sessionSlot(sessionKey).s;
	const output = newAssistantOutput(model, "", "stop");
	let sdkQuery: ReturnType<typeof query> | undefined;
	let limit: SDKRateLimitInfo | undefined;
	let startedAt: number | undefined;
	let completed = false;
	const onAbort = () => { try { sdkQuery?.close(); } catch {} };
	owner.stopQueries.add(onAbort);
	try {
		if (!recipe || !state?.completed || state.needsRebuild) throw new Error("claude-bridge: nothing to keep warm");
		const { extraArgs = {}, ...base } = recipe.options;
		const { "replay-user-messages": _replay, ...warmArgs } = extraArgs;
		const warmContext = new QueryContext();
		warmContext.toolsDisabled = true;
		const mcpServers = buildMcpServers(recipe.mcpTools, warmContext);
		const started = startQuery({
			prompt: WARM_PROMPT,
			options: {
				...base,
				env: childEnv(),
				extraArgs: warmArgs,
				...(mcpServers ? { mcpServers } : {}),
				hooks: denyToolHooks,
				resume: state.sessionId,
				forkSession: true,
				persistSession: false,
				maxTurns: 1,
				includePartialMessages: true,
				...makeCliDebugOptions("cache-warm"),
			},
		});
		sdkQuery = started.sdkQuery;
		if (options?.signal?.aborted) onAbort();
		else options?.signal?.addEventListener("abort", onAbort, { once: true });
		await started.ready;
		for await (const message of sdkQuery) {
			if (options?.signal?.aborted) throw new Error("Operation aborted");
			if (message.type === "rate_limit_event") {
				const info = message.rate_limit_info;
				limit = reportRateLimit(info) ?? limit;
				if (isExtraUsage(info) && !providerSettings.allowExtraUsage) {
					throw new Error(EXTRA_USAGE_STOP_MESSAGE);
				}
				continue;
			}
			if (message.type === "stream_event") {
				const event = message.event;
				if (event.type === "message_start") {
					startedAt ??= Date.now();
					updateUsage(output, event.message.usage as unknown as Record<string, unknown>, model);
				} else if (event.type === "message_delta" && event.usage) {
					updateUsage(output, event.usage as unknown as Record<string, unknown>, model);
				}
				continue;
			}
			if (message.type === "result") {
				if (isErrorResult(message)) throw new Error(resultErrorText(message));
				completed = true;
				break;
			}
		}
		if (options?.signal?.aborted) throw new Error("Operation aborted");
		if (startedAt === undefined) throw new Error("Claude Code returned no cache-refresh usage");
		if (!completed) throw new Error(INCOMPLETE_STREAM);
		debug(`cache-warm: session=${state.sessionId.slice(0, 8)} cacheRead=${output.usage.cacheRead} cacheWrite=${output.usage.cacheWrite}`);
		stream.push({ type: "start", partial: output });
		stream.push({ type: "done", reason: "stop", message: output });
	} catch (e) {
		const aborted = Boolean(options?.signal?.aborted);
		debug(`cache-warm: ${aborted ? "aborted" : "failed"}`);
		output.stopReason = aborted ? "aborted" : "error";
		output.errorMessage = aborted ? "Operation aborted" : explainRateLimitFailure(errorMessage(e), limit);
		stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: output });
	} finally {
		owner.stopQueries.delete(onAbort);
		options?.signal?.removeEventListener("abort", onAbort);
		try { sdkQuery?.close(); } catch {}
		if (startedAt !== undefined) {
			recordCall({ ts: startedAt, kind: "warm", model: model.id, session: sessionKey.slice(-8),
				input: output.usage.input, output: output.usage.output, cacheRead: output.usage.cacheRead, cacheWrite: output.usage.cacheWrite,
				...(output.stopReason === "stop" ? {} : { aborted: true }) }, epoch === owner.epoch ? sessionKey : undefined);
		}
		markStreamComplete(stream);
		stream.end();
	}
}

async function runOneShot(
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	stream: AssistantMessageEventStream,
): Promise<void> {
	let sdkQuery: ReturnType<typeof query> | undefined;
	let wasAborted = false;
	let limit: SDKRateLimitInfo | undefined;
	const onAbort = () => {
		wasAborted = true;
		void sdkQuery?.interrupt().catch(() => {});
		try { sdkQuery?.close(); } catch {}
	};
	const owner = bridgeSession();
	owner.stopQueries.add(onAbort);

	try {
		const promptText = oneShotPrompt(context.messages);
		if (!promptText.trim()) throw new Error("claude-bridge: one-shot call has an empty prompt");
		const cwd = (options as { cwd?: string } | undefined)?.cwd ?? process.cwd();
		const cliModel = cliModelFor(model);
		const thinking = planThinking(model as any, options ?? {});
		const claudeExecutable = providerSettings.pathToClaudeCodeExecutable;
		const extraArgs: Record<string, string | null> = {};
		if (thinking.display) extraArgs["thinking-display"] = thinking.display;
		debug(`one-shot: spawn model=${cliModel} registered=${model.id} msgs=${context.messages.length} effort=${thinking.effort ?? (thinking.disabled ? "off" : "default")} promptLen=${promptText.length}`);

		const started = startQuery({
			prompt: promptText,
			options: {
				cwd,
				env: childEnv(),
				tools: [],
				strictMcpConfig: true,
				settingSources: [] as SettingSource[],
				settings: claudeSettings(),
				skills: [],
				persistSession: false,
				// OMP's own system prompt for this call (e.g. the summarizer's), not the preset.
				systemPrompt: systemPromptText(context.systemPrompt) ?? "",
				model: cliModel,
				maxTurns: 1,
				...thinkingOptions(thinking),
				...(Object.keys(extraArgs).length ? { extraArgs } : {}),
				...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
				...makeCliDebugOptions("one-shot"),
			},
		});
		sdkQuery = started.sdkQuery;

		if (options?.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}
		await started.ready;

		let assistantText = "";
		let finalText = "";
		let finished = false;
		let errorText: string | undefined;
		// The call's usage: priced onto the result so OMP's stats count compaction and titles too.
		let resultUsage: Record<string, unknown> | undefined;
		const startedAt = Date.now();

		for await (const message of sdkQuery) {
			if (wasAborted) break;
			if (message.type === "assistant") {
				for (const block of (message as any).message?.content ?? []) {
					if (block.type === "text" && typeof block.text === "string") assistantText += block.text;
				}
			} else if (message.type === "result") {
				logServedContextWindow("one-shot", message, model);
				if (isErrorResult(message)) errorText = resultErrorText(message);
				else {
					finished = true;
					finalText = message.subtype === "success" ? message.result || assistantText : assistantText;
				}
				resultUsage = message.usage as unknown as Record<string, unknown>;
				if (resultUsage) recordCall({ ts: startedAt, kind: "one-shot", model: model.id, ...tokensFromReport(resultUsage) });
			} else if (message.type === "rate_limit_event") {
				const info = message.rate_limit_info;
				limit = reportRateLimit(info) ?? limit;
				if (isExtraUsage(info) && !providerSettings.allowExtraUsage) {
					errorText = EXTRA_USAGE_STOP_MESSAGE;
					try { sdkQuery.close(); } catch {}
					break;
				}
			}
		}

		if (wasAborted) {
			stream.push({ type: "error", reason: "aborted", error: newAssistantOutput(model, "", "aborted", "Operation aborted") });
			stream.end();
			return;
		}
		const text = finalText || assistantText;
		if (errorText || !finished || !text.trim()) {
			const msg = explainRateLimitFailure(errorText ?? (!finished ? INCOMPLETE_STREAM : "Claude Code returned empty text"), limit);
			debug("one-shot: error result");
			const failed = newAssistantOutput(model, !finished && !errorText ? assistantText : "", "error", msg);
			if (resultUsage) updateUsage(failed, resultUsage, model);
			stream.push({ type: "error", reason: "error", error: failed });
			stream.end();
			return;
		}
		debug(`one-shot: done textLen=${text.length}`);
		const done = newAssistantOutput(model, text, "stop");
		if (resultUsage) updateUsage(done, resultUsage, model);
		stream.push({ type: "done", reason: "stop", message: done });
		stream.end();
	} catch (err) {
		const msg = explainRateLimitFailure(errorMessage(err), limit);
		debug("one-shot threw; pushing terminal error");
		stream.push({ type: "error", reason: "error", error: newAssistantOutput(model, "", "error", msg) });
		stream.end();
	} finally {
		owner.stopQueries.delete(onAbort);
		options?.signal?.removeEventListener("abort", onAbort);
		try { sdkQuery?.close(); } catch {}
	}
}

/** Update the panel and return only the typed event relevant to a stopped query. */
function reportRateLimit(info: SDKRateLimitInfo | undefined): SDKRateLimitInfo | undefined {
	if (!info) return undefined;
	debug(`rate_limit_event: status=${info.status} window=${info.rateLimitType ?? "-"} resetsAt=${info.resetsAt ?? "-"} utilization=${info.utilization ?? "-"} overage=${isExtraUsage(info)}`);
	const seenAt = Date.now();
	updateUsageState(USAGE_STATE_PATH, (state) => recordRateLimit(state, info, seenAt));
	const { ctx, rateLimitTracker } = bridgeSession();
	const notice = rateLimitNotice(info, rateLimitTracker, ctx?.model?.provider);
	if (notice) ctx?.ui?.notify(notice.message, notice.level);
	if (info.status === "rejected" || info.errorCode === "credits_required" || (isExtraUsage(info) && !providerSettings.allowExtraUsage)) return info;
	return undefined;
}

// --- Usage ledger (usage-ledger.ts) ---
//
// Every request Claude Code makes for the bridge is written to the ledger. Conversation
// requests are checked against the previous one of the same OMP session, so a cache
// miss inside the cache lifetime is caught with its likeliest cause.

const LEDGER_PATH = join(getAgentDir(), "claude-bridge", "usage-ledger.jsonl");
// Misses this large are worth interrupting for; smaller ones only go to the ledger.
const MISS_NOTIFY_TOKENS = 20_000;

/** What makes up a turn's cached prefix, hashed, so a miss can be traced to what changed. */
function callFingerprint(system: unknown, tools: Tool[], thinking: unknown): Fingerprint {
	const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex").slice(0, 12);
	return {
		system: hash(system),
		tools: hash(tools.map((t) => [t.name, t.description, t.parameters])),
		thinking: hash(thinking),
	};
}

/** Ledger an observation; conversation requests also get cache-miss diagnostics. */
function recordCall(entry: LedgerEntry, sessionKey?: string, fingerprint?: Fingerprint): void {
	const { ctx, lastCalls, rewrittenSessions, rolledBackSessions } = bridgeSession();
	if (sessionKey !== undefined) {
		const prev = lastCalls.get(sessionKey);
		// "default" leaves the lifetime to Claude Code, which uses 1h on a plan.
		const ttl = promptCacheSeconds(providerSettings.promptCacheTtl) ?? 3600;
		const historyRewritten = entry.kind === "turn" ? rewrittenSessions.get(sessionKey) : undefined;
		if (historyRewritten !== undefined) rewrittenSessions.delete(sessionKey);
		const rolledBack = entry.kind === "turn" ? rolledBackSessions.get(sessionKey) : undefined;
		if (rolledBack !== undefined) rolledBackSessions.delete(sessionKey);
		const miss = detectMiss(prev, { startedAt: entry.ts, model: entry.model, tokens: entry, sync: entry.sync, fingerprint, historyRewritten, rolledBack }, ttl);
		if (miss) entry.miss = miss;
		if (entry.kind !== "warm") {
			lastCalls.delete(sessionKey);
			lastCalls.set(sessionKey, { startedAt: entry.ts, endedAt: Date.now(), prompt: promptTokens(entry), cacheWrite: entry.cacheWrite, model: entry.model, fingerprint, sync: entry.sync });
			if (lastCalls.size > 128) {
				const oldest = lastCalls.keys().next().value!;
				lastCalls.delete(oldest);
				rewrittenSessions.delete(oldest);
				rolledBackSessions.delete(oldest);
			}
		} else if (prev?.model === entry.model && !entry.aborted && entry.cacheWrite === 0 && entry.cacheRead > 0 && entry.cacheRead >= prev.prompt) {
			// A partial hit doesn't prove the old entry is still reusable.
			prev.endedAt = Date.now();
		}
	}
	appendLedger(LEDGER_PATH, entry);

	if (entry.miss && !entry.miss.expected) {
		debug(`cache miss: ${entry.kind} ${entry.model} lost=${entry.miss.lost} sync=${entry.sync ?? "-"} cause=${entry.miss.cause}`);
		if (entry.miss.lost >= MISS_NOTIFY_TOKENS) {
			ctx?.ui?.notify(`Claude bridge: cache miss, ${formatTokens(entry.miss.lost)} tokens written again (${entry.miss.cause}). /claude-usage for details.`, "warning");
		}
	}
	if (entry.kind === "unattributed") {
		debug(`main-loop stream difference: ${formatTokens(promptTokens(entry) + entry.output)} tokens`);
	}
}

interface SyncResult {
	sessionId: string | null;
	/** How the session was prepared, for the ledger. */
	path: SyncPath;
	preserveSharedSession?: boolean;
}

/**
 * Ensure the shared session has all messages up to (but not including) the last user message.
 * Returns session ID to resume from, or null if no resume needed.
 */
// Read the session file we just wrote and sanity-check it. Warns instead of
// throwing — CC may be more tolerant than our checks, so a false positive
// shouldn't block the user. Pure logic is in session-verify.js; this wrapper
// fans each warning out to debug log + piUI notify + diagDump.
function verifyWrittenSession(
	jsonlPath: string,
	expectedSessionId: string,
	expectedRecordCount: number,
	cwd: string,
): void {
	const warnings = _verifyWrittenSession(jsonlPath, expectedSessionId, expectedRecordCount);
	for (const msg of warnings) {
		debug(`WARNING session verify: ${msg}`);
		bridgeSession().ctx?.ui?.notify(
			`Session file issue: ${msg}\n` +
			`cwd=${cwd} realpath=${safeRealpath(cwd)} CLAUDE_CONFIG_DIR=${process.env.CLAUDE_CONFIG_DIR ?? "(unset)"}\n` +
			`Please report it at ${ISSUES_URL}` +
			(DEBUG ? ` and attach ${DEBUG_LOG_PATH}` : ` (rerun with CLAUDE_BRIDGE_DEBUG=1 to capture a debug log)`),
			"warning",
		);
		diagDump("session_verify_fail", { msg, jsonlPath, cwd, realpath: safeRealpath(cwd), claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null });
	}
}

function safeRealpath(p: string): string {
	try { return realpathSync(p); } catch (e) { return `<failed: ${(e as Error).message}>`; }
}

// Diagnostic snapshot of where a session file was just written. Catches the
// class of bugs where pi writes to ~/.claude/projects/<X> but CC SDK reads
// from ~/.claude/projects/<Y> (symlinks, CLAUDE_CONFIG_DIR, hash mismatch).
function debugSessionPaths(label: string, cwd: string, jsonlPath: string): void {
	const realCwd = safeRealpath(cwd);
	let fileSize: number | null = null;
	let fileExists = false;
	try {
		const st = statSync(jsonlPath);
		fileExists = true;
		fileSize = st.size;
	} catch { /* file may not exist yet */ }
	debug(`${label}: cwd=${cwd}`);
	if (realCwd !== cwd) debug(`${label}: realpath(cwd)=${realCwd} (DIFFERS — symlink-resolved path is what CC SDK uses)`);
	debug(`${label}: jsonlPath=${jsonlPath}`);
	debug(`${label}: fileExists=${fileExists}${fileSize != null ? ` size=${fileSize}` : ""}`);
	debug(`${label}: env.CLAUDE_CONFIG_DIR=${process.env.CLAUDE_CONFIG_DIR ?? "(unset)"} HOME=${process.env.HOME ?? "(unset)"}`);
}

// Two semantic paths:
//   REUSE — pi's history is in sync with the existing sharedSession (or drifted
//     only by the trailing final-assistant message that pi appends after
//     streamSimple returns, which CC's own persisted session already has).
//     Returns the existing sessionId. Keeps CC's prompt cache warm.
//   REBUILD — no session yet, or pi's history has diverged (non-trailing
//     missed messages, e.g. another provider took a turn). Wipes the existing
//     session file (if any) and writes a fresh one containing all prior
//     messages, reusing the same sessionId across rebuilds so UUIDs stay
//     stable for the lifetime of pi's session.
//
// Why a full rebuild rather than patching:
//   Injecting deltas into an existing session creates a branch that CC's
//   --resume doesn't follow (documented attempt prior to this). A complete
//   overwrite at the same path is simpler and correct.
//
// Why reuse the sessionId across rebuilds:
//   CC re-reads the JSONL on every --resume call — no in-process UUID
//   caching. Validated in tests/exp-session-clear.mjs, including the case
//   where CC had appended its own tool_use/tool_result records between
//   rebuilds. Preserving the UUID means stable log correlation across
//   provider switches and no orphaned session files.
//
// Log strings still say "Case 1/2/3/4" so existing diagnostics (int-cache.sh,
// int-session-resume.mjs) keep grepping the same anchors.
function syncSharedSession(
	messages: Context["messages"],
	cwd: string,
	customToolNameToSdk?: Map<string, string>,
	modelId?: string,
	key: string = DEFAULT_SESSION_KEY,
	replaceActiveQuery = false,
): SyncResult {
	const slot = sessionSlot(key);
	const last = messages[messages.length - 1];
	// A replacement or retry can start after a tool result rather than a prompt.
	// All the completed results must be in the resumed mirror.
	const priorMessages = last?.role === "toolResult" || (replaceActiveQuery && last?.role !== "user" && last?.role !== "developer")
		? messages : messages.slice(0, -1);
	if (slot.s && slot.s.cwd !== cwd) slot.s = null;
	let bytes: number | undefined;
	if (slot.s) {
		bytes = sessionFileBytes(slot.s.sessionId, cwd);
		if (bytes === undefined) {
			// Keep an interrupted ID so clean-start recovery still rotates it.
			slot.s = { ...slot.s, needsRebuild: true, completed: false, cleanBytes: undefined, cleanCursor: undefined, toolRounds: undefined };
		}
	}

	// REUSE path
	//
	// Guard on priorMessages.length >= cursor: a shorter incoming context cannot
	// be a continuation of the cached session. This is the general invariant for
	// pi-side history rewrites such as /compact and session_tree: without it,
	// missed = [].slice(cursor) can falsely hit REUSE and resume an unrelated
	// longer CC session. See issue #25.
	if (!replaceActiveQuery && slot.s && !slot.s.needsRebuild && priorMessages.length >= slot.s.cursor) {
		const missed = priorMessages.slice(slot.s.cursor);
		const trailingAssistantOnly =
			missed.length === 1 && (missed[0] as { role?: string }).role === "assistant";
		if (missed.length === 0 || trailingAssistantOnly) {
			slot.s = {
				...slot.s, cursor: priorMessages.length, cwd,
				cleanBytes: bytes, cleanCursor: priorMessages.length, toolRounds: undefined, completed: false,
			};
			debug(`Case 3: ${trailingAssistantOnly ? "advanced cursor past trailing assistant, " : ""}resuming session ${slot.s.sessionId.slice(0, 8)}, cursor=${slot.s.cursor}`);
			debug(`syncResult: path=reuse sessionId=${slot.s.sessionId} cursor=${slot.s.cursor}`);
			return { sessionId: slot.s.sessionId, path: "reuse" };
		}
	}
	// Only reachable when needsRebuild is false — user-facing history rewrites
	// (/compact, session_tree, /new, fork) always set needsRebuild or clear
	// slot.s before the next syncSharedSession call. In practice this
	// fires only for isolated compact-summary subprocesses.
	if (!replaceActiveQuery && slot.s && !slot.s.needsRebuild && priorMessages.length < slot.s.cursor) {
		debug(`Case 1 synthetic: clean start for shorter context, preserving shared session ${slot.s.sessionId.slice(0, 8)}, cursor=${slot.s.cursor}`);
		debug(`syncResult: path=clean-start preserve-shared sessionId=${slot.s.sessionId} cursor=${slot.s.cursor}`);
		return { sessionId: null, path: "clean-start", preserveSharedSession: true };
	}

	// EXTEND path: OMP's history before `cursor` is unchanged (no compaction or
	// tree move), so keep CC's own records for it and convert only the rest.
	if (!replaceActiveQuery && slot.s && priorMessages.length >= slot.s.cursor) {
		const extended = extendCleanSession(slot, key, priorMessages, cwd, customToolNameToSdk);
		if (extended) return extended;
	}

	// REBUILD path
	// A closing SDK process may still append to the old mirror.
	if (priorMessages.length === 0) {
		debug(`Case 1: clean start, ${messages.length} total messages`);
		return { sessionId: null, path: "clean-start" };
	}
	const previousSessionId = slot.s?.sessionId;
	const previousCursor = slot.s?.cursor ?? 0;
	// preserveId: rebuild in place (deleteSession + createSession with the
	// existing UUID), so prompt-cache UUIDs stay stable for log correlation
	// and for any tools that key off them. Skipped only when there's a
	// concurrent writer we shouldn't race — see forceRotate docs above.
	const preserveId = previousSessionId !== undefined && !slot.s?.forceRotate && !replaceActiveQuery;
	// A cold owner never adopts an ID another process might still be writing.
	const targetId = preserveId ? previousSessionId : undefined;
	if (targetId) {
		// Wipe prior jsonl + companion dir (no-op if nothing to wipe).
		deleteSession(targetId, cwd, process.env.CLAUDE_CONFIG_DIR);
	}
	const session = createSession({
		projectPath: cwd,
		claudeDir: process.env.CLAUDE_CONFIG_DIR,
		...(targetId ? { sessionId: targetId } : {}),
		...(modelId ? { model: modelId } : {}),
	});
	convertAndImportMessages(session, priorMessages, customToolNameToSdk);
	session.save();
	verifyWrittenSession(session.jsonlPath, session.sessionId, session.messages.length, cwd);
	slot.s = { sessionId: session.sessionId, cursor: priorMessages.length, cwd, cleanBytes: sessionFileBytes(session.sessionId, cwd), cleanCursor: priorMessages.length };
	if (previousSessionId && !preserveId && !replaceActiveQuery) removeMirror(previousSessionId, cwd);
	if (previousSessionId === undefined) {
		debug(`Case 2: first turn with ${priorMessages.length} prior messages → session ${session.sessionId.slice(0, 8)}, ${session.messages.length} records`);
	} else if (preserveId) {
		const missedCount = priorMessages.length - previousCursor;
		debug(`Case 4: ${missedCount} missed messages, ${priorMessages.length} total → rewrote session ${session.sessionId.slice(0, 8)} (same id), ${session.messages.length} records`);
	} else {
		debug(`Case 4 post-abort: ${priorMessages.length} total → new session ${session.sessionId.slice(0, 8)} (was ${previousSessionId.slice(0, 8)}, rotated to avoid race with orphan writer), ${session.messages.length} records`);
	}
	debugSessionPaths(`${session.sessionId.slice(0, 8)}`, cwd, session.jsonlPath);
	debug(`syncResult: path=rebuild sessionId=${session.sessionId} priors=${priorMessages.length} ${previousSessionId === undefined ? "first" : preserveId ? "preserved" : "rotated-post-abort"}`);
	return { sessionId: session.sessionId, path: "rebuild" };
}

/** EXTEND path wrapper: see session-extend.ts. Falls back to a rebuild on any failure. */
function extendCleanSession(
	slot: { s: SessionState | null },
	sessionKey: string,
	priorMessages: Context["messages"],
	cwd: string,
	customToolNameToSdk?: Map<string, string>,
): SyncResult | undefined {
	const state = slot.s;
	if (!state) return undefined;
	try {
		const result = _extendCleanSession(state, priorMessages, cwd, (session, tail) => convertAndImportMessages(session, tail, customToolNameToSdk));
		if (!result) return undefined;
		verifyWrittenSession(sessionPath(result.sessionId, cwd), result.sessionId, result.totalRecords, cwd);
		slot.s = { sessionId: result.sessionId, cursor: priorMessages.length, cwd, cleanBytes: result.cleanBytes, cleanCursor: priorMessages.length };
		if (result.sessionId !== state.sessionId) removeMirror(state.sessionId, cwd);
		const { lastCalls, rolledBackSessions } = bridgeSession();
		if (lastCalls.has(sessionKey) && (!state.completed || state.needsRebuild)) rolledBackSessions.set(sessionKey, result.convertedMessages);
		debug(`syncResult: path=extend sessionId=${result.sessionId.slice(0, 8)} kept=${result.keptRecords} records, converted ${result.convertedMessages} msgs${result.sessionId !== state.sessionId ? ` (rotated from ${state.sessionId.slice(0, 8)})` : ""}`);
		return { sessionId: result.sessionId, path: "extend" };
	} catch (e) {
		debug("extendCleanSession failed, falling back to a full rebuild");
		return undefined;
	}
}

/** Delete a bridge-owned mirror after its SDK consumer has settled. */
function removeMirror(sessionId: string, cwd: string): void {
	const { sessions } = bridgeSession();
	const configDir = process.env.CLAUDE_CONFIG_DIR;
	try {
		deleteSession(sessionId, cwd, configDir);
	} catch {
		// Windows can keep the file busy briefly after the SDK closes the process.
		setTimeout(() => {
			if ([...sessions.values()].some((state) => state.sessionId === sessionId)) return;
			try { deleteSession(sessionId, cwd, configDir); } catch { debug(`could not remove temporary mirror ${sessionId.slice(0, 8)}`); }
		}, 100).unref();
	}
}

/**
 * Note a tool round of the running query, so a rollback after an abort can keep
 * Claude Code's records through it: see latestRoundOnDisk. Claude Code may not
 * have written the round's records yet, so the file is only read on rollback.
 */
function recordToolRound(slot: SessionSlot, queryCtx: QueryContext, messages: Context["messages"], results: McpResult[]): void {
	const state = slot.s;
	if (!state || state.sessionId !== queryCtx.mirrorSessionId || state.needsRebuild || state.completed) return;
	if (state.cleanBytes === undefined || state.cleanCursor === undefined) return;
	let cursor = messages.length;
	while (cursor > 0 && messages[cursor - 1].role !== "assistant") cursor--;
	const toolUseIds = results.map((r) => r.toolCallId).filter((id): id is string => Boolean(id));
	if (cursor <= state.cleanCursor || toolUseIds.length === 0) return;
	slot.s = { ...state, toolRounds: [...(state.toolRounds ?? []), { cursor, toolUseIds }] };
}

// @internal
export const __test = {
	resetSharedSession(key: string = DEFAULT_SESSION_KEY) {
		detachedSession.sessions.delete(key);
		detachedSession.sideConversationMessages.delete(key);
	},
	setSharedSession(state: SessionState | null, key: string = DEFAULT_SESSION_KEY) {
		sessionSlot(key).s = state;
	},
	getSharedSession(key: string = DEFAULT_SESSION_KEY) {
		return detachedSession.sessions.get(key) ?? null;
	},
	syncSharedSession,
	processStreamEvent,
	deliverToolResults,
};

// --- Provider helpers: tool name mapping ---

function mapToolName(name: string, customToolNameToPi?: Map<string, string>): string {
	const normalized = name.toLowerCase();
	const builtin = SDK_TO_PI_TOOL_NAME[normalized];
	if (builtin) return builtin;
	if (customToolNameToPi) {
		const mapped = customToolNameToPi.get(name) ?? customToolNameToPi.get(normalized);
		if (mapped) return mapped;
	}
	if (normalized.startsWith(MCP_TOOL_PREFIX)) return name.slice(MCP_TOOL_PREFIX.length);
	return name;
}

// Renames for Claude Code SDK param names that differ from pi's native names.
// Keys not listed here pass through unchanged, so new pi params work automatically.
const SDK_KEY_RENAMES: Record<string, Record<string, string>> = {
	read:  { file_path: "path" },
	write: { file_path: "path" },
	edit:  { file_path: "path", old_string: "oldText", new_string: "newText", old_text: "oldText", new_text: "newText" },
};

// Maps SDK tool args to pi tool args via key renaming + pass-through.
// Pi's own prepareArguments hooks handle any structural transforms (e.g. edit oldText/newText → edits[]).
function mapToolArgs(
	toolName: string, args: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const input = args ?? {};
	const renames = SDK_KEY_RENAMES[toolName.toLowerCase()];
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input)) {
		const piKey = renames?.[key] ?? key;
		if (!(piKey in result)) result[piKey] = value; // first alias wins
	}
	// No injected bash timeout: OMP 18's bash applies its own default, and a value
	// written into the stored args made every rebuilt session miss the prompt cache.
	return result;
}

// --- Provider helpers: tool resolution ---

// --- Provider helpers: tool bridge ---

// --- Query state ---
// QueryContext lives in query-state.js so tests can import it without
// activating the extension.

function contextForToolResults(results: McpResult[]): QueryContext | undefined {
	const { activeQueryContexts } = bridgeSession();
	for (const result of results) {
		const id = result.toolCallId;
		if (!id) continue;
		for (const queryCtx of activeQueryContexts) {
			if (queryCtx.pendingToolCalls.has(id) || queryCtx.pendingResults.has(id) || queryCtx.turnToolCallIds.includes(id)) {
				return queryCtx;
			}
		}
	}
	return undefined;
}

function resolveMcpTools(context: Context, excludeToolName?: string): {
	mcpTools: Tool[];
	customToolNameToSdk: Map<string, string>;
	customToolNameToPi: Map<string, string>;
} {
	const mcpTools: Tool[] = [];
	const customToolNameToSdk = new Map<string, string>();
	const customToolNameToPi = new Map<string, string>();

	if (!context.tools) return { mcpTools, customToolNameToSdk, customToolNameToPi };

	for (const tool of context.tools) {
		if (tool.name === excludeToolName) continue;
		const sdkName = `${MCP_TOOL_PREFIX}${tool.name}`;
		mcpTools.push(tool);
		customToolNameToSdk.set(tool.name, sdkName);
		customToolNameToSdk.set(tool.name.toLowerCase(), sdkName);
		customToolNameToPi.set(sdkName, tool.name);
		customToolNameToPi.set(sdkName.toLowerCase(), tool.name);
	}

	return { mcpTools, customToolNameToSdk, customToolNameToPi };
}

// Creates an MCP server that bridges pi tools to the SDK. Each tool handler
// blocks on a Promise until pi delivers the tool result via streamSimple.
// Handlers are assigned toolCallIds from turnToolCallIds (populated when the SDK
// emits tool_use blocks). Results are matched by ID, not position.
// Handlers close over the captured `queryCtx`, ensuring they operate on the
// correct query's state while multiple queries run concurrently.
const SIDE_TOOL_ERROR = "Tools are not available for this side request";
const denyToolHooks = {
	PreToolUse: [{ hooks: [async () => ({
		hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: SIDE_TOOL_ERROR },
	})] }],
};

function buildMcpServers(tools: Tool[], queryCtx: QueryContext): Record<string, McpSdkServerConfigWithInstance> | undefined {
	if (!tools.length) return undefined;
	const mcpTools = tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		inputSchema: jsonSchemaToZodSchema(tool.parameters),
		handler: async (): Promise<McpResult> => {
			if (queryCtx.toolsDisabled) return { isError: true, content: [{ type: "text", text: SIDE_TOOL_ERROR }] };
			const toolCallId = queryCtx.turnToolCallIds[queryCtx.nextHandlerIdx++];
			if (!toolCallId) debug(`WARNING: mcp handler ${tool.name} has no toolCallId (idx=${queryCtx.nextHandlerIdx - 1}, available=${queryCtx.turnToolCallIds.length})`);
			if (toolCallId && queryCtx.pendingResults.has(toolCallId)) {
				const result = queryCtx.pendingResults.get(toolCallId)!;
				queryCtx.pendingResults.delete(toolCallId);
				debug(`mcp handler: ${tool.name} [${toolCallId}] → resolved from queue (${queryCtx.pendingResults.size} remaining)`);
				return result;
			}
			debug(`mcp handler: ${tool.name} [${toolCallId}] → waiting`);
			return new Promise<McpResult>((resolve) => {
				queryCtx.pendingToolCalls.set(toolCallId, { toolName: tool.name, resolve });
			});
		},
	}));
	const server = createSdkMcpServer({ name: MCP_SERVER_NAME, version: "1.0.0", tools: mcpTools });
	return { [MCP_SERVER_NAME]: server };
}

// --- Usage helpers ---

// Prices with OMP's own calculator (the one every other model's footer uses), so the
// catalog's long-context tiers and cache-write TTLs apply here too.
function updateUsage(output: AssistantMessage, usage: Record<string, unknown>, model: Model<any>): void {
	const reasoning = applyClaudeUsage(output.usage as UsageTarget, usage, model, calculateCost);
	const promptTokens = output.usage.input + output.usage.cacheRead + output.usage.cacheWrite;
	const cachePct = promptTokens > 0 ? Math.round(output.usage.cacheRead / promptTokens * 100) : 0;
	const reasoningText = reasoning != null ? ` reasoning=${reasoning}` : "";
	debug(`usage: in=${output.usage.input} out=${output.usage.output} cacheRead=${output.usage.cacheRead} cacheWrite=${output.usage.cacheWrite} total=${output.usage.totalTokens}${reasoningText} cachePct=${cachePct}% model=${model.id}`);
}

// Log the *served* context window reported by an SDK result message
// (modelUsage[id].contextWindow), which can differ from the window pi
// registered (model.contextWindow) when the runtime entitlement doesn't
// match the docs — e.g. bare Opus served 200K on Pro, or [1m] not honored.
// The result message's modelUsage is otherwise discarded; this makes the
// gap observable. See issue #18.
function logServedContextWindow(label: string, message: SDKMessage, model: Model<any>): void {
	const modelUsage = (message as any).modelUsage as Record<string, { contextWindow?: number; maxOutputTokens?: number }> | undefined;
	if (!modelUsage) return;
	for (const [k, v] of Object.entries(modelUsage)) {
		debug(`${label}: served contextWindow=${v.contextWindow ?? "?"} maxOutputTokens=${v.maxOutputTokens ?? "?"} servedModel=${k} registered=${model.contextWindow}`);
	}
}

// --- Provider helpers: misc ---

function mapStopReason(reason: string | undefined): "stop" | "length" | "toolUse" {
	switch (reason) {
		case "tool_use": return "toolUse";
		case "max_tokens": return "length";
		case "end_turn": default: return "stop";
	}
}

function toolArguments(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function finalToolArguments(json: string | undefined, input: unknown): Record<string, unknown> | undefined {
	if (!json) return toolArguments(input);
	try { return toolArguments(JSON.parse(json)); } catch { return undefined; }
}

function finishToolBatch(c: QueryContext): void {
	const output = c.turnOutput!;
	if (c.toolsDisabled || output.stopReason === "length" || c.turnBlocks.some((block) =>
		block.type === "toolCall" && block.index !== undefined)) {
		output.content = output.content.filter((block) => block.type !== "toolCall");
		c.terminalToolTurn = true;
		if (c.toolsDisabled) c.resultError = SIDE_TOOL_ERROR;
		else if (output.stopReason !== "length") c.resultError = "Claude Code returned incomplete or invalid tool arguments";
		return;
	}
	output.stopReason = "toolUse";
	const stream = c.currentPiStream!;
	c.currentPiStream = null;
	stream.push({ type: "done", reason: "toolUse", message: output });
	markStreamComplete(stream);
	stream.end();
}


// --- Provider: streaming function ---
//
// Push-based streaming with MCP tool bridge:
// 1. streamSimple starts a query() and kicks off consumeQuery() in background
// 2. consumeQuery() iterates the SDK generator, pushing events to currentPiStream
// 3. On tool_use: ends the current OMP stream, nulls it out. The MCP handler
//    blocks the generator naturally — no events arrive until resolved.
// 4. Pi executes the tool, calls streamSimple again. We swap in the new stream,
//    resolve the MCP handler, and the generator unblocks — events flow to new stream.
//
// Note: resetTurnState clears turnSawStreamEvent while the generator may still
// have queued messages from the previous turn. This is safe because step 3 nulls
// currentPiStream, so any leftover messages hit the `!queryCtx.currentPiStream` guard
// in consumeQuery and are skipped before resetTurnState runs.

const completedStreams = new WeakSet<object>();

function markStreamComplete(stream: AssistantMessageEventStream | null): void {
	if (stream) completedStreams.add(stream as object);
}

function claimCurrentPiStream(stream: AssistantMessageEventStream, label: string, c: QueryContext): void {
	if (c.currentPiStream && !completedStreams.has(c.currentPiStream as object)) {
		debug(`WARNING: currentPiStream overwritten before terminal event (${label}); activeQuery=${Boolean(c.activeQuery)} pendingHandlers=${c.pendingToolCalls.size}`);
	}
	c.currentPiStream = stream;
}

function ensureTurnStarted(c: QueryContext): void {
	if (!c.turnStarted && c.currentPiStream && c.turnOutput) {
		c.currentPiStream!.push({ type: "start", partial: c.turnOutput });
		c.turnStarted = true;
	}
}

function finalizeCurrentStream(c: QueryContext, stopReason?: string): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	debug(`provider: finalizeCurrentStream called, stopReason=${stopReason}`);
	if (!c.turnStarted) ensureTurnStarted(c);
	const reason = stopReason === "length" ? "length" : "stop";
	const stream = c.currentPiStream;
	stream!.push({ type: "done", reason, message: c.turnOutput });
	markStreamComplete(stream);
	stream!.end();
	c.currentPiStream = null;
}

/** Maps Anthropic stream events to OMP stream events (text, thinking, toolcall).
 *  On message_stop with tool_use: ends currentPiStream so pi can execute the tool. */
function processStreamEvent(
	message: SDKMessage,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	c: QueryContext,
): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	c.turnSawStreamEvent = true;
	const event = (message as SDKMessage & { event: any }).event;

	if (event?.type === "message_start") {
		c.turnToolCallIds = [];
		c.nextHandlerIdx = 0;
		if (event.message?.usage) updateUsage(c.turnOutput, event.message.usage, model);
		return;
	}

	if (event?.type === "content_block_start") {
		ensureTurnStarted(c);
		if (event.content_block?.type === "text") {
			c.turnBlocks.push({ type: "text", text: "", index: event.index });
			c.currentPiStream!.push({ type: "text_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else if (event.content_block?.type === "thinking") {
			c.turnBlocks.push({ type: "thinking", thinking: "", thinkingSignature: "", index: event.index });
			c.currentPiStream!.push({ type: "thinking_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else if (event.content_block?.type === "tool_use") {
			c.turnSawToolCall = true;
			c.turnToolCallIds.push(event.content_block.id);
			// The raw JSON rides on OMP's own symbol, as its native providers do: OMP's tool
			// renderers read it to preview a call (a write's content) while it streams.
			const toolBlock = {
				type: "toolCall", id: event.content_block.id,
				name: mapToolName(event.content_block.name, customToolNameToPi),
				arguments: (event.content_block.input as Record<string, unknown>) ?? {},
				index: event.index,
			};
			setStreamingPartialJson(toolBlock, "");
			c.turnBlocks.push(toolBlock);
			c.currentPiStream!.push({ type: "toolcall_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else {
			debug("processStreamEvent: unhandled content_block_start type", event.content_block?.type);
		}
		return;
	}

	if (event?.type === "content_block_delta") {
		const index = c.turnBlocks.findIndex((b: any) => b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) return;
		if (event.delta?.type === "text_delta" && block.type === "text") {
			block.text += event.delta.text;
			c.currentPiStream!.push({ type: "text_delta", contentIndex: index, delta: event.delta.text, partial: c.turnOutput });
		} else if (event.delta?.type === "thinking_delta" && block.type === "thinking") {
			block.thinking += event.delta.thinking;
			c.currentPiStream!.push({ type: "thinking_delta", contentIndex: index, delta: event.delta.thinking, partial: c.turnOutput });
		} else if (event.delta?.type === "input_json_delta" && block.type === "toolCall") {
			const partialJson = (getStreamingPartialJson(block) ?? "") + event.delta.partial_json;
			setStreamingPartialJson(block, partialJson);
			const parsed = parseStreamingJsonThrottled(partialJson, block[kStreamingLastParseLen] ?? 0);
			if (parsed) {
				block.arguments = mapToolArgs(block.name, parsed.value);
				block[kStreamingLastParseLen] = parsed.parsedLen;
			}
			c.currentPiStream!.push({ type: "toolcall_delta", contentIndex: index, delta: event.delta.partial_json, partial: c.turnOutput });
		} else if (event.delta?.type === "signature_delta" && block.type === "thinking") {
			block.thinkingSignature = (block.thinkingSignature ?? "") + event.delta.signature;
		} else {
			debug("processStreamEvent: unhandled content_block_delta type", event.delta?.type);
		}
		return;
	}

	if (event?.type === "content_block_stop") {
		const index = c.turnBlocks.findIndex((b: any) => b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) return;
		if (block.type === "text") {
			delete block.index;
			c.currentPiStream!.push({ type: "text_end", contentIndex: index, content: block.text, partial: c.turnOutput });
		} else if (block.type === "thinking") {
			delete block.index;
			c.currentPiStream!.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: c.turnOutput });
		} else if (block.type === "toolCall") {
			const args = finalToolArguments(getStreamingPartialJson(block), block.arguments);
			clearStreamingPartialJson(block);
			if (!args) return; // retain the unfinished marker, never publish a preview as final
			delete block.index;
			block.arguments = mapToolArgs(block.name, args);
			c.currentPiStream!.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: c.turnOutput });
		}
		return;
	}

	if (event?.type === "message_delta") {
		if (event.delta?.stop_reason) c.turnOutput.stopReason = mapStopReason(event.delta.stop_reason);
		if (event.usage) updateUsage(c.turnOutput, event.usage, model);
		return;
	}

	if (event?.type === "message_stop" && c.turnSawToolCall) {
		finishToolBatch(c);
		return;
	}

	if (event?.type !== "message_stop" && event?.type !== "ping") {
		debug("processStreamEvent: unhandled event type", event?.type);
	}
}

// The SDK always yields `assistant` messages (completed content blocks) after streaming.
// When stream_events already delivered the content, this is a no-op. But after
// resetTurnState (e.g. tool result delivery), if the next turn's assistant message
// arrives before any stream_events, this is the primary content path. Must maintain
// the same stream lifecycle as processStreamEvent — including ending the stream on
// tool_use to prevent deadlock with the MCP handler.
function processAssistantMessage(message: SDKMessage, model: Model<any>, customToolNameToPi: Map<string, string>, c: QueryContext): void {
	if (c.turnSawStreamEvent) return;
	const assistantMsg = (message as any).message;
	if (!assistantMsg?.content) return;
	c.turnToolCallIds = [];
	c.nextHandlerIdx = 0;
	debug(`processAssistantMessage fallback: ${assistantMsg.content.length} blocks, types=${assistantMsg.content.map((b: any) => b.type).join(",")}`);
	for (const block of assistantMsg.content) {
		if (block.type === "text" && block.text) {
			ensureTurnStarted(c);
			c.turnBlocks.push({ type: "text", text: block.text });
			const idx = c.turnBlocks.length - 1;
			c.currentPiStream?.push({ type: "text_start", contentIndex: idx, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "text_delta", contentIndex: idx, delta: block.text, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "text_end", contentIndex: idx, content: block.text, partial: c.turnOutput });
		} else if (block.type === "thinking") {
			ensureTurnStarted(c);
			c.turnBlocks.push({ type: "thinking", thinking: block.thinking ?? "", thinkingSignature: block.signature ?? "" });
			const idx = c.turnBlocks.length - 1;
			c.currentPiStream?.push({ type: "thinking_start", contentIndex: idx, partial: c.turnOutput });
			if (block.thinking) c.currentPiStream?.push({ type: "thinking_delta", contentIndex: idx, delta: block.thinking, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "thinking_end", contentIndex: idx, content: block.thinking ?? "", partial: c.turnOutput });
		} else if (block.type === "tool_use") {
			ensureTurnStarted(c);
			c.turnSawToolCall = true;
			c.turnToolCallIds.push(block.id);
			const name = mapToolName(block.name, customToolNameToPi);
			const args = toolArguments(block.input);
			c.turnBlocks.push({
				type: "toolCall", id: block.id, name,
				arguments: args ? mapToolArgs(name, args) : {},
				...(args ? {} : { index: -1 }), // invalid final input
			});
			const idx = c.turnBlocks.length - 1;
			const toolBlock = c.turnBlocks[idx];
			c.currentPiStream?.push({ type: "toolcall_start", contentIndex: idx, partial: c.turnOutput });
			if (args) c.currentPiStream?.push({ type: "toolcall_end", contentIndex: idx, toolCall: toolBlock, partial: c.turnOutput });
		} else {
			debug("processAssistantMessage: unhandled block type", block.type);
		}
	}
	if (assistantMsg.usage && c.turnOutput) updateUsage(c.turnOutput, assistantMsg.usage, model);

	if (c.turnSawToolCall && c.currentPiStream && c.turnOutput) {
		if (assistantMsg.stop_reason) c.turnOutput.stopReason = mapStopReason(assistantMsg.stop_reason);
		finishToolBatch(c);
	}
}

/** Background consumer: iterates the SDK generator, pushing events to currentPiStream.
 *  Runs until the query ends. Per turn, the SDK yields stream_events (deltas), then
 *  an assistant message (completed blocks). On tool_use, the stream is ended by
 *  whichever path handles it first (processStreamEvent or processAssistantMessage),
 *  and the MCP handler blocks the generator until pi delivers the tool result. */
async function consumeQuery(
	sdkQuery: ReturnType<typeof query>,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	wasAborted: () => boolean,
	queryCtx: QueryContext,
	onExtraUsage: () => void,
	meter: QueryMeter,
): Promise<{ capturedSessionId?: string }> {
	let capturedSessionId: string | undefined;
	let completed = false;

	for await (const message of sdkQuery) {
		if (wasAborted() || queryCtx.extraUsageBlocked) break;
		// Every request's usage, whether or not an OMP stream is open to show it.
		if (message.type === "stream_event") {
			if (message.parent_tool_use_id) continue;
			meter.event(message.event);
			if (message.event.type === "message_start") completed = false;
		}

		// Handled whether or not an OMP stream is open: after a tool call the stream is
		// closed, and a failure or rate limit arriving then must still be recorded.
		if (message.type === "system") {
			if ((message as any).subtype === "init" && (message as any).session_id) {
				capturedSessionId = (message as any).session_id;
			}
			continue;
		}
		if (message.type === "rate_limit_event") {
			const info = message.rate_limit_info;
			queryCtx.rateLimitStop = reportRateLimit(info) ?? queryCtx.rateLimitStop;
			if (isExtraUsage(info) && !providerSettings.allowExtraUsage) {
				queryCtx.extraUsageBlocked = true;
				onExtraUsage();
				break;
			}
			continue;
		}
		// Claude Code took in a steer: it no longer blocks closing the input.
		if (message.type === "user" && "isReplay" in message && message.isReplay && message.uuid) {
			if (queryCtx.pendingSteerUuids.delete(message.uuid)) completed = false;
			continue;
		}
		if (message.type === "result") {
			logServedContextWindow("result", message, model);
			const usage = meter.result(message.usage);
			if (usage) {
				recordCall({ ts: Date.now(), kind: usage.kind, model: model.id, ...usage.tokens });
				if (usage.kind === "turn-summary" && queryCtx.currentPiStream && queryCtx.turnOutput) {
					updateUsage(queryCtx.turnOutput, message.usage as unknown as Record<string, unknown>, model);
				}
			}
			// A result ends a turn, not necessarily the query: a steer not yet taken in
			// starts another turn. Otherwise close the input so Claude Code exits.
			const moreInput = queryCtx.pendingSteerUuids.size > 0 ||
				(message.subtype === "success" && (message.queued_turn_count ?? 0) > 0);
			if (isErrorResult(message) || !moreInput) queryCtx.promptStream?.end();
			if (isErrorResult(message)) {
				queryCtx.resultError = resultErrorText(message);
				debug(`consumeQuery: error result (${message.subtype})`);
				break;
			}
			completed = !moreInput;
			queryCtx.rateLimitStop = undefined;
		}
		if (!queryCtx.currentPiStream || !queryCtx.turnOutput) continue;

		switch (message.type) {
			case "stream_event":
				processStreamEvent(message, customToolNameToPi, model, queryCtx);
				break;
			case "assistant":
				processAssistantMessage(message, model, customToolNameToPi, queryCtx);
				break;
			case "result":
				if (!queryCtx.turnSawStreamEvent && queryCtx.turnBlocks.length === 0) {
					ensureTurnStarted(queryCtx);
					const text = (message as any).result || "";
					queryCtx.turnBlocks.push({ type: "text", text });
					const idx = queryCtx.turnBlocks.length - 1;
					queryCtx.currentPiStream?.push({ type: "text_start", contentIndex: idx, partial: queryCtx.turnOutput });
					queryCtx.currentPiStream?.push({ type: "text_delta", contentIndex: idx, delta: text, partial: queryCtx.turnOutput });
					queryCtx.currentPiStream?.push({ type: "text_end", contentIndex: idx, content: text, partial: queryCtx.turnOutput });
				}
				break;
			case "user":
				break; // SDK echo of user prompt — not needed
			default:
				debug("consumeQuery: unhandled SDK message type", message.type);
				break;
		}
		if (queryCtx.terminalToolTurn) {
			sdkQuery.close();
			break;
		}
	}
	if (!completed && !wasAborted() && !queryCtx.extraUsageBlocked && !queryCtx.terminalToolTurn && !queryCtx.resultError) {
		queryCtx.resultError = INCOMPLETE_STREAM;
	}

	// A request cut off by an abort or error still used the plan.
	meter.close();
	debug(`consumeQuery: loop exited, wasAborted=${wasAborted()}, extraUsageBlocked=${queryCtx.extraUsageBlocked}, capturedSessionId=${capturedSessionId?.slice(0, 8) ?? "none"}`);
	return { capturedSessionId };
}

const EXTRA_USAGE_STOP_MESSAGE =
	"Stopped: your Claude plan limit is reached and this request was billed to Extra Usage. " +
	"The bridge stops here so nothing more is charged. Wait for the limit to reset, or set " +
	'"provider.allowExtraUsage": true in claude-bridge.json to continue on Extra Usage.';

function newestHistoryRewrite(messages: Context["messages"]): number {
	let newest = 0;
	for (const message of messages) {
		if (message.role === "user" && message.historyRewriteAt !== undefined) {
			newest = Math.max(newest, message.historyRewriteAt, message.timestamp);
		}
	}
	return newest;
}

/** Messages OMP appended after this turn's tool results (steers), as content blocks. */
function steerBlocks(messages: Context["messages"]): ContentBlockParam[] | null {
	let i = messages.length;
	while (i > 0 && (messages[i - 1].role === "user" || messages[i - 1].role === "developer")) i--;
	const blocks: ContentBlockParam[] = [];
	for (const m of messages.slice(i)) {
		const content = (m as { content?: unknown }).content;
		if (typeof content === "string") {
			if (content.trim()) blocks.push({ type: "text", text: content });
			continue;
		}
		for (const block of Array.isArray(content) ? content : []) {
			if (block.type === "text" && block.text) blocks.push({ type: "text", text: block.text });
			else if (block.type === "image" && block.data && block.mimeType) {
				blocks.push({ type: "image", source: { type: "base64", media_type: block.mimeType as Base64ImageSource["media_type"], data: block.data } });
			}
		}
	}
	return blocks.length ? blocks : null;
}

/**
 * Deliver OMP's tool results to the waiting MCP handlers, writing any steer into
 * Claude Code's input first. The order is mandatory: the steer and the tool
 * results reach Claude Code over the same stdin, so the steer must be written
 * before any handler resolves or it misses this tool boundary.
 */
async function deliverToolResults(c: QueryContext, results: McpResult[], steer: ContentBlockParam[] | null): Promise<void> {
	// After a large cache write, the request these results trigger must not outrun it (cache-settle.ts).
	const hold = c.cacheReadableAt - Date.now();
	if (hold > 0) {
		const heldQuery = c.activeQuery;
		debug(`provider: holding ${results.length} tool result(s) ${hold}ms until the cache write is readable`);
		await new Promise<void>((resolve) => { setTimeout(resolve, hold); });
		if (c.aborted || c.extraUsageBlocked || c.activeQuery !== heldQuery) {
			debug("provider: query ended while tool results were held; dropping them");
			return;
		}
		c.heldMs += hold;
	}
	if (steer) {
		let delivered = false;
		if (c.promptStream) {
			const uuid = randomUUID();
			c.pendingSteerUuids.add(uuid);
			try {
				await c.promptStream.push({ ...userMessage(steer, "next"), uuid });
				delivered = true;
				debug(`provider: wrote ${steer.length} steer block(s) before tool result`);
			} catch (error) {
				c.pendingSteerUuids.delete(uuid);
				debug("provider: steer push rejected; replaying after the query instead");
			}
		}
		if (!delivered) {
			// No open input (e.g. a continuation query): fall back to replaying it as
			// a follow-up once the query ends.
			const text = steer.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n");
			if (text) c.deferredUserMessages.push(text);
		}
	}
	for (const result of results) {
		const id = result.toolCallId;
		if (id && c.pendingToolCalls.has(id)) {
			const pending = c.pendingToolCalls.get(id)!;
			c.pendingToolCalls.delete(id);
			debug(`provider: resolving ${pending.toolName} [${id}] blocks=${result.content.length} error=${!!result.isError}`);
			pending.resolve(result);
		} else if (id) {
			c.pendingResults.set(id, result);
			debug(`provider: queued result [${id}] (${c.pendingResults.size} pending)`);
		} else {
			debug(`WARNING: tool result without toolCallId, cannot match`);
		}
	}
	if (c.pendingToolCalls.size > 0) {
		debug(`WARNING: ${c.pendingToolCalls.size} MCP handlers still waiting after delivering ${results.length} results`);
		bridgeSession().ctx?.ui?.notify(`Claude bridge: ${c.pendingToolCalls.size} tool handler(s) still waiting — provider may be stuck`, "warning");
	}
}

/** Provider entry point. Pi calls this for each new prompt and each tool result.
 *  Two cases: tool result delivery (active query) or fresh query. */
function streamClaudeAgentSdk(model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const stream = newAssistantMessageEventStream();
	const providerState = options?.providerSessionState;
	let owner = providerState && byProviderState.get(providerState);
	const fail = (error: unknown) => {
		const reason = options?.signal?.aborted || owner?.closed ? "aborted" : "error";
		stream.push({ type: "error", reason, error: newAssistantOutput(model, "", reason, reason === "aborted" ? "Operation aborted" : errorMessage(error)) });
		markStreamComplete(stream);
		stream.end();
	};
	const run = () => {
		options?.signal?.throwIfAborted();
		if (owner?.closed) throw new Error("Session ended");
		bridgeScope.run(owner ?? detachedSession, () => streamOwnedTurn(model, context, options, stream));
	};
	if (options?.onPayload && !owner && !options.signal?.aborted) {
		const claim: SessionClaim = { [CLAIM_SESSION]: (binding) => { owner = binding; } };
		void Promise.resolve().then(() => options.onPayload!(claim, model, options.signal)).then(() => {
			if (providerState && owner) byProviderState.set(providerState, owner);
			run();
		}).catch(fail);
	} else {
		try { run(); } catch (error) { fail(error); }
	}
	return stream;
}

function streamOwnedTurn(model: Model<any>, context: Context, options: SimpleStreamOptions | undefined, stream: AssistantMessageEventStream): AssistantMessageEventStream {
	const owner = bridgeSession();
	const { ctx, activeQueryContexts, pendingToolRecoveries, sideConversationMessages, warmRecipes } = owner;
	const sessionKey = (options as { sessionId?: string } | undefined)?.sessionId ?? DEFAULT_SESSION_KEY;
	// OMP's cache warmer re-sending the last request: refresh the cache, not a turn.
	if (isWarmReplay(context, options, sessionKey)) return cacheWarmStream(model, context, sessionKey, options, stream);
	// Compaction, titles, recaps and other side calls never touch a session mirror.
	if (isOneShotCall(context)) {
		void runOneShot(model, context, options, stream);
		return stream;
	}

	const slot = sessionSlot(sessionKey);
	// Side requests (OMP sets parentSessionId) get their own short-lived mirror,
	// dropped when they finish so their session files don't pile up. A continued
	// side conversation (/btw follow-ups) keeps its mirror: see side-conversation.ts.
	const parentSessionId = options?.parentSessionId;
	const sideRequest = !!parentSessionId && sessionKey.startsWith(`${parentSessionId}:side:`);
	const sideConversation = sideRequest && isSideConversation(sessionKey);
	const ephemeral = sideRequest && !sideConversation;
	const persistent = ctx?.sessionManager
		? Boolean(ctx.sessionManager.getSessionFile())
		: owner === detachedSession && !options?.providerSessionState && !options?.onPayload;

	// OMP 18 starts some runs with a "developer" message (auto-continue); it is a prompt like a user message.
	const lastRole = context.messages[context.messages.length - 1]?.role;
	const lastMsgRole = lastRole === "developer" ? "user" : lastRole;
	debug(`provider: streamClaudeAgentSdk called, activeContexts=${activeQueryContexts.size}, lastMsgRole=${lastMsgRole}`);

	const pendingRecovery = pendingToolRecoveries.get(sessionKey);
	const allResults = activeQueryContexts.size > 0 || pendingRecovery ? extractAllToolResults(context) : [];
	const resultCtx = allResults.length > 0 ? contextForToolResults(allResults) : undefined;
	// OMP carries this stamp on its normalized compaction summary. Read the actual
	// provider context: an extension event may not have run yet, or may belong to
	// another session. Keeping the old SDK query would ignore the summary entirely.
	const historyRewriteAt = newestHistoryRewrite(context.messages);
	const replacement = resultCtx && historyRewriteAt > resultCtx.historyRewriteAt ? resultCtx.retire : undefined;

	// --- Tool result delivery ---
	// Pi appends tool results to context and calls back. Extract this turn's results
	// (everything after the last assistant message) and match against waiting MCP
	// handlers. Results that arrive before their handler get queued in pendingResults.
	if (resultCtx && !replacement) {
		claimCurrentPiStream(stream, "tool-result", resultCtx);
		resultCtx.resetTurnState(model);
		resultCtx.deliveredToolIds = resultCtx.turnToolCallIds;
		debug(`provider: tool results, ${allResults.length} results, ${resultCtx.pendingToolCalls.size} waiting handlers, ctx.msgs=${context.messages.length}`);
		// A message the user sent while the tool ran (OMP appends it after the tool
		// results). It is written into Claude Code's open input *before* the tool
		// results are released, so Claude Code takes it in at this tool boundary and
		// answers it mid-turn, as a native agent would. Without this, Claude only saw
		// e.g. "Wait interrupted by message." and went back to waiting.
		const steer = lastMsgRole === "user" ? steerBlocks(context.messages) : null;
		void deliverToolResults(resultCtx, allResults, steer);
		// The request Claude Code sends next carries these results; a warm replay of it
		// arrives with the same last message.
		const recipe = warmRecipes.get(sessionKey);
		if (recipe) {
			recipe.lastMessage = context.messages[context.messages.length - 1];
			rememberWarmMessage(sessionKey, recipe.lastMessage);
		}

		if (slot.s) slot.s.cursor = context.messages.length;
		recordToolRound(slot, resultCtx, context.messages, allResults);
		if (sideConversation) sideConversationMessages.set(sessionKey, messageFingerprints(context.messages));
		resultCtx.latestCursor = Math.max(resultCtx.latestCursor, context.messages.length);
		return stream;
	}

	// A failed SDK query may have exited before OMP returned the results. Match
	// those results even when OMP appends a steer after the batch.
	const failedRound = !replacement && pendingRecovery &&
		pendingRecovery.toolIds.length === allResults.length &&
		pendingRecovery.toolIds.every((id) => allResults.some((result) => result.toolCallId === id))
		? pendingRecovery : undefined;
	const lastMsg = context.messages[context.messages.length - 1];
	if (failedRound?.error !== undefined) {
		const error = failedRound.error;
		failedRound.error = undefined;
		queueMicrotask(() => {
			stream.push({ type: "error", reason: "error", error: newAssistantOutput(model, "", "error", error) });
			markStreamComplete(stream);
			stream.end();
			if (!isPlanLimitMessage(error)) ctx?.ui?.notify(error.split("\n")[0], "error");
		});
		return stream;
	}
	pendingToolRecoveries.delete(sessionKey);
	if (!replacement && !failedRound && lastMsg?.role === "toolResult") {
		if (slot.s) slot.s.cursor = context.messages.length;
		if (sideConversation) sideConversationMessages.set(sessionKey, messageFingerprints(context.messages));
		queueMicrotask(() => {
			stream.push({ type: "done", reason: "stop", message: newAssistantOutput(model, "", "stop") });
			markStreamComplete(stream);
			stream.end();
		});
		return stream;
	}

	// --- Fresh query ---

	// Routing and teardown own this context by identity, even between back-to-back turns.
	const queryCtx = new QueryContext();
	replacement?.();
	claimCurrentPiStream(stream, "fresh-query", queryCtx);
	queryCtx.resetTurnState(model);
	queryCtx.deliveredToolIds = failedRound?.toolIds;
	queryCtx.historyRewriteAt = historyRewriteAt;

	const { mcpTools, customToolNameToSdk, customToolNameToPi } = resolveMcpTools(context, askClaudeToolName);
	const cwd = (options as { cwd?: string } | undefined)?.cwd ?? process.cwd();
	if (persistent && sideConversation) checkSideConversation(slot, sessionKey, context.messages.slice(0, -1));
	let syncResult: SyncResult;
	let env: NodeJS.ProcessEnv;
	try {
		env = childEnv();
		if (persistent) {
			syncResult = syncSharedSession(context.messages, cwd, customToolNameToSdk, cliModelFor(model), sessionKey, replacement !== undefined);
		} else {
			if (context.messages.length !== 1 || lastMsgRole !== "user") {
				throw new Error("claude-bridge: this continuation needs a transcript, but OMP session persistence is off or unavailable.");
			}
			syncResult = { sessionId: null, path: "clean-start" };
		}
	} catch (error) {
		failTurn(queryCtx, sessionKey, errorMessage(error));
		return stream;
	}
	if (persistent && sideConversation) sideConversationMessages.set(sessionKey, messageFingerprints(context.messages));
	const { sessionId: resumeSessionId } = syncResult;
	const freshSessionId = !persistent || resumeSessionId ? undefined : randomUUID();
	const promptBlocks = extractUserPromptBlocks(context.messages);
	let promptText = extractUserPrompt(context.messages) ?? ((replacement || failedRound) && lastMsgRole !== "user" ? "[continue]" : "");

	// Guard: empty prompt means the last context message isn't a user message.
	// This should never happen with per-query state — dump diagnostics if it does.
	if (!promptText && !promptBlocks) {
		diagDump("empty_prompt", {
			contextLength: context.messages.length,
			lastMsgRole: lastMsg?.role,
			activeQueryContexts: activeQueryContexts.size,
			activeQueryExists: queryCtx.activeQuery !== null,
			sessionKey,
			sharedSession: slot.s ? { sessionId: slot.s.sessionId.slice(0, 8), cursor: slot.s.cursor } : null,
			messageRoles: context.messages.map((m, i) => `[${i}]${m.role}`).join(" "),
		});
		// Recover: use a continuation prompt so the SDK doesn't send an empty text block
		promptText = "[continue]";
	}

	// The prompt is a long-lived input stream rather than a string, so messages the
	// user sends mid-turn can be written into the running query (see deliverToolResults).
	// It is closed once a turn ends with no steer still waiting to be taken in.
	const promptStream = makePromptStream();
	void promptStream.push(userMessage(promptBlocks ?? [{ type: "text", text: promptText }])).catch(() => {});
	queryCtx.promptStream = promptStream;
	queryCtx.toolsDisabled = sideRequest || options?.toolChoice === "none";
	const mcpServers = buildMcpServers(mcpTools, queryCtx);
	// OMP's persona, skills/rules, project context and append text, verbatim.
	const promptParts = extractOmpPromptParts(context.systemPrompt);
	const forward = forwardSettings(providerSettings.forward);
	const personaStyle = personaStyleFor(promptParts.personality, forward);
	// With the persona delivered as the output style, don't append it a second time.
	const systemPromptAppend = composeAppend(promptParts, personaStyle ? { ...forward, personality: false } : forward);

	const strictMcpConfigEnabled = providerSettings.strictMcpConfig !== false;
	const claudeExecutable = providerSettings.pathToClaudeCodeExecutable;
	const thinking = planThinking(model as any, options ?? {});

	// cliModel is the id sent to Claude Code (may carry [1m]); model.id is OMP's picker id.
	const cliModel = cliModelFor(model);
	// replay-user-messages: Claude Code echoes each input message it takes in, which
	// is how the bridge knows a steer was consumed and the input may be closed.
	const extraArgs: Record<string, string | null> = { model: cliModel, "replay-user-messages": null };
	if (strictMcpConfigEnabled) extraArgs["strict-mcp-config"] = null;
	// Opus 4.7+ default thinking.display to "omitted" (empty thinking text in the stream).
	if (thinking.display) extraArgs["thinking-display"] = thinking.display;

	const queryOptions: NonNullable<Parameters<typeof query>[0]["options"]> = {
		cwd,
		env,
		// Claude Code's built-in tools are off: OMP executes every tool, served over MCP.
		tools: [],
		// Least privilege: only OMP's MCP tools are allowed, everything else is denied
		// without a prompt. OMP applies its own approvals when it runs the tool.
		permissionMode: "dontAsk",
		allowedTools: [`mcp__${MCP_SERVER_NAME}`],
		...(queryCtx.toolsDisabled ? { hooks: denyToolHooks } : {}),
		includePartialMessages: true,
		// User settings only: a repository's .claude/settings*.json can carry hooks, env
		// and apiKeyHelper, and non-interactive Claude Code trusts the workspace, so they
		// would run with no prompt. ~/.claude/settings.json keeps env/apiKeyHelper.
		settingSources: ["user"] as SettingSource[],
		settings: claudeSettings({ outputStyle: personaStyle?.outputStyle }),
		...(personaStyle ? { plugins: [{ type: "local" as const, path: personaStyle.pluginPath, skipMcpDiscovery: true }] } : {}),
		systemPrompt: {
			type: "preset", preset: "claude_code",
			append: systemPromptAppend,
		},
		extraArgs,
		...thinkingOptions(thinking),
		...(mcpServers ? { mcpServers } : {}),
		...(resumeSessionId ? { resume: resumeSessionId } : {}),
		...(freshSessionId ? { sessionId: freshSessionId } : {}),
		...(!persistent ? { persistSession: false } : {}),
		...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
		...makeCliDebugOptions("provider"),
	};
	if (freshSessionId && !syncResult.preserveSharedSession) {
		const previous = slot.s;
		slot.s = { sessionId: freshSessionId, cursor: 0, cwd };
		if (!replacement && previous && previous.sessionId !== freshSessionId) removeMirror(previous.sessionId, previous.cwd);
	}
	// What a cache-warm refresh of this conversation must send to match its prefix.
	if (persistent && !sideRequest && !syncResult.preserveSharedSession) {
		const { resume: _r, sessionId: _s, mcpServers: _m, stderr: _stderr, debug: _debug, debugFile: _file, env: _env, ...warmOptions } = queryOptions;
		const lastMessage = context.messages[context.messages.length - 1];
		warmRecipes.delete(sessionKey);
		warmRecipes.set(sessionKey, { lastMessage, mcpTools, options: warmOptions });
		if (warmRecipes.size > MAX_WARM_RECIPES) warmRecipes.delete(warmRecipes.keys().next().value!);
		rememberWarmMessage(sessionKey, lastMessage);
	}
	const epoch = owner.epoch;
	// Each request Claude Code makes for this turn goes to the usage ledger.
	const fingerprint = callFingerprint(
		[systemPromptAppend, personaStyle ? promptParts.personality : undefined],
		mcpTools,
		[thinkingOptions(thinking), thinking.display],
	);
	const newTurnMeter = (sync: SyncPath) => new QueryMeter((index, startedAt, tokens, aborted) => {
		const heldMs = queryCtx.heldMs;
		queryCtx.heldMs = 0;
		recordCall(
			{ ts: startedAt, kind: "turn", model: model.id, session: sessionKey.slice(-8), sync: index === 0 ? sync : "in-query", ...tokens, ...(aborted ? { aborted } : {}), ...(heldMs ? { heldMs } : {}) },
			epoch === owner.epoch && !ephemeral ? sessionKey : undefined,
			fingerprint,
		);
	}, (startedAt, tokens) => {
		queryCtx.cacheReadableAt = Math.max(queryCtx.cacheReadableAt, cacheReadableAt(startedAt, tokens.cacheWrite));
	});
	const turnMeter = newTurnMeter(syncResult.path);

	debug("provider: fresh query",
		`model=${cliModel} msgs=${context.messages.length} tools=${mcpTools.length}`,
		`resume=${resumeSessionId?.slice(0, 8) ?? "none"} effort=${thinking.effort ?? (thinking.disabled ? "off" : "default")}`,
		`append=${systemPromptAppend?.length ?? 0}ch persona=${personaStyle ? "output-style" : promptParts.personality ? "appended" : "none"} strictMcp=${strictMcpConfigEnabled} session=${sessionKey}${sideRequest ? " (side)" : ""}`,
		`promptLen=${promptText.length} promptBlocks=${promptBlocks?.length ?? 0}`);

	// 3. Start SDK query and claim it for this context
	let wasAborted = false;
	let retired = false;
	let mirrorId = resumeSessionId ?? freshSessionId;
	queryCtx.mirrorSessionId = mirrorId;
	const accountObservationsSince = Date.now();
	const { sdkQuery, ready } = startQuery({ prompt: promptStream.stream, options: queryOptions });
	queryCtx.activeQuery = sdkQuery;
	activeQueryContexts.add(queryCtx);
	if (!accountInfoRequested) {
		// Once per process: the account label for OMP's Usage panel, from the SDK's own accountInfo().
		accountInfoRequested = true;
		void sdkQuery.accountInfo().then((info) => {
			updateUsageState(USAGE_STATE_PATH, (state) => recordAccount(state, info, accountObservationsSince));
		}).catch(() => debug("accountInfo failed"));
	}

	// 4. Capture context for abort handling
	const abortCtx = queryCtx;

	const requestAbort = () => {
		// interrupt() asks the CLI to stop gracefully; close() kills it immediately.
		// Both are needed — interrupt alone lets the current API call finish.
		const active = queryCtx.activeQuery as Query | null;
		void active?.interrupt().catch(() => {});
		try { active?.close(); } catch {}
	};
	let tornDown = false;
	const teardown = () => {
		if (tornDown) return;
		tornDown = true;
		owner.stopQueries.delete(onAbort);
		activeQueryContexts.delete(queryCtx);
		options?.signal?.removeEventListener("abort", onAbort);
		turnMeter.close();
		try { (queryCtx.activeQuery as Query | null)?.close(); } catch {}
		for (const pending of queryCtx.pendingToolCalls.values()) {
			pending.resolve({ content: [{ type: "text", text: "Query ended" }], isError: true });
		}
		queryCtx.pendingToolCalls.clear();
		queryCtx.pendingResults.clear();
		queryCtx.activeQuery = null;
		promptStream.end();
		queryCtx.retire = undefined;
		queryCtx.promptStream = null;
		queryCtx.pendingSteerUuids.clear();
		if (persistent && mirrorId && !retired && (ephemeral || syncResult.preserveSharedSession)) {
			if (slot.s?.sessionId === mirrorId && ephemeral) slot.s = null;
			removeMirror(mirrorId, cwd);
		}
	};
	queryCtx.retire = () => {
		retired = true;
		teardown();
	};
	const onAbort = () => {
		wasAborted = true;
		abortCtx.aborted = true;
		promptStream.fail(new Error("Operation aborted"));
		abortCtx.pendingSteerUuids.clear();
		// Do not replay steers after cancellation.
		abortCtx.deferredUserMessages = [];
		for (const pending of abortCtx.pendingToolCalls.values()) { pending.resolve({ content: [{ type: "text", text: "Operation aborted" }] }); }
		abortCtx.pendingToolCalls.clear();
		abortCtx.pendingResults.clear();
		requestAbort();
	};
	owner.stopQueries.add(onAbort);
	if (options?.signal) {
		if (options.signal.aborted) onAbort();
		else options.signal.addEventListener("abort", onAbort, { once: true });
	}

	const stopForExtraUsage = () => {
		debug("provider: request billed to Extra Usage; stopping query (allowExtraUsage=false)");
		for (const pending of queryCtx.pendingToolCalls.values()) { pending.resolve({ content: [{ type: "text", text: "Stopped: Extra Usage" }], isError: true }); }
		queryCtx.pendingToolCalls.clear();
		queryCtx.pendingResults.clear();
		requestAbort();
	};

	// Background consumer — runs until query ends
	(ready ?? Promise.resolve()).then(() =>
		consumeQuery(sdkQuery, customToolNameToPi, model, () => retired || wasAborted || epoch !== owner.epoch, queryCtx, stopForExtraUsage, turnMeter))
		.then(async ({ capturedSessionId }) => {
			mirrorId = capturedSessionId ?? mirrorId;
			if (retired) return;
			debug(`provider: consumeQuery completed, stopReason=${queryCtx.turnOutput?.stopReason}, aborted=${wasAborted}`);

			// --- Abort detection in normal completion path ---
			if (wasAborted || options?.signal?.aborted || epoch !== owner.epoch) {
				if (epoch === owner.epoch && slot.s?.sessionId === queryCtx.mirrorSessionId) {
					slot.s = { ...slot.s, needsRebuild: true, forceRotate: true, completed: false };
				}
				queryCtx.deferredUserMessages = [];
				debug(`provider: abort detected, marked slot.s needsRebuild + forceRotate`);
				if (queryCtx.turnOutput) {
					queryCtx.turnOutput.stopReason = "aborted";
					queryCtx.turnOutput.errorMessage = "Operation aborted";
				}
				teardown();
				const stream = queryCtx.currentPiStream;
				stream?.push({ type: "error", reason: "aborted", error: queryCtx.turnOutput! });
				markStreamComplete(stream);
				stream?.end();
				queryCtx.currentPiStream = null;
				return;
			}

			// --- Failed result or Extra Usage stop: end the turn as an error ---
			if (queryCtx.extraUsageBlocked || queryCtx.resultError) {
				const msg = explainRateLimitFailure(queryCtx.extraUsageBlocked ? EXTRA_USAGE_STOP_MESSAGE : queryCtx.resultError!, queryCtx.rateLimitStop);
				// The CC process was cut off mid-turn (or errored): its JSONL is not a
				// trustworthy continuation, so the next turn rebuilds from OMP's history.
				if (slot.s?.sessionId === queryCtx.mirrorSessionId) slot.s = {
					...slot.s, completed: false, needsRebuild: true,
					forceRotate: queryCtx.extraUsageBlocked || queryCtx.resultError === INCOMPLETE_STREAM || queryCtx.terminalToolTurn,
				};
				queryCtx.deferredUserMessages = [];
				teardown();
				failTurn(queryCtx, sessionKey, msg);
				return;
			}

			if (queryCtx.terminalToolTurn) {
				if (slot.s?.sessionId === queryCtx.mirrorSessionId) slot.s = { ...slot.s, needsRebuild: true, forceRotate: true, completed: false };
				teardown();
				finalizeCurrentStream(queryCtx, "length");
				return;
			}

			// --- Capture session ID ---
			if (persistent && mirrorId && !syncResult.preserveSharedSession && !ephemeral) {
				const sessionId = mirrorId;
				const cursor = Math.max(context.messages.length, queryCtx.latestCursor, slot.s?.cursor ?? 0);
				debug(`provider: query done, sessionId=${sessionId}, cursor=${cursor}`);
				slot.s = { ...slot.s, sessionId, cursor, cwd, completed: true };
			}

			// --- Replay deferred user messages as continuation queries ---
			try {
				while (queryCtx.deferredUserMessages.length > 0 && !wasAborted) {
					const steerPrompt = queryCtx.deferredUserMessages.shift()!;
					debug(`provider: replaying deferred user message (${steerPrompt.length} chars)`);
					queryCtx.resetTurnState(model);

					const resumeId = slot.s?.sessionId;
					if (!resumeId) {
						debug(`WARNING: no session to resume for deferred message, dropping`);
						break;
					}

					// --session-id can't accompany --resume.
					const { sessionId: _freshId, ...baseOptions } = queryOptions;
					const contOptions = { ...baseOptions, resume: resumeId, ...makeCliDebugOptions("continuation") };
					sdkQuery.close();
					const { sdkQuery: contQuery, ready: continuationReady } = startQuery({ prompt: steerPrompt, options: contOptions });
					queryCtx.activeQuery = contQuery;

					debug(`provider: continuation query, model=${cliModel}, resume=${resumeId.slice(0, 8)}, promptLen=${steerPrompt.length}`);

					const contMeter = newTurnMeter("continuation");
					try {
						await continuationReady;
						const { capturedSessionId: contSid } = await consumeQuery(contQuery, customToolNameToPi, model, () => retired || wasAborted, queryCtx, () => { try { contQuery.close(); } catch {} }, contMeter);
						if (retired) return;
						if (wasAborted || epoch !== owner.epoch) throw new Error("Operation aborted");
						if (queryCtx.extraUsageBlocked || queryCtx.resultError || queryCtx.terminalToolTurn) {
							throw new Error(queryCtx.resultError ?? (queryCtx.extraUsageBlocked ? EXTRA_USAGE_STOP_MESSAGE : INCOMPLETE_STREAM));
						}
						const sid = contSid ?? resumeId;
						slot.s = { ...slot.s, sessionId: sid, cursor: slot.s?.cursor ?? 0, cwd, completed: true };
					} finally {
						contMeter.close();
						contQuery.close();
					}
				}
			} finally {
				queryCtx.activeQuery = sdkQuery;
			}
			if (retired) return;

			teardown();
			finalizeCurrentStream(queryCtx, queryCtx.turnOutput?.stopReason);
		})
		.catch((error) => {
			if (retired) return;
			debug(`provider: query error, model=${cliModel}, aborted=${Boolean(options?.signal?.aborted)}`);
			const sessionEnded = epoch !== owner.epoch;
			const aborted = sessionEnded || wasAborted || Boolean(options?.signal?.aborted);
			if (!sessionEnded && slot.s?.sessionId === queryCtx.mirrorSessionId && !syncResult.preserveSharedSession) {
				slot.s = { ...slot.s, needsRebuild: true, forceRotate: true, completed: false };
			}
			queryCtx.deferredUserMessages = [];
			teardown();
			if (sessionEnded || (aborted && !queryCtx.extraUsageBlocked)) {
				if (queryCtx.turnOutput) {
					queryCtx.turnOutput.stopReason = "aborted";
					queryCtx.turnOutput.errorMessage = error instanceof Error ? error.message : String(error);
				}
				const stream = queryCtx.currentPiStream;
				stream?.push({ type: "error", reason: "aborted", error: queryCtx.turnOutput! });
				markStreamComplete(stream);
				stream?.end();
				queryCtx.currentPiStream = null;
				return;
			}
			const msg = explainRateLimitFailure(queryCtx.extraUsageBlocked
				? EXTRA_USAGE_STOP_MESSAGE
				: queryCtx.resultError ?? errorMessage(error), queryCtx.rateLimitStop);
			failTurn(queryCtx, sessionKey, msg);
		})
		.finally(() => {
			teardown();
			if (persistent && retired && mirrorId) removeMirror(mirrorId, cwd);
		});

	return stream;
}

function failTurn(queryCtx: QueryContext, sessionKey: string, msg: string): void {
	const planLimit = isPlanLimitMessage(msg);
	if (queryCtx.turnOutput) {
		// A plan-limit refusal is not assistant output, but Claude Code streams its
		// text, and OMP refuses to replay a failed turn that committed text — the
		// limit would end the turn instead of waiting for the reset. Drop the
		// refusal's own text so the failed turn has no content, like Codex's; real
		// partial work that is not part of the message stays in the transcript.
		if (planLimit) {
			queryCtx.turnOutput.content = queryCtx.turnOutput.content.filter(
				(block) => !(block.type === "text" && msg.includes(block.text.trim())),
			);
		}
		queryCtx.turnOutput.stopReason = "error";
		queryCtx.turnOutput.errorMessage = msg;
	}
	const stream = queryCtx.currentPiStream;
	const toolIds = stream ? queryCtx.deliveredToolIds : queryCtx.turnToolCallIds;
	if (toolIds?.length) bridgeSession().pendingToolRecoveries.set(sessionKey, { toolIds, error: stream ? undefined : msg });
	if (!stream) return;
	if (!queryCtx.turnStarted) ensureTurnStarted(queryCtx);
	stream.push({ type: "error", reason: "error", error: queryCtx.turnOutput! });
	markStreamComplete(stream);
	stream.end();
	queryCtx.currentPiStream = null;
	// OMP already receives the plan-limit error on the stream for display and retry.
	if (!planLimit) bridgeSession().ctx?.ui?.notify(msg.split("\n")[0], "error");
}

const INCOMPLETE_STREAM = "Claude Code ended the stream before returning a terminal result";

// --- AskClaude: prompt and wait ---

async function promptAndWait(
	prompt: string,
	mode: AskClaudeMode,
	toolCalls: Map<string, ToolCallState>,
	signal: AbortSignal | undefined,
	options: {
		cwd: string;
		systemPrompt?: string[];
		forward?: ForwardSettings;
		onStreamUpdate?: (responseText: string) => void;
		model?: string;
		thinking?: string;
		isolated?: boolean;
		context?: Context["messages"];
		sessionId?: string;
		persistent?: boolean;
	},
): Promise<string> {
	const owner = bridgeSession();
	const epoch = owner.epoch;
	if (signal?.aborted || owner.closed) throw new Error("AskClaude cancelled");
	const cwd = options.cwd;
	const requestedModel = options.model ?? "opus";
	const model = resolveModel(requestedModel);
	const modelId = model?.id ?? requestedModel;
	const cliModel = model ? cliModelFor(model) : modelId;

	// Shared mode: give Claude OMP's current history. Synced into a mirror of its own
	// (never the provider's: AskClaude only runs when another provider is active, so
	// a provider mirror would be stale), then forked so the run doesn't alter it.
	let resumeSessionId: string | null = null;
	if (!options.isolated && options.context?.length) {
		if (!options.persistent) throw new Error("AskClaude shared history requires a persistent OMP session. Use isolated delegation instead.");
		if (!options.sessionId) throw new Error("AskClaude shared context requires an OMP session identity");
		const contextWithPrompt = [...options.context, { role: "user" as const, content: prompt, timestamp: Date.now() }];
		const sessionKey = `askclaude:${options.sessionId}`;
		resumeSessionId = syncSharedSession(contextWithPrompt as Context["messages"], cwd, undefined, cliModel, sessionKey).sessionId;
	}

	const policy = askClaudeToolPolicy(mode);
	const forward = { personality: false, ...options.forward, ...(mode === "none" ? { skills: false } : {}) };
	const promptParts = extractOmpPromptParts(options.systemPrompt);
	const append = composeAppend(promptParts, forward);
	const instructions = forward.skills !== false && promptParts.skillsAndRules
		? instructionReader(cwd, signal) : undefined;
	const thinking = planThinking((model ?? {}) as any, { reasoning: options.thinking });
	const claudeExecutable = providerSettings.pathToClaudeCodeExecutable;
	const extraArgs: Record<string, string | null> = { "strict-mcp-config": null, model: cliModel };
	if (thinking.display) extraArgs["thinking-display"] = thinking.display;

	debug("askClaude:",
		`mode=${mode} model=${modelId} cliModel=${cliModel} effort=${thinking.effort ?? (thinking.disabled ? "off" : "default")}`,
		`isolated=${options.isolated ?? false} resume=${resumeSessionId?.slice(0, 8) ?? "none"}`,
		`append=${append?.length ?? 0}ch promptLen=${prompt.length}`);

	const { sdkQuery, ready } = startQuery({
		prompt,
		options: {
			cwd,
			env: childEnv(),
			tools: policy.tools,
			permissionMode: policy.permissionMode,
			...(policy.permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
			...(policy.allowedTools ? { allowedTools: [...policy.allowedTools, ...(instructions ? [INSTRUCTION_READ_TOOL] : [])] } : {}),
			...(instructions ? { mcpServers: { [MCP_SERVER_NAME]: instructions } } : {}),
			...(policy.disallowedTools ? { disallowedTools: policy.disallowedTools } : {}),
			includePartialMessages: true,
			// Claude Code's own tools run here, so its git guidance stays on.
			settingSources: ["user"] as SettingSource[],
			settings: claudeSettings({ gitInstructions: true }),
			systemPrompt: { type: "preset", preset: "claude_code", append },
			extraArgs,
			...thinkingOptions(thinking),
			...(resumeSessionId ? { resume: resumeSessionId, forkSession: true } : {}),
			persistSession: false,
			...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
			...makeCliDebugOptions("askclaude"),
		},
	});

	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		try { sdkQuery.close(); } catch {}
	};

	let responseText = "";
	let sdkMessageCount = 0;
	let textDeltaCount = 0;
	let resultSubtype: string | undefined;
	let limit: SDKRateLimitInfo | undefined;
	let failure: string | undefined;
	let forkedSessionId: string | undefined;

	try {
		bridgeSession().stopQueries.add(close);
		signal?.addEventListener("abort", close, { once: true });
		if (signal?.aborted) throw new Error("AskClaude cancelled");
		await ready;
		for await (const message of sdkQuery) {
			if (signal?.aborted) break;
			sdkMessageCount++;

			switch (message.type) {
				case "system":
					if ((message as any).subtype === "init") forkedSessionId = (message as any).session_id;
					break;
				case "stream_event": {
					const event = (message as SDKMessage & { event: any }).event;
					if (event?.type === "content_block_delta" && event.delta?.type === "text_delta") {
						responseText += event.delta.text;
						textDeltaCount++;
						options.onStreamUpdate?.(responseText);
					}
					if (event?.type === "content_block_start" && event.content_block?.type === "tool_use") {
						toolCalls.set(event.content_block.id, { name: mapToolName(event.content_block.name), status: "running" });
					}
					break;
				}
				case "assistant": {
					for (const block of (message as any).message?.content ?? []) {
						if (block.type === "tool_use") {
							toolCalls.set(block.id, { name: mapToolName(block.name), status: "complete", rawInput: block.input });
						}
					}
					break;
				}
				case "rate_limit_event": {
					const info = message.rate_limit_info;
					limit = reportRateLimit(info) ?? limit;
					if (isExtraUsage(info) && !providerSettings.allowExtraUsage) {
						close();
						throw new Error(EXTRA_USAGE_STOP_MESSAGE);
					}
					break;
				}
				case "result": {
					resultSubtype = message.subtype;
					const r = message as any;
					if (r.usage) {
						debug(`askClaude: result usage: in=${r.usage.input_tokens} out=${r.usage.output_tokens} cacheRead=${r.usage.cache_read_input_tokens ?? 0} cacheWrite=${r.usage.cache_creation_input_tokens ?? 0} turns=${r.num_turns ?? "?"}`);
						recordCall({ ts: Date.now(), kind: "askclaude", model: cliModel, ...tokensFromReport(r.usage) });
					}
					if (isErrorResult(message)) failure ??= resultErrorText(message);
					else if (!responseText && r.result) responseText = r.result;
					break;
				}
			}
		}

		debug(`askClaude: done resultSubtype=${resultSubtype ?? "none"} sdkMessages=${sdkMessageCount} textDeltas=${textDeltaCount} responseLen=${responseText.length} toolCalls=${toolCalls.size}`);
		if (signal?.aborted || epoch !== owner.epoch) throw new Error("AskClaude cancelled");
		if (failure) throw new Error(failure);
		if (resultSubtype !== "success") throw new Error(INCOMPLETE_STREAM);
		return responseText;
	} catch (error) {
		if (signal?.aborted || epoch !== owner.epoch) throw new Error("AskClaude cancelled");
		throw new Error(explainRateLimitFailure(errorMessage(error), limit));
	} finally {
		bridgeSession().stopQueries.delete(close);
		signal?.removeEventListener("abort", close);
		close();
		// The fork is a throwaway copy of the mirror; don't leave it on disk.
		if (resumeSessionId && forkedSessionId && forkedSessionId !== resumeSessionId) {
			removeMirror(forkedSessionId, cwd);
		}
	}
}


function forwardSettings(forward: ForwardSettings | undefined): ForwardSettings {
	return { personality: true, skills: true, projectContext: true, appendText: true, ...forward };
}

// --- Extension registration ---

const DEFAULT_TOOL_DESCRIPTION_FULL = "Delegate to Claude (running in Claude Code) for a second opinion or analysis (code review, architecture questions, debugging theories), or to autonomously handle a task. Defaults to read-only mode — use full mode when the user wants to delegate a task that requires changes. Prefer to handle straightforward tasks yourself.";
const DEFAULT_TOOL_DESCRIPTION = "Delegate to Claude (running in Claude Code) for a second opinion or analysis (code review, architecture questions, debugging theories). Read-only — Claude can explore the codebase but not make changes. Prefer to handle straightforward tasks yourself.";

const PREVIEW_MAX_CHARS = 1000;
const PREVIEW_MAX_LINES = 6;

let askClaudeToolName = "AskClaude";

// OMP refreshes its Anthropic catalog daily; the catalog bundled with OMP only changes with
// an OMP release. Read the refreshed one from OMP's cache through OMP's own catalog manager:
// offline (no network, no credentials) and before any user override, since models.yml
// overrides on `anthropic` describe that provider, not Claude Code. Registering it at load,
// before OMP restores a session's model, lets a session on a newer model resume normally.
async function liveAnthropicCatalog() {
	try {
		const { models } = await createModelManager(anthropicModelManagerOptions()).refresh("offline");
		if (models.length) return models;
	} catch (err) {
		debug("catalog: OMP's cached Anthropic catalog unavailable, using the bundled one");
	}
	return getModels("anthropic");
}

export default async function (pi: ExtensionAPI) {
	const config = loadConfig(process.cwd());
	debug(`load: ${CLIENT_APP} module=${moduleInstanceId}`);
	providerSettings = config.provider ?? {};
	longContextSettings = {
		plan: providerSettings.plan ?? "pro",
		longContextExtraUsage: providerSettings.longContextExtraUsage ?? false,
		contextWindow: providerSettings.contextWindow ?? "auto",
		forceTwoHundredK: providerSettings.forceTwoHundredK,
	};
	MODELS = buildModels(await liveAnthropicCatalog(), providerSettings.excludeModels);
	// The cache lifetime Claude Code is told to use (provider.promptCacheTtl), declared
	// so OMP's cache warmer can refresh entries before they expire. Both tiers carry
	// it: Claude Code, not OMP's retention setting, decides what is written.
	const cacheSeconds = promptCacheSeconds(providerSettings.promptCacheTtl);
	const registeredModels = buildVariantModels(MODELS, longContextSettings)
		.map((m) => cacheSeconds ? { ...m, promptCache: { short: cacheSeconds, long: cacheSeconds } } : m);

	const owner = new BridgeSession();
	const clearSessions = (event: string) => bridgeScope.run(owner, () => {
		owner.epoch++;
		for (const stop of owner.stopQueries) stop();
		owner.stopQueries.clear();
		owner.activeQueryContexts.clear();
		debug(`${event}: clearing ${owner.sessions.size} session mirror(s)`);
		for (const [key, state] of owner.sessions) {
			if (isSideConversation(key)) removeMirror(state.sessionId, state.cwd);
		}
		owner.sessions.clear();
		owner.sideConversationMessages.clear();
		owner.pendingToolRecoveries.clear();
		owner.warmRecipes.clear();
		owner.lastCalls.clear();
		owner.rewrittenSessions.clear();
		owner.rolledBackSessions.clear();
	});
	let authNoticeShown = false;
	const askPrivacy = new WeakMap<object, ompSettings.Settings>();
	// Older OMP releases may not export this policy module; only delegation fails closed.
	const secretPolicy = await import("@oh-my-pi/pi-coding-agent/secrets/settings").catch(() => undefined);
	pi.on("session_start", (_event, ctx) => {
		// The runner scopes settings to this binding during lifecycle events.
		// Resolve here, not from the tool: another session can share its cwd.
		const settings = ompSettings.findScopedSettings?.();
		if (settings && ctx.sessionManager) askPrivacy.set(ctx.sessionManager, settings);
		owner.ctx = ctx;
		owner.closed = false;
		// Default billing leaves Claude Code's auth untouched; say so when the environment
		// would route it somewhere other than the user's Claude login.
		const billing = providerSettings.billing ?? "inherit";
		const notice = billing === "inherit" ? authRouteNotice() : undefined;
		if (notice && !authNoticeShown) {
			authNoticeShown = true;
			ctx.ui?.notify?.(notice, "warning");
		}
	});
	pi.on("before_provider_request", (event, ctx) => {
		const claim = (event.payload as SessionClaim | undefined)?.[CLAIM_SESSION];
		if (typeof claim !== "function") return;
		owner.ctx = ctx;
		claim(owner);
	});
	pi.on("session_switch", (event) => clearSessions(`session_switch:${event.reason}`));
	pi.on("session_branch", () => clearSessions("session_branch"));
	pi.on("session_shutdown", () => {
		owner.closed = true;
		clearSessions("session_shutdown");
		owner.ctx = undefined;
	});

	// /compact and session-tree navigation rewrite OMP's history under the bridge;
	// force the next call down the REBUILD path so Claude Code sees the new history.
	// (Compaction itself needs no takeover: OMP's summary call is tool-less and runs
	// through the isolated one-shot path.)
	const markRebuild = (event: string) => {
		const { sessions, lastCalls, rewrittenSessions } = owner;
		for (const [key, state] of sessions) {
			debug(`${event}: marking needsRebuild on ${key} (${state.sessionId.slice(0, 8)})`);
			sessions.set(key, { ...state, needsRebuild: true, cleanBytes: undefined, cleanCursor: undefined, completed: false });
		}
		// The next request's cache miss follows from the rewrite; the ledger says so.
		for (const key of lastCalls.keys()) rewrittenSessions.set(key, "OMP rewrote the history (compaction or /tree)");
	};
	// Idle cache warming on a Claude plan: see cache-warming.ts for why OMP's dollar floor
	// is dropped for bridge turns. On an API key (or any non-Claude-login route) OMP decides.
	pi.on("cache_warming_decision", (event, ctx) => {
		if (ctx.model?.provider !== PROVIDER_ID || providerSettings.cacheWarming === "omp") return undefined;
		const billing = providerSettings.billing ?? "inherit";
		const onSubscription = billing === "subscription" || (billing === "inherit" && !authRouteNotice());
		const action = subscriptionWarmingAction(event, onSubscription);
		debug(`cache-warm decision: omp=${event.action} bridge=${action ?? "-"} p=${event.continuationProbability} miss=$${event.missCost.toFixed(4)} warm=$${event.warmCost.toFixed(4)}`);
		return action ? { action } : undefined;
	});

	pi.on("session_compact", (event) => markRebuild(`session_compact:fromExtension=${event.fromExtension}`));
	pi.on("session_tree", () => markRebuild("session_tree"));

	// /claude-usage [hours]: what the bridge spent from the ledger, with any cache misses
	// or usage Claude Code reported that the bridge never saw.
	pi.registerCommand("claude-usage", {
		description: "Claude bridge usage and cache misses: /claude-usage [hours] | off",
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "off") {
				ctx.ui.setWidget("claude-bridge-usage", undefined);
				return;
			}
			const hours = Number(arg) > 0 ? Number(arg) : 24;
			const summary = summarizeLedger(readLedger(LEDGER_PATH, Date.now() - hours * 3_600_000));
			ctx.ui.setWidget("claude-bridge-usage", [...formatReport(summary, hours, LEDGER_PATH), "  (/claude-usage off to close)"]);
		},
	});

	// --- Provider ---
	//
	// OMP clears registrations for this extension path and replays each load's
	// registrations, even when a subagent shares the parent's registry.
	pi.registerProvider(PROVIDER_ID, {
		baseUrl: "claude-bridge",
		apiKey: "not-used",
		api: "claude-bridge",
		models: registeredModels,
		streamSimple: streamClaudeAgentSdk,
		// OMP's Usage panel. Read from disk on each fetch so every OMP process shows
		// the latest figures Claude Code reported, whichever process ran the turn.
		usage: {
			id: PROVIDER_ID,
			fetchUsage: async () => {
				try { return buildUsageReport(PROVIDER_ID, loadUsageState(USAGE_STATE_PATH)); }
				catch { return null; }
			},
		},
	});

	// --- AskClaude tool ---

	const askConf = config.askClaude;
	const allowFull = askConf?.allowFullMode !== false;
	const defaultMode = askConf?.defaultMode ?? "read";
	const defaultIsolated = askConf?.defaultIsolated ?? false;
	askClaudeToolName = askConf?.name ?? "AskClaude";

	const modeValues = allowFull ? ["read", "full", "none"] as const : ["read", "none"] as const;
	type AskClaudeToolParams = {
		prompt: string;
		mode?: "full" | "read" | "none";
		model?: string;
		thinking?: string;
		isolated?: boolean;
	};

	const readAskClaudeParams = (value: unknown, requirePrompt: boolean): AskClaudeToolParams => {
		if (!value || typeof value !== "object") {
			if (requirePrompt) throw new Error("AskClaude prompt must be a string");
			return { prompt: "" };
		}
		if (!("prompt" in value) || typeof value.prompt !== "string") {
			if (requirePrompt) throw new Error("AskClaude prompt must be a string");
			return { prompt: "" };
		}
		const parsed: AskClaudeToolParams = { prompt: value.prompt };
		if ("mode" in value && (value.mode === "full" || value.mode === "read" || value.mode === "none")) parsed.mode = value.mode;
		if ("model" in value && typeof value.model === "string") parsed.model = value.model;
		if ("thinking" in value && typeof value.thinking === "string") parsed.thinking = value.thinking;
		if ("isolated" in value && typeof value.isolated === "boolean") parsed.isolated = value.isolated;
		return parsed;
	};

	let modeDesc = `"read" (default): questions about the codebase — review, analysis, explain. "none": general knowledge only (no file access).`;
	if (allowFull) modeDesc += ` "full": allows writing and bash execution (careful: runs without feedback to OMP).`;
	const defaultModel = askConf?.defaultModel ?? "opus";

	if (askConf?.enabled !== false) {
		const askClaudeParams = Type.Object({
			prompt: Type.String({ description: "The question or task for Claude. By default Claude sees the full conversation history. Don't research up front, let Claude explore." }),
			mode: Type.Optional(StringEnum(modeValues, { description: modeDesc })),
			model: Type.Optional(Type.String({ description: `Claude model ("opus", "sonnet", "haiku", "fable" pick the newest of that family, or a full id). Defaults to "${defaultModel}".` })),
			thinking: Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, { description: "Thinking effort level. Omit to use Claude Code's default." })),
			isolated: Type.Optional(Type.Boolean({ description: "When true, Claude sees only this prompt (clean session). When false (default), Claude sees the full conversation history." })),
		});
		pi.registerTool<typeof askClaudeParams>({
			name: askConf?.name ?? "AskClaude",
			label: askConf?.label ?? "Ask Claude",
			description: askConf?.description ?? (allowFull ? DEFAULT_TOOL_DESCRIPTION_FULL : DEFAULT_TOOL_DESCRIPTION),
			parameters: askClaudeParams,
			// Without full mode it can only read, so OMP's approval tier can say so.
			approval: allowFull ? "exec" : "read",
			renderCall(args, _options, theme) {
				const params = readAskClaudeParams(args, false);
				let text = theme.fg("mdLink", theme.bold("AskClaude "));
				const mode = params.mode ?? defaultMode;
				const tags: string[] = [];
				if (mode !== defaultMode) tags.push(`mode=${mode}`);
				if (params.model) tags.push(`model=${params.model}`);
				if (params.thinking) tags.push(`thinking=${params.thinking}`);
				if (params.isolated) tags.push("isolated");
				if (tags.length) text += `${theme.fg("accent", `[${tags.join(", ")}]`)} `;
				const truncated = params.prompt.length > PREVIEW_MAX_CHARS ? params.prompt.substring(0, PREVIEW_MAX_CHARS) : params.prompt;
				const lines = truncated.split("\n").slice(0, PREVIEW_MAX_LINES);
				text += theme.fg("muted", `"${lines.join("\n")}"`);
				if (params.prompt.length > PREVIEW_MAX_CHARS || params.prompt.split("\n").length > PREVIEW_MAX_LINES) text += theme.fg("dim", " …");
				return textBlock(text);
			},
			renderResult(result, { expanded, isPartial }, theme) {
				if (isPartial) {
					const status = result.content[0]?.type === "text" ? result.content[0].text : "working...";
					return textBlock(theme.fg("mdLink", "◉ Claude ") + theme.fg("muted", status));
				}

				const details = result.details as { prompt?: string; executionTime?: number; actions?: string; error?: boolean } | undefined;
				const body = result.content[0]?.type === "text" ? result.content[0].text : "";

				let text = details?.error
					? theme.fg("error", "✗ Claude error")
					: theme.fg("mdLink", "✓ Claude");

				if (details?.executionTime) text += ` ${theme.fg("dim", `${(details.executionTime / 1000).toFixed(1)}s`)}`;
				if (details?.actions) text += ` ${theme.fg("muted", details.actions)}`;

				if (expanded) {
					if (details?.prompt) text += `\n${theme.fg("dim", `Prompt: ${details.prompt}`)}`;
					if (details?.prompt && body) text += `\n${theme.fg("dim", "─".repeat(40))}`;
					if (body) text += `\n${theme.fg("toolOutput", body)}`;
				} else {
					const truncated = body.length > PREVIEW_MAX_CHARS ? body.substring(0, PREVIEW_MAX_CHARS) : body;
					const lines = truncated.split("\n").slice(0, PREVIEW_MAX_LINES);
					if (lines.length) text += `\n${theme.fg("toolOutput", lines.join("\n"))}`;
					if (body.length > PREVIEW_MAX_CHARS || body.split("\n").length > PREVIEW_MAX_LINES) text += `\n${theme.fg("dim", "… (expand to see all)")}`;

				}

				return textBlock(text);
			},
			async execute(_id, params, signal, onUpdate, ctx) {
				const privacy = ctx.sessionManager && askPrivacy.get(ctx.sessionManager);
				if (!privacy || secretPolicy?.cfgSecretsEnabled.get(privacy) !== false) {
					return {
						content: [{ type: "text" as const, text: "AskClaude is unavailable when OMP’s Hide Secrets is enabled or its policy cannot be determined. Delegation does not use OMP’s outbound secret filter." }],
						details: { error: true },
					};
				}
				// Guard: circular delegation
				if (ctx.model?.baseUrl === "claude-bridge") {
					debug("askClaude: blocked circular delegation (active provider is claude-bridge)");
					return {
						content: [{ type: "text" as const, text: "Error: AskClaude cannot be used when the active provider is claude-bridge — you're already running through Claude Code." }],
						details: { error: true },
					};
				}

				const askParams = readAskClaudeParams(params, true);
				let mode: AskClaudeMode;
				try {
					mode = resolveAskClaudeMode(askParams.mode, askConf);
				} catch (error) {
					return {
						content: [{ type: "text" as const, text: errorMessage(error) }],
						details: { error: true },
					};
				}
				const isolated = askParams.isolated ?? defaultIsolated;
				const toolCalls = new Map<string, ToolCallState>();
				const start = Date.now();

				const progressInterval = setInterval(() => {
					const elapsed = ((Date.now() - start) / 1000).toFixed(0);
					const summary = buildActionSummary(toolCalls);
					const status = summary ? `${elapsed}s — ${summary}` : `${elapsed}s — working...`;
					onUpdate?.({
						content: [{ type: "text", text: status }],
						details: { prompt: askParams.prompt, executionTime: Date.now() - start },
					});
				}, 1000);

				try {
					const responseText = await bridgeScope.run(owner, () => promptAndWait(askParams.prompt, mode, toolCalls, signal, {
						cwd: ctx.cwd,
						systemPrompt: ctx.getSystemPrompt(),
						forward: askConf?.forward,
						model: askParams.model ?? defaultModel,
						thinking: askParams.thinking,
						isolated,
						persistent: Boolean(ctx.sessionManager.getSessionFile()),
						sessionId: isolated ? undefined : ctx.sessionManager.getSessionId(),
						context: isolated ? undefined : buildSessionContext(ctx.sessionManager.getBranch()).messages as Context["messages"],
					}));
					if (signal?.aborted) throw new Error("AskClaude cancelled");
					onUpdate?.({ content: [{ type: "text", text: "" }], details: {} });
					const executionTime = Date.now() - start;
					const actions = buildActionSummary(toolCalls);

					const text = actions
						? `${responseText}\n\n[Claude actions: ${actions}]`
						: responseText;
					return {
						content: [{ type: "text" as const, text }],
						details: { prompt: askParams.prompt, executionTime, actions },
					};
				} catch (err) {
					debug(`askClaude error: mode=${mode}, isolated=${isolated}, elapsed=${((Date.now() - start) / 1000).toFixed(1)}s`);
					const msg = errorMessage(err);
					return {
						content: [{ type: "text" as const, text: `Error: ${msg}` }],
						details: { prompt: askParams.prompt, executionTime: Date.now() - start, error: true },
					};
				} finally {
					clearInterval(progressInterval);
				}
			},
		});
	}
}
