/**
 * The plugin's own herdr-core modules, instrumented for the benchmark
 * (`hc-bench.mjs` bundles this with esbuild, `obsidian` stubbed by the test
 * fixture). Nothing here reimplements the seam: the connect sequence is the
 * plugin's `ConnectionCoordinator` driving `createHerdrCoreKind`, transcripts
 * go through `HcTranscriptSource` / `LocalTranscriptSource`, terminal tabs
 * through the kind's `createTerminalSession` on the runtime's terminal link
 * (ADR-0020), and the parser is the Claude
 * format's `reduce`. What is added is only observation: every spawned process
 * and every JSON-RPC call is timestamped.
 */

import { ConnectionCoordinator, endpointOf, type Connection, type ConnectionDriver } from '../../src/connection';
import { createHerdrCoreKind } from '../../src/runtime/herdrCoreKind';
import { spawnHcProcess } from '../../src/hc/spawnProcess';
import type { HcClient } from '../../src/hc/client';
import type { HcSpawn, HcProcess } from '../../src/hc/connection';
import type { HcScope } from '../../src/hc/scope';
import { HcTranscriptSource } from '../../src/hc/transcriptSource';
import { LocalTranscriptSource, type TranscriptSource, type TranscriptStream } from '../../src/native/transcriptSource';
import type { HcTerminalSession } from '../../src/hc/terminalSession';
import { emptyTranscript, reduce } from '../../src/agents/claude/transcript';
import { hcCoreIsWindows } from '../../src/hc/actions';
import { programsToProbe } from '../../src/agents/catalog';
import type { RuntimeConfig } from '../../src/runtimes';
import { performance } from 'node:perf_hooks';

export const now = (): number => performance.now();

// ---------------------------------------------------------------- spawns ----

export interface SpawnRecord {
	id: number;
	label: string;
	argv: string[];
	start: number;
	firstOut: number | null;
	exit: number | null;
	bytesIn: number;
	bytesOut: number;
	/** The first stdout chunk after the last {@link Wire.arm}. */
	armedAt: number | null;
	firstAfterArm: number | null;
	stderr: string;
}

/** Every process the plugin's modules spawn, with byte counts and first-byte times. */
export class Wire {
	readonly spawns: SpawnRecord[] = [];
	private label = 'connect';

	/** Names the spawns that follow, for the table. */
	phase(label: string): void {
		this.label = label;
	}

	spawn(mutate?: (argv: readonly string[]) => readonly string[]): HcSpawn {
		return (argv, env) => {
			const finalArgv = mutate ? mutate(argv) : argv;
			const record: SpawnRecord = {
				id: this.spawns.length + 1,
				label: this.label,
				argv: [...finalArgv],
				start: now(),
				firstOut: null,
				exit: null,
				bytesIn: 0,
				bytesOut: 0,
				armedAt: null,
				firstAfterArm: null,
				stderr: '',
			};
			this.spawns.push(record);
			const child: HcProcess = spawnHcProcess(finalArgv, env);
			child.onStdout((chunk: Uint8Array) => {
				const t = now();
				record.firstOut ??= t;
				if (record.armedAt !== null && record.firstAfterArm === null) record.firstAfterArm = t;
				record.bytesIn += chunk.length;
			});
			child.onStderr((chunk: Uint8Array) => {
				if (record.stderr.length < 4000) record.stderr += Buffer.from(chunk).toString('utf8');
			});
			child.onExit(() => {
				record.exit = now();
			});
			return {
				...child,
				write: (data: Uint8Array) => {
					record.bytesOut += data.length;
					child.write(data);
				},
			};
		};
	}

	/** Starts a first-byte clock on a spawn (the runtime's connection, usually). */
	arm(record: SpawnRecord): void {
		record.armedAt = now();
		record.firstAfterArm = null;
	}
}

// ------------------------------------------------------------------ RPCs ----

export interface RpcRecord {
	method: string;
	sent: number;
	answered: number | null;
	ok: boolean;
	error?: string;
}

