// Environment for every Claude Code subprocess the bridge spawns (provider,
// one-shot summaries, AskClaude). One builder so a guard is added once.

import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk";

export type BillingMode = "subscription" | "apiKey" | "inherit";
export type PromptCacheTtl = "5m" | "1h" | "default";

/** Seconds a prompt-cache entry lives under `ttl`, as Claude Code requests it. */
export function promptCacheSeconds(ttl: PromptCacheTtl = "5m"): number | undefined {
	return ttl === "5m" ? 300 : ttl === "1h" ? 3600 : undefined;
}

// Guards that always hold. Each is a variable Anthropic documents for Claude Code
// (code.claude.com/docs/en/env-vars); undocumented internal flags are never set, and
// tests/unit-modules.mjs fails if one is added.
// - ENABLE_CLAUDEAI_MCP_SERVERS=false: claude.ai-connected MCP servers stay out; OMP serves its own tools.
// - DISABLE_AUTO_COMPACT=1: OMP owns compaction. CC compacting its own copy would
//   diverge from OMP's history, which every rebuild is made from.
// - CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1: no update checks or telemetry from the
//   child. Set here, never on OMP's own process.env, so it can't leak into OMP's bash.
// - CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS=1: a resumed session ending at a tool
//   result reads to CC as an interrupted turn, and CC may insert "Continue from where you
//   left off." ahead of OMP's prompt. OMP supplies every prompt.
//   A turn whose prompt the bridge wrote into the transcript overrides this (continueOpenTurn).
const CC_CHILD_ENV = {
	ENABLE_CLAUDEAI_MCP_SERVERS: "false",
	DISABLE_AUTO_COMPACT: "1",
	CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
	CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "1",
} as const;

// Set by Claude Code on its own children. When OMP itself was started from inside a
// Claude Code session they describe that session, not ours — and the SDK only stamps
// its own entrypoint/version when these are unset, so leaving them would misattribute
// the bridge's requests.
const PARENT_SESSION_VARS = [
	"CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_SESSION_ATTENDED",
	"CLAUDE_PID", "CLAUDE_EFFORT", "TRACEPARENT", "CLAUDE_CODE_INVOKED_SKILLS", "CLAUDE_ENV_FILE",
	"CLAUDE_CODE_ENTRYPOINT", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_CODE_EXECPATH",
	"CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN",
];

// Variables that send Claude Code somewhere other than the user's claude.ai login.
// Default ("inherit") leaves them alone: Anthropic's terms for products that run
// Claude Code forbid removing or restricting any of its built-in auth methods, so the
// bridge only *reports* them (authRouteNotice). "subscription" removes them, as the
// user's own explicit choice.
const ROUTE_VARS = [
	"ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
	"CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
	"CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_MANTLE",
];
const NON_SUBSCRIPTION_AUTH_VARS = ["ANTHROPIC_API_KEY", ...ROUTE_VARS];

function envName(name: string): string {
	return process.platform === "win32" ? name.toUpperCase() : name;
}

function conflictingRoute(name: string, value: string | undefined): boolean {
	if (!value || !ROUTE_VARS.includes(name)) return false;
	if (name === "ANTHROPIC_BASE_URL") {
		try { return new URL(value).origin !== "https://api.anthropic.com"; } catch { return true; }
	}
	return name.startsWith("CLAUDE_CODE_USE_") ? /^(1|true|yes|on)$/i.test(value) : true;
}

/** A native Claude login can omit apiKeySource during SDK initialization. */
export function isSubscriptionAccount(info: AccountInfo): info is AccountInfo & { subscriptionType: string } {
	return info.apiProvider === "firstParty" && Boolean(info.subscriptionType) &&
		(info.apiKeySource === undefined || info.apiKeySource === "none") &&
		(info.tokenSource === undefined || info.tokenSource === "claude.ai");
}

/** Only use metadata; never read a saved login, invoke a key helper, or report values. */
export function checkBillingRoute(billing: Exclude<BillingMode, "inherit">, env: NodeJS.ProcessEnv, info: AccountInfo): void {
	const conflict = Object.keys(env).find((name) => conflictingRoute(envName(name), env[name]));
	const verified = !conflict && (billing === "apiKey"
		? info.apiProvider === "firstParty" && info.apiKeySource === "ANTHROPIC_API_KEY"
		: isSubscriptionAccount(info));
	if (!verified) {
		throw new Error(`claude-bridge: billing "${billing}" could not be verified${conflict ? ` (${envName(conflict)} conflicts)` : " from SDK account metadata"}; no prompt was sent.`);
	}
}

export interface ChildEnvOptions {
	billing?: BillingMode;
	/** Value for CLAUDE_AGENT_SDK_CLIENT_APP, e.g. "omp-agent-sdk-bridge/0.9.0". */
	clientApp?: string;
	/** Prompt-cache lifetime; "default" leaves Claude Code's own choice. Default "5m". */
	promptCacheTtl?: PromptCacheTtl;
	/** Hold native 1M models to the 200K window selected for this query. */
	disableOneMContext?: boolean;
	maxOutputTokens?: number;
	/** Return a refusal instead of retrying it on another model. */
	disableRefusalFallback?: boolean;
	/** Fail when the account can't use the requested model instead of switching. */
	disableModelAccessFallback?: boolean;
}

