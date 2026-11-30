/**
 * The Noise handshake the relay speaks (spec-relay-daemon, sections 1 and 8):
 * `Noise_IK_25519_ChaChaPoly_SHA256` for a session and
 * `Noise_IKpsk2_25519_ChaChaPoly_SHA256` for pairing, both roles, after the
 * Noise Protocol Framework, revision 34. Only these two patterns: the token
 * lists are written out below rather than parsed from a pattern string.
 *
 * Shared by both halves (ADR-0012): no `node:*`, no `Buffer`, randomness from
 * `crypto.getRandomValues`. The primitives are @noble's (X25519,
 * ChaCha20-Poly1305, SHA-256, HMAC), since WebCrypto's X25519 varies by
 * WebView. Checked against the cacophony test vectors (`tests/noise.test.ts`).
 *
 * Every failure throws, and a handshake or cipher state that has thrown is
 * not to be used again: the caller closes the connection.
 */
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

export type NoisePattern = 'IK' | 'IKpsk2';

export const NOISE_PROTOCOL_NAMES: Readonly<Record<NoisePattern, string>> = {
	IK: 'Noise_IK_25519_ChaChaPoly_SHA256',
	IKpsk2: 'Noise_IKpsk2_25519_ChaChaPoly_SHA256',
};

/** A Noise message is at most this long (rev 34, §3). */
export const NOISE_MAX_MESSAGE = 65535;
const DHLEN = 32;
const HASHLEN = 32;
const TAGLEN = 16;
/** The longest plaintext one transport message carries. */
export const NOISE_MAX_PLAINTEXT = NOISE_MAX_MESSAGE - TAGLEN;
/** Nonce 2^64 - 1 is reserved (§5.1); a session never gets near it. */
const MAX_NONCE = 0xffff_ffff_ffff_fffen;

export interface NoiseKeyPair {
	publicKey: Uint8Array;
	privateKey: Uint8Array;
}

export class NoiseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'NoiseError';
	}
}

function randomBytes(length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	crypto.getRandomValues(bytes);
	return bytes;
}

/** A fresh X25519 key pair. `privateKey` must stay on this device. */
export function generateKeyPair(): NoiseKeyPair {
	return keyPairFromPrivate(randomBytes(DHLEN));
}

export function keyPairFromPrivate(privateKey: Uint8Array): NoiseKeyPair {
	if (privateKey.length !== DHLEN) throw new NoiseError('a private key is 32 bytes');
	return { privateKey: privateKey.slice(), publicKey: x25519.getPublicKey(privateKey) };
}

/** X25519; throws on a low-order public key (an all-zero result) rather than mixing zeros. */
function dh(keyPair: NoiseKeyPair, publicKey: Uint8Array): Uint8Array {
	if (publicKey.length !== DHLEN) throw new NoiseError('a public key is 32 bytes');
	let shared: Uint8Array;
	try {
		shared = x25519.getSharedSecret(keyPair.privateKey, publicKey);
	} catch {
		throw new NoiseError('invalid public key');
	}
	let any = 0;
	for (const byte of shared) any |= byte;
	if (any === 0) throw new NoiseError('invalid public key');
	return shared;
}