/** Wraps a client's `request` and `ping` in place, so every caller is seen. */
function instrumentClient(client: HcClient, rpcs: RpcRecord[], marks: Mark[], t0: number): void {
	const request = client.request.bind(client);
	client.request = <T>(method: string, params?: unknown): Promise<T> => {
		const record: RpcRecord = { method, sent: now(), answered: null, ok: false };
		rpcs.push(record);
		return request<T>(method, params).then(
			(value) => {
				record.answered = now();
				record.ok = true;
				return value;
			},
			(error: unknown) => {
				record.answered = now();
				record.error = error instanceof Error ? error.message : String(error);
				throw error;
			},
		);
	};
	// The coordinator pings, then the stream pings again and gets the live
	// hello back at once; only the first is the handshake.
	const ping = client.ping.bind(client);
	let pinged = false;
	client.ping = () => {
		const first = !pinged;
		pinged = true;
		if (first) marks.push({ at: now() - t0, what: 'ping: spawn + hello sent' });
		return ping().then((hello) => {
			if (first) marks.push({ at: now() - t0, what: `hello answered (core ${hello.version ?? '?'})` });
			return hello;
		});
	};
}

// --------------------------------------------------------------- connect ----

export interface Mark {
	at: number;
	what: string;
}

export interface Connected {
	t0: number;
	marks: Mark[];
	rpcs: RpcRecord[];
	/** The runtime connection's own process (`hc connect` or `ssh -T …`). */
	proc: SpawnRecord;
	connection: Connection<HcClient, HcScope>;
	client: HcClient;
	scope: HcScope;
	coordinator: ConnectionCoordinator<HcClient, HcScope>;
	kind: ReturnType<typeof createHerdrCoreKind>;
	endpoint: ReturnType<typeof endpointOf>;
	events: { at: number; type: string; address: string | null }[];
	dispose(): void;
}

export interface ConnectOptions {
	runtime: RuntimeConfig;
	vaultPath: string;
	vaultName: string;
	wire: Wire;
	/** Rewrites the transport argv (an experiment: `-C`, a cipher, a ControlPath). */
	mutateArgv?: (argv: readonly string[]) => readonly string[];
	/** Waits for the agent probe too (the plugin runs it once primed). */
	probe?: boolean;
	timeoutMs?: number;
}

/**
 * The plugin's connect sequence for one herdr-core runtime: coordinator,
 * discovery, client, scope, ping, subscribe, prime (`doc.get herdr-app`),
 * then the agent catalog's probe, as `src/main.ts` wires it.
 */
export async function connect(options: ConnectOptions): Promise<Connected> {
	const t0 = now();
	const marks: Mark[] = [];
	const rpcs: RpcRecord[] = [];
	const events: Connected['events'] = [];
	const mark = (what: string): void => {
		marks.push({ at: now() - t0, what });
	};
	const spawn = options.wire.spawn(options.mutateArgv);
	let coordinator: ConnectionCoordinator<HcClient, HcScope> | null = null;
	const kind = createHerdrCoreKind({
		extraPath: () => '',
		spawnEnv: () => process.env,
		vaultPath: () => options.vaultPath,
		vaultName: () => options.vaultName,
		onMismatch: () => mark('generation mismatch reported'),
		currentScope: () => coordinator?.current?.scope ?? null,
		spawn,
	});
	const endpoint = endpointOf(options.runtime);
	const base = kind.connection as ConnectionDriver<HcClient, HcScope>;
	let primed!: () => void;
	const primedOnce = new Promise<void>((resolve) => (primed = resolve));
	let failed!: (error: Error) => void;
	const failure = new Promise<never>((_, reject) => (failed = reject));
	const driver: ConnectionDriver<HcClient, HcScope> = {
		...base,
		discover: async (e) => {
			mark('discover started');
			const found = await base.discover(e);
			mark(`discovered${found.binary ? ` ${found.binary.path}` : ''}`);
			return found;
		},
		createClient: (socketPath, e, found) => {
			const client = base.createClient(socketPath, e, found);
			instrumentClient(client, rpcs, marks, t0);
			client.on('snapshot', (_seq, terminals) => mark(`events.subscribe snapshot (${terminals.length} terminals)`));
			client.on('connected', () => mark('connected edge (subscribe acked)'));
			client.on('event', (event) => {
				events.push({ at: now(), type: event.type, address: typeof event.terminal === 'string' ? event.terminal : null });
			});
			return client;
		},
	};
	coordinator = new ConnectionCoordinator<HcClient, HcScope>({
		endpoint: () => endpoint,
		driver: () => driver,
		notice: (message) => mark(`notice: ${message}`),
		errorChanged: (message: string | null) => {
			if (message) {
				mark(`error: ${message}`);
				failed(new Error(message));
			}
		},
		onReplaced: () => undefined,
		onPrimed: () => {
			const scope = coordinator?.current?.scope;
			mark(`primed: agent list available (${scope?.size ?? 0} rows in scope, spaces ${scope?.spacesLoaded ? 'read' : 'not read'})`);
			primed();
		},
	});
	mark('connect()');
	const spawnsBefore = options.wire.spawns.length;
	void coordinator.connect();
	const timeout = new Promise<never>((_, reject) =>
		setTimeout(() => reject(new Error(`connect timed out after ${options.timeoutMs ?? 30000} ms`)), options.timeoutMs ?? 30000),
	);
	await Promise.race([primedOnce, failure, timeout]);
	const connection = coordinator.current as Connection<HcClient, HcScope>;
	if (options.probe) {
		const programs = programsToProbe('herdr-core', { agentProfiles: [] });
		mark(`agent probe started (${programs.length} programs)`);
		const probe = await kind.probeAgents!(connection, programs);
		mark(`agent probe done (${probe.found ? `${probe.found.size} found` : `no answer: ${probe.error ?? ''}`})`);
	}
	return {
		t0,
		marks,
		rpcs,
		proc: options.wire.spawns[spawnsBefore]!,
		connection,
		client: connection.client,
		scope: connection.scope,
		coordinator,
		kind,
		endpoint,
		events,
		dispose: () => {
			coordinator?.dispose();
			// The runtime's terminal link goes with it, not after its idle time.
			void kind.dispose?.();
		},
	};
}

