/**
 * "Set up phone access" (spec-relay-daemon, section 5): the checklist that
 * takes a herdr-core runtime's host from "no relay" to "phone paired".
 *
 * Seven steps, each read from the installed CLI's `--json` answers
 * (`./cli.ts`), each idempotent, so opening the checklist again shows where
 * things stand:
 *
 * 1. **Relay installed**: `version`. Missing, the official install command
 *    (`install.ps1` in PowerShell for a local runtime on Windows) with Copy,
 *    Run in a terminal tab (a PowerShell window there) and Ask Claude, as Get started offers
 *    hc's (ADR-0008: shown, never run by the plugin). Older than
 *    {@link MIN_RELAY_VERSION}: the same command as "Update", a warning only.
 * 2. **Service running**: `service status`. Else "Start the relay", which
 *    runs `service install` (a systemd user unit, a LaunchAgent, or on
 *    Windows a Task Scheduler task at logon). Running an older version than the installed
 *    binary (after "Update"): a warning with "Restart the relay", the same
 *    `service install`. On Linux without linger, a warning with the
 *    `loginctl` command to copy; never run, never a blocker.
 * 3. **hc reachable**: `status`'s `hc`. Missing points at Get started.
 * 4. **Published on the tailnet**: `status`'s `tailscale` (the same checks
 *    `tailscale status` runs, in the one call). Each failed check with its fix
 *    to copy; with every check passed, "Publish" runs `tailscale setup`.
 * 5. **Reachable from here**: `GET https://<address>/status` from this
 *    machine. For a local runtime it proves only that this node reaches
 *    itself, and says so.
 * 6. **Pair a device**: a name, then `pair --name … --runtime … --wait`, the
 *    link as a QR code and as text, a ten-minute countdown, and "Paired".
 * 7. **Devices**: `devices`, each with Revoke behind a confirmation.
 *
 * Only the first unfinished step is actionable; the ones after it wait.
 * Installing Tailscale, logging in and enabling HTTPS on the tailnet are not
 * steps: they need the user's account or root, so each gets its link and
 * command.
 *
 * No Obsidian import: the modal (`./modal.ts`) draws {@link RelaySetupModel}
 * and calls the actions; everything outside comes through
 * {@link RelaySetupHost}.
 */
import { MIN_RELAY_VERSION, WATCH_STDIN_RELAY_VERSION, relayVersionAtLeast, relayVersionOutdated } from '../relay/version';
import { RELAY_PROTOCOLS, withHostFacts } from '../relay/protocol';
import { RelayCliError, type RelayCli, type RelayCliStream } from './cli';

/** The relay's official installer (relay/install.sh on the default branch). */
export const RELAY_INSTALL_COMMAND =
	'curl -fsSL https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.sh | sh';
/** The same on Windows, in PowerShell (relay/install.ps1). */
export const RELAY_INSTALL_WINDOWS =
	'irm https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.ps1 | iex';

/** The installer for the CLI's host. */
export function relayInstallCommand(windows: boolean): string {
	return windows ? RELAY_INSTALL_WINDOWS : RELAY_INSTALL_COMMAND;
}
/** Linger, so a Linux user service runs without a login; copied, never run. */
export const LINGER_COMMAND = 'sudo loginctl enable-linger $USER';
/** The name a pairing starts from. */
export const DEFAULT_DEVICE_NAME = 'Phone';
/** The palette command's name. */
export const RELAY_SETUP_COMMAND_NAME = 'Set up phone access';
/** The "Ask Claude" agent's row name. */
export const ASK_CLAUDE_RELAY_AGENT_NAME = 'Install gjetr-relay';

export type StepId = 'installed' | 'service' | 'hc' | 'tailscale' | 'reach' | 'pair' | 'devices';

/**
 * - `done`: nothing to do; `warning`: done, with something worth saying.
 * - `todo`: the first unfinished step, the one that can be acted on.
 * - `waiting`: unfinished behind an earlier one.
 * - `checking`: its answer has not come yet.
 */
