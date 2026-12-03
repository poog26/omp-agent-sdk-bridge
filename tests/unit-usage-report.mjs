import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	buildUsageReport, emptyUsageState, loadUsageState, recordUsageObservation, recordRateLimit,
} from "../src/usage-report.ts";

const NOW = Date.UTC(2026, 10, 9, 12, 0, 0);
const inHours = (h) => Math.floor((NOW + h * 3_600_000) / 1000);

test("nothing reported yet means no panel row rather than a made-up 0%", () => {
	assert.equal(buildUsageReport("claude-bridge", emptyUsageState(), NOW), null);
});

test("a rate-limit event becomes a percent row with OMP's units (ms reset, 0..1 fractions)", () => {
	const state = emptyUsageState();
	assert.ok(recordRateLimit(state, { rateLimitType: "seven_day", utilization: 0.86, resetsAt: inHours(30), status: "allowed_warning" }, NOW));
	const report = buildUsageReport("claude-bridge", state, NOW);
	const [limit] = report.limits;
	assert.equal(limit.label, "7 days");
	assert.equal(limit.amount.unit, "percent");
	assert.ok(Math.abs(limit.amount.usedFraction - 0.86) < 1e-9);
	assert.ok(Math.abs(limit.amount.remaining - 14) < 1e-9);
	assert.equal(limit.window.resetsAt, inHours(30) * 1000);
	assert.equal(limit.status, "ok");
	assert.equal(limit.scope.shared, true);
	assert.equal(report.fetchedAt, NOW);
});

test("windows are listed 5-hour first, and each type keeps its latest report", () => {
	const state = emptyUsageState();
	recordRateLimit(state, { rateLimitType: "seven_day", utilization: 0.5, resetsAt: inHours(30) }, NOW);
	recordRateLimit(state, { rateLimitType: "five_hour", utilization: 0.2, resetsAt: inHours(2) }, NOW);
	recordRateLimit(state, { rateLimitType: "five_hour", utilization: 0.95, resetsAt: inHours(2) }, NOW);
	const report = buildUsageReport("claude-bridge", state, NOW);
	assert.deepEqual(report.limits.map((l) => l.label), ["5 hours", "7 days"]);
	assert.equal(report.limits[0].status, "warning");
});

test("a window whose reset time has passed shows as fresh, without a stale reset time", () => {
	const state = emptyUsageState();
	recordRateLimit(state, { rateLimitType: "five_hour", utilization: 0.9, resetsAt: inHours(-1) }, NOW - 3 * 3_600_000);
	const [limit] = buildUsageReport("claude-bridge", state, NOW).limits;
	assert.equal(limit.amount.usedFraction, 0);
	assert.equal(limit.window.resetsAt, undefined);
});

test("the per-window breakdown fills windows when the documented fields carry no percentage", () => {
	// Shape of a real low-usage event: status "allowed", no top-level utilization.
	const state = emptyUsageState();
	assert.ok(recordRateLimit(state, {
		status: "allowed", resetsAt: inHours(3), rateLimitType: "five_hour",
		unifiedWindows: { five_hour: { utilization: 0.17, resetsAt: inHours(3) }, seven_day: { utilization: 0.18, resetsAt: inHours(100) } },
	}, NOW));
	const report = buildUsageReport("claude-bridge", state, NOW);
	assert.deepEqual(report.limits.map((l) => [l.label, Math.round(l.amount.remaining)]), [["5 hours", 83], ["7 days", 82]]);
});

test("the documented fields win over the breakdown for the window they name", () => {
	const state = emptyUsageState();
	recordRateLimit(state, {
		rateLimitType: "seven_day", utilization: 0.86, resetsAt: inHours(30),
		unifiedWindows: { seven_day: { utilization: 0.5 }, five_hour: { utilization: "bad" } },
	}, NOW);
	assert.ok(Math.abs(state.windows.seven_day.utilization - 0.86) < 1e-9);
	assert.equal(state.windows.five_hour, undefined, "a malformed breakdown entry is skipped");
});

test("events without a window type or utilization are ignored", () => {
	const state = emptyUsageState();
	assert.equal(recordRateLimit(state, { status: "allowed" }, NOW), false);
	assert.equal(recordRateLimit(state, { rateLimitType: "five_hour" }, NOW), false);
	assert.equal(recordRateLimit(state, undefined, NOW), false);
});

