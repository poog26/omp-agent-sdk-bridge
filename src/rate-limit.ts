// Rate-limit and Extra Usage notices from the SDK's rate_limit_event.
//
// Units (SDKRateLimitInfo): `utilization` is a fraction 0..1, `resetsAt` is Unix
// seconds. Warnings are de-duplicated by 5% step within each window/reset period
// and re-armed when that window drops back to "allowed".

import { PROVIDER_ID } from "./convert.js";
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";

export const RATE_LIMIT_WARN_THRESHOLD = 0.8;

export interface RateLimitInfo {
	status?: "allowed" | "allowed_warning" | "rejected" | string;
	rateLimitType?: string;
	utilization?: number;
	resetsAt?: number;
	isUsingOverage?: boolean;
	overageInUse?: boolean;
	overageStatus?: string;
	overageDisabledReason?: string;
}

export interface RateLimitNotice {
	message: string;
	level: "warning";
}

interface WindowNoticeState {
	resetsAt?: number;
	lastWarnStep: number | null;
	extraUsageNotified: boolean;
}

export interface RateLimitTracker {
	windows: Map<string, WindowNoticeState>;
	/** Extra Usage with plan limits left was reported once. */
	unplannedExtraUsage?: boolean;
}

export function newRateLimitTracker(): RateLimitTracker {
	return { windows: new Map() };
}

const WINDOW_LABELS: Record<string, string> = {
	five_hour: "5-hour",
	seven_day: "weekly",
	seven_day_opus: "weekly Opus",
	seven_day_sonnet: "weekly Sonnet",
	seven_day_overage_included: "weekly",
	overage: "Extra Usage",
};

export function windowLabel(type: string | undefined): string {
	return (type && WINDOW_LABELS[type]) ?? type ?? "usage";
}

