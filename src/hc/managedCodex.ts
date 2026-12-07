/**
 * Managed Codex on herdr-core (spec 0.12.0, §7, §8, §21.1): the hidden App
 * Server terminal and the TUI terminal of each binding, started, committed
 * and stopped over hc, and the bindings of one scope read back off the
 * core's terminals. The pure rules (labels, names, argv, scope key, platform
 * rule, preflight) are `../codex/managed.ts`; the conversation and its link
 * are the Codex module's, which calls in here at the steps below.
 *
 * **Start (§21.1, first message is the start).**
 *
 * 1. {@link HcManagedCodex.start}: the preflight, then the server terminal
 *    under `gjetr-codex-<id8>`, labelled with binding, role, scope key,
 *    generation, socket and program, but no thread and no `herdr.space`; then
 *    the socket is tried until it answers, at most {@link SERVER_WAIT_MS}.
 *    The start is **uncommitted**: only this client knows it.
 * 2. The first message: the agent writes its permit in the input lease
 *    (E2), then sends the thread's start and its first turn on one link.
 *    Once that turn has started it calls {@link HcManagedCodex.commit} (the
 *    thread label on the server, the commit point; the lease is there
 *    already) and
 *    {@link HcManagedCodex.startTui}: `codex resume --remote` on the same
 *    socket and thread, named `gjetr-codex-<id8>-t`, so `name_taken` keeps a
 *    second client from starting a second TUI.
 * 3. No permit, no confirmation for the new thread, or the App Server gone
 *    before the first turn: {@link HcManagedCodex.abort} removes the server
 *    terminal and the binding's lease, and the user reads {@link NOT_CONFIRMED}. No thread is left behind
 *    (measured: a thread without turns leaves no file).
 *
 * **Bindings (§7 rules 1, 2, 3, 7).** {@link collectManagedBindings} sits
 * beside the scope filter rather than in it: the server terminal has no
 * `herdr.space`, so `inHcScope` would drop it in a space scope. Every
 * terminal labelled with a binding whose scope key is this client's is
 * read, and a binding counts only when it verifies.
 *
 * No Node, no Obsidian: the requester, the terminals, the probe and the
 * clock are injected.
 */

import type { Requester } from '../actions';
import {
	commitLabels,
	firstLabels,
	MANAGED_AGENT,
	NOT_CONFIRMED,
	CODEX_UPDATED,
	newBindingId,
	parsePreflight,
	PREFLIGHT_SCRIPT,
	preflightArgs,
	readCodexLabels,
	serverArgv,
	serverLabels,
	serverTerminalName,
	socketPath,
	socketPathIssue,
	tuiArgv,
	tuiLabels,
	tuiTerminalName,
	UNFINISHED_GRACE_MS,
	type CodexLabels,
	type ManagedBinding,
	type PreflightResult,
} from '../codex/managed';
import { base64Bytes, utf8Text } from '../bytes';
import { MANAGED_CALL_MS, withDeadline } from './callDeadline';
import { HcError } from './connection';
import { isFederated, LABEL_AGENT, LABEL_SEEN, LABEL_SPACE, parseTerminal, type HcTerminal } from './model';
import { describeHcError } from './wire';

export { NOT_CONFIRMED, CODEX_UPDATED };

/** How long a new App Server is given to answer on its socket (§8.2). */
export const SERVER_WAIT_MS = 10_000;
/** The pause between two tries of the socket. */
export const SERVER_POLL_MS = 200;
/** `machine.exec`'s own timeout for the preflight, in seconds: it runs Codex three times. */
export const PREFLIGHT_TIMEOUT_S = 40;
/** How long `terminal.rm` is retried while a killed terminal is still `live`. */
export const MANAGED_RM_RETRY_MS = 2_000;
const RM_POLL_MS = 100;
/** Lines of a failed server's screen shown with the failure. */
const TAIL_LINES = 12;

// ---------------------------------------------------------------------------
// Scope key and bindings

/** What the scope key reads of the herdr-core scope (`HcScope` and the actions' view of it). */
export interface ManagedScopeView {
	readonly space: { id: string; name: string | null } | null;
	readonly workspaceId?: string | null;
	readonly missingBinding?: string | null;
}

/**
 * This client's scope key (§7 rule 1): `space:<id>` for a space, `cwd:<root>`
 * for the cwd rule, null for a space the core lacks, a scope not read yet, or
 * none. Null shows no binding and starts nothing.
 */
export function hcScopeKey(scope: ManagedScopeView | null): string | null {
	if (!scope || scope.missingBinding) return null;
	if (scope.space) return scope.space.id ? `space:${scope.space.id}` : null;
	const root = scope.workspaceId;
	return root ? `cwd:${root}` : null;
}

