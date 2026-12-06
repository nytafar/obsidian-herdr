/**
 * Checks the wire contract (`src/codex/wireContract.ts`) against the JSON
 * schema a Codex binary generates (`codex app-server generate-json-schema
 * --experimental`): every method, notification and server request Gjetr
 * uses still exists, and every field and enum value it sends or reads is
 * still there. Pure; `scripts/codex-schema-check.mjs` runs it on a binary.
 *
 * The schema is the bundle `codex_app_server_protocol.schemas.json`:
 * `definitions.ClientRequest`, `ClientNotification`, `ServerNotification` and
 * `ServerRequest` are unions of `{ method: { enum: [name] }, params: $ref }`;
 * a request's answer is the `…Response` beside its `…Params`.
 */

import {
	parseContractPath,
	type PathStep,
	type WireContractEntry,
	type WireKind,
} from '../../src/codex/wireContract';

type Schema = { [key: string]: unknown };

export interface CheckLine {
	ok: boolean;
	kind: WireKind;
	method: string;
	/** `method`, or `params <path>` / `result <path>`. */
	what: string;
	/** Why it is missing. */
	detail?: string;
}

const UNIONS: Record<WireKind, string> = {
	request: 'ClientRequest',
	clientNotification: 'ClientNotification',
	notification: 'ServerNotification',
	serverRequest: 'ServerRequest',
};