export function formatResetsAt(resetsAt: number | undefined, now: Date = new Date()): string {
	if (!resetsAt) return "unknown";
	const at = new Date(resetsAt * 1000);
	const sameDay = at.toDateString() === now.toDateString();
	return sameDay
		? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
		: at.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** True when this request is being served (and billed) as Extra Usage. */
export function isExtraUsage(info: RateLimitInfo | undefined): boolean {
	return info?.isUsingOverage === true;
}

export function rateLimitNotice(
	info: RateLimitInfo | undefined,
	tracker: RateLimitTracker,
	activeProvider: string | undefined,
	threshold: number = RATE_LIMIT_WARN_THRESHOLD,
): RateLimitNotice | null {
	// A parked query or background role can report after the user switches models.
	// Do not consume warning de-duplication state for a notice the user won't see.
	if (!info || activeProvider !== PROVIDER_ID) return null;
	// Claude Code sets isUsingOverage only past a plan limit. The SDK doesn't document this field, so it warns
	// but doesn't stop the turn.
	if (info.overageInUse === true && !isExtraUsage(info) && info.status !== "rejected" && !tracker.unplannedExtraUsage) {
		tracker.unplannedExtraUsage = true;
		return {
			message: "Claude Code reports Extra Usage although no plan limit is reached. Check claude.ai → Settings → Usage: this request may have been billed there.",
			level: "warning",
		};
	}
	// An unqualified "allowed" event reports a return under the plan overall.
	if (info.status === "allowed" && !isExtraUsage(info) && !info.rateLimitType) {
		tracker.windows.clear();
		return null;
	}
	const key = info.rateLimitType ?? "";
	let state = tracker.windows.get(key);
	// The first event of a window can lack its reset time. Learning it later is not a new window.
	if (state && state.resetsAt === undefined) state.resetsAt = info.resetsAt;
	if (!state || (info.resetsAt !== undefined && info.resetsAt !== state.resetsAt)) {
		state = { resetsAt: info.resetsAt, lastWarnStep: null, extraUsageNotified: false };
		tracker.windows.set(key, state);
	}
	const window = windowLabel(info.rateLimitType);
	if (isExtraUsage(info)) {
		if (state.extraUsageNotified) return null;
		state.extraUsageNotified = true;
		return {
			message: `Claude ${window} limit reached — requests are now billed to Extra Usage (plan limit resets ${formatResetsAt(info.resetsAt)})`,
			level: "warning",
		};
	}
	if (info.status === "rejected") {
		state.lastWarnStep = null;
		// OMP presents the terminal turn error (or the wait until reset).
		return null;
	}
	if (info.status === "allowed") {
		state.lastWarnStep = null;
		state.extraUsageNotified = false;
		return null;
	}
	if (info.status === "allowed_warning") {
		const fraction = info.utilization ?? 0;
		if (fraction < threshold) return null;
		const step = Math.floor((fraction * 100) / 5);
		if (state.lastWarnStep !== null && step <= state.lastWarnStep) return null;
		state.lastWarnStep = step;
		return {
			message: `Claude ${window} usage at ${Math.round(fraction * 100)}% — resets ${formatResetsAt(info.resetsAt)}`,
			level: "warning",
		};
	}
	return null;
}

// Known API error texts that mean "this would be (or was refused as) Extra Usage".
const EXTRA_USAGE_ERROR = /extra usage|out of extra usage|third-party apps now draw/i;

/** Rewrites a Claude Code error into something actionable, or returns it unchanged. */
export function explainClaudeError(message: string): string {
	if (EXTRA_USAGE_ERROR.test(message)) {
		return `${message}\n\nAnthropic routed this request to Extra Usage. The bridge does not try to avoid that ` +
			`classification. Check claude.ai → Settings → Usage, wait for your plan window to reset, or use ` +
			`Claude Code directly for subscription work.`;
	}
	if (/not logged in|please run \/login|invalid api key|oauth token has expired/i.test(message)) {
		return `${message}\n\nThe bridge uses Claude Code's own login, not OMP's /login. Run \`claude\` in a terminal ` +
			`and type /login, then retry.`;
	}
	return message;
}

// OMP's error classifier (packages/ai/src/error/rate-limit.ts) does not recognize
// Claude Code's phrasing for a plan limit — "You've hit your session limit · resets
// 4am (Europe/Budapest)" matches none of its patterns ("usage limit",
// "limit_reached", "quota", "exhausted"), and its message parser
// (packages/ai/src/utils/retry-after.ts) only reads "resets in ~N min" or an ISO
// "reset at <timestamp>". Unrecognized, the turn fails on the spot instead of
// waiting for the reset. The rate_limit_event that precedes the error carries the
// real reset time, so a plan-limit error gains a line OMP both classifies as a
// usage limit and can sleep until.
const PLAN_LIMIT_ERROR = /(?:session|plan) limit/i;
const PLAN_LIMIT_HINT = "Claude usage limit reached";

/** True when a failure message is a Claude plan-limit stop. */
export function isPlanLimitMessage(message: string): boolean {
	return PLAN_LIMIT_ERROR.test(message) || message.includes(PLAN_LIMIT_HINT);
}

/**
 * True when a failed turn's text block is only the plan-limit refusal Claude Code
 * streamed (or is blank). A reply that is merely short, or that mentions a
 * session or plan limit, is real work and must stay in the transcript.
 */
export function isPlanLimitRefusal(text: string, failure: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return true;
	if (failure.includes(trimmed)) return trimmed.length >= 16 || isPlanLimitMessage(trimmed);
	// An Extra Usage stop reports the bridge's own message, not the streamed refusal.
	return /^you['\u2019]ve (?:hit|reached) your (?:session|plan) limit\b[^\n]*$/i.test(trimmed);
}

/** The OMP-facing reset hint for a plan-limit stop. */
export function ompPlanLimitHint(resetsAtMs: number | undefined, now: Date = new Date()): string {
	if (resetsAtMs !== undefined && resetsAtMs <= 8.64e15 && resetsAtMs > now.getTime()) {
		const minutes = Math.max(1, Math.round((resetsAtMs - now.getTime()) / 60_000));
		return `${PLAN_LIMIT_HINT} — resets in ~${minutes} min (reset at ${new Date(resetsAtMs).toISOString()}).`;
	}
	return `${PLAN_LIMIT_HINT} — wait for the plan window to reset, then retry.`;
}

/** Append the reset hint to a plan-limit error; other errors pass through unchanged. */
export function explainPlanLimit(message: string, resetsAtMs: number | undefined, now: Date = new Date()): string {
	if (!PLAN_LIMIT_ERROR.test(message) || message.includes(PLAN_LIMIT_HINT)) return message;
	return `${message}\n${ompPlanLimitHint(resetsAtMs, now)}`;
}

/**
 * Track the active rate-limit stop across a query's typed rate_limit_event frames.
 * Allowed Extra Usage (isUsingOverage + allowExtraUsage + overageStatus !== "rejected")
 * does not arm a stop, and a later allowed event for the same window (or unqualified)
 * clears a stale stop so unrelated errors are not misclassified as plan-limit waits.
 */
export function nextRateLimitStop(
	current: SDKRateLimitInfo | undefined,
	info: SDKRateLimitInfo,
	allowExtraUsage: boolean,
): SDKRateLimitInfo | undefined {
	if (info.errorCode === "credits_required") return info;
	if (isExtraUsage(info)) {
		if (!allowExtraUsage || info.overageStatus === "rejected") return info;
		if (!current || !info.rateLimitType || !current.rateLimitType || info.rateLimitType === current.rateLimitType) {
			return undefined;
		}
		return current;
	}
	if (info.status === "rejected") return info;
	if (info.status === "allowed" || info.status === "allowed_warning") {
		if (!current || !info.rateLimitType || !current.rateLimitType || info.rateLimitType === current.rateLimitType) {
			return undefined;
		}
		return current;
	}
	return current;
}

/** Use only the rejecting query's typed observation, never the usage panel. */
export function explainRateLimitFailure(message: string, info?: SDKRateLimitInfo): string {
	if (info?.errorCode === "credits_required") {
		return "Claude usage credits are required for this request (credits_required). Check your Claude billing settings before retrying.";
	}
	const reset = typeof info?.resetsAt === "number" ? info.resetsAt * 1000 : undefined;
	// On an Extra Usage stop, use the plan window, not overageResetsAt.
	if (info && !message.includes(PLAN_LIMIT_HINT)) {
		return `${message}\n${ompPlanLimitHint(reset)}`;
	}
	return explainPlanLimit(explainClaudeError(message), reset);
}