/** A binding as read off the core, with what its rows need to know of its terminals. */
export interface CollectedBinding extends ManagedBinding {
	server: string;
	/** Whether the App Server's terminal still runs; false is "App Server stopped" (§8.3). */
	serverRunning: boolean;
}

/** A Codex terminal labelled with a binding that does not verify: an ordinary Codex terminal, with the reason. */
export interface UnverifiedTerminal {
	address: string;
	bindingId: string;
	reason: string;
}

/** A server terminal in this scope whose thread was never written: a start a crash left (§8.2). */
export interface UnfinishedStart {
	address: string;
	bindingId: string;
	/** The thread its first message went to (`gjetr.codex.first`), when the start got that far. */
	first?: string;
}

export interface CollectedBindings {
	bindings: CollectedBinding[];
	unverified: UnverifiedTerminal[];
	unfinished: UnfinishedStart[];
	/** When the first start still in its grace (another Obsidian's, perhaps under way) leaves it, on the clock; absent when none is. */
	graceEnds?: number;
}

export interface CollectOptions {
	/**
	 * The platform rule's answer for this client (`managedPlatform`); a reason
	 * makes every binding unverified, and lists unfinished starts for Remove
	 * only: without their first thread, and with no grace to wake for.
	 */
	platformIssue?: string | null;
	/** Starts this client holds and has not committed: not unfinished, only not visible yet. */
	inFlight?: ReadonlySet<string>;
	/**
	 * The time now (epoch ms): a server without a thread that started less
	 * than {@link UNFINISHED_GRACE_MS} ago may be another Obsidian's start in
	 * progress, and is not listed as unfinished yet. Without it, every one is.
	 */
	now?: number;
}

interface Labelled {
	terminal: HcTerminal;
	codex: CodexLabels;
}

/**
 * The bindings of one scope (§7 rules 1, 2 and 7), from every terminal on
 * the core. A binding is verified when its scope key is this client's, there
 * is exactly one server terminal with its id on the whole core, that server
 * has the role, the thread and the same scope key, and the platform rule
 * holds. A live TUI terminal of it counts when it names the same thread,
 * scope and generation; without one the server alone stands for the row
 * (rule 2). Federated terminals are another core's. A scope key of null
 * gives nothing.
 */
export function collectManagedBindings(
	terminals: readonly HcTerminal[],
	scope: string | null,
	endpointId: string,
	options: CollectOptions = {},
): CollectedBindings {
	const out: CollectedBindings = { bindings: [], unverified: [], unfinished: [] };
	if (!scope) return out;
	const byBinding = new Map<string, Labelled[]>();
	for (const terminal of terminals) {
		if (isFederated(terminal.address)) continue;
		const codex = readCodexLabels(terminal.labels);
		if (!codex) continue;
		const list = byBinding.get(codex.bindingId) ?? [];
		list.push({ terminal, codex });
		byBinding.set(codex.bindingId, list);
	}
	for (const [bindingId, labelled] of byBinding) {
		const mine = labelled.filter((entry) => entry.codex.scope === scope);
		if (mine.length === 0) continue;
		// The newest generation's server is the binding's: an older one is a restart's leftover, ended before the new one ran.
		const servers = newestServers(labelled.filter((entry) => entry.codex.role === 'server'));
		const tuis = mine.filter((entry) => entry.codex.role === 'tui' && entry.terminal.state !== 'finished');
		const refuse = (reason: string): void => {
			for (const entry of tuis) out.unverified.push({ address: entry.terminal.address, bindingId, reason });
		};
		if (servers.length !== 1) {
			refuse(servers.length === 0 ? 'its App Server is gone' : 'more than one App Server claims this agent');
			continue;
		}
		const server = servers[0] as Labelled;
		if (server.codex.scope !== scope) {
			refuse('its App Server was started for another vault');
			continue;
		}
		// A client the platform rule refuses recovers no start (§8.1): its unfinished starts are listed for Remove only,
		// without the first message's thread anything could commit them from. It still wakes when a young one's grace
		// ends, or a start abandoned while young would never be offered for Remove on a quiet core.
		const platformIssue = options.platformIssue ?? null;
		const thread = server.codex.thread;
		if (!thread) {
			const startedAt = server.codex.startedAt;
			const young = options.now !== undefined && startedAt !== null && options.now - startedAt < UNFINISHED_GRACE_MS;
			if (!options.inFlight?.has(bindingId)) {
				if (!young) {
					const first = platformIssue === null ? server.codex.first : null;
					out.unfinished.push({ address: server.terminal.address, bindingId, ...(first ? { first } : {}) });
				} else if (startedAt !== null) {
					out.graceEnds = Math.min(out.graceEnds ?? Number.POSITIVE_INFINITY, startedAt + UNFINISHED_GRACE_MS);
				}
			}
			refuse(platformIssue ?? 'its App Server has no thread yet');
			continue;
		}
		if (platformIssue !== null) {
			refuse(platformIssue);
			continue;
		}
		const { generation, socket, bin, version } = server.codex;
		if (generation === null || !socket || !bin || !version) {
			refuse('its App Server is missing its labels');
			continue;
		}
		let tui: string | null = null;
		for (const entry of tuis) {
			if (entry.codex.thread !== thread) {
				out.unverified.push({ address: entry.terminal.address, bindingId, reason: 'its TUI names another thread' });
			} else if (entry.codex.generation !== generation) {
				out.unverified.push({ address: entry.terminal.address, bindingId, reason: 'its TUI belongs to an earlier App Server' });
			} else if (tui === null) {
				tui = entry.terminal.address;
			} else {
				out.unverified.push({ address: entry.terminal.address, bindingId, reason: 'another TUI runs this agent already' });
			}
		}
		out.bindings.push({
			session: { agent: MANAGED_AGENT, endpointId, scope, bindingId, sessionId: thread, generation },
			socket,
			codex: { path: bin, version },
			server: server.terminal.address,
			tui,
			serverRunning: server.terminal.state !== 'finished',
		});
	}
	return out;
}