const account = (email, subscriptionType = "max", organization) =>
	({ email, subscriptionType, organization, apiProvider: "firstParty", apiKeySource: "none" });

test("only an observation from a known subscription carries that account label", () => {
	const state = emptyUsageState();
	const event = { rateLimitType: "five_hour", utilization: 0.1 };
	recordUsageObservation(state, event, { ...account("me@example.invalid"), apiProvider: "bedrock" }, NOW);
	assert.equal(buildUsageReport("claude-bridge", state, NOW).metadata.email, undefined);
	assert.match(buildUsageReport("claude-bridge", state, NOW).notes.join(" "), /account unknown/i);
	recordUsageObservation(state, event, account("me@example.invalid"), NOW + 1);
	assert.equal(buildUsageReport("claude-bridge", state, NOW + 1).metadata.email, "me@example.invalid (max)");
});

test("a verified login without a key source keeps its disjoint windows and account label", () => {
	const state = emptyUsageState();
	const { apiKeySource: _, ...owner } = account("me@example.invalid");
	recordUsageObservation(state, { rateLimitType: "five_hour", utilization: 0.3 }, owner, NOW);
	recordUsageObservation(state, { rateLimitType: "seven_day", utilization: 0.6 }, owner, NOW + 1);
	const known = buildUsageReport("claude-bridge", state, NOW + 1);
	assert.equal(known.metadata.email, "me@example.invalid (max)");
	assert.deepEqual(known.limits.map(({ label, amount }) => [label, amount.usedFraction]), [["5 hours", 0.3], ["7 days", 0.6]]);

	recordUsageObservation(state, { rateLimitType: "seven_day", utilization: 0.8 }, {
		...owner, apiKeySource: "none", tokenSource: "external",
	}, NOW + 2);
	const unknown = buildUsageReport("claude-bridge", state, NOW + 2);
	assert.equal(unknown.metadata.email, undefined);
	assert.deepEqual(unknown.limits.map(({ label, amount }) => [label, amount.usedFraction]), [["7 days", 0.8]]);
});

