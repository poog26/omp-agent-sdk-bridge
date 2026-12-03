// Feeds OMP's Usage panel (/usage) for the claude-bridge provider.
//
// The figures come only from what Claude Code itself reports through the Agent SDK:
// each `rate_limit_event` (see recordRateLimit for which fields) and
// `Query.accountInfo()` for the account label. The bridge never
// reads Claude Code's login to ask Anthropic's usage endpoint itself, so the panel
// shows what was reported during the last Claude turn rather than polling live.
//
// The state is kept in a small JSON file (percentages, reset times, the account's
// email and plan name; nothing secret) so the panel survives an OMP restart.

import { readFileSync } from "node:fs";
import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk";
import { isSubscriptionAccount } from "./child-env.js";

export interface ObservedWindow {
	/** Fraction used, 0..1, as Claude Code reports it. */
	utilization: number;
	/** Unix seconds. */
	resetsAt?: number;
	status?: string;
	/** Epoch ms when Claude Code reported it. */
	seenAt: number;
}

export interface UsageState {
	windows: Record<string, ObservedWindow>;
	account?: { email: string; organization?: string; subscriptionType: string };
	/** Timestamp of the newest attributed observation in this snapshot. */
	seenAt?: number;
}

export interface ReportedRateLimit {
	status?: string;
	rateLimitType?: string;
	utilization?: number;
	resetsAt?: number;
}

const HOUR_MS = 3_600_000;
const WINDOWS: Record<string, { label: string; windowId: string; durationMs?: number; tier?: string }> = {
	five_hour: { label: "5 hours", windowId: "5h", durationMs: 5 * HOUR_MS },
	seven_day: { label: "7 days", windowId: "7d", durationMs: 7 * 24 * HOUR_MS },
	seven_day_overage_included: { label: "7 days (incl. Extra Usage)", windowId: "7d", durationMs: 7 * 24 * HOUR_MS },
	seven_day_opus: { label: "7 days (Opus)", windowId: "7d", durationMs: 7 * 24 * HOUR_MS, tier: "opus" },
	seven_day_sonnet: { label: "7 days (Sonnet)", windowId: "7d", durationMs: 7 * 24 * HOUR_MS, tier: "sonnet" },
	overage: { label: "Extra Usage", windowId: "extra" },
};
// Display order in the panel.
const ORDER = ["five_hour", "seven_day", "seven_day_overage_included", "seven_day_opus", "seven_day_sonnet", "overage"];

export function emptyUsageState(): UsageState {
	return { windows: {} };
}

