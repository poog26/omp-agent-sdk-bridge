// User-facing extension config, loaded once at registration.
//
//   global:  <agentDir>/claude-bridge.json      (~/.omp/agent/claude-bridge.json)
//   project: <cwd>/.omp/claude-bridge.json      (askClaude settings only)
//
// `provider` is read from the global file only. It decides which executable runs,
// how requests are billed and which Claude Code hooks fire, so a cloned repository
// must not be able to set it. Missing or unparseable files are ignored (error on
// console.error) so the extension always starts.

import type { BillingMode, PromptCacheTtl } from "./child-env.js";
import type { AskClaudeMode } from "./askclaude-tools.js";
import type { ContextWindowMode } from "./models.js";
import { CONFIG_DIR_NAME, getAgentDir } from "@oh-my-pi/pi-utils";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

export interface ForwardSettings {
	/** OMP personality block (PERSONALITY.md or preset). */
	personality?: boolean;
	/** Skills, always-apply rules and domain rules. */
	skills?: boolean;
	/** <project-context>: workstation, AGENTS.md / context files, workspace tree. */
	projectContext?: boolean;
	/** APPEND_SYSTEM.md / --append-system-prompt text. */
	appendText?: boolean;
}

export interface Config {
	askClaude?: {
		enabled?: boolean;
		name?: string;
		label?: string;
		description?: string;
		defaultMode?: AskClaudeMode;
		defaultModel?: string;
		defaultIsolated?: boolean;
		allowFullMode?: boolean;
		/** What of OMP's prompt reaches a delegated Claude. Personality is off by default. */
		forward?: ForwardSettings;
	};
	provider?: {
		/** "inherit" (default): Claude Code picks its login as usual; "subscription": claude.ai login only; "apiKey": ANTHROPIC_API_KEY. */
		billing?: BillingMode;
		/** Keep going when a request is billed to Extra Usage. Default false: the turn stops. */
		allowExtraUsage?: boolean;
		/** "max" enables Opus 4.6 at 1M by default. */
		plan?: "pro" | "max";
		/** Opt into metered 1M context for Sonnet 4.6 / Opus 4.6 on Pro. */
		longContextExtraUsage?: boolean;
		/** Which window the unsuffixed model id uses. Both stay in the picker. */
		contextWindow?: ContextWindowMode;
		/** Model ids whose default window is pinned to 200K. */
		forceTwoHundredK?: string[];
		/** Substrings of model ids to hide from the picker. Default ["mythos"]. */
		excludeModels?: string[];
		/** What of OMP's prompt reaches Claude on the provider path. All on by default. */
		forward?: ForwardSettings;
		/** How OMP's personality reaches Claude: "outputStyle" (default) replaces Claude Code's terminal-tone section; "append" adds it after the preset. */
		personaAs?: "outputStyle" | "append";
		/** Run hooks from ~/.claude/settings.json on bridge turns. Default false: OMP owns hooks. */
		claudeHooks?: boolean;
		/** Apply Claude Code's configured output style. Default false: OMP owns persona. */
		claudeOutputStyle?: boolean;
		/** Let Claude Code write its auto-memory. Default false: OMP owns memory. */
		autoMemoryEnabled?: boolean;
		/** Block MCP servers from ~/.claude.json / .mcp.json. Default true. */
		strictMcpConfig?: boolean;
		/**
		 * Prompt-cache lifetime Claude Code requests: "5m" (default), "1h", or "default" to
		 * leave Claude Code's own choice (1h on a subscription within plan usage). 1h cache
		 * writes cost 2x input against 1.25x for 5m; reads cost the same.
		 */
		promptCacheTtl?: PromptCacheTtl;
		/**
		 * How OMP's cache warmer decides idle refreshes for Claude turns on your Claude login.
		 * "subscription" (default): refresh whenever the expected saving beats the refresh,
		 * since OMP's $0.05 floor measures money a plan doesn't bill. "omp": OMP's own rule.
		 * On an API key, OMP's rule always applies.
		 */
		cacheWarming?: "subscription" | "omp";
		/** Path to the claude binary when the SDK's bundled one can't run. */
		pathToClaudeCodeExecutable?: string;
	};
}

const BILLING_MODES = new Set(["subscription", "apiKey", "inherit"]);
const CACHE_TTLS = new Set(["5m", "1h", "default"]);
const WINDOW_MODES = new Set(["auto", "1m", "200k"]);
const ASK_MODES = new Set(["read", "none", "full"]);

export function tryParseJson(path: string): Partial<Config> {
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8"));
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch (e) {
		console.error(`claude-bridge: failed to parse ${path}: ${e}`);
		return {};
	}
}

export function globalConfigPath(): string {
	return join(getAgentDir(), "claude-bridge.json");
}