/**
 * A binding's server terminals of its newest generation (§8.3): a restart
 * runs the new server before it removes the old, ended one, so an older
 * generation's server may stand beside it for a moment, or for good when the
 * restarting client went away. Two of the newest generation are two claims.
 */
function newestServers(servers: readonly Labelled[]): Labelled[] {
	const newest = Math.max(...servers.map((entry) => entry.codex.generation ?? 0));
	return servers.filter((entry) => (entry.codex.generation ?? 0) === newest);
}

// ---------------------------------------------------------------------------
// The input lease, as this module needs it

/**
 * What the bootstrap needs of the input lease (§10.1), which
 * `./leaseStore.ts` keeps in an hc document. A placeholder seam: the lease
 * store is built beside this. `create` writes the lease with Native as owner
 * and this client as holder; `remove` drops the binding's lease. Either may
 * fail: a lease that could not be written leaves the owner unknown, and the
 * start goes on (§8.2).
 */
export interface ManagedLeaseSeam {
	/** Makes the binding's entry where it has none; an entry there is left as it is. */
	create(binding: ManagedBinding): Promise<void>;
	/** Drops the binding's entry; with `only`, while it is still an uncommitted start's own (§21.1). */
	remove(binding: ManagedBinding, only?: { intentId: string | null }): Promise<void>;
	/**
	 * A restart's new generation (§8.3): the old `pending` goes once the old
	 * server is confirmed ended. Rejects when the binding has a lease that did
	 * not move: then no TUI of the new generation starts (§21.2).
	 */
	advance?(binding: ManagedBinding, oldServerEnded: boolean): Promise<void>;
}

/** Why no TUI starts while an earlier generation's TUI holds the name (§21.2). */
export const EARLIER_TUI_OPEN = "The terminal of this agent's earlier App Server is still open. Close it, then open the terminal again.";

/** Why a restart started nothing: another window restarted the agent first (§8.2). */
export const RESTARTED_ELSEWHERE = 'another window restarted this agent';

/** What "Restart" did (§8.3). */
export type ManagedRestart =
	| { ok: true; tui: ManagedTui }
	| { ok: false; reason: string };

// ---------------------------------------------------------------------------
// The bootstrap

export interface HcManagedCodexOptions {
	/** The connection's requester, or null while there is none. */
	send(): Requester | null;
	/** Every terminal on the core as last reported (`HcScope.terminals`). */
	terminals(): readonly HcTerminal[];
	/** Resolves once the App Server answers on `socket` (run by `codex`); rejects while it does not. */
	probe(socket: string, codex: string): Promise<void>;
	sleep(ms: number): Promise<void>;
	now(): number;
	lease?: ManagedLeaseSeam;
	/** A fresh binding id; `newBindingId` when left out. */
	newBindingId?: () => string;
	serverWaitMs?: number;
	/** How long each call to the core is waited for ({@link MANAGED_CALL_MS}); the preflight's gets its own timeout on top. */
	callDeadlineMs?: number;
}

export interface ManagedStartRequest {
	/** The agent's folder on the core's host. */
	cwd: string;
	/** This client's scope key ({@link hcScopeKey}). */
	scope: string;
	endpointId: string;
	/** The catalog entry's program; `codex` when absent. */
	program?: string;
}

export type ManagedStart =
	| {
			ok: true;
			/** Uncommitted: no thread (`session.sessionId` is empty) and no TUI yet. */
			binding: ManagedBinding;
			/** {@link UNTESTED_VERSION} for a version phase S did not run, else null. */
			note: string | null;
	  }
	| { ok: false; reason: string };

export type ManagedTui =
	| {
			ok: true;
			address: string;
			/** False when another client (or an earlier call) had started it already. */
			started: boolean;
	  }
	| { ok: false; reason: string };

