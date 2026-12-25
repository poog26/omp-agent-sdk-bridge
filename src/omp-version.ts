// OMP behaviour that cannot be detected from its exports, gated by version so the
// bridge keeps working on its older supported releases. No runtime imports: unit-testable.

function versionAtLeast(version: string, minimum: string): boolean {
	const have = version.split(/[.-]/).map(Number);
	const want = minimum.split(".").map(Number);
	const at = want.findIndex((part, i) => part !== have[i]);
	return at < 0 || have[at] > want[at];
}

export function ompFeatures(version: string) {
	return {
		/** OMP runs /btw's read-only calls itself. Older versions never answer one, which would park the query. */
		runsBtwReads: versionAtLeast(version, "19.8.2"),
		/** OMP stops retrying a schema failure after three tries. Older versions would spend their whole retry budget. */
		capsSchemaRetries: versionAtLeast(version, "19.8.9"),
	};
}
