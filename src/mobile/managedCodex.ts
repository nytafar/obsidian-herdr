/**
 * Managed Codex on a phone (spec 0.12.0, §13.3): the desktop's own managed
 * agents (`../hc/managedAgents.ts`) and bootstrap (`../hc/managedCodex.ts`)
 * over the mobile connection, with the App Server reached through a stream
 * the relay carries (`../codex/appServerStreams.ts`) where the desktop opens
 * its socket.
 *
 * - **What the phone asks of hc is what the desktop asks:** the preflight
 *   with one `machine.exec`, the App Server's and the TUI's `terminal.run`,
 *   the labels. All of it rides the connection's own client.
 * - **The platform rule** offers it only while the transport carries App
 *   Server streams; without one (an older relay, or a transport that has not
 *   said yet) a managed agent is its TUI's terminal, with the reason.
 * - **One per connection,** registered on its scope, so the native view,
 *   the senders, the actions and the rows find it as the desktop's do
 *   (`managedAgentsOf`). Disposed with the connection; nothing on the core
 *   is stopped.
 *
 * No Node: the bundle loads this on a phone.
 */

import { streamChannel, streamForSocket, type AppServerStreams } from '../codex/appServerStreams';
import { managedPlatform, MANAGED_UNAVAILABLE } from '../codex/managed';
import { appServerAnswers } from '../codex/probe';
import { HcManagedAgents, registerManagedAgents, type HcManagedAgentsOptions } from '../hc/managedAgents';
import { HcManagedCodex } from '../hc/managedCodex';
import type { HcClient } from '../hc/client';
import type { HcScope } from '../hc/scope';
import { clearTimer, setTimer } from '../hostTimers';

export interface MobileManagedOptions {
	client: Pick<HcClient, 'request' | 'state' | 'on'>;
	scope: HcScope;
	endpointId: string;
	/** This vault's Gjetr client id on this device, in its messages' `clientId`. */
	clientId: string;
	clientVersion: string;
	/** The App Server streams of the connection's transport, or null where it has none. */
	streams: () => AppServerStreams | null;
	/** The vault's folder on the host, where the preflight runs from (§8.1); empty while unknown. */
	preflightCwd: () => string;
	/** The offer or the unfinished starts changed: the sheet's + menu draws again. */
	changed?: () => void;
	/** Overrides, in tests. */
	agentOptions?: HcManagedAgentsOptions['agentOptions'];
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	newBindingId?: () => string;
}

/** Why managed Codex is not offered on this connection, or null. */
export function phoneManagedIssue(streams: AppServerStreams | null): string | null {
	const why = streams ? streams.unavailable() : MANAGED_UNAVAILABLE;
	if (why !== null) return why;
	return managedPlatform({ target: 'ssh', device: 'phone', clientOs: null, appServerStreams: true });
}

/**
 * The managed agents of one mobile connection, registered on its scope and
 * asked the preflight each time the connection comes up. Returns them with
 * the release that lets them go.
 */
export function mobileManagedAgents(options: MobileManagedOptions): { agents: HcManagedAgents; dispose: () => void } {
	const { client, scope } = options;
	const send = () => (client.state === 'connected' ? <T,>(method: string, params: unknown) => client.request<T>(method, params) : null);
	const unavailable = (): never => {
		throw new Error(phoneManagedIssue(options.streams()) ?? MANAGED_UNAVAILABLE);
	};
	const sleep =
		options.sleep ??
		((ms: number) =>
			new Promise<void>((resolve) => {
				setTimer(resolve, ms);
			}));
	const bootstrap = new HcManagedCodex({
		send,
		terminals: () => scope.terminals(),
		probe: (socket) => {
			const streams = options.streams();
			if (!streams || streams.unavailable() !== null) return Promise.reject(new Error(phoneManagedIssue(streams) ?? MANAGED_UNAVAILABLE));
			return streamForSocket(streams, socket).then((duplex) => appServerAnswers(() => duplex));
		},
		sleep,
		now: options.now ?? (() => Date.now()),
		...(options.newBindingId ? { newBindingId: options.newBindingId } : {}),
	});
	const preflightCwd = (): string => options.preflightCwd().trim();
	const agents = new HcManagedAgents({
		scope,
		bootstrap,
		clientId: options.clientId,
		endpointId: options.endpointId,
		clientVersion: options.clientVersion,
		platformIssue: () => phoneManagedIssue(options.streams()),
		channel: (binding) => {
			const streams = options.streams();
			return streams && streams.unavailable() === null ? streamChannel(streams, binding) : Promise.resolve().then(unavailable);
		},
		...(preflightCwd() ? { preflightCwd: preflightCwd() } : {}),
		live: () => client.state === 'connected',
		offerChanged: () => options.changed?.(),
		startsChanged: () => options.changed?.(),
		...(options.now ? { now: options.now } : {}),
		...(options.agentOptions ? { agentOptions: options.agentOptions } : {}),
	});
	registerManagedAgents(scope, agents);
	scope.managedRows = () => agents.rows();
	const check = (): void => {
		const cwd = preflightCwd();
		if (cwd) void agents.checkPreflight(cwd).catch(() => undefined);
	};
	const offs = [
		client.on('connected', check),
		client.on('disconnected', () => agents.forgetPreflight()),
	];
	// The transport said whether it carries streams (a relay's answer to its handshake): read the bindings
	// again under the new answer, and ask the preflight once it may be offered.
	let settle: ReturnType<typeof setTimer> | null = null;
	const streamsChanged = (): void => {
		clearTimer(settle);
		settle = setTimer(() => {
			settle = null;
			agents.platformChanged();
			if (client.state === 'connected') check();
		}, 0);
	};
	let offStreams: (() => void) | null = null;
	let watched: AppServerStreams | null = null;
	const watchStreams = (): void => {
		const streams = options.streams();
		if (streams === watched) return;
		offStreams?.();
		watched = streams;
		offStreams = streams?.onChange?.(streamsChanged) ?? null;
	};
	watchStreams();
	offs.push(client.on('connected', watchStreams));
	if (client.state === 'connected') check();
	return {
		agents,
		dispose: () => {
			for (const off of offs) off();
			offStreams?.();
			clearTimer(settle);
			agents.dispose();
		},
	};
}

/** Whether "Codex (managed)" is on offer on a connection now: its stream and its preflight (§11.1). */
export function managedCodexOffered(connection: { readonly managed?: HcManagedAgents | null }): boolean {
	return connection.managed?.startIssue() === null;
}