export type StepState = 'done' | 'warning' | 'todo' | 'waiting' | 'checking';

// --- what the CLI answers, as far as the flow reads it ---

export interface VersionInfo {
	version: string;
	protocols: number[];
}

export interface ServiceInfo {
	manager: string;
	installed: boolean;
	enabled: boolean;
	running: boolean;
	unitPath: string;
	/** Null off Linux. */
	linger: boolean | null;
}

export interface TailscaleCheck {
	id: string;
	ok: boolean;
	message: string;
	fix: string | null;
	fixUrl: string | null;
}

export interface TailscaleInfo {
	installed: boolean;
	running: boolean;
	dnsName: string | null;
	httpsPort: number;
	published: boolean;
	url: string | null;
	checks: TailscaleCheck[];
}

export interface StatusInfo {
	version: string;
	running: boolean;
	port: number;
	hc: { found: boolean; path: string; version: string | null; error: string | null };
	tailscale: TailscaleInfo;
	sessions: number | null;
	/**
	 * What the running daemon says it is; after an update, older than
	 * `version` (the binary's) until the service restarts. Null when no
	 * daemon answers, and from relays before 1.0.0-beta.3, which do not say.
	 */
	daemonVersion: string | null;
}

export interface DeviceInfo {
	id: string;
	name: string;
	publicKey: string;
	pairedAt: string;
	lastSeen: string | null;
	revokedAt: string | null;
	sessions: number;
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const strOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

export function parseVersion(value: unknown): VersionInfo {
	const r = record(value);
	return {
		version: str(r.version),
		protocols: Array.isArray(r.protocols) ? r.protocols.filter((p): p is number => typeof p === 'number') : [],
	};
}

export function parseService(value: unknown): ServiceInfo {
	const r = record(value);
	return {
		manager: str(r.manager),
		installed: r.installed === true,
		enabled: r.enabled === true,
		running: r.running === true,
		unitPath: str(r.unit_path),
		linger: typeof r.linger === 'boolean' ? r.linger : null,
	};
}

export function parseTailscale(value: unknown): TailscaleInfo {
	const r = record(value);
	const checks = Array.isArray(r.checks) ? r.checks.map(record) : [];
	return {
		installed: r.installed === true,
		running: r.running === true,
		dnsName: strOrNull(r.dns_name),
		httpsPort: num(r.https_port),
		published: r.published === true,
		url: strOrNull(r.url),
		checks: checks.map((check) => ({
			id: str(check.id),
			ok: check.ok === true,
			message: str(check.message),
			fix: strOrNull(check.fix),
			fixUrl: strOrNull(check.fix_url),
		})),
	};
}

export function parseStatus(value: unknown): StatusInfo {
	const r = record(value);
	const hc = record(r.hc);
	return {
		version: str(r.version),
		running: r.running === true,
		port: num(r.port),
		hc: { found: hc.found === true, path: str(hc.path), version: strOrNull(hc.version), error: strOrNull(hc.error) },
		tailscale: parseTailscale(r.tailscale),
		sessions: typeof r.sessions === 'number' ? r.sessions : null,
		daemonVersion: strOrNull(r.daemon_version),
	};
}

export function parseDevice(value: unknown): DeviceInfo {
	const r = record(value);
	return {
		id: str(r.id),
		name: str(r.name),
		publicKey: str(r.public_key),
		pairedAt: str(r.paired_at),
		lastSeen: strOrNull(r.last_seen),
		revokedAt: strOrNull(r.revoked_at),
		sessions: num(r.sessions),
	};
}

export function parseDevices(value: unknown): DeviceInfo[] {
	const list = record(value).devices;
	return Array.isArray(list) ? list.map(parseDevice).filter((device) => device.id.length > 0) : [];
}

// --- the checklist ---

/** One answer: not asked yet (null), the value, or what went wrong. */
export type Answer<T> = null | { ok: true; value: T } | { ok: false; error: RelayCliError };

/** What reaching `/status` from this machine found. */
export interface ReachResult {
	ok: boolean;
	/** What it said, or why not. */
	detail: string;
}

/** Everything the checklist knows, as the last refresh left it. */
export interface RelayFacts {
	version: Answer<VersionInfo>;
	service: Answer<ServiceInfo>;
	status: Answer<StatusInfo>;
	reach: ReachResult | null;
	devices: Answer<DeviceInfo[]>;
}

export const NO_FACTS: RelayFacts = { version: null, service: null, status: null, reach: null, devices: null };

/** The pairing step's own state. */
export type PairState =
	| { state: 'idle' }
	| { state: 'starting'; deviceName: string }
	| { state: 'showing'; deviceName: string; link: string; expiresAt: number }
	| { state: 'paired'; device: DeviceInfo }
	| { state: 'expired' }
	| { state: 'failed'; message: string };

/** The three ways to run the installer, as Get started offers them for hc. */
export interface InstallOffer {
	/** The command for the host, as copied. */
	command: string;
	label: 'Install' | 'Update';
	/** What "Run in a terminal tab" runs from here: the command, or `ssh -t <host> '<command>'`. */
	terminalCommand: string;
}

export interface SetupStep {
	id: StepId;
	title: string;
	state: StepState;
	/** What was found, or what is missing, a sentence a line. */
	lines: string[];
	/** Step 1: the installer, when it is missing or old. */
	install?: InstallOffer;
	/** A warning that does not block (linger, an old relay). */
	warning?: { text: string; copy: string | null };
	/** Step 4: each failed Tailscale check with its fix. */
	fixes?: { message: string; copy: string | null; url: string | null }[];
	/** The step's one button, when it has one. */
	button?: { label: string; action: 'start-service' | 'publish' | 'open-get-started' | 'check-again' };
}

export interface RelaySetupModel {
	runtimeName: string;
	/** Where the CLI runs: "this machine" or the SSH host. */
	where: string;
	busy: boolean;
	steps: SetupStep[];
	pair: PairState;
	/** Whether the pairing step can be used now: every step before it is done. */
	canPair: boolean;
	devices: DeviceInfo[];
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** `ssh -t <host> '<command>'` for a terminal tab, or the command itself on this machine. */
export function terminalCommandFor(target: 'local' | 'ssh', host: string, command: string): string {
	if (target !== 'ssh') return command;
	return `ssh -t ${host.trim()} '${command.replace(/'/g, `'\\''`)}'`;
}

/** The prompt "Ask Claude" starts its agent with, for the relay's installer. */
export function askClaudeRelayPrompt(target: 'local' | 'ssh', host: string, windows = false): string {
	if (target !== 'ssh' && windows) {
		return [
			'Install gjetr-relay, the relay that lets Gjetr on a phone reach herdr-core, on this machine, with its official installer.',
			'',
			'Run exactly this command in PowerShell, unchanged, as one tool call:',
			'',
			RELAY_INSTALL_WINDOWS,
			'',
			'Do not download or run anything else, and do not edit any files.',
			'When it has finished, verify the install by running `& "$env:USERPROFILE\\.local\\bin\\gjetr-relay.exe" version`, and tell me the version it reports.',
		].join('\n');
	}
	const command = target === 'ssh' ? `ssh -T ${host.trim()} '${RELAY_INSTALL_COMMAND}'` : RELAY_INSTALL_COMMAND;
	const verify =
		target === 'ssh'
			? `ssh -T ${host.trim()} '~/.local/bin/gjetr-relay version'`
			: '~/.local/bin/gjetr-relay version';
	return [
		`Install gjetr-relay, the relay that lets Gjetr on a phone reach herdr-core, ${target === 'ssh' ? `on the host ${host.trim()}` : 'on this machine'}, with its official installer.`,
		'',
		'Run exactly this command in a shell, unchanged, as one tool call:',
		'',
		command,
		'',
		'Do not use sudo, do not download or run anything else, and do not edit any files.',
		`When it has finished, verify the install by running \`${verify}\`, and tell me the version it reports.`,
	].join('\n');
}

/** How the service step names what runs the relay. */
function serviceKind(manager: string): { running: string; starts: string } {
	if (manager === 'taskscheduler') return { running: 'Running as a Task Scheduler task, started at logon.', starts: 'does not start at logon' };
	return { running: `Running as a ${manager || 'user'} service.`, starts: 'does not start at boot' };
}

/** "Last seen 3 h ago"-style text is the modal's; here only whether a device counts. */
export function activeDevices(devices: readonly DeviceInfo[]): DeviceInfo[] {
	return devices.filter((device) => device.revokedAt === null);
}

/**
 * The checklist for what is known. Pure: the tests drive it with faked CLI
 * answers. Each step's own state first, then everything after the first
 * unfinished one waits.
 */
export function relaySetupModel(input: {
	runtimeName: string;
	target: 'local' | 'ssh';
	host: string;
	facts: RelayFacts;
	pair: PairState;
	busy: boolean;
	/** The CLI's host runs Windows (a local runtime on Windows). */
	windows?: boolean;
}): RelaySetupModel {
	const { facts, target, host } = input;
	const where = target === 'ssh' ? host.trim() : 'this machine';
	const steps: SetupStep[] = [];
	const install = relayInstallCommand(target !== 'ssh' && input.windows === true);
	const installOffer = (label: 'Install' | 'Update'): InstallOffer => ({
		command: install,
		label,
		terminalCommand: terminalCommandFor(target, host, install),
	});

	// 1. Relay installed.
	const installed: SetupStep = { id: 'installed', title: 'Relay installed', state: 'checking', lines: [] };
	if (facts.version?.ok) {
		const { version, protocols } = facts.version.value;
		installed.state = 'done';
		installed.lines.push(`gjetr-relay ${version || '(unknown version)'} on ${where}.`);
		if (relayVersionOutdated(version)) {
			installed.state = 'warning';
			installed.warning = { text: `This Gjetr expects ${MIN_RELAY_VERSION} or newer. Update it with the same command.`, copy: null };
			installed.install = installOffer('Update');
		}
		if (protocols.length > 0 && !protocols.some((p) => RELAY_PROTOCOLS.includes(p))) {
			installed.state = 'warning';
			installed.warning = {
				text: `The relay speaks protocol ${protocols.join(', ')}; this Gjetr speaks ${RELAY_PROTOCOLS.join(', ')}. Update the relay or Gjetr.`,
				copy: null,
			};
			installed.install = installOffer('Update');
		}
	} else if (facts.version && !facts.version.ok) {
		installed.state = 'todo';
		if (facts.version.error.code === 'not_installed') {
			installed.lines.push(`gjetr-relay is not installed on ${where}. Its official installer is this command; the plugin never downloads anything itself:`);
			installed.install = installOffer('Install');
		} else {
			installed.lines.push(`Could not ask gjetr-relay on ${where}: ${facts.version.error.message}`);
			installed.install = installOffer('Install');
			installed.button = { label: 'Check again', action: 'check-again' };
		}
	}
	steps.push(installed);

	// 2. Service running.
	const service: SetupStep = { id: 'service', title: 'Service running', state: 'checking', lines: [] };
	if (facts.service?.ok) {
		const info = facts.service.value;
		const kind = serviceKind(info.manager);
		if (info.installed && info.running) {
			service.state = 'done';
			service.lines.push(kind.running);
		} else {
			service.state = 'todo';
			const runningByHand = !info.installed && facts.status?.ok === true && facts.status.value.running;
			service.lines.push(
				info.installed
					? 'The relay service is installed but not running.'
					: runningByHand
						? `A relay is running, but not as a service: it stops with the terminal that started it, and ${kind.starts}.`
						: 'The relay does not run as a service yet.',
			);
			service.button = { label: 'Start the relay', action: 'start-service' };
		}
		const daemon = facts.status?.ok ? facts.status.value.daemonVersion : null;
		const binary = facts.version?.ok ? facts.version.value.version : '';
		if (service.state === 'done' && daemon && binary && daemon !== binary) {
			// An update replaced the binary; the service runs the old one
			// until `service install` restarts it.
			service.state = 'warning';
			service.lines.push(`The service still runs gjetr-relay ${daemon}; ${binary} is installed. Restart it to run the new one.`);
			service.button = { label: 'Restart the relay', action: 'start-service' };
		}
		if (info.linger === false) {
			service.warning = {
				text: 'Without lingering, the relay stops when you log out and does not start at boot. To keep it running, run this on the host:',
				copy: LINGER_COMMAND,
			};
			if (service.state === 'done') service.state = 'warning';
		}
	} else if (facts.service && !facts.service.ok) {
		service.state = 'todo';
		service.lines.push(`Could not read the service: ${facts.service.error.message}`);
		service.button = { label: 'Start the relay', action: 'start-service' };
	}
	steps.push(service);

	// 3. hc reachable.
	const hc: SetupStep = { id: 'hc', title: 'herdr-core found', state: 'checking', lines: [] };
	const status = facts.status?.ok ? facts.status.value : null;
	if (status) {
		if (status.hc.found) {
			hc.state = 'done';
			hc.lines.push(`hc at ${status.hc.path}${status.hc.version ? `, ${status.hc.version}` : ''}.`);
		} else {
			hc.state = 'todo';
			hc.lines.push(`The relay does not find hc on ${where}${status.hc.error ? `: ${status.hc.error}` : '.'}`);
			hc.lines.push('Install herdr-core there first; Get started has its installer.');
			hc.button = { label: 'Open Get started', action: 'open-get-started' };
		}
	} else if (facts.status && !facts.status.ok) {
		hc.state = 'todo';
		hc.lines.push(`Could not read the relay's status: ${facts.status.error.message}`);
		hc.button = { label: 'Check again', action: 'check-again' };
	}
	steps.push(hc);

	// 4. Published on the tailnet.
	const tailscale: SetupStep = { id: 'tailscale', title: 'Published on the tailnet', state: 'checking', lines: [] };
	if (status) {
		const ts = status.tailscale;
		if (ts.published) {
			tailscale.state = 'done';
			tailscale.lines.push(ts.url ? `At ${ts.url}` : `On HTTPS port ${ts.httpsPort}.`);
		} else {
			tailscale.state = 'todo';
			const failed = ts.checks.filter((check) => !check.ok && check.message);
			if (failed.length === 0) {
				tailscale.lines.push(`Not published yet. "Publish" runs tailscale serve on HTTPS port ${ts.httpsPort}, never funnel.`);
				tailscale.button = { label: 'Publish', action: 'publish' };
			} else {
				tailscale.lines.push('Tailscale needs this first:');
				tailscale.fixes = failed.map((check) => ({ message: check.message, copy: check.fix, url: check.fixUrl }));
				tailscale.button = { label: 'Check again', action: 'check-again' };
			}
		}
	}
	steps.push(tailscale);

	// 5. Reachable from here.
	const reach: SetupStep = { id: 'reach', title: 'Reachable from here', state: 'checking', lines: [] };
	if (facts.reach) {
		reach.state = facts.reach.ok ? 'done' : 'todo';
		reach.lines.push(facts.reach.detail);
		if (target === 'local') {
			reach.lines.push('This runtime is on this machine, so this proves only that this machine reaches itself.');
		}
		if (!facts.reach.ok) reach.button = { label: 'Check again', action: 'check-again' };
	} else if (status && !status.tailscale.published) {
		reach.state = 'waiting';
	}
	steps.push(reach);

	// 6. Pair a device, 7. Devices.
	const devices = facts.devices?.ok ? facts.devices.value : [];
	const pair: SetupStep = { id: 'pair', title: 'Pair a device', state: 'todo', lines: [] };
	if (activeDevices(devices).length > 0) pair.state = 'done';
	if (input.pair.state === 'paired') pair.state = 'done';
	steps.push(pair);
	const list: SetupStep = { id: 'devices', title: 'Devices', state: 'done', lines: [] };
	if (facts.devices && !facts.devices.ok) list.lines.push(`Could not list devices: ${facts.devices.error.message}`);
	else if (devices.length === 0 && facts.devices) list.lines.push('No device is paired yet.');
	steps.push(list);

	// Only the first unfinished step is actionable; everything after it waits.
	let blockedBy: 'todo' | 'checking' | null = null;
	for (const step of steps) {
		if (step.id === 'devices') break;
		if (blockedBy) {
			if (blockedBy === 'todo') step.state = 'waiting';
			delete step.button;
			continue;
		}
		if (step.state === 'todo' || step.state === 'checking') blockedBy = step.state;
	}
	const ready = (state: StepState): boolean => state === 'done' || state === 'warning';
	const canPair = steps.filter((step) => step.id !== 'pair' && step.id !== 'devices').every((step) => ready(step.state));

	return {
		runtimeName: input.runtimeName,
		where,
		busy: input.busy,
		steps,
		pair: input.pair,
		canPair,
		devices,
	};
}

// --- the flow ---

/** What the flow needs from the plugin; fakes in tests. */
export interface RelaySetupHost {
	/** The CLI on the runtime's host. */
	readonly cli: RelayCli;
	readonly runtimeId: string;
	runtimeName(): string;
	/**
	 * The vault's folder on the runtime's host and its space, which the
	 * pairing link carries to a phone without the synced settings (ADR-0015);
	 * empty where not known.
	 */
	hostFacts(): { vaultPath: string; space: string };
	/** `GET <url>` from this machine, its body as JSON; throws when unreachable. */
	fetchJson(url: string): Promise<unknown>;
	copy(text: string): Promise<void>;
	/** A shell tab with `command` typed for it (Get started's way); null when it could not open. */
	runInTerminal(command: string): Promise<unknown>;
	/** An agent prompted to run the installer, in the asking permission mode (Get started's way). */
	askClaude(prompt: string, name: string): Promise<unknown>;
	/** Whether the terminal tab and Ask Claude can run here, with why not. */
	offers(): { terminal: string | null; askClaude: string | null; terminalLabel?: string };
	openGetStarted(): void;
	notice(message: string): void;
	now(): number;
}

/** `wss://host:port/` → `https://host:port/status`. */
export function statusUrlOf(url: string): string | null {
	try {
		const parsed = new URL(url);
		parsed.protocol = parsed.protocol === 'ws:' ? 'http:' : 'https:';
		parsed.pathname = '/status';
		parsed.search = '';
		return parsed.toString();
	} catch {
		return null;
	}
}

/** What `/status` said, as the reach step shows it. */
export function readReach(body: unknown): ReachResult {
	const r = record(body);
	if (r.relay !== 'gjetr-relay') return { ok: false, detail: 'Something answered, but it is not gjetr-relay.' };
	const protocols = Array.isArray(r.protocols) ? r.protocols.filter((p): p is number => typeof p === 'number') : [];
	if (!protocols.some((p) => RELAY_PROTOCOLS.includes(p))) {
		return {
			ok: false,
			detail: `The relay answers, but speaks protocol ${protocols.join(', ') || 'none'}; this Gjetr speaks ${RELAY_PROTOCOLS.join(', ')}.`,
		};
	}
	return { ok: true, detail: `gjetr-relay ${str(r.version)} answers from this machine.` };
}

export class RelaySetupFlow {
	private facts: RelayFacts = NO_FACTS;
	private pairState: PairState = { state: 'idle' };
	private pairing: RelayCliStream | null = null;
	/** Moves on with each cancel, so a pairing still starting knows it was. */
	private pairAttempt = 0;
	private busy = false;
	private refreshing: Promise<void> | null = null;
	private disposed = false;
	private readonly listeners = new Set<() => void>();

