import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	HandshakeState,
	NOISE_MAX_PLAINTEXT,
	type NoiseKeyPair,
	type NoisePattern,
	generateKeyPair,
	keyPairFromPrivate,
	openTransport,
	sealTransport,
} from '../src/relay/noise';
import {
	ClientHandshake,
	RELAY_PROLOGUE,
	base64urlDecode,
	base64urlEncode,
	inviteId,
	pairConfirmation,
	parsePairLink,
	withHostFacts,
	parsePairLinkText,
	readPaired,
	relayCloseKind,
	relayCloseRetries,
	relayFingerprint,
} from '../src/relay/protocol';

interface Vector {
	protocol_name: string;
	init_prologue: string;
	init_psks?: string[];
	init_static: string;
	init_ephemeral: string;
	init_remote_static: string;
	resp_prologue: string;
	resp_psks?: string[];
	resp_static: string;
	resp_ephemeral: string;
	handshake_hash: string;
	messages: { payload: string; ciphertext: string }[];
}

const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'noise-vectors.json'), 'utf8')) as {
	vectors: Vector[];
};

const hex = (text: string): Uint8Array => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));
const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe('Noise against the cacophony vectors', () => {
	for (const vector of fixture.vectors) {
		const pattern: NoisePattern = vector.protocol_name.includes('IKpsk2') ? 'IKpsk2' : 'IK';
		it(vector.protocol_name, () => {
			const responderStatic = keyPairFromPrivate(hex(vector.resp_static));
			const initiator = new HandshakeState({
				pattern,
				initiator: true,
				prologue: hex(vector.init_prologue),
				s: keyPairFromPrivate(hex(vector.init_static)),
				rs: hex(vector.init_remote_static),
				psk: vector.init_psks?.[0] ? hex(vector.init_psks[0]) : undefined,
				e: keyPairFromPrivate(hex(vector.init_ephemeral)),
			});
			const responder = new HandshakeState({
				pattern,
				initiator: false,
				prologue: hex(vector.resp_prologue),
				s: responderStatic,
				psk: vector.resp_psks?.[0] ? hex(vector.resp_psks[0]) : undefined,
				e: keyPairFromPrivate(hex(vector.resp_ephemeral)),
			});
			const [m1, m2, ...transport] = vector.messages;
			if (!m1 || !m2) throw new Error('vector without a handshake');

			const c1 = initiator.writeMessage(hex(m1.payload));
			expect(toHex(c1)).toBe(m1.ciphertext);
			expect(toHex(responder.readMessage(c1))).toBe(m1.payload);
			const c2 = responder.writeMessage(hex(m2.payload));
			expect(toHex(c2)).toBe(m2.ciphertext);
			expect(toHex(initiator.readMessage(c2))).toBe(m2.payload);

			expect(initiator.complete && responder.complete).toBe(true);
			expect(toHex(initiator.handshakeHash)).toBe(vector.handshake_hash);
			expect(toHex(responder.handshakeHash)).toBe(vector.handshake_hash);
			expect(toHex(responder.remoteStatic as Uint8Array)).toBe(
				toHex(keyPairFromPrivate(hex(vector.init_static)).publicKey),
			);

			const i = initiator.split();
			const r = responder.split();
			// After the handshake the vectors alternate, the initiator first.
			transport.forEach((message, index) => {
				const [from, to] = index % 2 === 0 ? [i, r] : [r, i];
				const sealed = sealTransport(from.send, hex(message.payload));
				expect(toHex(sealed)).toBe(message.ciphertext);
				expect(toHex(openTransport(to.receive, sealed))).toBe(message.payload);
			});
		});
	}

	it('covers both patterns', () => {
		expect(fixture.vectors.map((v) => v.protocol_name).sort()).toEqual([
			'Noise_IK_25519_ChaChaPoly_SHA256',
			'Noise_IKpsk2_25519_ChaChaPoly_SHA256',
		]);
	});
});