export interface ManagedCommit {
	ok: boolean;
	/** Why the thread label was not written; set when `ok` is false. */
	reason?: string;
	/** Whether the input lease was written; false leaves the owner unknown (§8.2). */
	leaseWritten: boolean;
}

/** Where the TUI goes: the agent's folder, and the space its row belongs to. */
export interface TuiPlacement {
	cwd: string;
	space: { id: string } | null;
}

/** The managed agents one herdr-core connection starts and stops. */
export class HcManagedCodex {
	/** Starts this client made and has not committed, by binding id. */
	private readonly pending = new Map<string, ManagedBinding>();
	/**
	 * The connection's last preflight answer (its program, as the + menu
	 * starts it), for the menu and the settings' agent table. An agent's own
	 * check of its program, for its TUI or a restart, is never this one.
	 */
	lastPreflight: PreflightResult | null = null;

	constructor(private readonly options: HcManagedCodexOptions) {}

	/** Binding ids of this client's uncommitted starts. */
	inFlight(): ReadonlySet<string> {
		return new Set(this.pending.keys());
	}

	/** This scope's bindings as the core has them now (§7). */
	bindings(scope: string | null, endpointId: string, platformIssue: string | null = null): CollectedBindings {
		return collectManagedBindings(this.options.terminals(), scope, endpointId, {
			platformIssue,
			inFlight: this.inFlight(),
			now: this.options.now(),
		});
	}

	/** The connection's requester, every call with its deadline: an answer that never comes ends the step, not the start's wait (§21.1). */
	private requester(): Requester {
		const send = this.options.send();
		if (!send) throw new Error('not connected to herdr-core');
		const ms = this.options.callDeadlineMs ?? MANAGED_CALL_MS;
		return withDeadline(send, (method) => (method === 'machine.exec' ? PREFLIGHT_TIMEOUT_S * 1000 + ms : ms));
	}

	/**
	 * The connection's preflight (§8.1), asked once it comes up from the
	 * vault's folder: its answer is {@link lastPreflight}, the only one that
	 * decides the menu. A start's own check, in its own folder, refuses that
	 * start alone. An answer that lands once `current` says the connection it
	 * was asked on is gone is returned and not kept.
	 */
	async preflight(cwd: string, program = MANAGED_AGENT, current: () => boolean = () => true): Promise<PreflightResult> {
		const result = await this.check(cwd, program);
		if (current()) this.lastPreflight = result;
		return result;
	}

	/** The preflight (§8.1), over one `machine.exec`; asked again before every start of a server or a TUI. */
	private async check(cwd: string, program: string): Promise<PreflightResult> {
		let result: PreflightResult;
		try {
			const answer = await this.requester()<{ stdout?: unknown; truncated?: boolean; timed_out?: boolean } | null>(
				'machine.exec',
				{ argv: ['sh', '-c', PREFLIGHT_SCRIPT, ...preflightArgs(cwd, program)], timeout: PREFLIGHT_TIMEOUT_S },
			);
			result =
				!answer || answer.truncated || answer.timed_out || typeof answer.stdout !== 'string'
					? { ok: false, reason: 'the check on the agent host did not finish' }
					: parsePreflight(utf8Text(base64Bytes(answer.stdout)), program);
		} catch (error) {
			result = { ok: false, reason: `the check on the agent host failed: ${describeHcError(error)}` };
		}
		return result;
	}

	/**
	 * Step 1 of the start: the preflight, the server terminal, and the wait
	 * for its socket. Nothing is left on the core when it fails.
	 */
	async start(request: ManagedStartRequest): Promise<ManagedStart> {
		if (!request.scope) return { ok: false, reason: 'this vault has no scope on herdr-core yet' };
		const program = request.program?.trim() || MANAGED_AGENT;
		const checked = await this.check(request.cwd, program);
		if (!checked.ok) return { ok: false, reason: checked.reason };
		let send: Requester;
		try {
			send = this.requester();
		} catch (error) {
			return { ok: false, reason: describeHcError(error) };
		}
		const mint = this.options.newBindingId ?? newBindingId;
		for (let attempt = 0; ; attempt++) {
			const bindingId = mint();
			const generation = 1;
			const socket = socketPath(checked.dir, bindingId, generation);
			const issue = socketPathIssue(socket);
			if (issue) return { ok: false, reason: issue };
			const codex = { path: checked.codex, version: checked.version };
			let address: string;
			try {
				const result = await send<unknown>('terminal.run', {
					argv: serverArgv(checked.dir, codex.path, bindingId, generation),
					cwd: request.cwd,
					name: serverTerminalName(bindingId),
					labels: serverLabels({ bindingId, scope: request.scope, generation, socket, codex, startedAt: this.options.now() }),
				});
				address = parseTerminal(result)?.address ?? '';
				if (!address) throw new Error('herdr-core answered without a terminal address');
			} catch (error) {
				// Two bindings whose ids share eight characters: a fresh id once.
				if (error instanceof HcError && error.kind === 'name_taken' && attempt === 0) continue;
				return { ok: false, reason: `the App Server did not start: ${describeHcError(error)}` };
			}
			const binding: ManagedBinding = {
				session: { agent: MANAGED_AGENT, endpointId: request.endpointId, scope: request.scope, bindingId, sessionId: '', generation },
				socket,
				codex,
				server: address,
				tui: null,
			};
			this.pending.set(bindingId, binding);
			const failure = await this.waitForServer(address, socket, codex.path);
			if (failure !== null) {
				this.pending.delete(bindingId);
				await this.killAndRemove(send, address).catch(() => undefined);
				return { ok: false, reason: failure };
			}
			return { ok: true, binding, note: checked.note };
		}
	}

