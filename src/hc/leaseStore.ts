/**
 * The input lease in Herdr Core (spec 0.12.0, §10.1, §21.2): the document
 * `gjetr-codex` on the agent's core, `{ v: 1, leases: { [bindingId]: InputLease } }`,
 * read with `doc.get` and written with `doc.set` at the version read, which
 * the core takes only while the document is still at that version: the one
 * thing that decides between two Gjetr clients (E1, measured as G5).
 *
 * - {@link hcLeaseDoc} is the versioned document as `../agentSession/leaseProtocol.ts`
 *   wants it: a conflict is `conflict`, a missing document has version 0,
 *   and any other failure throws (the write may or may not have landed; the
 *   protocol reads again).
 * - {@link HcLeaseStore} holds one connection's leases: one port per
 *   binding for this client, the local copy kept fresh by the core's `doc`
 *   events (which carry no value: the store reads the document again, one
 *   read for every port), and the transitions the senders and the bootstrap
 *   need besides the permit: take over (E6), yield to the terminal (E10), a
 *   new generation, create and remove (`ManagedLeaseSeam`, §8.2, §8.3).
 *
 * The local copy is for drawing and for matching evidence only; nothing is
 * ever sent on it (E1).
 */

import type { Requester } from '../actions';
import {
	advanceGeneration,
	LEASE_DOC,
	leaseOf,
	readLeaseDoc,
	sameLease,
	takeOver,
	withLease,
	yieldToTerminal,
	type InputLease,
	type InputOwner,
	type LeaseClient,
	type OutsideInput,
} from '../agentSession/inputLease';
import {
	LEASE_WRITE_ATTEMPTS,
	leasePort,
	readLease,
	updateLease,
	type LeaseWrite,
	type VersionedDocPort,
} from '../agentSession/leaseProtocol';
import type { ManagedBinding } from '../codex/managed';
import type { ManagedLease } from '../codex/managedAgent';
import { MANAGED_CALL_MS, withDeadline } from './callDeadline';
import { HcError } from './connection';
import type { ManagedLeaseSeam } from './managedCodex';

/** The lease document over one connection's requester, as the lease protocol wants it. */
export function hcLeaseDoc(send: () => Requester | null, deadlineMs: number = MANAGED_CALL_MS): VersionedDocPort {
	// A call past its deadline is a lost answer, which the protocol settles by reading again (§21.2).
	const requester = (): Requester => {
		const current = send();
		if (!current) throw new Error('not connected to herdr-core');
		return withDeadline(current, () => deadlineMs);
	};
	return {
		async get() {
			const answer = await requester()<{ value?: unknown; version?: unknown } | null>('doc.get', { name: LEASE_DOC });
			const version = typeof answer?.version === 'number' ? answer.version : 0;
			return { value: answer?.value ?? null, version };
		},
		async set(value, version) {
			try {
				await requester()('doc.set', { name: LEASE_DOC, value, version });
				return 'ok';
			} catch (error) {
				if (error instanceof HcError && error.kind === 'conflict') return 'conflict';
				throw error;
			}
		},
	};
}

/** One binding's lease for this client, as the senders and the agent use it. */
export interface BindingLease extends ManagedLease {
	/** Whether the document has been read since the connection came up: until then the owner is unknown. */
	read(): boolean;
	/**
	 * E6: this client's explicit switch, to `surface`; creates or repairs a
	 * missing entry (E8). A lease behind `generation` is brought to it, its
	 * old `pending` dropped only when `oldServersEnded` says the older
	 * generations' servers are confirmed ended (§21.2).
	 */
	take(surface: InputOwner, generation: number, oldServersEnded?: boolean): Promise<LeaseWrite>;
	/** E10: a user message from elsewhere, received in server generation `generation`, moves the owner to the terminal. */
	yieldTo(input: OutsideInput, generation: number): Promise<LeaseWrite>;
	/** A new server generation; the old `pending` goes only when the old server is confirmed ended. */
	advance(generation: number, oldServerEnded: boolean): Promise<LeaseWrite>;
	/** §8.2: the entry with the Native view as owner and this client as holder, where there is none; an entry there is left. */
	create(generation: number): Promise<LeaseWrite>;
	/**
	 * §21.2: a `pending` of a generation older than the lease's, once every
	 * older server of the binding is confirmed ended (the caller's word),
	 * goes; also when the lease reached `generation` before that was known.
	 */
	dropOlderPending(generation: number): Promise<LeaseWrite>;
}