	constructor(private readonly host: RelaySetupHost) {}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private changed(): void {
		if (this.disposed) return;
		for (const listener of [...this.listeners]) listener();
	}

	model(): RelaySetupModel {
		const target = this.host.cli.target;
		return relaySetupModel({
			runtimeName: this.host.runtimeName(),
			target: target.target,
			host: target.host,
			facts: this.facts,
			pair: this.pairState,
			busy: this.busy,
			windows: target.windows === true,
		});
	}

	get currentFacts(): RelayFacts {
		return this.facts;
	}

	/** Asks every step again, in order; a missing relay stops there. */
	refresh(): Promise<void> {
		if (this.refreshing) return this.refreshing;
		this.refreshing = (async () => {
			try {
				await this.check();
			} finally {
				this.refreshing = null;
				this.changed();
			}
		})();
		return this.refreshing;
	}

	private async ask<T>(args: string[], parse: (value: unknown) => T): Promise<NonNullable<Answer<T>>> {
		try {
			return { ok: true, value: parse(await this.host.cli.run(args)) };
		} catch (error) {
			const failure = error instanceof RelayCliError ? error : new RelayCliError('failed', describe(error));
			return { ok: false, error: failure };
		}
	}

	private async check(): Promise<void> {
		this.facts = NO_FACTS;
		this.changed();
		const version = await this.ask(['version'], parseVersion);
		this.facts = { ...this.facts, version };
		this.changed();
		if (!version.ok) return;
		const [service, status, devices] = await Promise.all([
			this.ask(['service', 'status'], parseService),
			this.ask(['status'], parseStatus),
			this.ask(['devices'], parseDevices),
		]);
		this.facts = { ...this.facts, service, status, devices };
		this.changed();
		const url = status.ok && status.value.tailscale.published ? status.value.tailscale.url : null;
		if (!url) return;
		const statusUrl = statusUrlOf(url);
		if (!statusUrl) return;
		let reach: ReachResult;
		try {
			reach = readReach(await this.host.fetchJson(statusUrl));
		} catch (error) {
			reach = { ok: false, detail: `${statusUrl} did not answer from this machine: ${describe(error)}` };
		}
		this.facts = { ...this.facts, reach };
	}

