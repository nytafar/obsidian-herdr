/**
 * Managed Codex end to end, in memory (spec 0.12.0, §6–§10): one fake
 * herdr-core (`FakeManagedCore`, with its versioned documents), one fake App
 * Server per socket (`FakeAppServer`), and any number of Gjetr clients, each
 * with its own scope, input leases, bootstrap, managed agents, watcher and
 * senders, as `herdrCoreKind` wires them. Every terminal change one client
 * makes reaches every client's scope, and every lease write is a `doc`
 * event to every client, as hc sends them.
 */

import type { Requester } from '../../src/actions';
import { LEASE_DOC } from '../../src/agentSession/inputLease';
import { readCodexLabels, serverLabels, commitLabels, tuiLabels, tuiTerminalName, serverTerminalName, socketPath, type ManagedBinding } from '../../src/codex/managed';
import { HcLeaseStore } from '../../src/hc/leaseStore';
import { HcManagedAgents, type HcManagedAgentsOptions } from '../../src/hc/managedAgents';
import { HcManagedCodex, hcScopeKey } from '../../src/hc/managedCodex';
import { managedGuard, managedPromptSender, managedResponder, managedSettingsControls } from '../../src/hc/managedSenders';
import { managedSessionWatcher } from '../../src/hc/managedWatcher';
import { HcScope } from '../../src/hc/scope';
import type { HcSpace } from '../../src/hc/model';
import { hcSessionWatcher } from '../../src/hc/sessionWatcher';
import type { PromptSender } from '../../src/native/promptSender';
import type { AgentControls } from '../../src/native/agentControls';
import type { SessionWatcher } from '../../src/native/sessionWatcher';
import type { WaitingResponder } from '../../src/native/pendingRequest';
import { FakeAppServer, type RawThread } from './fakeAppServer';
import { FakeManagedCore } from './fakeManagedHc';

export const VAULT = '/home/lasse/hvelv';
export const SCOPE_KEY = `cwd:${VAULT}`;
export const SOCKET_DIR = '/run/user/1000/gjetr/codex';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Lets every answer, event and write under way land. */
export async function settle(rounds = 6): Promise<void> {
	for (let i = 0; i < rounds; i++) await flush();
}

export interface RigClient {
	name: string;
	clientId: string;
	scope: HcScope;
	leases: HcLeaseStore;
	bootstrap: HcManagedCodex;
	agents: HcManagedAgents;
	watcher: SessionWatcher;
	prompt: PromptSender;
	responder: WaitingResponder;
	/** The session bar's sender and the readout's breakdown, as `herdrCoreKind` composes them (no other kind's under them). */
	settings: Required<Pick<AgentControls, 'sessionSettings' | 'contextUsage'>>;
	/** What the plain sender under the managed one was asked: never a managed pane's. */
	plain: string[];
	requester: Requester;
	/** While true, the core's `doc` events do not reach this client: its local copy goes stale. */
	deaf: boolean;
	/** While true, every channel this client opens to an App Server is refused (Codex unreachable from this window only). */
	codexRefused: boolean;
	/** The connection to the core went (and came back with `connect`). */
	disconnect(): void;
	connect(): Promise<void>;
}

export class ManagedRig {
	readonly core = new FakeManagedCore();
	readonly clients: RigClient[] = [];
	private readonly servers = new Map<string, FakeAppServer>();
	/** The host's threads on disk, which every App Server reads. */
	readonly threads = new Map<string, RawThread>();
	private seq = 1;
	now = 1_800_000_000_000;
	private ids = 0;

	/** The App Server on `socket`, made once the core says it listens. */
	server(socket: string): FakeAppServer {
		let server = this.servers.get(socket);
		if (!server) {
			server = new FakeAppServer(`s${this.servers.size + 1}`, this.threads);
			this.servers.set(socket, server);
		}
		return server;
	}

