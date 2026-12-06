/**
 * A fake herdr-core for the managed Codex bootstrap (spec 0.12.0, §8.2): the
 * terminal methods the bootstrap calls, `machine.exec` answering the
 * preflight, and versioned documents (`doc.get`, `doc.set` with `conflict`
 * on a stale version), as hc 0.1.23 has them. Several clients share one
 * core: each gets its own requester and its own view of the terminals,
 * which can lag behind the core's (`frozen`).
 *
 * A server terminal "listens" on its socket when the core is told so; the
 * probe the bootstrap is given asks the core.
 */

import type { Requester } from '../../src/actions';
import { HcError } from '../../src/hc/connection';
import { parseTerminal, type HcTerminal } from '../../src/hc/model';

export interface RawTerminal {
	address: string;
	name: string | null;
	argv: string[];
	cwd: string;
	state: 'live' | 'finished';
	labels: Record<string, string>;
	screen: string;
}

export interface Call {
	client: string;
	method: string;
	params: Record<string, unknown>;
}

export function hcError(method: string, kind: string, message = kind): HcError {
	return new HcError(method, { message, data: { kind } });
}

/** A preflight's stdout for a Linux host with a good Codex. */
export function preflightOutput(fields: Partial<Record<'os' | 'bin' | 'ver' | 'listen' | 'remote' | 'dir' | 'shim', string>> = {}): string {
	const facts = {
		os: 'Linux',
		bin: '/usr/bin/codex',
		ver: 'codex-cli 0.174.0',
		listen: '1',
		remote: '1',
		dir: '/run/user/1000/gjetr/codex',
		...fields,
	};
	return `${Object.entries(facts)
		.map(([key, value]) => `${key}=${value}`)
		.join('\n')}\nok\n`;
}

export class FakeManagedCore {
	readonly terminals = new Map<string, RawTerminal>();
	readonly docs = new Map<string, { value: unknown; version: number }>();
	readonly calls: Call[] = [];
	/** Sockets an App Server answers on. */
	readonly listening = new Set<string>();
	/** Whether a server started from now on answers on its socket. */
	serversListen = true;
	/** What `machine.exec` prints for the preflight. */
	preflight = preflightOutput();
	/** Errors to throw on the next call of a method, in order. */
	readonly failNext = new Map<string, HcError[]>();
	/** How many of the next calls of a method are done as asked and then lose their answer (the caller sees a dropped line). */
	readonly loseAnswer = new Map<string, number>();
	/** Gates the next calls of a method wait on, in order, before they are done: to interleave two clients. */
	readonly holdNext = new Map<string, Promise<void>[]>();
	/** Terminals whose process `terminal.kill` answers for, but which go on running (herdr-core answers a kill after its timeout). */
	readonly stubborn = new Set<string>();
	private next = 1;

	requester(client = 'a'): Requester {
		return <T,>(method: string, params: unknown): Promise<T> => {
			const record = (params ?? {}) as Record<string, unknown>;
			const gate = this.holdNext.get(method)?.shift();
			if (gate) return gate.then(() => this.call<T>(client, method, record));
			return this.call<T>(client, method, record);
		};
	}