function isFraction(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isReset(seen: ObservedWindow, now: number): boolean {
	return seen.resetsAt !== undefined && seen.resetsAt * 1000 <= now;
}

function windowSlot(type: string): string {
	const meta = WINDOWS[type];
	return meta ? `${meta.windowId}\0${meta.tier ?? ""}` : type;
}

/**
 * Record one rate_limit_event. Returns true when the state changed.
 *
 * The documented fields name one window and carry `utilization` only once usage
 * nears a threshold; below that an event says just `status: "allowed"`. Claude Code
 * also includes a per-window breakdown (`unifiedWindows`) that the SDK's types don't
 * declare yet. It is read here as optional display data only: absent or reshaped,
 * the panel just shows less, and nothing else (billing, Extra Usage, stopping a
 * turn) ever depends on it. The documented fields win for the window they name.
 */
export function recordRateLimit(state: UsageState, info: ReportedRateLimit | undefined, now = Date.now()): boolean {
	if (!info) return false;
	const recorded = new Set<string>();
	const breakdown = (info as { unifiedWindows?: unknown }).unifiedWindows;
	if (breakdown && typeof breakdown === "object") {
		for (const [type, window] of Object.entries(breakdown as Record<string, unknown>)) {
			const w = window as { utilization?: unknown; resetsAt?: unknown } | null;
			if (Object.hasOwn(Object.prototype, type) || !w || !isFraction(w.utilization) || (state.windows[type]?.seenAt ?? 0) > now) continue;
			state.windows[type] = {
				utilization: w.utilization,
				...(isFraction(w.resetsAt) ? { resetsAt: w.resetsAt } : {}),
				seenAt: now,
			};
			recorded.add(type);
		}
	}
	if (info.rateLimitType && !Object.hasOwn(Object.prototype, info.rateLimitType) &&
		isFraction(info.utilization) && (state.windows[info.rateLimitType]?.seenAt ?? 0) <= now) {
		state.windows[info.rateLimitType] = {
			utilization: info.utilization,
			...(isFraction(info.resetsAt) ? { resetsAt: info.resetsAt } : {}),
			...(info.status ? { status: info.status } : {}),
			seenAt: now,
		};
		recorded.add(info.rateLimitType);
	}
	if (!recorded.size) return false;
	// Drop previously recorded windows that have already reset and were omitted from this report.
	for (const [type, seen] of Object.entries(state.windows)) {
		if (!recorded.has(type) && seen.seenAt <= now && isReset(seen, now)) {
			delete state.windows[type];
		}
	}
	return true;
}

/** Apply an observation together with the account metadata from its own query.
 * Never infer the account from time overlap or from a previous query's label. */
export function recordUsageObservation(state: UsageState, info: ReportedRateLimit, owner: AccountInfo | undefined, now = Date.now()): boolean {
	const account = owner?.email && isSubscriptionAccount(owner)
		? { email: owner.email, ...(owner.organization ? { organization: owner.organization } : {}), subscriptionType: owner.subscriptionType } : undefined;
	const sameAccount = account && state.account &&
		account.email.toLowerCase() === state.account.email.toLowerCase() && account.organization === state.account.organization;
	if (!sameAccount && now < (state.seenAt ?? 0)) return false;
	const next = sameAccount ? state : emptyUsageState();
	if (!recordRateLimit(next, info, now)) return false;
	state.windows = next.windows;
	state.seenAt = Math.max(state.seenAt ?? 0, now);
	if (account) state.account = account;
	else delete state.account;
	return true;
}

function statusFor(usedFraction: number): "ok" | "warning" | "exhausted" {
	if (usedFraction >= 1) return "exhausted";
	if (usedFraction >= 0.9) return "warning";
	return "ok";
}

function ago(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/** Build the OMP UsageReport, or null when Claude Code hasn't reported anything yet. */
export function buildUsageReport(provider: string, state: UsageState, now = Date.now()) {
	const types = Object.keys(state.windows).sort((a, b) => {
		const ia = ORDER.indexOf(a), ib = ORDER.indexOf(b);
		return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
	});
	if (!types.length) return null;
	let latestObserved = state.seenAt ?? 0;
	const activeSlots = new Set<string>();
	for (const type of types) {
		const seen = state.windows[type];
		latestObserved = Math.max(latestObserved, seen.seenAt);
		if (!isReset(seen, now)) activeSlots.add(windowSlot(type));
	}
	const limits = [];
	let latest = 0;
	for (const type of types) {
		const seen = state.windows[type];
		const meta = WINDOWS[type] ?? { label: type, windowId: type };
		// A window that has reset since Claude Code last reported it starts again from zero,
		// unless a newer report omitted it after it reset or another window for the same slot is active.
		const reset = isReset(seen, now);
		if (reset && ((seen.seenAt < latestObserved && isReset(seen, latestObserved)) || activeSlots.has(windowSlot(type)))) {
			continue;
		}
		latest = Math.max(latest, seen.seenAt);
		const used = reset ? 0 : Math.min(Math.max(seen.utilization, 0), 1);
		limits.push({
			id: `${provider}:${type}`,
			label: meta.label,
			scope: {
				provider,
				windowId: meta.windowId,
				...(meta.tier ? { tier: meta.tier } : {}),
				...(meta.tier ? {} : { shared: true }),
			},
			window: {
				id: meta.windowId,
				label: meta.label,
				...(meta.durationMs ? { durationMs: meta.durationMs } : {}),
				...(!reset && seen.resetsAt !== undefined ? { resetsAt: seen.resetsAt * 1000 } : {}),
			},
			amount: {
				used: used * 100,
				limit: 100,
				remaining: Math.max(0, 100 - used * 100),
				usedFraction: used,
				remainingFraction: Math.max(0, 1 - used),
				unit: "percent" as const,
			},
			status: statusFor(used),
		});
	}
	if (!limits.length) return null;
	const plan = state.account?.subscriptionType;
	const email = state.account?.email;
	return {
		provider,
		fetchedAt: latest,
		limits,
		notes: [`As Claude Code reported it during your last Claude turn (${ago(now - latest)}); it updates with each turn.`,
			...(!email ? ["Account unknown: the SDK did not identify a subscription for these observations."] : [])],
		metadata: {
			source: "claude-code-rate-limit-events",
			...(email ? { email: plan ? `${email} (${plan})` : email } : {}),
		},
	};
}

export function loadUsageState(path: string): UsageState {
	const state = emptyUsageState();
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object") return state;
		if (parsed.windows && typeof parsed.windows === "object" && !Array.isArray(parsed.windows)) {
			for (const [type, value] of Object.entries(parsed.windows)) {
				if (Object.hasOwn(Object.prototype, type) || !value || typeof value !== "object") continue;
				const { utilization, seenAt, resetsAt, status } = value as Partial<ObservedWindow>;
				if (!isFraction(utilization) || !isFraction(seenAt)) continue;
				state.windows[type] = {
					utilization, seenAt,
					...(isFraction(resetsAt) ? { resetsAt } : {}),
					...(typeof status === "string" ? { status } : {}),
				};
			}
		}
		if (isFraction(parsed.seenAt)) state.seenAt = parsed.seenAt;
		const { email, organization, subscriptionType } = parsed.account ?? {};
		if (typeof email === "string" && typeof subscriptionType === "string") {
			state.account = { email, ...(typeof organization === "string" ? { organization } : {}), subscriptionType };
		}
	} catch (error) {
		if (!(error instanceof SyntaxError) && !(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
	}
	return state;
}