/**
 * Describes auth/routing variables that would make Claude Code bill something other
 * than the user's claude.ai login, or undefined when there are none. A base URL that
 * is Anthropic's own API is not a different route.
 */
export function authRouteNotice(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const found: string[] = [];
	for (const [key, value] of Object.entries(env)) {
		const name = envName(key);
		if ((name === "ANTHROPIC_API_KEY" && value) || conflictingRoute(name, value)) found.push(name);
	}
	if (!found.length) return undefined;
	return `claude-bridge: ${found.join(", ")} may route Claude Code away from your Claude login. ` +
		`Set provider.billing to "subscription" to require SDK subscription metadata before sending a prompt.`;
}

function findEnvKey(env: NodeJS.ProcessEnv, name: string): string | undefined {
	if (process.platform !== "win32") return Object.hasOwn(env, name) ? name : undefined;
	const upper = name.toUpperCase();
	let found: string | undefined;
	for (const key in env) {
		if (key.toUpperCase() === upper && (found === undefined || key < found)) found = key;
	}
	return found;
}

export function getEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
	if (process.platform !== "win32") return env[name];
	const upper = name.toUpperCase();
	let bestKey: string | undefined;
	for (const key in env) {
		if (key.toUpperCase() !== upper || env[key] === undefined) continue;
		if (bestKey === undefined || key < bestKey) bestKey = key;
	}
	return bestKey === undefined ? undefined : env[bestKey];
}

/** The limit is per Claude API response, not a budget for the whole SDK query. */
export function outputTokenLimit(requested: number | undefined, parent: NodeJS.ProcessEnv = process.env): number | undefined {
	if (requested === undefined) return undefined;
	if (!Number.isSafeInteger(requested) || requested <= 0) throw new Error("claude-bridge: maxTokens must be a positive integer.");
	const inherited = Number(getEnvValue(parent, "CLAUDE_CODE_MAX_OUTPUT_TOKENS"));
	return Number.isSafeInteger(inherited) && inherited > 0 ? Math.min(requested, inherited) : requested;
}

function deleteEnvKey(env: NodeJS.ProcessEnv, name: string): void {
	if (process.platform !== "win32") {
		delete env[name];
		return;
	}
	const upper = name.toUpperCase();
	for (const key in env) {
		if (key.toUpperCase() === upper) delete env[key];
	}
}

function setEnvKey(env: NodeJS.ProcessEnv, name: string, value: string): void {
	deleteEnvKey(env, name);
	env[name] = value;
}

export function ccChildEnv(opts: ChildEnvOptions = {}, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const billing = opts.billing ?? "inherit";
	const env: NodeJS.ProcessEnv = { ...parent };
	if (getEnvValue(env, "CLAUDECODE")) for (const name of PARENT_SESSION_VARS) deleteEnvKey(env, name);
	if (billing === "subscription") {
		for (const name of NON_SUBSCRIPTION_AUTH_VARS) deleteEnvKey(env, name);
	}
	if (billing === "apiKey") {
		const apiKeyName = findEnvKey(env, "ANTHROPIC_API_KEY") ?? "ANTHROPIC_API_KEY";
		if (!env[apiKeyName]) {
			throw new Error(
				'claude-bridge: provider.billing is "apiKey" but ANTHROPIC_API_KEY is not set. ' +
				'Export a Claude Console key or choose a different billing mode.',
			);
		}
	}
	// Identify the bridge in Claude Code's User-Agent, the way the Agent SDK documents
	// for apps built on it. Requests stay honestly attributed; nothing is spoofed.
	if (opts.clientApp) setEnvKey(env, "CLAUDE_AGENT_SDK_CLIENT_APP", opts.clientApp);
	if (opts.disableOneMContext) setEnvKey(env, "CLAUDE_CODE_DISABLE_1M_CONTEXT", "1");
	if (opts.maxOutputTokens !== undefined) setEnvKey(env, "CLAUDE_CODE_MAX_OUTPUT_TOKENS", String(opts.maxOutputTokens));
	// Unset leaves the user's own choice in place, so an exported "1" keeps working.
	if (opts.disableRefusalFallback) setEnvKey(env, "CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK", "1");
	if (opts.disableModelAccessFallback) setEnvKey(env, "CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK", "1");
	// Claude Code's documented TTL controls, for both of its request buckets (main
	// conversation, and side requests such as titles). On a subscription it would
	// otherwise write 1h entries, billed at 2x input against 1.25x for 5m; measured on
	// real bridge sessions, 5m came out ~10% cheaper, misses from longer pauses included.
	const ttl = opts.promptCacheTtl ?? "5m";
	if (ttl !== "default") {
		setEnvKey(env, "CLAUDE_CODE_PROMPT_CACHE_TTL", ttl);
		setEnvKey(env, "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL", ttl);
	}
	// Claude Code cuts MCP tool descriptions at 4096 characters, and OMP's tools have longer ones.
	if (!getEnvValue(env, "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH")) setEnvKey(env, "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH", "16384");
	// NONESSENTIAL_TRAFFIC also stops Claude Code fetching the feature flag that turns on
	// fine-grained tool streaming, so tool input (a write's content) would arrive in one
	// piece after Claude finished generating it. An explicit "0" from the user still opts out.
	if (getEnvValue(env, "CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING") === undefined) {
		setEnvKey(env, "CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING", "1");
	}
	for (const [name, value] of Object.entries(CC_CHILD_ENV)) setEnvKey(env, name, value);
	return env;
}