function pairOf(pattern: NoisePattern, options: { psk?: Uint8Array; respPsk?: Uint8Array; rs?: Uint8Array } = {}) {
	const relay = generateKeyPair();
	const device = generateKeyPair();
	const initiator = new HandshakeState({
		pattern,
		initiator: true,
		prologue: RELAY_PROLOGUE,
		s: device,
		rs: options.rs ?? relay.publicKey,
		psk: options.psk,
	});
	const responder = new HandshakeState({
		pattern,
		initiator: false,
		prologue: RELAY_PROLOGUE,
		s: relay,
		psk: options.respPsk ?? options.psk,
	});
	return { relay, device, initiator, responder };
}

describe('Noise refusals', () => {
	it('the responder learns the device key from message 1', () => {
		const { device, initiator, responder } = pairOf('IK');
		responder.readMessage(initiator.writeMessage(text('hi')));
		expect(toHex(responder.remoteStatic as Uint8Array)).toBe(toHex(device.publicKey));
	});

	it('a message 1 for another relay key does not decrypt', () => {
		const { initiator, responder } = pairOf('IK', { rs: generateKeyPair().publicKey });
		expect(() => responder.readMessage(initiator.writeMessage(text('hi')))).toThrow();
	});

	it('an IKpsk2 message 1 does not read as IK, and an IK one not as IKpsk2', () => {
		const psk = generateKeyPair().privateKey;
		const pairing = pairOf('IKpsk2', { psk });
		const asIk = new HandshakeState({
			pattern: 'IK',
			initiator: false,
			prologue: RELAY_PROLOGUE,
			s: pairing.relay,
		});
		expect(() => asIk.readMessage(pairing.initiator.writeMessage(text('{}')))).toThrow();

		const session = pairOf('IK');
		const asPsk = new HandshakeState({
			pattern: 'IKpsk2',
			initiator: false,
			prologue: RELAY_PROLOGUE,
			s: session.relay,
			psk,
		});
		expect(() => asPsk.readMessage(session.initiator.writeMessage(text('{}')))).toThrow();
	});

	it('IKpsk2 message 1 reads the same under any PSK, so the relay can find the invite first', () => {
		const relay = generateKeyPair();
		const device = generateKeyPair();
		const psk = generateKeyPair().privateKey;
		const initiator = new HandshakeState({
			pattern: 'IKpsk2',
			initiator: true,
			prologue: RELAY_PROLOGUE,
			s: device,
			rs: relay.publicKey,
			psk,
		});
		const m1 = initiator.writeMessage(text('{"invite":"x"}'));
		const placeholder = new HandshakeState({
			pattern: 'IKpsk2',
			initiator: false,
			prologue: RELAY_PROLOGUE,
			s: relay,
			psk: new Uint8Array(32),
		});
		expect(new TextDecoder().decode(placeholder.readMessage(m1))).toBe('{"invite":"x"}');
		const real = new HandshakeState({ pattern: 'IKpsk2', initiator: false, prologue: RELAY_PROLOGUE, s: relay, psk });
		real.readMessage(m1);
		initiator.readMessage(real.writeMessage(text('{}')));
		// The placeholder's message 2 does not verify on the phone.
		const other = new HandshakeState({
			pattern: 'IKpsk2',
			initiator: true,
			prologue: RELAY_PROLOGUE,
			s: device,
			rs: relay.publicKey,
			psk,
		});
		const wrong = new HandshakeState({
			pattern: 'IKpsk2',
			initiator: false,
			prologue: RELAY_PROLOGUE,
			s: relay,
			psk: new Uint8Array(32),
		});
		wrong.readMessage(other.writeMessage(text('{}')));
		expect(() => other.readMessage(wrong.writeMessage(text('{}')))).toThrow();
	});

	it('a different prologue fails the handshake', () => {
		const relay = generateKeyPair();
		const initiator = new HandshakeState({
			pattern: 'IK',
			initiator: true,
			prologue: text('gjetr-relay/1 gjetr-relay.2'),
			s: generateKeyPair(),
			rs: relay.publicKey,
		});
		const responder = new HandshakeState({ pattern: 'IK', initiator: false, prologue: RELAY_PROLOGUE, s: relay });
		expect(() => responder.readMessage(initiator.writeMessage(text('{}')))).toThrow();
	});

	it('a flipped bit anywhere in a handshake message is refused', () => {
		for (const index of [0, 31, 32, 60, 80, 95]) {
			const { initiator, responder } = pairOf('IK');
			const m1 = initiator.writeMessage(text('{"a":1}'));
			const tampered = m1.slice();
			tampered[index % tampered.length]! ^= 1;
			expect(() => responder.readMessage(tampered)).toThrow();
		}
	});

	it('a failed handshake state refuses further use', () => {
		const { initiator, responder } = pairOf('IK');
		const m1 = initiator.writeMessage(text('{}'));
		expect(() => responder.readMessage(m1.subarray(0, 40))).toThrow();
		expect(() => responder.readMessage(m1)).toThrow(/failed/);
	});

	it('transport: tampered, replayed and reordered messages fail', () => {
		const { initiator, responder } = pairOf('IK');
		responder.readMessage(initiator.writeMessage(text('{}')));
		initiator.readMessage(responder.writeMessage(text('{}')));
		const i = initiator.split();
		const r = responder.split();
		const a = sealTransport(i.send, text('one'));
		const b = sealTransport(i.send, text('two'));
		expect(() => openTransport(r.receive, b)).toThrow();
		expect(new TextDecoder().decode(openTransport(r.receive, a))).toBe('one');
		expect(() => openTransport(r.receive, a)).toThrow();
		const flipped = b.slice();
		flipped[0]! ^= 1;
		expect(() => openTransport(r.receive, flipped)).toThrow();
		expect(new TextDecoder().decode(openTransport(r.receive, b))).toBe('two');
	});

	it('carries the largest plaintext and refuses one byte more', () => {
		const { initiator, responder } = pairOf('IK');
		responder.readMessage(initiator.writeMessage(text('{}')));
		initiator.readMessage(responder.writeMessage(text('{}')));
		const i = initiator.split();
		const r = responder.split();
		const big = new Uint8Array(NOISE_MAX_PLAINTEXT).fill(7);
		const sealed = sealTransport(i.send, big);
		expect(sealed.length).toBe(65535);
		expect(openTransport(r.receive, sealed)).toEqual(big);
		expect(() => sealTransport(i.send, new Uint8Array(NOISE_MAX_PLAINTEXT + 1))).toThrow();
	});

	it('refuses a low-order public key', () => {
		const initiator = new HandshakeState({
			pattern: 'IK',
			initiator: true,
			prologue: RELAY_PROLOGUE,
			s: generateKeyPair(),
			rs: new Uint8Array(32),
		});
		expect(() => initiator.writeMessage(text('{}'))).toThrow();
	});
});