	/**
	 * Tries the socket until it answers. Null when it did; otherwise what the
	 * user reads, with the end of the server's screen, which is where Codex
	 * says why it did not listen. A server terminal that has finished is not
	 * waited for.
	 */
	private async waitForServer(address: string, socket: string, codex: string): Promise<string | null> {
		const waitMs = this.options.serverWaitMs ?? SERVER_WAIT_MS;
		const deadline = this.options.now() + waitMs;
		let ended = false;
		for (;;) {
			try {
				await this.options.probe(socket, codex);
				return null;
			} catch {
				// Not listening yet.
			}
			const record = this.options.terminals().find((terminal) => terminal.address === address);
			if (record?.state === 'finished') {
				ended = true;
				break;
			}
			if (this.options.now() >= deadline) break;
			await this.options.sleep(SERVER_POLL_MS);
		}
		const tail = await this.readTail(address);
		const head = ended
			? "Codex's App Server ended before it answered."
			: `Codex's App Server did not answer within ${Math.round(waitMs / 1000)} s.`;
		return tail ? `${head} It said: ${tail}` : head;
	}

	/** The end of a terminal's screen, as one line; empty when it cannot be read. */
	private async readTail(address: string): Promise<string> {
		try {
			const result = await this.requester()<{ text?: unknown } | null>('terminal.read', { terminal: address, lines: TAIL_LINES });
			const text = typeof result?.text === 'string' ? result.text : '';
			return text
				.split('\n')
				.map((line) => line.trim())
				.filter((line) => line.length > 0)
				.slice(-TAIL_LINES)
				.join(' ');
		} catch {
			return '';
		}
	}

	/**
	 * The commit point (§21.1): the thread label on the server terminal, once
	 * the first turn has started. From here every client sees the binding.
	 * Then the input lease, best effort: a lease that could not be written
	 * leaves the owner unknown, and the start goes on (§8.2).
	 */
	async commit(binding: ManagedBinding, threadId: string): Promise<ManagedCommit> {
		if (!binding.server) return { ok: false, reason: 'the agent has no App Server', leaseWritten: false };
		try {
			await this.requester()('terminal.label', { terminal: binding.server, labels: commitLabels(threadId) });
		} catch (error) {
			return { ok: false, reason: `the thread could not be recorded: ${describeHcError(error)}`, leaseWritten: false };
		}
		binding.session.sessionId = threadId;
		this.pending.delete(binding.session.bindingId);
		let leaseWritten = false;
		if (this.options.lease) {
			try {
				await this.options.lease.create(binding);
				leaseWritten = true;
			} catch {
				// The owner stays unknown: Native does not write, the terminal works (§10.1).
			}
		}
		return { ok: true, leaseWritten };
	}

