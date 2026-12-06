/**
 * The three runtime kinds' adapters (ADR-0004), built over the plugin's
 * environment. Everything that differs by kind is asked of the adapter of
 * the runtime in question, never decided by the caller. herdr-core runs over
 * `hc connect` (ADR-0005); the claude kind's agents are this plugin's own
 * processes (ADR-0007), stopped by `dispose` and `registryChanged`.
 */

import type { ConnectionScope } from '../connection';
import type { PluginEnv } from '../pluginEnv';
import { runtimeDisplayName, type RuntimeKind } from '../runtimes';
import { unsupportedMethodMessage } from '../notify';
import type { RuntimeKindAdapter } from './kind';
import { createHerdrKind } from './herdrKind';
import { createHerdrCoreKind } from './herdrCoreKind';
import { createClaudeKind } from './claudeKind';

/** What the kinds read of the published connection. */
export interface PublishedScope {
	/** The published connection's scope, or null while none is. */
	current(): ConnectionScope | null;
	/** Something a kind offers on the published connection moved: the list and the settings' status draw again. */
	changed?(): void;
}

export function createKinds(env: PluginEnv, published: PublishedScope): Record<RuntimeKind, RuntimeKindAdapter> {
	return {
		herdr: createHerdrKind({
			extraPath: () => env.extraPath(),
			vaultPath: () => env.vaultPath(),
			onUnsupportedMethod: (method) => env.notice(unsupportedMethodMessage(method)),
			// The scope's one request (issue #75) is answered by its own
			// connection's client, and only while that connection is published.
			isPublished: (scope) => published.current() === scope,
		}),
		'herdr-core': createHerdrCoreKind({
			extraPath: () => env.extraPath(),
			spawnEnv: () => env.spawnEnv(),
			vaultPath: () => env.vaultPath(),
			vaultName: () => env.vaultName(),
			// Warn, never refuse (ADR-0005): once per connection, and in the
			// settings status for as long as it lasts.
			onMismatch: (mismatch, runtime) =>
				env.notice(
					`Gjetr: ${runtimeDisplayName(runtime)} speaks herdr-core generation ${mismatch.server ?? 'unknown'}, this plugin speaks ${mismatch.expected}. Connecting anyway.`,
				),
			currentScope: () => published.current(),
			clientId: () => env.clientId?.() ?? '',
			clientVersion: () => env.pluginVersion?.() ?? '0.0.0',
			codexRemotePreview: () => env.settings().codexManagedRemotePreview === true,
			managedCodexChanged: () => published.changed?.(),
		}),
		claude: createClaudeKind({
			extraPath: () => env.extraPath(),
			spawnEnv: () => env.spawnEnv(),
			vaultPath: () => env.vaultPath(),
			loadSessions: (runtimeId) => env.settings().claudeSessions[runtimeId] ?? [],
			saveSessions: (runtimeId, sessions) => {
				const settings = env.settings();
				const next = { ...settings.claudeSessions };
				if (sessions.length > 0) next[runtimeId] = sessions;
				else delete next[runtimeId];
				settings.claudeSessions = next;
				void env.saveSettings();
			},
			notice: (message) => env.notice(message),
			confirm: (question) => env.confirm({ ...question, warning: true }),
		}),
	};
}