// ------------------------------------------------------------ RPC timing ----

/** One request's round trip, in ms. */
export async function timeRequest(client: HcClient, method: string, params: unknown = {}): Promise<number> {
	const t = now();
	await client.request(method, params);
	return now() - t;
}

export { hcCoreIsWindows };

/** Waits for an event matching `match` that arrives after `since`. */
export function waitEvent(
	connected: Connected,
	match: (event: { type: string; address: string | null }) => boolean,
	since: number,
	timeoutMs = 15000,
): Promise<number> {
	return new Promise((resolve, reject) => {
		const started = now();
		const poll = (): void => {
			const hit = connected.events.find((event) => event.at >= since && match(event));
			if (hit) return resolve(hit.at);
			if (now() - started > timeoutMs) return reject(new Error('event did not come'));
			setTimeout(poll, 2);
		};
		poll();
	});
}

// --------------------------------------------------------- terminal tabs ----

/** What {@link openTab} needs: a kind and the endpoint its tabs are pinned to. */
export interface TabHost {
	kind: ReturnType<typeof createHerdrCoreKind>;
	endpoint: ReturnType<typeof endpointOf>;
}

/**
 * The kind of a runtime that has not connected (yet): a tab restored at
 * startup, before the runtime is up, dials the terminal link itself.
 */
export function coldKind(options: Pick<ConnectOptions, 'runtime' | 'vaultPath' | 'vaultName' | 'wire' | 'mutateArgv'>): TabHost {
	const kind = createHerdrCoreKind({
		extraPath: () => '',
		spawnEnv: () => process.env,
		vaultPath: () => options.vaultPath,
		vaultName: () => options.vaultName,
		onMismatch: () => undefined,
		currentScope: () => null,
		spawn: options.wire.spawn(options.mutateArgv),
	});
	return { kind, endpoint: endpointOf(options.runtime) };
}

/**
 * Waits until the runtime's terminal link, dialled in the background once
 * the runtime connected, has its `hello` answered (the link's own process is
 * the first spawn after the runtime's, and answers first with the `hello`).
 */