	/**
	 * Starts the TUI on the binding's socket and thread (§8.2, §21.1), after
	 * a fresh preflight: the same program as the server, at the version the
	 * server started with, or nothing (§8.3). A live TUI of the binding
	 * already there is taken as it is; a finished one under the name is
	 * removed first. `name_taken` means another client started it between
	 * our look and the call. `permitted` is the generation the terminal's
	 * input was taken at (the binding's now when left out): a binding that
	 * is past it by the run starts no TUI (§21.2).
	 */
	async startTui(binding: ManagedBinding, placement: TuiPlacement, permitted?: number): Promise<ManagedTui> {
		const thread = binding.session.sessionId;
		if (!thread) return { ok: false, reason: 'the agent has no thread yet' };
		const bindingId = binding.session.bindingId;
		const name = tuiTerminalName(bindingId);
		const generation = permitted ?? binding.session.generation;
		if (binding.session.generation !== generation) return { ok: false, reason: RESTARTED_ELSEWHERE };
		const running = this.liveTui(bindingId, name, (gen) => gen === generation);
		if (running) {
			binding.tui = running;
			return { ok: true, address: running, started: false };
		}
		// The name is one for every generation: an earlier App Server's TUI is never this one's (§21.2).
		if (this.liveTui(bindingId, name, (gen) => gen !== generation)) return { ok: false, reason: EARLIER_TUI_OPEN };
		const checked = await this.check(placement.cwd, binding.codex.path);
		if (!checked.ok) return { ok: false, reason: checked.reason };
		// A restart seen while the check ran: this TUI was asked for, and its input taken, at the generation before (§21.2).
		if (binding.session.generation !== generation) return { ok: false, reason: RESTARTED_ELSEWHERE };
		if (checked.codex !== binding.codex.path || checked.version !== binding.codex.version) {
			return { ok: false, reason: CODEX_UPDATED };
		}
		let send: Requester;
		try {
			send = this.requester();
		} catch (error) {
			return { ok: false, reason: describeHcError(error) };
		}
		const stale = this.options.terminals().find((terminal) => terminal.name === name && terminal.state === 'finished');
		if (stale) await send('terminal.rm', { terminal: stale.address }).catch(() => undefined);
		// Checked again right before the run: a restart taken in while the ended TUI went would give this TUI its socket and labels.
		if (binding.session.generation !== generation) return { ok: false, reason: RESTARTED_ELSEWHERE };
		const labels: Record<string, string> = {
			[LABEL_SEEN]: '0',
			[LABEL_AGENT]: MANAGED_AGENT,
			...(placement.space ? { [LABEL_SPACE]: placement.space.id } : {}),
			...tuiLabels(binding),
		};
		try {
			const result = await send<unknown>('terminal.run', {
				argv: tuiArgv(binding.codex.path, binding.socket, thread),
				cwd: placement.cwd,
				name,
				labels,
			});
			const address = parseTerminal(result)?.address ?? '';
			if (!address) throw new Error('herdr-core answered without a terminal address');
			binding.tui = address;
			return { ok: true, address, started: true };
		} catch (error) {
			if (error instanceof HcError && error.kind === 'name_taken') {
				const other = await this.findLiveTui(send, bindingId, name, generation);
				if (other) {
					binding.tui = other;
					return { ok: true, address: other, started: false };
				}
				return { ok: false, reason: `another terminal is called ${name}` };
			}
			return { ok: false, reason: `the terminal did not start: ${describeHcError(error)}` };
		}
	}

	/**
	 * After the first turn has started: the commit, then the TUI. A TUI that
	 * did not start leaves the server standing for the row (§7 rule 2), and
	 * "Open in terminal" tries again.
	 */
	async afterFirstTurn(
		binding: ManagedBinding,
		threadId: string,
		placement: TuiPlacement,
	): Promise<{ commit: ManagedCommit; tui: ManagedTui | null }> {
		const commit = await this.commit(binding, threadId);
		if (!commit.ok) return { commit, tui: null };
		return { commit, tui: await this.startTui(binding, placement) };
	}

	/**
	 * An uncommitted start ends (§21.1): no confirmation for the new thread,
	 * or the App Server died before the first turn. The server terminal goes;
	 * the draft stays with the caller, which tells the user {@link NOT_CONFIRMED}.
	 */
	async abort(binding: ManagedBinding, intentId: string | null = null): Promise<void> {
		this.pending.delete(binding.session.bindingId);
		if (binding.server && this.options.send()) await this.killAndRemove(this.requester(), binding.server).catch(() => undefined);
		// The first message's permit, written before any byte went (E2): nothing it permitted ran. Only while the entry is still the start's.
		await this.options.lease?.remove(binding, { intentId }).catch(() => undefined);
	}

	/**
	 * The thread the first message goes to, on the server, beside its first turn
	 * (`gjetr.codex.first`, §21.1): not the commit point, only
	 * what a later read of the core commits from on Codex's word that the
	 * thread has a turn, once this client is gone.
	 */
	async mark(binding: ManagedBinding, threadId: string): Promise<void> {
		if (!binding.server) return;
		await this.requester()('terminal.label', { terminal: binding.server, labels: firstLabels(threadId) });
	}

	/**
	 * Removes a server terminal a crashed start left behind ("Unfinished
	 * managed start", §8.2). Only one without a thread: a committed binding
	 * is ended with {@link terminate}. The labels are read from the core
	 * right before the kill, not from the local copy, which may not have
	 * heard yet that another window just committed it.
	 */
	async removeUnfinished(address: string): Promise<boolean> {
		const unfinished = (record: HcTerminal | null | undefined): boolean => {
			const codex = readCodexLabels(record?.labels);
			return !!record && !!codex && codex.role === 'server' && !codex.thread;
		};
		if (!unfinished(this.options.terminals().find((terminal) => terminal.address === address))) return false;
		const send = this.requester();
		let now: HcTerminal | null;
		try {
			now = parseTerminal(await send<unknown>('terminal.get', { terminal: address }));
		} catch (error) {
			// Gone already: nothing for Remove to do.
			if (error instanceof HcError && error.kind === 'not_found') return false;
			throw error;
		}
		if (!unfinished(now)) return false;
		await this.killAndRemove(send, address);
		return true;
	}