	/** Runs one CLI action, then checks everything again. */
	private async act(args: string[], done: string): Promise<boolean> {
		if (this.busy) return false;
		this.busy = true;
		this.changed();
		let ok = true;
		try {
			await this.host.cli.run(args);
			this.host.notice(`Gjetr: ${done}`);
		} catch (error) {
			ok = false;
			this.host.notice(`Gjetr: ${describe(error)}`);
		} finally {
			this.busy = false;
		}
		await this.refresh();
		return ok;
	}

	/** "Start the relay": `service install`, which enables, starts and restarts it. */
	startService(): Promise<boolean> {
		return this.act(['service', 'install'], 'the relay service is started.');
	}

	/** "Publish": `tailscale setup` (tailscale serve, never funnel). */
	publish(): Promise<boolean> {
		return this.act(['tailscale', 'setup'], 'the relay is published on the tailnet.');
	}

	/** Revokes a device; its live sessions end with 4002. */
	revoke(id: string): Promise<boolean> {
		return this.act(['revoke', id], 'the device is revoked.');
	}

	async copy(text: string, what = 'The command'): Promise<void> {
		try {
			await this.host.copy(text);
			this.host.notice(`Gjetr: ${what} is on the clipboard.`);
		} catch (error) {
			this.host.notice(`Gjetr: could not copy. ${describe(error)}`);
		}
	}

