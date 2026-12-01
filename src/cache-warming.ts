// Claude-plan usage is not billed in dollars per request. Keep OMP's estimates,
// but drop its dollar threshold when the expected saving exceeds the refresh cost.
// OMP's lifetime and idle limits still apply, and a decision to compact stands.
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
