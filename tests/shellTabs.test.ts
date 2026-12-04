/**
 * Which runtime a plain shell tab opens on (ADR-0008), and the two refusals.
 */

import { describe, expect, it } from 'vitest';
import { shellTabTarget } from '../src/runtime/shellTabs';
import { defaultLocalRuntime, newRuntime, type RuntimeKind } from '../src/runtimes';
import { CLAUDE_CAPABILITIES, HERDR_CAPABILITIES, type RuntimeKindAdapter } from '../src/runtime/kind';

const HERDR = defaultLocalRuntime();
const CLAUDE_A = { ...newRuntime('claude', 'local', []), id: 'claude-a' };
const CLAUDE_B = { ...newRuntime('claude', 'local', []), id: 'claude-b' };

function kinds(shells: boolean) {
	const opened: string[] = [];
	const claude = {
		capabilities: { ...CLAUDE_CAPABILITIES, shells },
		openShell: (folder: string, command?: string) => {
			opened.push(`${folder} ${command ?? ''}`.trim());
			return 'sh-1';
		},
	} as unknown as RuntimeKindAdapter;
	const herdr = { capabilities: HERDR_CAPABILITIES } as unknown as RuntimeKindAdapter;
	const all: Record<string, RuntimeKindAdapter> = { herdr, 'herdr-core': herdr, claude };
	return { opened, kindOf: (kind: RuntimeKind) => all[kind]!, kinds: [herdr, claude] };
}

describe('the shell tab target', () => {
	it('takes the active runtime when its kind has shells', () => {
		const k = kinds(true);
		const target = shellTabTarget({ runtimes: [HERDR, CLAUDE_A, CLAUDE_B], active: CLAUDE_B, ...k });
		expect('runtime' in target && target.runtime.id).toBe('claude-b');
		if ('runtime' in target) expect(target.open('/vault', 'ls')).toBe('sh-1');
		expect(k.opened).toEqual(['/vault ls']);
	});

	it('takes the first with shells when the active one has none, and the named one when asked', () => {
		const k = kinds(true);
		const first = shellTabTarget({ runtimes: [HERDR, CLAUDE_A, CLAUDE_B], active: HERDR, ...k });
		expect('runtime' in first && first.runtime.id).toBe('claude-a');
		const named = shellTabTarget({ runtimes: [HERDR, CLAUDE_A, CLAUDE_B], active: HERDR, runtimeId: 'claude-b', ...k });
		expect('runtime' in named && named.runtime.id).toBe('claude-b');
	});

	it('asks for a claude runtime when there is none, and says so when this machine has no pty', () => {
		expect(shellTabTarget({ runtimes: [HERDR], active: HERDR, ...kinds(true) })).toEqual({
			refusal: 'Gjetr: a shell tab needs a "Claude, run by Obsidian" runtime. Add one in the settings.',
		});
		expect(shellTabTarget({ runtimes: [HERDR, CLAUDE_A], active: CLAUDE_A, ...kinds(false) })).toEqual({
			refusal: 'Gjetr: shell tabs are not available on this platform.',
		});
	});
});