test("the usage reader skips malformed nested windows without losing valid ones", () => {
	const dir = mkdtempSync(join(tmpdir(), "ocb-usage-"));
	try {
		const path = join(dir, "usage.json");
		assert.deepEqual(loadUsageState(path), emptyUsageState());
		const state = emptyUsageState();
		recordUsageObservation(state, { rateLimitType: "seven_day", utilization: 0.3, resetsAt: inHours(10) }, account("me@example.invalid", "pro"), NOW);
		writeFileSync(path, JSON.stringify({ ...state, windows: { ...state.windows, five_hour: null, overage: { utilization: "99%", seenAt: 1 } } }));
		assert.deepEqual(loadUsageState(path), state);
		assert.equal(buildUsageReport("claude-bridge", loadUsageState(path), NOW).limits[0].amount.usedFraction, 0.3);
		writeFileSync(path, "{");
		assert.deepEqual(loadUsageState(path), emptyUsageState());
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("delayed observations from a different account never get the newer account's label", () => {
	const state = emptyUsageState();
	const old = account("old@example.invalid", "pro");
	const next = account("new@example.invalid");
	const observe = (type, value, owner, time) => recordUsageObservation(state, { rateLimitType: type, utilization: value }, owner, NOW + time);
	observe("seven_day", 0.8, old, 0);
	observe("five_hour", 0.1, next, 3);
	assert.equal(observe("seven_day", 0.9, old, 2), false);
	const known = buildUsageReport("claude-bridge", state, NOW + 4);
	assert.equal(known.metadata.email, "new@example.invalid (max)");
	assert.deepEqual(known.limits.map((limit) => [limit.label, limit.amount.usedFraction]), [["5 hours", 0.1]]);
	observe("seven_day", 0.4, undefined, 5);
	const unknown = buildUsageReport("claude-bridge", state, NOW + 5);
	assert.equal(unknown.metadata.email, undefined);
	assert.deepEqual(unknown.limits.map((limit) => [limit.label, limit.amount.usedFraction]), [["7 days", 0.4]]);
});

test("same-account observations accumulate, but accounts with different organizations do not share windows", () => {
	const state = emptyUsageState();
	const observe = (type, owner, time) => recordUsageObservation(state, { rateLimitType: type, utilization: 0.3 }, owner, NOW + time);
	observe("five_hour", account("me@example.invalid", "pro", "Personal"), 0);
	observe("seven_day", account("ME@example.invalid", "max", "Personal"), 1);
	const known = buildUsageReport("claude-bridge", state, NOW + 1);
	assert.equal(known.metadata.email, "ME@example.invalid (max)");
	assert.deepEqual(known.limits.map((limit) => limit.label), ["5 hours", "7 days"]);
	observe("seven_day_opus", account("me@example.invalid", "max", "Work"), 2);
	assert.deepEqual(buildUsageReport("claude-bridge", state, NOW + 2).limits.map((limit) => limit.label), ["7 days (Opus)"]);
});

test("seven_day_overage_included gets a distinct label when current alongside seven_day", () => {
	const state = emptyUsageState();
	recordRateLimit(state, {
		rateLimitType: "seven_day", utilization: 0.08, resetsAt: inHours(120),
		unifiedWindows: {
			seven_day: { utilization: 0.08, resetsAt: inHours(120) },
			seven_day_overage_included: { utilization: 0.25, resetsAt: inHours(120) },
		},
	}, NOW);
	const report = buildUsageReport("claude-bridge", state, NOW);
	assert.deepEqual(
		report.limits.map((limit) => [limit.label, limit.amount.usedFraction]),
		[["7 days", 0.08], ["7 days (incl. Extra Usage)", 0.25]],
	);
});

test("stale reset windows from older usage state are omitted from the report", () => {
	// Observed on disk from before the fix: seven_day is current while seven_day_overage_included
	// reset 5 days ago and was never reported again.
	const state = {
		windows: {
			seven_day: { utilization: 0.08, resetsAt: inHours(7 * 24), seenAt: NOW },
			seven_day_overage_included: { utilization: 0, resetsAt: inHours(-5 * 24), seenAt: NOW - 8 * 24 * 3_600_000 },
		},
		seenAt: NOW,
	};
	const report = buildUsageReport("claude-bridge", state, NOW);
	assert.deepEqual(report.limits.map((limit) => [limit.label, limit.amount.usedFraction]), [["7 days", 0.08]]);

	// Even after both reset later during an idle break, the long-stale window that already
	// reset before the newer report still stays hidden.
	const afterIdle = buildUsageReport("claude-bridge", state, NOW + 10 * 24 * 3_600_000);
	assert.deepEqual(afterIdle.limits.map((limit) => [limit.label, limit.amount.usedFraction]), [["7 days", 0]]);
});

test("a reset window is hidden when another window for the same period and tier is still current", () => {
	const state = emptyUsageState();
	recordRateLimit(state, {
		rateLimitType: "seven_day", utilization: 0.15, resetsAt: inHours(48),
		unifiedWindows: {
			seven_day: { utilization: 0.15, resetsAt: inHours(48) },
			seven_day_overage_included: { utilization: 0.4, resetsAt: inHours(12) },
		},
	}, NOW);
	const later = buildUsageReport("claude-bridge", state, NOW + 24 * 3_600_000);
	assert.deepEqual(later.limits.map((limit) => [limit.label, limit.amount.usedFraction]), [["7 days", 0.15]]);
});

test("recordRateLimit prunes windows that have already reset and are omitted from a later report", () => {
	const state = emptyUsageState();
	const eightDaysAgo = NOW - 8 * 24 * 3_600_000;
	recordRateLimit(state, {
		rateLimitType: "seven_day_overage_included", utilization: 0.3, resetsAt: inHours(-5 * 24),
	}, eightDaysAgo);
	recordRateLimit(state, {
		rateLimitType: "five_hour", utilization: 0.2, resetsAt: inHours(3),
	}, NOW - 3_600_000);
	assert.ok(recordRateLimit(state, {
		rateLimitType: "seven_day", utilization: 0.08, resetsAt: inHours(7 * 24),
	}, NOW));
	assert.equal(state.windows.seven_day_overage_included, undefined);
	assert.ok(state.windows.five_hour, "still-active windows are kept");
	assert.ok(state.windows.seven_day);
});

test("a just-reported window with a slightly past reset time still renders as fresh", () => {
	const state = emptyUsageState();
	recordRateLimit(state, { rateLimitType: "five_hour", utilization: 0.95, resetsAt: Math.floor(NOW / 1000) - 5 }, NOW);
	const report = buildUsageReport("claude-bridge", state, NOW);
	assert.deepEqual(report.limits.map((limit) => [limit.label, limit.amount.usedFraction]), [["5 hours", 0]]);
});
