import test from "node:test";
import assert from "node:assert/strict";

import { subscriptionWarmingAction } from "../src/cache-warming.ts";

// A real 89K-token conversation lost its cache over an idle gap: expected
// savings of about $0.046 were just under OMP's floor.
const idle = { warmCost: 0.0178, missCost: 0.4267, continuationProbability: 0.15, action: "stop" };

test("on a Claude plan, a refresh worth more than it costs is sent despite OMP's dollar floor", () => {
	assert.equal(subscriptionWarmingAction(idle, true), "warm");
});

test("on an API key, OMP's own decision stands", () => {
	assert.equal(subscriptionWarmingAction(idle, false), undefined);
});

test("a refresh that costs at least as much as it is expected to save stays stopped", () => {
	assert.equal(subscriptionWarmingAction({ ...idle, warmCost: 0.07 }, true), undefined);
	assert.equal(subscriptionWarmingAction({ ...idle, continuationProbability: 0.01 }, true), undefined);
	assert.equal(subscriptionWarmingAction({ ...idle, missCost: 2, warmCost: 1, continuationProbability: 0.5 }, true), undefined);
});

test("OMP's 'warm' and 'compact' stand, and missing economics are left alone", () => {
	assert.equal(subscriptionWarmingAction({ ...idle, action: "warm" }, true), undefined);
	assert.equal(subscriptionWarmingAction({ ...idle, action: "compact" }, true), undefined);
	assert.equal(subscriptionWarmingAction({ ...idle, missCost: 0, warmCost: 0 }, true), undefined);
	assert.equal(subscriptionWarmingAction({ ...idle, missCost: Number.NaN }, true), undefined);
});