	/**
	 * "Restart" (§8.3) from the generation `binding` has when it is asked:
	 * only that generation and older ones are this restart's to end. Another
	 * window's newer generation, seen once the preflight answered, makes it
	 * start nothing and stop nothing: the caller follows that one (§8.2).
	 * The old generation's TUI goes and its server is ended; a new server
	 * starts with `gen+1` on a new socket under the next generation's name,
	 * labelled with the same thread from the start (it is no new start:
	 * nothing is uncommitted); only once it runs is the old server removed,
	 * so a new server that does not start leaves the row and its Restart as
	 * they were. Then the lease moves to the new generation, its old
	 * `pending` dropped only when every old server is confirmed ended
	 * (removed, since herdr-core may answer a kill before the process is
	 * gone); and only once the lease moved, a new TUI on the same thread: the
	 * lease, the server and the TUI share one generation (§21.2). `binding`
	 * is updated in place. The thread is never made anew: reopening it is the
	 * conversation's resume.
	 */
	async restart(binding: ManagedBinding, placement: TuiPlacement): Promise<ManagedRestart> {
		const thread = binding.session.sessionId;
		if (!thread) return { ok: false, reason: 'the agent has no thread yet' };
		const bindingId = binding.session.bindingId;
		const from = binding.session.generation;
		const ours = (gen: number): boolean => gen <= from;
		const checked = await this.check(placement.cwd, binding.codex.path);
		if (!checked.ok) return { ok: false, reason: checked.reason };
		if (this.newestGeneration(bindingId) > from) return { ok: false, reason: RESTARTED_ELSEWHERE };
		let send: Requester;
		try {
			send = this.requester();
		} catch (error) {
			return { ok: false, reason: describeHcError(error) };
		}
		const generation = from + 1;
		const socket = socketPath(checked.dir, bindingId, generation);
		const issue = socketPathIssue(socket);
		if (issue) return { ok: false, reason: issue };
		// This restart's own old generation: its TUI's name is freed, and its server is ended. Its server stands for the row.
		const old = this.serversOf(bindingId, ours);
		try {
			const tuis = new Set<string>();
			if (binding.tui && this.generationOf(binding.tui) <= from) tuis.add(binding.tui);
			const live = this.liveTui(bindingId, tuiTerminalName(bindingId), ours);
			if (live) tuis.add(live);
			for (const address of tuis) await this.killAndRemove(send, address);
			binding.tui = null;
			for (const address of old) await this.kill(send, address);
		} catch (error) {
			return { ok: false, reason: `the old App Server could not be stopped: ${describeHcError(error)}` };
		}
		const codex = { path: checked.codex, version: checked.version };
		let address: string;
		try {
			const result = await send<unknown>('terminal.run', {
				argv: serverArgv(checked.dir, codex.path, bindingId, generation),
				cwd: placement.cwd,
				name: serverTerminalName(bindingId, generation),
				labels: {
					...serverLabels({ bindingId, scope: binding.session.scope, generation, socket, codex, startedAt: this.options.now() }),
					...commitLabels(thread),
				},
			});
			address = parseTerminal(result)?.address ?? '';
			if (!address) throw new Error('herdr-core answered without a terminal address');
		} catch (error) {
			// Another client is restarting it: start nothing, and follow its generation (§8.2).
			if (error instanceof HcError && error.kind === 'name_taken') return { ok: false, reason: RESTARTED_ELSEWHERE };
			return { ok: false, reason: `the App Server did not start: ${describeHcError(error)}` };
		}
		binding.server = address;
		binding.socket = socket;
		binding.codex = codex;
		binding.session.generation = generation;
		// Confirmed ended only once removed: a kill herdr-core answered after its timeout may have left the process running.
		let oldEnded = true;
		for (const ended of old) {
			try {
				await this.killAndRemove(send, ended);
			} catch {
				oldEnded = false;
			}
		}
		const failure = await this.waitForServer(address, socket, codex.path);
		if (failure !== null) return { ok: false, reason: failure };
		try {
			await this.options.lease?.advance?.(binding, oldEnded);
		} catch (error) {
			return {
				ok: false,
				reason: `the new App Server runs, but the input lease could not be moved to it, so the terminal was not started (${describeHcError(error)}). Take over here moves it`,
			};
		}
		return { ok: true, tui: await this.startTui(binding, placement) };
	}

	/** A terminal's binding generation, as the core last reported it; 0 when it has none. */
	private generationOf(address: string): number {
		const record = this.options.terminals().find((terminal) => terminal.address === address);
		return readCodexLabels(record?.labels)?.generation ?? 0;
	}

