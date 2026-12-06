/**
 * A versioned document in memory, as Herdr Core keeps one (`doc.get`,
 * `doc.set` at the version read, a missing document at version 0), with the
 * faults the lease protocol must survive: another writer slipping in before a
 * write, a lost reply (the write landed or not), an unreachable core, and a
 * write held until the test lets it through.
 */

import type { InputLease } from '../../src/agentSession/inputLease';
import { leaseOf, readLeaseDoc, withLease } from '../../src/agentSession/inputLease';
import type { VersionedDocPort } from '../../src/agentSession/leaseProtocol';

export class MemoryDoc implements VersionedDocPort {
	value: unknown = null;
	version = 0;
	gets = 0;
	sets = 0;
	/** Runs before the next write is judged: another writer slips in. */
	beforeSet: (() => void) | null = null;
	/** Awaited before the next write is judged: the core's answer is slow. */
	holdSet: (() => Promise<void>) | null = null;
	/**
	 * The next write's answer is lost: `landed` writes it first, `dropped`
	 * does not, and `late` keeps it for {@link landLate}, as a call past its
	 * deadline whose request still reaches the core.
	 */
	lose: 'landed' | 'dropped' | 'late' | null = null;
	failGet = false;
	private late: { value: unknown; version: number } | null = null;

	async get(): Promise<{ value: unknown; version: number }> {
		this.gets++;
		if (this.failGet) throw new Error('core unreachable');
		return { value: JSON.parse(JSON.stringify(this.value)) as unknown, version: this.version };
	}

	async set(value: unknown, version: number): Promise<'ok' | 'conflict'> {
		this.sets++;
		const hold = this.holdSet;
		this.holdSet = null;
		if (hold) await hold();
		const hook = this.beforeSet;
		this.beforeSet = null;
		hook?.();
		const lose = this.lose;
		this.lose = null;
		if (lose === 'dropped') throw new Error('reply lost');
		if (lose === 'late') {
			this.late = { value, version };
			throw new Error('reply lost');
		}
		if (version !== this.version) {
			if (lose) throw new Error('reply lost');
			return 'conflict';
		}
		this.write(value);
		if (lose === 'landed') throw new Error('reply lost');
		return 'ok';
	}

	/** The write `late` kept reaches the core now: it lands only at the version it was made at. */
	landLate(): boolean {
		const late = this.late;
		this.late = null;
		if (!late || late.version !== this.version) return false;
		this.write(late.value);
		return true;
	}

	write(value: unknown): void {
		this.value = JSON.parse(JSON.stringify(value)) as unknown;
		this.version++;
	}

	lease(binding = 'b'): InputLease | null {
		return leaseOf(readLeaseDoc(this.value), binding);
	}

	put(lease: InputLease | null, binding = 'b'): void {
		const doc = readLeaseDoc(this.value);
		if ('unreadable' in doc) throw new Error('unreadable');
		this.write(withLease(doc, binding, lease));
	}
}
