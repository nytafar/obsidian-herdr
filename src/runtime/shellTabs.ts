/**
 * Which runtime a plain shell tab opens on (ADR-0008): the runtime asked
 * for, else the active one when its kind has shell tabs, else the first in
 * the registry that has them. A shell belongs to a kind with shell tabs at
 * all (`openShell`), and opens only where this machine can run one (that
 * kind's `shells` capability).
 */

import type { RuntimeConfig, RuntimeKind } from '../runtimes';
import type { RuntimeKindAdapter } from './kind';

export interface ShellTabChoice {
	runtimes: readonly RuntimeConfig[];
	active: RuntimeConfig;
	/** The runtime the caller named, if any. */
	runtimeId?: string;
	kindOf(kind: RuntimeKind): RuntimeKindAdapter;
	/** Every kind adapter, for whether this machine can run a shell at all. */
	kinds: readonly RuntimeKindAdapter[];
}

/** Where the shell opens, or the sentence that says why it cannot. */
export type ShellTabTarget =
	| { runtime: RuntimeConfig; open(folderAbsPath: string, command?: string): string }
	| { refusal: string };

export function shellTabTarget(choice: ShellTabChoice): ShellTabTarget {
	const hasShells = (runtime: RuntimeConfig): boolean => choice.kindOf(runtime.kind).openShell !== undefined;
	const candidates = choice.runtimes.filter(hasShells);
	const runtime = choice.runtimeId
		? candidates.find((candidate) => candidate.id === choice.runtimeId)
		: hasShells(choice.active)
			? choice.active
			: candidates.at(0);
	const available = choice.kinds.some((kind) => kind.openShell !== undefined && kind.capabilities.shells);
	const kind = runtime ? choice.kindOf(runtime.kind) : null;
	if (!runtime || !kind?.openShell || !available) {
		return {
			refusal: available
				? 'Gjetr: a shell tab needs a "Claude, run by Obsidian" runtime. Add one in the settings.'
				: 'Gjetr: shell tabs are not available on this platform.',
		};
	}
	return { runtime, open: (folderAbsPath, command) => kind.openShell?.(folderAbsPath, command) ?? '' };
}