	runInstallerInTerminal(): Promise<unknown> {
		const target = this.host.cli.target;
		const install = relayInstallCommand(target.target !== 'ssh' && target.windows === true);
		return this.host.runInTerminal(terminalCommandFor(target.target, target.host, install));
	}

	askClaudeToInstall(): Promise<unknown> {
		const target = this.host.cli.target;
		return this.host.askClaude(askClaudeRelayPrompt(target.target, target.host, target.windows === true), ASK_CLAUDE_RELAY_AGENT_NAME);
	}

	openGetStarted(): void {
		this.host.openGetStarted();
	}

	/**
	 * "Show pairing code": `pair --name <name> --runtime <id> --wait`. The
	 * invite line shows the link; `paired` or `expired` ends it. A second
	 * pairing cancels the first.
	 */
	async pair(name: string): Promise<void> {
		const deviceName = name.trim() || DEFAULT_DEVICE_NAME;
		this.cancelPair();
		const attempt = this.pairAttempt;
		this.pairState = { state: 'starting', deviceName };
		this.changed();
		let stream: RelayCliStream;
		const mine: { stream: RelayCliStream | null } = { stream: null };
		// A relay that takes --watch-stdin ends the wait, and cancels the
		// link, when this side goes away; an older one refuses the flag.
		const version = this.facts.version?.ok ? this.facts.version.value.version : '';
		const watch = relayVersionAtLeast(version, WATCH_STDIN_RELAY_VERSION);
		const args = ['pair', '--name', deviceName, '--runtime', this.host.runtimeId, '--wait'];
		if (watch) args.push('--watch-stdin');
		try {
			stream = await this.host.cli.stream(
				args,
				(event) => {
					if (mine.stream && this.pairing !== mine.stream) return;
					this.pairEvent(event, deviceName);
				},
				{ holdStdin: watch },
			);
		} catch (error) {
			if (attempt !== this.pairAttempt) return;
			this.pairState = { state: 'failed', message: describe(error) };
			this.changed();
			return;
		}
		// Cancelled, superseded or closed while the CLI was being found:
		// this stream is nobody's, so it ends at once.
		if (attempt !== this.pairAttempt) {
			stream.cancel();
			return;
		}
		mine.stream = stream;
		this.pairing = stream;
		try {
			await stream.done;
			// An event handler may have moved the state on while this waited.
			if (this.pairing === stream && this.currentPair().state === 'showing') this.pairState = { state: 'expired' };
		} catch (error) {
			if (this.pairing === stream) this.pairState = { state: 'failed', message: describe(error) };
		}
		if (this.pairing === stream) {
			this.pairing = null;
			this.changed();
			if (this.currentPair().state === 'paired') void this.refresh();
		}
	}

