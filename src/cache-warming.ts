// Claude-plan usage is not billed in dollars per request. On idle decisions,
// drop OMP's dollar floor when the expected saving exceeds the refresh cost.
// Streaming spend stops, compaction, lifetime and idle limits still apply.
interface WarmingDecision {
	warmCost: number;
	missCost: number;
	continuationProbability: number;
	action: "warm" | "compact" | "stop";
}

export function subscriptionWarmingAction(event: WarmingDecision, onSubscription: boolean): "warm" | undefined {
	if (!onSubscription || event.action !== "stop") return undefined;
	const { warmCost, missCost, continuationProbability } = event;
	if (!Number.isFinite(warmCost) || !Number.isFinite(missCost) || !Number.isFinite(continuationProbability)) return undefined;
	if (missCost <= 0 || warmCost <= 0) return undefined;
	return continuationProbability * missCost > warmCost ? "warm" : undefined;
}

// OMP 19.5 limited its cache warmer to providers its catalog assigns a refresh
// method (Anthropic pre-warm, Bedrock replay); an extension provider cannot opt
// in. The bridge then schedules the idle refreshes OMP used to drive, with OMP's
// own constants and economics (session/cache-warmer.ts in OMP 19.4).

/** Chance a real request arrives before an idle entry expires (OMP's measured constant). */
export const IDLE_CONTINUATION_PROBABILITY = 0.15;
/** Idle warming stops this long after the conversation went idle. */
export const MAX_IDLE_WARMING_AGE_MS = 30 * 60_000;
/** OMP sends a refresh only when it is expected to save at least this many dollars. */
export const MINIMUM_EXPECTED_SAVINGS = 0.05;
/** Billed output a refresh is priced at before one was observed (OMP's pessimistic prior). */
export const REPLAY_OUTPUT_PRIOR_TOKENS = 512;
const EXPIRY_MARGIN_MS = 10_000;

/** Refresh at 90% of the lifetime, keeping at least ten seconds of margin; undefined when too short. */
export function warmDelayMs(ttlMs: number): number | undefined {
	if (ttlMs <= EXPIRY_MARGIN_MS) return undefined;
	return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - EXPIRY_MARGIN_MS)));
}

export interface IdleWarmEconomics {
	/** Tokens the next request would read from (or write to) the cache. */
	promptTokens: number;
	/** Dollars per million tokens. */
	cost: { output: number; cacheRead: number; cacheWrite: number };
	/** Output a refresh is billed for: the last observed one, else the prior. */
	refreshOutputTokens?: number;
}

/**
 * Whether an idle refresh is worth sending. On a verified Claude plan the
 * break-even rule applies (as {@link subscriptionWarmingAction}); otherwise
 * OMP's rule with its dollar floor.
 */
export function idleWarmWorthIt(economics: IdleWarmEconomics, breakEven: boolean): boolean {
	const { promptTokens, cost } = economics;
	if (!(promptTokens > 0)) return false;
	const read = promptTokens * cost.cacheRead / 1e6;
	const write = promptTokens * cost.cacheWrite / 1e6;
	const warmCost = read + (economics.refreshOutputTokens ?? REPLAY_OUTPUT_PRIOR_TOKENS) * cost.output / 1e6;
	const missCost = Math.max(0, write - read);
	if (!Number.isFinite(warmCost) || !Number.isFinite(missCost) || missCost <= 0 || warmCost <= 0) return false;
	const expected = IDLE_CONTINUATION_PROBABILITY * missCost;
	return breakEven ? expected > warmCost : expected - warmCost >= MINIMUM_EXPECTED_SAVINGS;
}