	/** A Gjetr client on this core: one vault on one device. */
	client(
		name: string,
		options: {
			agentOptions?: HcManagedAgentsOptions['agentOptions'];
			platformIssue?: () => string | null;
			/** A cold start: the terminals' snapshot comes before the `herdr-app` document is read; the test sets the spaces. */
			spacesLater?: boolean;
			/** The real wait for a read of the core due on the rig's clock (`HcManagedAgentsOptions.wakeDelay`). */
			wakeDelay?: HcManagedAgentsOptions['wakeDelay'];
			/** How long a call to the core is waited for, by the bootstrap and the leases. */
			callDeadlineMs?: number;
			/** The connection's own preflight wiring, as the herdr-core kind gives it. */
			preflight?: Pick<HcManagedAgentsOptions, 'preflightCwd' | 'live' | 'offerChanged' | 'startsChanged'>;
			/** The runtime's Herdr space setting, and the spaces the core's `herdr-app` document lists. */
			space?: { setting: string; spaces: HcSpace[] };
		} = {},
	): RigClient {
		const base = this.core.requester(name);
		let connected = true;
		const requester: Requester = async <T,>(method: string, params: unknown): Promise<T> => {
			if (!connected) throw new Error('not connected to herdr-core');
			const result = await base<T>(method, params);
			if (method.startsWith('terminal.') && method !== 'terminal.get' && method !== 'terminal.read') this.sync();
			if (method === 'doc.set') void Promise.resolve().then(() => this.docChanged());
			return result;
		};
		const scope = new HcScope({ space: options.space?.setting ?? '', vaultPath: VAULT, vaultName: 'hvelv' });
		if (!options.spacesLater) scope.setSpaces(options.space?.spaces ?? []);
		scope.reset(this.seq++, [...this.core.terminals.values()]);
		const clientId = `client-${name}`;
		// The client object is made below; its switch is read through this holder.
		const refused = { codexRefused: false };
		const leases = new HcLeaseStore({ send: () => (connected ? requester : null), client: { clientId, session: `session-${name}` },
			now: () => this.now,
			...(options.callDeadlineMs !== undefined ? { callDeadlineMs: options.callDeadlineMs } : {}),
		});
		const bootstrap = new HcManagedCodex({
			send: () => (connected ? requester : null),
			terminals: () => scope.terminals(),
			probe: (socket) => (this.core.listening.has(socket) ? Promise.resolve() : Promise.reject(new Error('ENOENT'))),
			// The bootstrap's waits pass the rig's clock too: a wait with a deadline ends.
			sleep: (ms) => {
				this.now += ms;
				return flush();
			},
			now: () => this.now,
			lease: leases,
			newBindingId: () => this.bindingId(),
			...(options.callDeadlineMs !== undefined ? { callDeadlineMs: options.callDeadlineMs } : {}),
		});
		const agents = new HcManagedAgents({
			scope,
			bootstrap,
			leases,
			endpointId: 'local',
			clientVersion: '0.12.0',
			platformIssue: options.platformIssue ?? (() => null),
			channel: (binding) =>
				refused.codexRefused
					? Promise.reject(new Error('ECONNREFUSED'))
					: this.core.listening.has(binding.socket)
						? this.server(binding.socket).channel()
						: Promise.reject(new Error('ENOENT')),
			now: () => this.now,
			...(options.wakeDelay ? { wakeDelay: options.wakeDelay } : {}),
			...options.preflight,
			agentOptions: { lingerMs: 50, firstTurnWaitMs: 50, reconnectDelay: () => 5, checkingMs: 20, answerConfirmMs: 20, ...options.agentOptions },
		});
		scope.managedRows = () => agents.rows();
		const watcher = managedSessionWatcher(hcSessionWatcher(scope), scope, agents);
		const plain: string[] = [];
		const plainSender: PromptSender = {
			send: (paneId, text) => {
				plain.push(`${paneId}:${text}`);
				return Promise.resolve();
			},
		};
		const client: RigClient = {
			name,
			clientId,
			scope,
			leases,
			bootstrap,
			agents,
			watcher,
			prompt: managedPromptSender(plainSender, () => agents),
			responder: managedResponder(undefined, () => agents),
			settings: managedSettingsControls({}, () => agents),
			plain,
			requester,
			deaf: false,
			get codexRefused() {
				return refused.codexRefused;
			},
			set codexRefused(value: boolean) {
				refused.codexRefused = value;
			},
			disconnect: () => {
				connected = false;
				leases.disconnected();
			},
			connect: async () => {
				connected = true;
				scope.reset(this.seq++, [...this.core.terminals.values()]);
				await leases.refresh();
			},
		};
		void leases.refresh();
		this.clients.push(client);
		return client;
	}