function isSchema(value: unknown): value is Schema {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function schemaList(value: unknown): Schema[] {
	return Array.isArray(value) ? value.filter(isSchema) : [];
}

/** Resolves a local `$ref` (`#/definitions/v2/Turn`) against the bundle. */
function pointer(root: Schema, ref: string): Schema | null {
	if (!ref.startsWith('#/')) return null;
	let node: unknown = root;
	for (const raw of ref.slice(2).split('/')) {
		const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
		if (!isSchema(node)) return null;
		node = node[key];
	}
	return isSchema(node) ? node : null;
}

function deref(root: Schema, node: Schema, depth = 0): Schema {
	const ref = node.$ref;
	if (typeof ref !== 'string' || depth > 32) return node;
	const target = pointer(root, ref);
	return target ? deref(root, target, depth + 1) : node;
}

/**
 * The ways `node` can be: each alternative is the list of schema parts that
 * hold together (the node's own keywords, an `allOf` member, one branch of
 * each `oneOf`/`anyOf`), so a field may be on any part of it.
 */
function alternatives(root: Schema, input: Schema, depth = 0): Schema[][] {
	const node = deref(root, input);
	if (depth > 24) return [[node]];
	const own: Schema = {};
	for (const [key, value] of Object.entries(node)) {
		if (key !== 'oneOf' && key !== 'anyOf' && key !== 'allOf') own[key] = value;
	}
	let result: Schema[][] = [[own]];
	const product = (more: Schema[][]): void => {
		const next: Schema[][] = [];
		for (const a of result) for (const b of more) next.push([...a, ...b]);
		result = next;
	};
	for (const member of schemaList(node.allOf)) product(alternatives(root, member, depth + 1));
	const branches = [...schemaList(node.oneOf), ...schemaList(node.anyOf)];
	if (branches.length) product(branches.flatMap((branch) => alternatives(root, branch, depth + 1)));
	return result;
}

/** Every value a schema part admits by enum or const. */
function enumValues(part: Schema): unknown[] {
	const values = Array.isArray(part.enum) ? [...(part.enum as unknown[])] : [];
	if ('const' in part) values.push(part.const);
	return values;
}

function admits(root: Schema, node: Schema, value: string): boolean {
	return alternatives(root, node).some((alt) => alt.some((part) => enumValues(part).includes(value)));
}

/** Follows `steps` from `start`; the alternatives reached, or why not. */
function follow(root: Schema, start: Schema, steps: readonly PathStep[]): { at: Schema[][] } | { missing: string } {
	let at = alternatives(root, start);
	let walked = '';
	for (const step of steps) {
		if (step.kind === 'field') {
			walked += walked ? `.${step.name}` : step.name;
			const found = at.flatMap((alt) =>
				alt.flatMap((part) => {
					const properties = part.properties;
					const field = isSchema(properties) ? properties[step.name] : undefined;
					return isSchema(field) ? [field] : [];
				}),
			);
			if (!found.length) return { missing: `no field ${walked}` };
			at = found.flatMap((field) => alternatives(root, field));
		} else if (step.kind === 'element') {
			walked += '[]';
			const items = at.flatMap((alt) => alt.flatMap((part) => (isSchema(part.items) ? [part.items] : [])));
			if (!items.length) return { missing: `${walked}: not an array` };
			at = items.flatMap((item) => alternatives(root, item));
		} else {
			walked += `(type=${step.tag})`;
			at = at.filter((alt) =>
				alt.some((part) => {
					const properties = part.properties;
					const type = isSchema(properties) ? properties.type : undefined;
					return isSchema(type) && admits(root, type, step.tag);
				}),
			);
			if (!at.length) return { missing: `no variant ${walked}` };
		}
	}
	return { at };
}

/** Whether `path` (a contract path) holds in `start`; null when it does, else why not. */
export function checkPath(root: Schema, start: Schema, path: string): string | null {
	const { steps, value } = parseContractPath(path);
	const reached = follow(root, start, steps);
	if ('missing' in reached) return reached.missing;
	if (value !== null && !reached.at.some((alt) => alt.some((part) => enumValues(part).includes(value)))) {
		return `no value ${value}`;
	}
	return null;
}

/** The union member for `method`, or null. */
function member(root: Schema, kind: WireKind, method: string): Schema | null {
	const union = pointer(root, `#/definitions/${UNIONS[kind]}`);
	if (!union) return null;
	for (const branch of schemaList(union.oneOf)) {
		const properties = isSchema(branch.properties) ? branch.properties : {};
		const name = isSchema(properties.method) ? properties.method : {};
		if (enumValues(name).includes(method)) return branch;
	}
	return null;
}

/** The `…Response` that answers a `…Params` `$ref`. */
function responseFor(root: Schema, paramsRef: unknown): Schema | null {
	if (typeof paramsRef !== 'string' || !paramsRef.endsWith('Params')) return null;
	const name = paramsRef.slice(paramsRef.lastIndexOf('/') + 1, -'Params'.length) + 'Response';
	const beside = paramsRef.slice(0, paramsRef.lastIndexOf('/') + 1) + name;
	return pointer(root, beside) ?? pointer(root, `#/definitions/${name}`) ?? pointer(root, `#/definitions/v2/${name}`);
}

/** Checks every entry of `contract` against the schema bundle `root`. */
export function checkContract(root: Schema, contract: readonly WireContractEntry[]): CheckLine[] {
	const lines: CheckLine[] = [];
	for (const entry of contract) {
		const { kind, method } = entry;
		const branch = member(root, kind, method);
		if (!branch) {
			lines.push({ ok: false, kind, method, what: 'method', detail: `no ${UNIONS[kind]} ${method}` });
			continue;
		}
		lines.push({ ok: true, kind, method, what: 'method' });
		const properties = isSchema(branch.properties) ? branch.properties : {};
		const paramsNode = isSchema(properties.params) ? properties.params : null;
		for (const path of entry.params) {
			const detail = paramsNode ? checkPath(root, paramsNode, path) : 'no params';
			lines.push({ ok: detail === null, kind, method, what: `params ${path}`, detail: detail ?? undefined });
		}
		if (entry.result !== undefined) {
			const response = responseFor(root, paramsNode?.$ref);
			if (!response) {
				lines.push({ ok: false, kind, method, what: 'result', detail: 'no response schema' });
				continue;
			}
			for (const path of entry.result) {
				const detail = checkPath(root, response, path);
				lines.push({ ok: detail === null, kind, method, what: `result ${path}`, detail: detail ?? undefined });
			}
		}
	}
	return lines;
}

/**
 * The report: a diff-like `- ` line per missing piece, a line per method
 * that holds, and a summary. Paths missing for one cause in one method (a
 * field gone, and so everything below it) are one line with a count, unless
 * `verbose`, which also lists every path that holds.
 */
export function formatReport(lines: readonly CheckLine[], verbose = false): string {
	const out: string[] = [];
	const said = new Map<string, number>();
	for (const line of lines) {
		if (!line.ok) {
			const cause = `${line.kind} ${line.method} ${line.detail ?? 'missing'}`;
			const at = said.get(cause);
			if (at !== undefined && !verbose) {
				const count = Number(/\(and (\d+) more\)$/.exec(out[at] ?? '')?.[1] ?? '0') + 1;
				out[at] = `${(out[at] ?? '').replace(/ \(and \d+ more\)$/, '')} (and ${count} more)`;
			} else {
				said.set(cause, out.length);
				out.push(`- ${line.kind} ${line.method} ${line.what}: ${line.detail ?? 'missing'}`);
			}
		} else if (verbose || line.what === 'method') {
			out.push(`  ${line.kind} ${line.method}${line.what === 'method' ? '' : ` ${line.what}`}`);
		}
	}
	const missing = lines.filter((line) => !line.ok).length;
	const methods = lines.filter((line) => line.what === 'method').length;
	out.push(
		missing
			? `${missing} missing of ${lines.length} checks (${methods} methods)`
			: `all ${lines.length} checks hold (${methods} methods)`,
	);
	return out.join('\n');
}
