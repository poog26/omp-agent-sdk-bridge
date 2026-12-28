// OMP tool schema (JSON Schema) → Zod, as createSdkMcpServer requires.
//
// OMP hands providers each tool's wire JSON Schema. The Agent SDK only accepts
// Zod (it detects Zod via `~standard` / `_def` / `_zod` and silently downgrades
// anything else to `{type: "object", properties: {}}`), and the MCP server
// re-serializes that Zod with `z.toJSONSchema` for tools/list.
//
// Rebuilding the schema node by node in Zod was lossy (nested objects, unions,
// const, $ref all flattened), so instead every property is `z.unknown()` carrying
// its original JSON Schema as metadata: `z.toJSONSchema` merges registry metadata
// into the output, so Claude sees each property exactly as OMP declared it.
//
// Validation is deliberately permissive. Every property is optional to Zod and
// only the root's metadata restores `required`. The MCP server validates
// arguments before calling a handler, and a call it rejects never reaches its
// handler, which would leave that tool call without a result and shift the
// handler ↔ toolCallId pairing. OMP validates the arguments itself and returns
// a proper error to Claude, so nothing is lost by letting every call through.
//
// If this breaks after an SDK or Zod update, check that tools/list still merges
// `.meta()` into the emitted schema (tests/unit-tool-schema.mjs covers it).

import { z } from "zod";

type JsonSchema = Record<string, unknown>;

function isRecord(value: unknown): value is JsonSchema {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

// Zod treats a metadata `id` as a registry id and hoists the node into $defs;
// draft-04 `id` carries no meaning for the model, so it is dropped.
function asMeta(schema: JsonSchema): JsonSchema {
	const { id: _id, ...rest } = schema;
	return rest;
}

function resolveLocalRef(schema: JsonSchema, doc: JsonSchema, seen = new Set<string>()): JsonSchema {
	const ref = typeof schema.$ref === "string" ? schema.$ref : undefined;
	if (!ref || !ref.startsWith("#/") || seen.has(ref)) return schema;
	const segments = ref.slice(2).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
	let target: unknown = doc;
	for (const seg of segments) {
		if (!isRecord(target) || !Object.hasOwn(target, seg)) return schema;
		target = target[seg];
	}
	if (!isRecord(target)) return schema;
	seen.add(ref);
	const resolved = resolveLocalRef(target, doc, seen);
	const { $ref: _r, ...siblings } = schema;
	return Object.keys(siblings).length ? { ...resolved, ...siblings } : resolved;
}

function isObjectBranch(branch: JsonSchema): boolean {
	return isRecord(branch.properties) || branch.type === "object";
}

/**
 * A root union of object branches (`{anyOf: [{properties…}, …]}`) has no top-level
 * properties, and the Messages API rejects combinators at the `input_schema` root.
 * Merge the branches into one object: overlapping keys keep every alternative,
 * and only keys required by every branch stay required. Branch correlations are
 * intentionally relaxed because the API requires a plain object at the root.
 */
function mergeRootUnion(schema: JsonSchema, doc: JsonSchema): JsonSchema | null {
	const rawBranches = (schema.anyOf ?? schema.oneOf) as unknown;
	if (!Array.isArray(rawBranches) || !rawBranches.length) return null;
	const branches: JsonSchema[] = [];
	for (const raw of rawBranches) {
		if (!isRecord(raw)) return null;
		const resolved = resolveLocalRef(raw, doc);
		if (!isObjectBranch(resolved)) return null;
		branches.push(resolved);
	}
	const alternatives = new Map<string, JsonSchema[]>();
	if (isRecord(schema.properties)) {
		for (const [key, prop] of Object.entries(schema.properties as Record<string, unknown>)) {
			if (isRecord(prop)) alternatives.set(key, [prop]);
		}
	}
	let branchRequired: Set<string> | null = null;
	for (const branch of branches) {
		if (isRecord(branch.properties)) {
			for (const [key, prop] of Object.entries(branch.properties as Record<string, unknown>)) {
				if (!isRecord(prop)) continue;
				const values = alternatives.get(key) ?? [];
				values.push(prop);
				alternatives.set(key, values);
			}
		}
		const req = new Set(Array.isArray(branch.required) ? branch.required as string[] : []);
		branchRequired = branchRequired ? new Set([...branchRequired].filter((k) => req.has(k))) : req;
	}
	const properties: Record<string, JsonSchema> = {};
	for (const [key, values] of alternatives) {
		properties[key] = values.length === 1 ? values[0] : { anyOf: values };
	}
	const rootRequired = Array.isArray(schema.required) ? schema.required as string[] : [];
	const mergedRequired = [...new Set([...rootRequired, ...(branchRequired ?? [])])];
	const { anyOf: _a, oneOf: _o, ...rest } = schema;
	return { ...rest, type: "object", properties, required: mergedRequired };
}

/** Zod object for createSdkMcpServer that lists exactly `schema` and accepts any arguments. */
export function jsonSchemaToZodSchema(schema: unknown): z.ZodTypeAny {
	const doc: JsonSchema = isRecord(schema) ? schema : {};
	let root = resolveLocalRef(doc, doc);
	if (Array.isArray(root.anyOf ?? root.oneOf)) root = mergeRootUnion(root, doc) ?? root;
	if (!isRecord(root.properties)) root = { ...root, properties: {} };
	const shape: Record<string, z.ZodTypeAny> = {};
	for (const [key, prop] of Object.entries(root.properties as Record<string, unknown>)) {
		shape[key] = z.unknown().meta(isRecord(prop) ? asMeta(prop) : {}).optional();
	}
	const rootMeta: JsonSchema = { required: Array.isArray(root.required) ? root.required : [] };
	for (const key of ["$defs", "definitions", "additionalProperties", "description"]) {
		const value = root[key] ?? doc[key];
		if (value !== undefined) rootMeta[key] = value;
	}
	// Preserve extra arguments for handler pairing. OMP validates the original
	// input; stripping keys here can make distinct parallel calls identical.
	return z.looseObject(shape).meta(rootMeta);
}