describe('the relay protocol, client side', () => {
	/** A relay in miniature, from section 8, for the client's half. */
	function relayAnswer(relay: NoiseKeyPair, m1: Uint8Array, psk?: Uint8Array) {
		const responder = new HandshakeState({
			pattern: psk ? 'IKpsk2' : 'IK',
			initiator: false,
			prologue: RELAY_PROLOGUE,
			s: relay,
			psk,
		});
		const payload = JSON.parse(new TextDecoder().decode(responder.readMessage(m1))) as Record<string, string>;
		const m2 = responder.writeMessage(text(JSON.stringify({ relay: '1.0.0', device_id: 'd_0123456789ab' })));
		return { payload, m2, transport: responder.split(), deviceKey: responder.remoteStatic };
	}

	it('a session handshake sends the payload section 1 names', () => {
		const relay = generateKeyPair();
		const device = generateKeyPair();
		const client = new ClientHandshake({
			mode: 'session',
			relayKey: relay.publicKey,
			device,
			deviceName: 'Pixel',
			client: 'gjetr 0.8.0',
		});
		const { payload, m2, transport } = relayAnswer(relay, client.first);
		expect(payload).toEqual({ device: 'Pixel', client: 'gjetr 0.8.0', mode: 'session' });
		const { hello, transport: mine } = client.readReply(m2);
		expect(hello).toEqual({ relay: '1.0.0', deviceId: 'd_0123456789ab' });
		expect(new TextDecoder().decode(openTransport(transport.receive, sealTransport(mine.send, text('x'))))).toBe('x');
	});

	it('pairing: invite id, confirmation and the paired reply', () => {
		const relay = generateKeyPair();
		const device = generateKeyPair();
		const secret = generateKeyPair().privateKey;
		const client = new ClientHandshake({
			mode: 'pair',
			relayKey: relay.publicKey,
			device,
			deviceName: 'Pixel',
			client: 'gjetr 0.8.0',
			inviteSecret: secret,
		});
		const { payload, m2, transport } = relayAnswer(relay, client.first, secret);
		expect(payload.mode).toBe('pair');
		expect(payload.invite).toBe(inviteId(secret));
		expect(payload.invite).toHaveLength(22);
		const { transport: mine } = client.readReply(m2);
		const confirm: unknown = JSON.parse(new TextDecoder().decode(openTransport(transport.receive, pairConfirmation(mine))));
		expect(confirm).toEqual({ confirm: 'pair' });
		const reply = sealTransport(transport.send, text(JSON.stringify({ paired: true, device_id: 'd_0123456789ab' })));
		expect(readPaired(mine, reply)).toEqual({ deviceId: 'd_0123456789ab' });
	});

	it('a relay without the invite secret fails at message 2', () => {
		const relay = generateKeyPair();
		const client = new ClientHandshake({
			mode: 'pair',
			relayKey: relay.publicKey,
			device: generateKeyPair(),
			deviceName: 'Pixel',
			client: 'gjetr',
			inviteSecret: generateKeyPair().privateKey,
		});
		const { m2 } = relayAnswer(relay, client.first, generateKeyPair().privateKey);
		expect(() => client.readReply(m2)).toThrow();
	});

	it('an impostor relay fails at message 1 on its side and message 2 on ours', () => {
		const pinned = generateKeyPair();
		const impostor = generateKeyPair();
		const client = new ClientHandshake({
			mode: 'session',
			relayKey: pinned.publicKey,
			device: generateKeyPair(),
			deviceName: 'Pixel',
			client: 'gjetr',
		});
		expect(() => relayAnswer(impostor, client.first)).toThrow();
	});

	it('the prologue is the 27 bytes section 8 pins', () => {
		expect(new TextDecoder().decode(RELAY_PROLOGUE)).toBe('gjetr-relay/1 gjetr-relay.1');
		expect(RELAY_PROLOGUE.length).toBe(27);
	});

	it('invite id: SHA-256 of the secret, base64url, 22 characters', () => {
		// SHA-256 of 32 zero bytes is 66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925.
		expect(inviteId(new Uint8Array(32))).toBe(base64urlEncode(hex('66687aadf862bd776c8fc18b8e9f8e20')).slice(0, 22));
		expect(inviteId(new Uint8Array(32))).toBe('Zmh6rfhivXdsj8GLjp-OIA');
	});

	it('base64url round-trips and refuses non-canonical text', () => {
		for (let length = 0; length < 40; length++) {
			const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + length) & 0xff);
			expect(base64urlDecode(base64urlEncode(bytes))).toEqual(bytes);
		}
		expect(base64urlEncode(hex('fbff'))).toBe('-_8');
		expect(base64urlDecode('-_9')).toBeNull();
		expect(base64urlDecode('ab=')).toBeNull();
		expect(base64urlDecode('a')).toBeNull();
		expect(base64urlDecode('ab+/')).toBeNull();
	});

	it('close codes map to what the phone does', () => {
		expect(relayCloseKind(4001)).toBe('not-paired');
		expect(relayCloseKind(4002)).toBe('revoked');
		expect(relayCloseKind(4003)).toBe('invite-invalid');
		expect(relayCloseKind(4010)).toBe('hc-exited');
		expect(relayCloseKind(4011)).toBe('hc-missing');
		expect(relayCloseKind(4020)).toBe('shutting-down');
		expect(relayCloseKind(4029)).toBe('too-many');
		expect(relayCloseKind(4400)).toBe('protocol-error');
		expect(relayCloseKind(1006)).toBe('network');
		expect(relayCloseKind(null)).toBe('network');
		expect(relayCloseRetries('revoked')).toBe(false);
		expect(relayCloseRetries('not-paired')).toBe(false);
		expect(relayCloseRetries('invite-invalid')).toBe(false);
		expect(relayCloseRetries('hc-exited')).toBe(true);
	});
});