	private call<T>(client: string, method: string, record: Record<string, unknown>): Promise<T> {
		this.calls.push({ client, method, params: record });
		const queued = this.failNext.get(method);
		const failure = queued?.shift();
		if (failure) return Promise.reject(failure);
		try {
			const answer = this.answer(method, record) as T;
			const lose = this.loseAnswer.get(method) ?? 0;
			if (lose > 0) {
				this.loseAnswer.set(method, lose - 1);
				return Promise.reject(new Error(`the answer to ${method} was lost`));
			}
			return Promise.resolve(answer);
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
	}

	/** Every terminal as the client's scope would hold it. */
	list(): HcTerminal[] {
		return [...this.terminals.values()].map((raw) => parseTerminal(raw)).filter((t): t is HcTerminal => t !== null);
	}

	/** Adds a terminal as another client (or a crash) left it. */
	add(fields: Partial<RawTerminal> & { labels: Record<string, string> }): RawTerminal {
		const address = fields.address ?? `t${this.next++}`;
		const raw: RawTerminal = { name: null, argv: [], cwd: '/', state: 'live', screen: '', ...fields, address };
		this.terminals.set(address, raw);
		return raw;
	}

	/** The App Server in `address` ends (as a crash, or the user's kill from elsewhere). */
	finish(address: string): void {
		const raw = this.terminals.get(address);
		if (raw) raw.state = 'finished';
		const socket = raw?.labels['gjetr.codex.sock'];
		if (socket) this.listening.delete(socket);
	}

	private find(ref: unknown): RawTerminal | undefined {
		if (typeof ref !== 'string') return undefined;
		return this.terminals.get(ref) ?? [...this.terminals.values()].find((raw) => raw.name === ref);
	}

	private answer(method: string, params: Record<string, unknown>): unknown {
		switch (method) {
			case 'machine.exec':
				return { code: 0, stdout: Buffer.from(this.preflight).toString('base64') };
			case 'terminal.run': {
				const name = typeof params.name === 'string' ? params.name : null;
				if (name && [...this.terminals.values()].some((raw) => raw.name === name)) {
					throw hcError(method, 'name_taken', `a terminal named ${name} exists`);
				}
				const raw = this.add({
					name,
					argv: Array.isArray(params.argv) ? (params.argv as string[]) : [],
					cwd: typeof params.cwd === 'string' ? params.cwd : '/',
					labels: { ...((params.labels as Record<string, string> | undefined) ?? {}) },
				});
				const socket = raw.labels['gjetr.codex.sock'];
				if (socket && this.serversListen) this.listening.add(socket);
				return { ...raw };
			}
			case 'terminal.label': {
				const raw = this.find(params.terminal);
				if (!raw) throw hcError(method, 'not_found');
				for (const [key, value] of Object.entries(params.labels as Record<string, string>)) {
					if (value === '') delete raw.labels[key];
					else raw.labels[key] = value;
				}
				return { ...raw };
			}
			case 'terminal.get': {
				const raw = this.find(params.terminal);
				if (!raw) throw hcError(method, 'not_found');
				return { ...raw };
			}
			case 'terminal.read': {
				const raw = this.find(params.terminal);
				if (!raw) throw hcError(method, 'not_found');
				return { text: raw.screen, complete: true, how: 'history' };
			}
			case 'terminal.kill': {
				const raw = this.find(params.terminal);
				if (!raw) throw hcError(method, 'not_found');
				if (raw.state === 'finished') throw hcError(method, 'finished');
				if (!this.stubborn.has(raw.address)) this.finish(raw.address);
				return { ...raw };
			}
			case 'terminal.rm': {
				const raw = this.find(params.terminal);
				if (!raw) throw hcError(method, 'not_found');
				if (raw.state === 'live') throw hcError(method, 'live');
				this.terminals.delete(raw.address);
				return { removed: raw.address };
			}
			case 'doc.get': {
				const doc = this.docs.get(String(params.name));
				return doc ? { name: params.name, value: doc.value, version: doc.version } : null;
			}
			case 'doc.set': {
				const name = String(params.name);
				const doc = this.docs.get(name);
				const current = doc?.version ?? 0;
				if (params.version !== undefined && params.version !== current) throw hcError(method, 'conflict');
				const version = current + 1;
				this.docs.set(name, { value: params.value, version });
				return { name, version };
			}
			default:
				throw hcError(method, 'unknown_method');
		}
	}

	/** The methods called, in order, by one client or all. */
	methods(client?: string): string[] {
		return this.calls.filter((call) => client === undefined || call.client === client).map((call) => call.method);
	}
}