	/** Every server terminal of a binding the core last reported, of any generation, or of those `generation` accepts. */
	private serversOf(bindingId: string, generation: (gen: number) => boolean = () => true): string[] {
		return this.options
			.terminals()
			.filter((terminal) => {
				const codex = readCodexLabels(terminal.labels);
				return codex?.bindingId === bindingId && codex.role === 'server' && generation(codex.generation ?? 0);
			})
			.map((terminal) => terminal.address);
	}

	/** The newest generation of a binding's servers the core last reported; 0 for none. */
	private newestGeneration(bindingId: string): number {
		let newest = 0;
		for (const terminal of this.options.terminals()) {
			const codex = readCodexLabels(terminal.labels);
			if (codex?.bindingId === bindingId && codex.role === 'server') newest = Math.max(newest, codex.generation ?? 0);
		}
		return newest;
	}

	/**
	 * "Terminate agent" (§8.3): the caller's interrupt of a running turn
	 * first, then the TUI terminal, then the server terminal, then the
	 * binding's lease. The thread stays in Codex's history.
	 */
	async terminate(binding: ManagedBinding, interrupt?: () => Promise<void>): Promise<void> {
		if (interrupt) await interrupt().catch(() => undefined);
		const send = this.requester();
		this.pending.delete(binding.session.bindingId);
		const tuis = new Set<string>();
		if (binding.tui) tuis.add(binding.tui);
		const live = this.liveTui(binding.session.bindingId, tuiTerminalName(binding.session.bindingId), () => true);
		if (live) tuis.add(live);
		for (const address of tuis) await this.killAndRemove(send, address);
		binding.tui = null;
		// Its server, and any earlier generation's a restart left behind.
		const servers = new Set(this.serversOf(binding.session.bindingId));
		if (binding.server) servers.add(binding.server);
		for (const address of servers) await this.killAndRemove(send, address);
		await this.options.lease?.remove(binding).catch(() => undefined);
	}

	/** The binding's live TUI by its name and label, of a generation `generation` accepts, as the core last reported it. */
	private liveTui(bindingId: string, name: string, generation: (gen: number) => boolean): string | null {
		const found = this.options.terminals().find((terminal) => {
			const codex = readCodexLabels(terminal.labels);
			return terminal.name === name && terminal.state !== 'finished' && codex?.bindingId === bindingId && generation(codex.generation ?? 0);
		});
		return found?.address ?? null;
	}

	/** Asks the core for the terminal that holds the name, of `generation`, for when the scope has not heard of it yet. */
	private async findLiveTui(send: Requester, bindingId: string, name: string, generation: number): Promise<string | null> {
		const known = this.liveTui(bindingId, name, (gen) => gen === generation);
		if (known) return known;
		try {
			const record = parseTerminal(await send<unknown>('terminal.get', { terminal: name }));
			const codex = readCodexLabels(record?.labels);
			if (record && record.state !== 'finished' && codex?.bindingId === bindingId && codex.generation === generation) return record.address;
		} catch {
			// Not there, or not readable: the caller says so.
		}
		return null;
	}

	/**
	 * `terminal.kill`: the process has ended once it answers, or says it had.
	 * False for a terminal the core no longer has.
	 */
	private async kill(send: Requester, address: string): Promise<boolean> {
		try {
			await send('terminal.kill', { terminal: address });
		} catch (error) {
			if (error instanceof HcError && error.kind === 'not_found') return false;
			if (!(error instanceof HcError && error.kind === 'finished')) throw error;
		}
		return true;
	}

	/**
	 * `terminal.kill`, then `terminal.rm`, retried while the killed process is
	 * still being reaped. A terminal the core no longer has is the outcome
	 * asked for.
	 */
	private async killAndRemove(send: Requester, address: string): Promise<void> {
		if (!(await this.kill(send, address))) return;
		const deadline = this.options.now() + MANAGED_RM_RETRY_MS;
		for (;;) {
			try {
				await send('terminal.rm', { terminal: address });
				return;
			} catch (error) {
				if (error instanceof HcError && error.kind === 'not_found') return;
				if (error instanceof HcError && error.kind === 'live' && this.options.now() < deadline) {
					await this.options.sleep(RM_POLL_MS);
					continue;
				}
				throw error;
			}
		}
	}
}

/**
 * What the actions need of a connection's managed agents: the start, with
 * where its TUI goes once the first message is sent, and the platform rule's
 * answer for this connection where it knows better than the table alone.
 */
export interface ManagedCodexAccess {
	start(request: ManagedStartRequest, placement: TuiPlacement): Promise<ManagedStart>;
	platformIssue?(): string | null;
	/** "Restart" a managed agent whose App Server stopped (§8.3): why it failed, or null. */
	restartAgent?(address: string): Promise<string | null>;
	/** "Terminate agent" (§8.3) when `address` is a managed agent's row: true once handled, false for any other pane. */
	terminateAgent?(address: string): Promise<boolean>;
}