describe('the pairing link', () => {
	const key = base64urlEncode(new Uint8Array(32).fill(1));
	const secret = base64urlEncode(new Uint8Array(32).fill(2));
	const link = (overrides: Record<string, string> = {}): string => {
		const params = new URLSearchParams({
			v: '1',
			u: 'wss://oma.tailf63b9a.ts.net:18767/',
			k: key,
			s: secret,
			n: 'Pixel',
			r: 'rt-1',
			h: 'oma',
			...overrides,
		});
		return `obsidian://gjetr-pair?${params.toString()}`;
	};

	it('reads a whole link', () => {
		const parsed = parsePairLinkText(link());
		expect(parsed).not.toBeNull();
		expect(parsed?.url).toBe('wss://oma.tailf63b9a.ts.net:18767/');
		expect(parsed?.relayKey).toEqual(new Uint8Array(32).fill(1));
		expect(parsed?.inviteSecret).toEqual(new Uint8Array(32).fill(2));
		expect(parsed?.deviceName).toBe('Pixel');
		expect(parsed?.runtimeId).toBe('rt-1');
		expect(parsed?.hostLabel).toBe('oma');
	});

	it('refuses another version, a non-WebSocket URL, a short key, a missing name', () => {
		expect(parsePairLinkText(link({ v: '2' }))).toBeNull();
		expect(parsePairLinkText(link({ u: 'https://oma/' }))).toBeNull();
		expect(parsePairLinkText(link({ k: key.slice(0, 20) }))).toBeNull();
		expect(parsePairLinkText(link({ n: ' ' }))).toBeNull();
		expect(parsePairLinkText(link().replace('gjetr-pair', 'other'))).toBeNull();
		expect(parsePairLinkText('not a link')).toBeNull();
	});

	it('takes the parameters Obsidian hands the protocol handler', () => {
		const parsed = parsePairLink({ action: 'gjetr-pair', v: '1', u: 'wss://h:1/', k: key, s: secret, n: 'Phone' });
		expect(parsed?.hostLabel).toBe('h');
		expect(parsed?.runtimeId).toBe('');
		expect(parsed?.vaultPath).toBe('');
		expect(parsed?.space).toBe('');
	});

	it('carries the vault folder and space on the host, refusing control characters (ADR-0015)', () => {
		const base = { v: '1', u: 'wss://h:1/', k: key, s: secret, n: 'Phone' };
		const parsed = parsePairLink({ ...base, p: ' /home/lasse/my vault ', w: 'hvelv' });
		expect(parsed?.vaultPath).toBe('/home/lasse/my vault');
		expect(parsed?.space).toBe('hvelv');
		expect(parsePairLink({ ...base, p: '/x\n/y' })?.vaultPath).toBe('');
	});

	it('the desktop adds the host facts to a link, once, and a phone reads them back', () => {
		const relayLink = link();
		const out = withHostFacts(relayLink, { vaultPath: '/home/lasse/my vault', space: 'hvelv' });
		expect(out).not.toContain('+');
		const parsed = parsePairLinkText(out);
		expect(parsed?.vaultPath).toBe('/home/lasse/my vault');
		expect(parsed?.space).toBe('hvelv');
		expect(withHostFacts(out, { vaultPath: '/other', space: 'other' })).toBe(out);
		expect(withHostFacts(relayLink, { vaultPath: ' ', space: '' })).toBe(relayLink);
	});
});

describe('pairing safety', () => {
	const key = base64urlEncode(new Uint8Array(32).fill(1));
	const secret = base64urlEncode(new Uint8Array(32).fill(2));
	const params = (u: string) => ({ v: '1', u, k: key, s: secret, n: 'Pixel' });

	it('takes ws:// only for a relay on this machine', () => {
		expect(parsePairLink(params('ws://127.0.0.1:18767/'))).not.toBeNull();
		expect(parsePairLink(params('ws://localhost:18767/'))).not.toBeNull();
		expect(parsePairLink(params('ws://oma.tailf63b9a.ts.net:18767/'))).toBeNull();
		expect(parsePairLink(params('ws://100.79.124.57:18767/'))).toBeNull();
		expect(parsePairLink(params('wss://oma.tailf63b9a.ts.net:18767/'))).not.toBeNull();
	});

	it('the fingerprint is the first 8 hex digits of SHA-256 of the key', () => {
		// SHA-256 of 32 zero bytes starts 66687aad.
		expect(relayFingerprint(new Uint8Array(32))).toBe('6668 7aad');
	});
});