function concat(...parts: Uint8Array[]): Uint8Array {
	let length = 0;
	for (const part of parts) length += part.length;
	const out = new Uint8Array(length);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

/** HKDF as Noise defines it (§4.3), two or three outputs. */
function hkdf(chainingKey: Uint8Array, ikm: Uint8Array, outputs: 2 | 3): Uint8Array[] {
	const tempKey = hmac(sha256, chainingKey, ikm);
	const out1 = hmac(sha256, tempKey, Uint8Array.of(1));
	const out2 = hmac(sha256, tempKey, concat(out1, Uint8Array.of(2)));
	if (outputs === 2) return [out1, out2];
	const out3 = hmac(sha256, tempKey, concat(out2, Uint8Array.of(3)));
	return [out1, out2, out3];
}

/** 32 zero bits, then the counter as a little-endian 64-bit integer (§12.3). */
function chachaNonce(n: bigint): Uint8Array {
	const nonce = new Uint8Array(12);
	new DataView(nonce.buffer).setBigUint64(4, n, true);
	return nonce;
}

/** One direction of a session, or the handshake's key while it has one (§5.1). */
export class CipherState {
	private key: Uint8Array | null;
	private nonce = 0n;

	constructor(key: Uint8Array | null = null) {
		this.key = key ? key.slice() : null;
	}

	hasKey(): boolean {
		return this.key !== null;
	}

	encrypt(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
		if (!this.key) return plaintext.slice();
		if (this.nonce > MAX_NONCE) throw new NoiseError('nonce exhausted');
		const out = chacha20poly1305(this.key, chachaNonce(this.nonce), ad).encrypt(plaintext);
		this.nonce += 1n;
		return out;
	}

	/** Throws when the tag does not verify; the nonce moves only on success. */
	decrypt(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
		if (!this.key) return ciphertext.slice();
		if (this.nonce > MAX_NONCE) throw new NoiseError('nonce exhausted');
		if (ciphertext.length < TAGLEN) throw new NoiseError('message too short');
		let out: Uint8Array;
		try {
			out = chacha20poly1305(this.key, chachaNonce(this.nonce), ad).decrypt(ciphertext);
		} catch {
			throw new NoiseError('decryption failed');
		}
		this.nonce += 1n;
		return out;
	}
}

class SymmetricState {
	cipher = new CipherState();
	private ck: Uint8Array;
	h: Uint8Array;

	constructor(protocolName: string) {
		const name = new TextEncoder().encode(protocolName);
		if (name.length <= HASHLEN) {
			this.h = new Uint8Array(HASHLEN);
			this.h.set(name);
		} else {
			this.h = sha256(name);
		}
		this.ck = this.h.slice();
	}

	mixKey(ikm: Uint8Array): void {
		const [ck, tempK] = hkdf(this.ck, ikm, 2) as [Uint8Array, Uint8Array];
		this.ck = ck;
		this.cipher = new CipherState(tempK);
	}

	mixHash(data: Uint8Array): void {
		this.h = sha256(concat(this.h, data));
	}

	mixKeyAndHash(ikm: Uint8Array): void {
		const [ck, tempH, tempK] = hkdf(this.ck, ikm, 3) as [Uint8Array, Uint8Array, Uint8Array];
		this.ck = ck;
		this.mixHash(tempH);
		this.cipher = new CipherState(tempK);
	}

	encryptAndHash(plaintext: Uint8Array): Uint8Array {
		const ciphertext = this.cipher.encrypt(this.h, plaintext);
		this.mixHash(ciphertext);
		return ciphertext;
	}

	decryptAndHash(ciphertext: Uint8Array): Uint8Array {
		const plaintext = this.cipher.decrypt(this.h, ciphertext);
		this.mixHash(ciphertext);
		return plaintext;
	}

	split(): [CipherState, CipherState] {
		const [k1, k2] = hkdf(this.ck, new Uint8Array(0), 2) as [Uint8Array, Uint8Array];
		return [new CipherState(k1), new CipherState(k2)];
	}
}

type Token = 'e' | 's' | 'ee' | 'es' | 'se' | 'ss' | 'psk';

/** The message patterns after the pre-message `<- s` (§7.5, §9). */
const MESSAGES: Readonly<Record<NoisePattern, readonly (readonly Token[])[]>> = {
	IK: [
		['e', 'es', 's', 'ss'],
		['e', 'ee', 'se'],
	],
	IKpsk2: [
		['e', 'es', 's', 'ss'],
		['e', 'ee', 'se', 'psk'],
	],
};

export interface HandshakeOptions {
	pattern: NoisePattern;
	initiator: boolean;
	prologue: Uint8Array;
	/** This side's static key pair. */
	s: NoiseKeyPair;
	/** The responder's static public key; the initiator must know it (IK). */
	rs?: Uint8Array;
	/** The pre-shared key, 32 bytes; IKpsk2 only. */
	psk?: Uint8Array;
	/** A fixed ephemeral key pair: test vectors only. */
	e?: NoiseKeyPair;
}

/** The two directions after the handshake, from this side's point of view. */
export interface TransportPair {
	send: CipherState;
	receive: CipherState;
	/** The handshake hash, for channel binding. */
	handshakeHash: Uint8Array;
}

/** One handshake, one side (§5.3). Messages alternate, initiator first. */
export class HandshakeState {
	private readonly symmetric: SymmetricState;
	private readonly messages: readonly (readonly Token[])[];
	private readonly initiator: boolean;
	private readonly s: NoiseKeyPair;
	private readonly psk: Uint8Array | null;
	private e: NoiseKeyPair | null;
	private rs: Uint8Array | null;
	private re: Uint8Array | null = null;
	private index = 0;
	private failed = false;

	constructor(options: HandshakeOptions) {
		const { pattern, initiator, prologue, s } = options;
		const usesPsk = pattern === 'IKpsk2';
		if (usesPsk && options.psk?.length !== 32) throw new NoiseError('IKpsk2 needs a 32-byte pre-shared key');
		if (!usesPsk && options.psk) throw new NoiseError('IK takes no pre-shared key');
		if (initiator && options.rs?.length !== DHLEN) throw new NoiseError("the initiator needs the responder's static key");
		this.symmetric = new SymmetricState(NOISE_PROTOCOL_NAMES[pattern]);
		this.messages = MESSAGES[pattern];
		this.initiator = initiator;
		this.s = s;
		this.psk = usesPsk && options.psk ? options.psk.slice() : null;
		this.e = options.e ?? null;
		this.rs = initiator && options.rs ? options.rs.slice() : null;
		this.symmetric.mixHash(prologue);
		// The pre-message `<- s`: the responder's static key.
		this.symmetric.mixHash(initiator ? (this.rs as Uint8Array) : s.publicKey);
	}

	/** Both messages are done; call {@link split}. */
	get complete(): boolean {
		return this.index >= this.messages.length;
	}

	/** Whose turn it is: true when this side writes the next message. */
	get writing(): boolean {
		return !this.complete && (this.index % 2 === 0) === this.initiator;
	}

	/** The peer's static public key, once a message has carried it. */
	get remoteStatic(): Uint8Array | null {
		return this.rs ? this.rs.slice() : null;
	}

	get handshakeHash(): Uint8Array {
		return this.symmetric.h.slice();
	}

	private next(writing: boolean): readonly Token[] {
		if (this.failed) throw new NoiseError('the handshake has failed');
		if (this.complete) throw new NoiseError('the handshake is complete');
		if (this.writing !== writing) throw new NoiseError(writing ? 'not our turn to write' : 'not our turn to read');
		return this.messages[this.index] as readonly Token[];
	}

	private dhToken(token: 'ee' | 'es' | 'se' | 'ss'): Uint8Array {
		const e = this.e;
		const re = this.re;
		const rs = this.rs;
		const need = <T>(value: T | null): T => {
			if (value === null) throw new NoiseError(`missing key for ${token}`);
			return value;
		};
		switch (token) {
			case 'ee':
				return dh(need(e), need(re));
			case 'ss':
				return dh(this.s, need(rs));
			// `es`: the initiator's ephemeral with the responder's static.
			case 'es':
				return this.initiator ? dh(need(e), need(rs)) : dh(this.s, need(re));
			// `se`: the initiator's static with the responder's ephemeral.
			case 'se':
				return this.initiator ? dh(this.s, need(re)) : dh(need(e), need(rs));
		}
	}

	writeMessage(payload: Uint8Array): Uint8Array {
		const tokens = this.next(true);
		try {
			const parts: Uint8Array[] = [];
			for (const token of tokens) {
				if (token === 'e') {
					if (!this.e) this.e = generateKeyPair();
					parts.push(this.e.publicKey);
					this.symmetric.mixHash(this.e.publicKey);
					if (this.psk) this.symmetric.mixKey(this.e.publicKey);
				} else if (token === 's') {
					parts.push(this.symmetric.encryptAndHash(this.s.publicKey));
				} else if (token === 'psk') {
					this.symmetric.mixKeyAndHash(this.psk as Uint8Array);
				} else {
					this.symmetric.mixKey(this.dhToken(token));
				}
			}
			parts.push(this.symmetric.encryptAndHash(payload));
			const message = concat(...parts);
			if (message.length > NOISE_MAX_MESSAGE) throw new NoiseError('message too long');
			this.index += 1;
			return message;
		} catch (error) {
			this.failed = true;
			throw error;
		}
	}

	/** Reads the peer's message and returns its payload; throws if anything fails to verify. */
	readMessage(message: Uint8Array): Uint8Array {
		const tokens = this.next(false);
		try {
			if (message.length > NOISE_MAX_MESSAGE) throw new NoiseError('message too long');
			let offset = 0;
			const take = (length: number): Uint8Array => {
				if (offset + length > message.length) throw new NoiseError('message too short');
				const part = message.subarray(offset, offset + length);
				offset += length;
				return part;
			};
			for (const token of tokens) {
				if (token === 'e') {
					if (this.re) throw new NoiseError('ephemeral key sent twice');
					this.re = take(DHLEN).slice();
					this.symmetric.mixHash(this.re);
					if (this.psk) this.symmetric.mixKey(this.re);
				} else if (token === 's') {
					if (this.rs) throw new NoiseError('static key sent twice');
					const length = this.symmetric.cipher.hasKey() ? DHLEN + TAGLEN : DHLEN;
					this.rs = this.symmetric.decryptAndHash(take(length));
				} else if (token === 'psk') {
					this.symmetric.mixKeyAndHash(this.psk as Uint8Array);
				} else {
					this.symmetric.mixKey(this.dhToken(token));
				}
			}
			const payload = this.symmetric.decryptAndHash(message.subarray(offset));
			this.index += 1;
			return payload;
		} catch (error) {
			this.failed = true;
			throw error instanceof NoiseError ? error : new NoiseError('handshake message rejected');
		}
	}

	/** The transport keys; only once {@link complete}. */
	split(): TransportPair {
		if (this.failed || !this.complete) throw new NoiseError('the handshake is not complete');
		const [c1, c2] = this.symmetric.split();
		return this.initiator
			? { send: c1, receive: c2, handshakeHash: this.handshakeHash }
			: { send: c2, receive: c1, handshakeHash: this.handshakeHash };
	}
}

/** Encrypts one transport message; transport messages carry no associated data. */
export function sealTransport(cipher: CipherState, plaintext: Uint8Array): Uint8Array {
	if (plaintext.length > NOISE_MAX_PLAINTEXT) throw new NoiseError('plaintext too long for one message');
	return cipher.encrypt(new Uint8Array(0), plaintext);
}

export function openTransport(cipher: CipherState, message: Uint8Array): Uint8Array {
	if (message.length > NOISE_MAX_MESSAGE) throw new NoiseError('message too long');
	return cipher.decrypt(new Uint8Array(0), message);
}