/** Validate enum values and fail closed on malformed billing and permission guards. */
export function validateConfig(config: Config, warn: (msg: string) => void = console.error): Config {
	const p = config.provider ?? {};
	for (const key of ["allowExtraUsage", "claudeHooks", "longContextExtraUsage", "autoMemoryEnabled", "claudeOutputStyle", "strictMcpConfig"] as const) {
		if (p[key] !== undefined && typeof p[key] !== "boolean") {
			const fallback = key === "strictMcpConfig";
			warn(`claude-bridge: invalid provider.${key}: expected a boolean, using ${fallback}`);
			p[key] = fallback;
		}
	}
	if (p.billing !== undefined && !BILLING_MODES.has(p.billing)) {
		warn(`claude-bridge: invalid provider.billing "${String(p.billing)}", using "inherit"`);
		delete p.billing;
	}
	if (p.contextWindow !== undefined && !WINDOW_MODES.has(p.contextWindow)) {
		warn(`claude-bridge: invalid provider.contextWindow "${String(p.contextWindow)}", using "auto"`);
		delete p.contextWindow;
	}
	if (p.personaAs !== undefined && p.personaAs !== "outputStyle" && p.personaAs !== "append") {
		warn(`claude-bridge: invalid provider.personaAs "${String(p.personaAs)}", using "outputStyle"`);
		delete p.personaAs;
	}
	if (p.promptCacheTtl !== undefined && !CACHE_TTLS.has(p.promptCacheTtl)) {
		warn(`claude-bridge: invalid provider.promptCacheTtl "${String(p.promptCacheTtl)}", using "5m"`);
		delete p.promptCacheTtl;
	}
	if (p.cacheWarming !== undefined && p.cacheWarming !== "subscription" && p.cacheWarming !== "omp") {
		warn(`claude-bridge: invalid provider.cacheWarming "${String(p.cacheWarming)}", using "subscription"`);
		delete p.cacheWarming;
	}
	if (p.plan !== undefined && p.plan !== "pro" && p.plan !== "max") {
		warn(`claude-bridge: invalid provider.plan "${String(p.plan)}", using "pro"`);
		delete p.plan;
	}
	const a = config.askClaude ?? {};
	if (a.allowFullMode !== undefined && typeof a.allowFullMode !== "boolean") {
		warn("claude-bridge: invalid askClaude.allowFullMode: expected a boolean, disabling full mode");
		a.allowFullMode = false;
	}
	if (a.defaultMode !== undefined && !ASK_MODES.has(a.defaultMode)) {
		warn(`claude-bridge: invalid askClaude.defaultMode "${String(a.defaultMode)}", using "read"`);
		delete a.defaultMode;
	}
	if (a.defaultMode === "full" && a.allowFullMode === false) {
		warn(`claude-bridge: askClaude.defaultMode "full" is disabled by allowFullMode, using "read"`);
		a.defaultMode = "read";
	}
	return { askClaude: a, provider: p };
}

export function loadConfig(cwd: string, globalPath: string = globalConfigPath()): Config {
	const global = tryParseJson(globalPath);
	const project = tryParseJson(join(cwd, CONFIG_DIR_NAME, "claude-bridge.json"));
	if (project.provider) {
		console.error(`claude-bridge: ignoring "provider" in ${join(cwd, CONFIG_DIR_NAME, "claude-bridge.json")}; provider settings are global-only`);
	}
	const validatedGlobal = validateConfig(global);
	const validatedProject = validateConfig({ askClaude: project.askClaude });
	return validateConfig({
		askClaude: narrowOnly(validatedGlobal.askClaude, validatedProject.askClaude),
		provider: validatedGlobal.provider,
	});
}

const MODE_ACCESS: Record<AskClaudeMode, number> = { none: 0, read: 1, full: 2 };
const FORWARD_KEYS = ["personality", "skills", "projectContext", "appendText"] as const;

/** Project settings may customize presentation or restrict access, never widen it. */
function narrowOnly(global: Config["askClaude"], project: Config["askClaude"]): Config["askClaude"] {
	const { enabled, defaultMode, allowFullMode, defaultIsolated, forward, ...rest } = project ?? {};
	const merged = { ...global, ...rest };
	if (enabled === false) merged.enabled = false;
	if (defaultIsolated === true) merged.defaultIsolated = true;
	if (allowFullMode === false) merged.allowFullMode = false;
	if (defaultMode !== undefined && MODE_ACCESS[defaultMode] < MODE_ACCESS[global?.defaultMode ?? "read"]) {
		merged.defaultMode = defaultMode;
	}
	if (global?.forward || forward) {
		merged.forward = { ...global?.forward };
		for (const key of FORWARD_KEYS) {
			// Forwarding is default-on except personality; a project can only turn it off.
			if (forward?.[key] === false) merged.forward[key] = false;
		}
	}
	return merged;
}
