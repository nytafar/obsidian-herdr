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
	/** The next write's answer is lost: `landed` writes it first, `dropped` does not. */
	lose: 'landed' | 'dropped' | null = null;
	failGet = false;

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
		if (version !== this.version) {
			if (lose) throw new Error('reply lost');
			return 'conflict';
		}
		this.write(value);
		if (lose === 'landed') throw new Error('reply lost');
		return 'ok';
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