	/** Every client's scope reads the core's terminals again. */
	sync(): void {
		for (const client of this.clients) client.scope.reset(this.seq++, [...this.core.terminals.values()]);
	}

	/** The lease document changed: every client hears it, as hc's `doc` event. */
	docChanged(): void {
		for (const client of this.clients) if (!client.deaf) client.leases.docChanged(LEASE_DOC);
	}

	/** The lease document as the core holds it. */
	leaseDoc(): { v: number; leases: Record<string, Record<string, unknown>> } | null {
		return (this.core.docs.get(LEASE_DOC)?.value as { v: number; leases: Record<string, Record<string, unknown>> } | undefined) ?? null;
	}

	bindingId(): string {
		this.ids += 1;
		return `${this.ids.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
	}

	/**
	 * A committed binding on the core, as an earlier start left it: its App
	 * Server listening with a thread of `exchanges`, its TUI unless told
	 * otherwise, and its lease with `owner` held by `holder`.
	 */
	seedBinding(
		options: {
			exchanges?: [string, string][];
			tui?: boolean;
			owner?: 'native' | 'terminal';
			holder?: string | null;
			generation?: number;
			/** The scope key it was started in ({@link SCOPE_KEY} unless told), and the Herdr space its TUI is in. */
			scope?: string;
			space?: string;
		} = {},
	): { binding: ManagedBinding; server: string; tui: string | null; threadId: string; app: FakeAppServer } {
		const bindingId = this.bindingId();
		const generation = options.generation ?? 1;
		const socket = socketPath(SOCKET_DIR, bindingId, generation);
		const codex = { path: '/usr/bin/codex', version: '0.174.0' };
		const threadId = `thread-${bindingId.slice(0, 8)}`;
		const app = this.server(socket);
		app.seed(threadId, options.exchanges ?? [['hello', 'hi there']], `${VAULT}/notes`);
		this.core.listening.add(socket);
		const server = this.core.add({
			name: serverTerminalName(bindingId),
			cwd: `${VAULT}/notes`,
			argv: ['codex', 'app-server'],
			labels: { ...serverLabels({ bindingId, scope: options.scope ?? SCOPE_KEY, generation, socket, codex, startedAt: this.now }), ...commitLabels(threadId) },
		});
		const binding: ManagedBinding = {
			session: { agent: 'codex', endpointId: 'local', scope: options.scope ?? SCOPE_KEY, bindingId, sessionId: threadId, generation },
			socket,
			codex,
			server: server.address,
			tui: null,
		};
		let tui: string | null = null;
		if (options.tui !== false) {
			tui = this.core.add({
				name: tuiTerminalName(bindingId),
				cwd: `${VAULT}/notes`,
				argv: ['codex', 'resume'],
				labels: {
					'obsidian-herdr.agent': 'codex',
					'obsidian-herdr.seen': '0',
					...(options.space ? { 'herdr.space': options.space } : {}),
					...tuiLabels(binding),
				},
			}).address;
			binding.tui = tui;
		}
		const lease = {
			owner: options.owner ?? 'native',
			holder: options.holder === undefined ? (options.owner === 'terminal' ? null : 'client-a') : options.holder,
			term: 1,
			pending: null,
			generation,
		};
		const doc = this.leaseDoc() ?? { v: 1, leases: {} };
		this.core.docs.set(LEASE_DOC, { value: { v: 1, leases: { ...doc.leases, [bindingId]: lease } }, version: (this.core.docs.get(LEASE_DOC)?.version ?? 0) + 1 });
		this.sync();
		this.docChanged();
		return { binding, server: server.address, tui, threadId, app };
	}

	/** A terminal's labels, read back as the codex labels. */
	labels(address: string): ReturnType<typeof readCodexLabels> {
		return readCodexLabels(this.core.terminals.get(address)?.labels);
	}

	/** This client's scope key, as the bindings are filed under. */
	scopeKeyOf(client: RigClient): string | null {
		return hcScopeKey(client.scope);
	}
}

export { managedGuard };
