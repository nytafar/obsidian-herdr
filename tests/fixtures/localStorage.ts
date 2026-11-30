/**
 * Obsidian's per-vault local storage (`App.loadLocalStorage` and
 * `saveLocalStorage`), in memory: what a device keeps for itself, such as its
 * own active runtime (`src/deviceState.ts`).
 */
export function fakeLocalStorage(initial: Record<string, unknown> = {}) {
	const store = new Map<string, unknown>(Object.entries(initial));
	return {
		store,
		loadLocalStorage: (key: string): unknown => store.get(key) ?? null,
		saveLocalStorage: (key: string, data: unknown): void => {
			if (data === null) store.delete(key);
			else store.set(key, data);
		},
	};
}