export async function linkUp(connected: Connected, wire: Wire, timeoutMs = 20000): Promise<SpawnRecord | null> {
	const started = now();
	const runtime = wire.spawns.indexOf(connected.proc);
	for (;;) {
		const link = wire.spawns.slice(runtime + 1).find((record) => record.firstOut !== null);
		if (link) {
			// The hello reply is the first line; give the decoder its turn.
			await new Promise((resolve) => setTimeout(resolve, 5));
			return link;
		}
		if (now() - started > timeoutMs) return null;
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

/** A terminal tab as the plugin opens one: the kind's own session, on the runtime's terminal link. */
export function openTab(
	connected: TabHost,
	target: string,
	mode: 'control' | 'observe',
): Promise<{ firstFrame: number; firstBytes: number; session: HcTerminalSession; started: number }> {
	const started = now();
	const session = connected.kind.createTerminalSession(
		{ target, mode, cols: 100, rows: 30 },
		connected.endpoint,
	) as unknown as HcTerminalSession;
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('no first frame in 20 s')), 20000);
		session.on('frame', (bytes) => {
			clearTimeout(timer);
			session.consumed(bytes.length);
			resolve({ firstFrame: now() - started, firstBytes: bytes.length, session, started });
		});
		session.on('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		session.start();
	});
}

// ----------------------------------------------------------- transcripts ----

export function rpcSource(connected: Connected): HcTranscriptSource {
	// Exactly as the kind builds it for a remote endpoint (`native.transcripts`).
	const endpoint = { ...connected.endpoint, runtime: { ...connected.endpoint.runtime, target: 'ssh' as const } };
	return connected.kind.native!.transcripts(endpoint, connected.connection) as HcTranscriptSource;
}

/** The same source with other paging (an experiment: fewer, larger reads back from the end). */
export function rpcSourceWith(connected: Connected, options: ConstructorParameters<typeof HcTranscriptSource>[2]): HcTranscriptSource {
	const client = connected.client;
	return new HcTranscriptSource({ request: (method, params) => client.request(method, params) }, connected.scope, options);
}

export function localSource(): LocalTranscriptSource {
	return new LocalTranscriptSource();
}

export interface OpenResult {
	ms: number;
	lines: number;
	skipped: number;
	stream: TranscriptStream;
	delivered: string[];
}

/** The session model's open: `startNearEnd`, first delivery. */
export function openTail(source: TranscriptSource, path: string): Promise<OpenResult> {
	const started = now();
	const delivered: string[] = [];
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('no lines in 120 s')), 120000);
		let stream: TranscriptStream | null = null;
		let first = true;
		const waiters: ((n: number) => void)[] = [];
		stream = source.open(
			path,
			(lines, _restart, _tail, skipped) => {
				delivered.push(...lines);
				if (first) {
					first = false;
					clearTimeout(timer);
					const ms = now() - started;
					const count = lines.length;
					// A source may deliver while it opens (from memory), before `stream` is set.
					queueMicrotask(() => resolve({ ms, lines: count, skipped: skipped ?? 0, stream: stream!, delivered }));
				}
				for (const waiter of waiters.splice(0)) waiter(lines.length);
			},
			{ startNearEnd: true, onProblem: (problem) => problem && reject(new Error(problem)) },
		);
		(stream as unknown as { waitNext: () => Promise<number> }).waitNext = () =>
			new Promise<number>((r) => waiters.push(r));
	});
}

/** Pokes a tail as a `status`/`turn` event would, and times the next delivery. */
export async function kickAndWait(result: OpenResult, local: boolean): Promise<{ ms: number; lines: number }> {
	const started = now();
	const next = (result.stream as unknown as { waitNext: () => Promise<number> }).waitNext();
	// The RPC tail is kicked by events; the local one wakes on its own file watch.
	if (!local) (result.stream as unknown as { kick: () => void }).kick();
	const lines = await Promise.race([
		next,
		new Promise<number>((_, reject) => setTimeout(() => reject(new Error('no follow-up delivery in 30 s')), 30000)),
	]);
	return { ms: now() - started, lines };
}

// ---------------------------------------------------------------- parser ----

/** The Claude format's parser over `lines`, from an empty state. */
export function parse(lines: string[]): { ms: number; turns: number } {
	const started = now();
	const result = reduce(emptyTranscript(), lines);
	const state = (result as { state?: { turns?: unknown[] } }).state;
	return { ms: now() - started, turns: Array.isArray(state?.turns) ? state.turns.length : -1 };
}

/** The suffix a `startNearEnd` open delivers: whole lines from the end until `bytes`. */
export function suffixLines(text: string, bytes = 256 * 1024): string[] {
	const lines = text.split('\n').filter((line) => line !== '');
	let size = 0;
	let at = lines.length;
	while (at > 0 && size < bytes) size += lines[--at]!.length + 1;
	return lines.slice(at);
}
