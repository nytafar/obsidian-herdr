/**
 * Opens "Set up phone access" for a herdr-core runtime: the CLI on its host
 * (`./cli.ts`, spawned over plain pipes as `hc connect` is), the flow
 * (`./flow.ts`) with the plugin's Get started for the installer's terminal
 * tab and Ask Claude, and the modal (`./modal.ts`). Desktop only.
 *
 * Which runtime: the one asked for; else the active one when it is
 * herdr-core; else the registry's first herdr-core runtime. None: a notice.
 */
import { FileSystemAdapter, Notice, requestUrl, type App } from 'obsidian';
import { GET_STARTED_COMMAND_NAME, type GetStartedFlow } from '../getStarted/flow';
import { spawnHcProcess } from '../hc/spawnProcess';
import { expandHome, resolveHerdrBinary } from '../herdr/binary';
import { offersPhoneAccess, runtimeById, runtimeDisplayName, type RuntimeConfig, type RuntimeSettings } from '../runtimes';
import { clearTimer, setTimer } from '../timers';
import { RELAY_BINARY_NAME, RelayCli, type RelayCliTarget } from './cli';
import { RelaySetupFlow } from './flow';
import { RelaySetupModal } from './modal';

/** What opening the checklist needs from the plugin. */
export interface RelaySetupDeps {
	app: App;
	settings: RuntimeSettings & { extraPath: string };
	getStarted: GetStartedFlow;
	openGetStarted(): void;
	/** Runs `teardown` when the plugin unloads (`Component.register`). */
	register(teardown: () => void): void;
}

/**
 * Where the CLI runs for `runtime`. A local "Relay binary" of `~/…` is this
 * machine's home, expanded here since the CLI is spawned without a shell;
 * over SSH the remote command expands it to the host's. A local target on
 * Windows says so, for the PowerShell installer.
 */
export function relayCliTarget(runtime: RuntimeConfig, home?: string, platform: string = process.platform): RelayCliTarget {
	const binary = runtime.relayBinary ?? '';
	if (runtime.target === 'ssh') return { target: 'ssh', host: runtime.host, binary };
	return { target: 'local', host: runtime.host, binary: expandHome(binary.trim(), home), windows: platform === 'win32' };
}

/** The herdr-core runtime the checklist is for, or null when the registry has none. */
export function relaySetupRuntime(settings: RuntimeSettings, wanted?: string): RuntimeConfig | null {
	const asked = wanted ? runtimeById(settings, wanted) : undefined;
	if (asked && offersPhoneAccess(asked)) return asked;
	const active = runtimeById(settings, settings.activeRuntime);
	if (active && offersPhoneAccess(active)) return active;
	return settings.runtimes.find((runtime) => offersPhoneAccess(runtime)) ?? null;
}

/**
 * The vault's folder on the runtime's host: the remote vault path over SSH,
 * this vault's own folder when the host is this machine.
 */
function hostVaultPath(app: App, runtime: RuntimeConfig): string {
	if (runtime.target === 'ssh') return runtime.remoteVaultPath;
	const adapter = app.vault.adapter;
	return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : '';
}

export function openRelaySetup(deps: RelaySetupDeps, runtimeId?: string): void {
	const runtime = relaySetupRuntime(deps.settings, runtimeId);
	if (!runtime) {
		new Notice(`Gjetr: phone access needs a herdr-core runtime. Add one in the settings, or with "${GET_STARTED_COMMAND_NAME}".`);
		return;
	}
	const cli = new RelayCli({
		target: relayCliTarget(runtime),
		spawn: spawnHcProcess,
		findLocal: async () =>
			(await resolveHerdrBinary({ binaryName: RELAY_BINARY_NAME, extraPath: deps.settings.extraPath }))?.path ?? null,
		timers: { set: (callback, ms) => setTimer(callback, ms), clear: (handle) => clearTimer(handle as ReturnType<typeof setTimer>) },
	});
	const offers = (): { terminal: string | null; askClaude: string | null; terminalLabel: string } => {
		const install = deps.getStarted.model().install;
		return {
			terminal: install.terminal.available ? null : install.terminal.reason,
			askClaude: install.askClaude.available ? null : install.askClaude.reason,
			terminalLabel: install.terminalLabel,
		};
	};
	// Ask Claude's offer needs to know whether claude was found.
	deps.getStarted.ensureScanned();
	const flow = new RelaySetupFlow({
		cli,
		runtimeId: runtime.id,
		runtimeName: () => runtimeDisplayName(runtime),
		hostFacts: () => ({ vaultPath: hostVaultPath(deps.app, runtime), space: runtime.workspace }),
		fetchJson: async (url) => {
			const response = await requestUrl({ url, throw: true });
			return response.json as unknown;
		},
		copy: (text) => navigator.clipboard.writeText(text),
		runInTerminal: (command) => deps.getStarted.runCommandInTerminal(command),
		askClaude: (prompt, name) => deps.getStarted.askClaudeToRun(prompt, name),
		offers,
		openGetStarted: () => deps.openGetStarted(),
		notice: (message) => {
			new Notice(message);
		},
		now: () => Date.now(),
	});
	const modal = new RelaySetupModal(deps.app, flow, offers);
	// Disabling or reloading the plugin closes it, which ends its ticker,
	// its subscription and any pairing it waits on.
	deps.register(() => modal.closeIfOpen());
	modal.open();
}
