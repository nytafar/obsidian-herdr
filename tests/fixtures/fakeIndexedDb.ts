/**
 * A small IndexedDB, in memory, for the phone's kept turns
 * (`src/mobile/tailStore.ts`): `open` with an upgrade, one object store
 * with a key path, `getAll`, `put`, `delete`, `clear`, and transactions that
 * complete after their requests. Values are cloned on the way in and out,
 * as structured clone does. `fail` makes the next calls fail, the way a
 * WebView with its storage full or disabled does; `deleteDatabase` and
 * `close` for the last resort of a clear.
 */

type Handler = ((event?: unknown) => void) | null;

class FakeRequest<T = unknown> {
	result: T | undefined = undefined;
	error: Error | null = null;
	onsuccess: Handler = null;
	onerror: Handler = null;
	onupgradeneeded: Handler = null;
	onblocked: Handler = null;
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

class FakeStore {
	constructor(
		readonly rows: Map<string, unknown>,
		private readonly keyPath: string,
		private readonly tx: FakeTransaction,
	) {}

	getAll(): FakeRequest<unknown[]> {
		return this.tx.request(() => [...this.rows.values()].map(clone));
	}

	put(value: Record<string, unknown>): FakeRequest {
		const key = value[this.keyPath] as string;
		const copy = clone(value);
		return this.tx.request(() => {
			this.rows.set(key, copy);
			return key;
		});
	}

	delete(key: string): FakeRequest {
		return this.tx.request(() => {
			this.rows.delete(key);
			return undefined;
		});
	}

	clear(): FakeRequest {
		return this.tx.request(() => {
			this.rows.clear();
			return undefined;
		});
	}
}

class FakeTransaction {
	oncomplete: Handler = null;
	onerror: Handler = null;
	onabort: Handler = null;
	error: Error | null = null;
	private pending = 0;
	private scheduled = false;

	constructor(
		private readonly db: FakeDatabase,
		private readonly failing: boolean,
	) {}

	objectStore(name: string): FakeStore {
		const store = this.db.stores.get(name);
		if (!store) throw new Error(`no object store ${name}`);
		return new FakeStore(store.rows, store.keyPath, this);
	}

	request<T>(run: () => T): FakeRequest<T> {
		const request = new FakeRequest<T>();
		this.pending++;
		queueMicrotask(() => {
			if (this.failing) {
				request.error = new Error('QuotaExceededError');
				request.onerror?.();
				this.error = request.error;
				this.onerror?.();
				return;
			}
			request.result = run();
			request.onsuccess?.();
			this.pending--;
			this.finish();
		});
		return request;
	}

	/** Completes once no request is left, after the ones queued in the same turn. */
	finish(): void {
		if (this.scheduled || this.pending > 0) return;
		this.scheduled = true;
		setTimeout(() => this.oncomplete?.(), 0);
	}
}

class FakeDatabase {
	readonly stores = new Map<string, { keyPath: string; rows: Map<string, unknown> }>();
	version = 0;

	constructor(private readonly factory: FakeIndexedDb) {}

	get objectStoreNames(): { contains(name: string): boolean } {
		return { contains: (name) => this.stores.has(name) };
	}

	createObjectStore(name: string, options: { keyPath: string }): void {
		this.stores.set(name, { keyPath: options.keyPath, rows: new Map() });
	}

	closed = false;

	close(): void {
		this.closed = true;
	}

	transaction(_name: string, _mode: string): FakeTransaction {
		if (this.closed) throw new Error('InvalidStateError');
		const tx = new FakeTransaction(this, this.factory.failing);
		// A transaction with no request still completes.
		queueMicrotask(() => tx.finish());
		return tx;
	}
}

export class FakeIndexedDb {
	readonly databases = new Map<string, FakeDatabase>();
	/** Every call from now on fails. */
	failing = false;
	/** `open` throws at once, as some private modes do. */
	throwOnOpen = false;
	/** `deleteDatabase` fails too. */
	failDelete = false;
	opens = 0;
	deleted: string[] = [];

	deleteDatabase(name: string): FakeRequest<undefined> {
		const request = new FakeRequest<undefined>();
		queueMicrotask(() => {
			if (this.failDelete) {
				request.error = new Error('UnknownError');
				request.onerror?.();
				return;
			}
			this.databases.delete(name);
			this.deleted.push(name);
			request.onsuccess?.();
		});
		return request;
	}

	open(name: string, version: number): FakeRequest<FakeDatabase> {
		if (this.throwOnOpen) throw new Error('SecurityError');
		this.opens++;
		const request = new FakeRequest<FakeDatabase>();
		queueMicrotask(() => {
			if (this.failing) {
				request.error = new Error('UnknownError');
				request.onerror?.();
				return;
			}
			let db = this.databases.get(name);
			if (!db) {
				db = new FakeDatabase(this);
				this.databases.set(name, db);
			}
			request.result = db;
			if (db.version < version) {
				db.version = version;
				request.onupgradeneeded?.();
			}
			request.onsuccess?.();
		});
		return request;
	}

	/** The rows of one store, as stored. */
	rows(name: string, store: string): Record<string, unknown>[] {
		return [...(this.databases.get(name)?.stores.get(store)?.rows.values() ?? [])] as Record<string, unknown>[];
	}

	asFactory(): IDBFactory {
		return this as unknown as IDBFactory;
	}
}