	/** The pairing's state as it is now, which events change behind an await. */
	private currentPair(): PairState {
		return this.pairState;
	}

	private pairEvent(event: Record<string, unknown>, deviceName: string): void {
		switch (event.event) {
			case 'invite': {
				const expires = Date.parse(str(event.expires_at));
				this.pairState = {
					state: 'showing',
					deviceName: str(event.device_name) || deviceName,
					link: withHostFacts(str(event.link), this.host.hostFacts()),
					expiresAt: Number.isNaN(expires) ? this.host.now() + 10 * 60_000 : expires,
				};
				break;
			}
			case 'paired':
				this.pairState = { state: 'paired', device: parseDevice(event.device) };
				break;
			case 'expired':
				this.pairState = { state: 'expired' };
				break;
			default:
				return;
		}
		this.changed();
	}

	/**
	 * Stops waiting for a pairing. The relay cancels the link when the
	 * waiter goes away, which over SSH it sees only with --watch-stdin
	 * ({@link WATCH_STDIN_RELAY_VERSION} on); an older relay's link stays
	 * live until it expires.
	 */
	cancelPair(): void {
		this.pairAttempt++;
		const pairing = this.pairing;
		this.pairing = null;
		pairing?.cancel();
		if (this.pairState.state === 'starting' || this.pairState.state === 'showing') this.pairState = { state: 'idle' };
	}

	/** The modal closed: nothing more to draw. */
	dispose(): void {
		this.cancelPair();
		this.disposed = true;
		this.listeners.clear();
	}
}