interface Held {
	port: ReturnType<typeof leasePort>;
	view: BindingLease;
}

export interface HcLeaseStoreOptions {
	send(): Requester | null;
	client: LeaseClient;
	now?: () => number;
	/** How long each call to the core is waited for ({@link MANAGED_CALL_MS}). */
	callDeadlineMs?: number;
}

/** One connection's input leases (§10.1): ports per binding, kept fresh by doc events. */
export class HcLeaseStore implements ManagedLeaseSeam {
	readonly doc: VersionedDocPort;
	private readonly held = new Map<string, Held>();
	private readonly listeners = new Set<(bindingId: string) => void>();
	private loaded = false;
	/** The document as last read: what a port made later starts from. */
	private lastValue: unknown = null;
	private reading: Promise<void> | null = null;
	private again = false;

	constructor(private readonly options: HcLeaseStoreOptions) {
		this.doc = hcLeaseDoc(() => options.send(), options.callDeadlineMs);
	}

	get client(): LeaseClient {
		return this.options.client;
	}

	/** Hears a binding whose local copy changed. */
	on(listener: (bindingId: string) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** The binding's lease for this client; the same object for as long as the store lives. */
	lease(bindingId: string): BindingLease {
		const known = this.held.get(bindingId);
		if (known) return known.view;
		const port = leasePort(this.doc, bindingId, this.options.client, this.options.now);
		const track = async <T,>(run: () => Promise<T>): Promise<T> => {
			const before = port.lease();
			try {
				return await run();
			} finally {
				if (!sameLease(before, port.lease())) this.emit(bindingId);
			}
		};
		const write = (step: (lease: InputLease | null) => InputLease | 'owner-unknown'): Promise<LeaseWrite> =>
			track(async () => {
				const result = await updateLease(this.doc, bindingId, step);
				if (result.status !== 'rejected' && result.lease) port.observe(this.wrap(bindingId, result.lease));
				return result;
			});
		const view: BindingLease = {
			permit: (ask) => track(() => port.permit(ask)),
			settle: (intentId) => track(() => port.settle(intentId)),
			unconfirm: (intentId) => track(() => port.unconfirm(intentId)),
			withdraw: (intentId, restore) => track(() => port.withdraw(intentId, restore)),
			outcome: (of) => port.outcome(of),
			settleWhere: (gone) => track(() => port.settleWhere(gone)),
			client: this.options.client,
			stop: (generation) => track(() => port.stop(generation)),
			pending: () => port.pending(),
			lease: () => port.lease(),
			read: () => this.loaded,
			// E6 at the binding's generation: a lease a restart could not move is moved with it (§21.2).
			take: (surface, generation, oldServersEnded = false) =>
				write((lease) => {
					const taken = takeOver(lease, { surface, clientId: this.options.client.clientId, generation });
					return taken.generation < generation ? advanceGeneration(taken, generation, oldServersEnded) : taken;
				}),
			// The message's generation against the lease as the core holds it, in the step the write is made from:
			// a restart moves the generation without the term, so the term alone does not tell (§21.4).
			yieldTo: (input, generation) =>
				write((lease) => (!lease ? 'owner-unknown' : lease.generation === generation ? yieldToTerminal(lease, input) : lease)),
			advance: (generation, oldServerEnded) =>
				write((lease) => (lease ? advanceGeneration(lease, generation, oldServerEnded) : 'owner-unknown')),
			create: (generation) => write((lease) => lease ?? takeOver(null, { surface: 'native', clientId: this.options.client.clientId, generation })),
			dropOlderPending: (generation) =>
				write((lease) => {
					if (!lease) return 'owner-unknown';
					const stale = lease.pending !== null && lease.pending.generation < lease.generation && lease.generation === generation;
					return stale ? { ...lease, pending: null } : lease;
				}),
		};
		this.held.set(bindingId, { port, view });
		// A port made after a read starts from it; doc events keep it fresh from here.
		if (this.loaded) port.observe(this.lastValue);
		return view;
	}

	/** A one-binding document, for a port's `observe`, which reads its own binding out of it. */
	private wrap(bindingId: string, lease: InputLease): unknown {
		return { v: 1, leases: { [bindingId]: lease } };
	}

	/**
	 * Reads the document and gives every port its binding's lease: on a `doc`
	 * event for it, and when the connection comes up. Reads that would
	 * overlap are joined: one more read follows the one under way.
	 */
	refresh(): Promise<void> {
		if (this.reading) {
			this.again = true;
			return this.reading;
		}
		const run = async (): Promise<void> => {
			do {
				this.again = false;
				let value: unknown;
				try {
					value = (await this.doc.get()).value;
				} catch {
					return;
				}
				this.loaded = true;
				this.lastValue = value;
				for (const [bindingId, { port }] of this.held) {
					const before = port.lease();
					port.observe(value);
					if (!sameLease(before, port.lease())) this.emit(bindingId);
				}
			} while (this.again);
		};
		this.reading = run().finally(() => {
			this.reading = null;
		});
		return this.reading;
	}

	/** The connection went: until the next read, nobody knows the owner. */
	disconnected(): void {
		this.loaded = false;
		for (const bindingId of this.held.keys()) this.emit(bindingId);
	}

	/** A `doc` event from the core: ours is read again. */
	docChanged(name: string): void {
		if (name === LEASE_DOC) void this.refresh();
	}

	/**
	 * §8.2: the lease of a new binding, the Native view as owner and this
	 * client as holder, made only where the binding has none. An entry there
	 * already stays as it is: the first message's permit made it (E2), and
	 * since the commit another window may have taken the input (E6), which a
	 * commit written again must never take back.
	 */
	async create(binding: ManagedBinding): Promise<void> {
		const write = await this.lease(binding.session.bindingId).create(binding.session.generation);
		if (write.status === 'rejected') throw new Error('the input lease could not be written');
	}

	/**
	 * §8.3: a restart's new generation; the old `pending` goes only when the
	 * old server is confirmed ended. Rejects when the binding has a lease the
	 * core did not move, or the core could not say: the caller starts no TUI
	 * of the new generation then (§21.2). A binding with no lease has nothing
	 * to move; "Take over here" makes it at the new generation.
	 */
	async advance(binding: ManagedBinding, oldServerEnded: boolean): Promise<void> {
		const bindingId = binding.session.bindingId;
		const write = await this.lease(bindingId).advance(binding.session.generation, oldServerEnded);
		if (write.status !== 'rejected') return;
		if ((await readLease(this.doc, bindingId)) === null) return;
		throw new Error('the input lease was not moved to the new App Server');
	}

	/**
	 * §8.3: "Terminate agent" drops the binding's lease from the document.
	 * With `only`, an uncommitted start's abort (§21.1): dropped only while
	 * the entry is still the start's own, at the binding's generation, with
	 * this client as holder, and with no `pending` but the first message's
	 * (`only.intentId`). Any other entry is left as it is.
	 */
	async remove(binding: ManagedBinding, only?: { intentId: string | null }): Promise<void> {
		const bindingId = binding.session.bindingId;
		for (let attempt = 0; attempt < LEASE_WRITE_ATTEMPTS; attempt++) {
			const { value, version } = await this.doc.get();
			const doc = readLeaseDoc(value);
			if ('unreadable' in doc) return;
			if (!(bindingId in doc.leases)) return;
			if (only && !this.startsOwn(leaseOf(doc, bindingId), binding.session.generation, only.intentId)) return;
			try {
				if ((await this.doc.set(withLease(doc, bindingId, null), version)) === 'ok') break;
			} catch {
				// A lost reply: the next read says whether it landed.
			}
		}
		const held = this.held.get(bindingId);
		if (held) {
			held.port.observe(null);
			this.emit(bindingId);
		}
	}

	/** Whether an entry is still what an uncommitted start's first permit made of it (§21.1). */
	private startsOwn(lease: InputLease | null, generation: number, intentId: string | null): boolean {
		if (!lease || lease.generation !== generation || lease.holder !== this.options.client.clientId) return false;
		return lease.pending === null || (intentId !== null && lease.pending.intentId === intentId);
	}

	private emit(bindingId: string): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(bindingId);
			} catch {
				// One bad listener must not stop the others.
			}
		}
	}
}
