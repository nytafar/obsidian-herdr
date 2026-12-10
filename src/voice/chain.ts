/**
 * The fallback chain (issue #200): a chosen profile and the fallbacks it
 * names, run as one backend, so the controller and the one UI never know a
 * take has more than one endpoint behind it.
 *
 * The rule, as Lasse set it (2026-12-02):
 *
 * - **Recording starts:** every member starts its take, so each member with
 *   warmup on is warmed. A member is *ready* once its warmup has answered
 *   200, or at once when it has warmup off; once ready it stays ready for
 *   the take, Retry included.
 * - **Recording stops:** the recording goes to the first ready member, in
 *   chain order, as one attempt. A connection error, a 5xx or a timeout
 *   moves on to the next ready member; any other failure (a refused key, a
 *   bad URL) ends the take with its message, since the next member would
 *   not mend it.
 * - **The preferred member** (the chosen profile) keeps being warmed while
 *   a fallback transcribes, so the next take can use it. Cold fallbacks
 *   stop being warmed: they will not be sent to now.
 * - **No member ready**, or every ready one failed: the preferred member
 *   is waited for under the single profile's retry rule (503 and connection
 *   errors for about a minute).
 *
 * A result from a member other than the preferred one carries its name
 * (`via`), which the bar shows.
 *
 * **Live takes** (issue #201): a pause-split piece goes through the same
 * rule while recording runs, except that nothing stops being warmed, so
 * early pieces may go to a warm fallback and later ones to the preferred
 * member once its warmup answers. Live PCM goes to every member that takes
 * it (a realtime preferred member); its partial text is the preferred
 * member's.
 *
 * Shared by both halves (ADR-0012): nothing here needs Node.
 */

import type { VoiceSource } from './controller';
import { profileName } from './profiles';
import {
	VoiceError,
	type BackendTake,
	type TakeContext,
	type VoiceAudio,
	type VoiceBackend,
	type VoiceResult,
} from './types';

interface Member {
	source: VoiceSource;
	name: string;
	take: BackendTake | null;
	/** Its warmup said it is starting; cleared when it says it is up. */
	warming: boolean;
	/** Its warmup has answered 200 during this take. */
	warmed: boolean;
	/** Its take was stopped while not in use; begun again before it is used. */
	stopped: boolean;
}

function ready(member: Member): boolean {
	return member.warmed || !member.warming;
}

/**
 * The backend for a chain of members, the first the preferred one. Members
 * arrive resolved (`./service.ts`): each with its own connection and key,
 * and the chosen profile's language and prompt.
 */
export function chainBackend(members: readonly VoiceSource[]): VoiceBackend {
	const first = members[0];
	if (!first) throw new Error('A voice chain needs at least one profile.');
	return {
		id: first.backend.id,
		label: first.backend.label,
		audio: first.backend.audio,
		delivers: first.backend.delivers,
		...(first.backend.livePcm ? { livePcm: true } : {}),
		unavailable: () => null,
		start: (context) => startChain(members, context),
	};
}

function startChain(sources: readonly VoiceSource[], context: TakeContext): BackendTake {
	let cancelled = false;
	const members: Member[] = sources.map((source) => ({
		source,
		name: profileName(source.profile),
		take: null,
		warming: false,
		warmed: false,
		stopped: false,
	}));

	const begin = (member: Member, index: number): BackendTake => {
		member.warming = false;
		member.stopped = false;
		const take = member.source.backend.start({
			takeId: context.takeId,
			profile: member.source.profile,
			secret: member.source.secret,
			...(member.source.reread ? { reread: member.source.reread } : {}),
			report: {
				readiness: (state) => {
					if (state === 'ready') member.warmed = true;
					else if (state === 'warming') member.warming = true;
					// The bar's word for warming follows the preferred member.
					if (index === 0) context.report.readiness(state);
				},
				partial: (text) => {
					if (index === 0) context.report.partial(text);
				},
			},
		});
		member.take = take;
		return take;
	};

	const takeOf = (member: Member, index: number): BackendTake =>
		member.take && !member.stopped ? member.take : begin(member, index);

	/** Stops warming the members other than `keep`. */
	const stopOthers = (keep: (index: number) => boolean): void => {
		members.forEach((member, index) => {
			if (keep(index) || member.stopped || !member.take) return;
			member.take.cancel();
			member.stopped = true;
		});
	};

	const answered = (result: VoiceResult, index: number): VoiceResult => {
		if (result.kind !== 'text' || index === 0) return result;
		return { ...result, via: members[index]?.name ?? '' };
	};

	members.forEach((member, index) => begin(member, index));

	/** The members ready now, in chain order. */
	const readyNow = (): { member: Member; index: number }[] =>
		members.map((member, index) => ({ member, index })).filter(({ member }) => ready(member));

	return {
		pcm(samples: Float32Array, sampleRate: number): void {
			for (const member of members) if (!member.stopped) member.take?.pcm?.(samples, sampleRate);
		},
		async piece(audio: VoiceAudio, context: string): Promise<string> {
			for (const { member, index } of readyNow()) {
				if (cancelled) throw new VoiceError('Cancelled.', false);
				const take = takeOf(member, index);
				if (!take.piece) continue;
				try {
					return await take.piece(audio, context, 'once');
				} catch (error) {
					if (cancelled) throw new VoiceError('Cancelled.', false);
					if (error instanceof VoiceError && error.transient) continue;
					throw error;
				}
			}
			const preferred = members[0];
			const take = preferred ? takeOf(preferred, 0) : null;
			if (!take?.piece) throw new VoiceError('There is no voice profile to send to.', false);
			return take.piece(audio, context, 'wait');
		},
		async finish(audio: VoiceAudio | null): Promise<VoiceResult> {
			if (!audio) throw new VoiceError('There is no recording to transcribe.', false);
			const readyOnes = readyNow();
			// Cold fallbacks will not be sent to now; the preferred one keeps warming.
			stopOthers((index) => index === 0 || readyOnes.some((entry) => entry.index === index));
			try {
				for (const { member, index } of readyOnes) {
					if (cancelled) throw new VoiceError('Cancelled.', false);
					try {
						return answered(await takeOf(member, index).finish(audio, 'once'), index);
					} catch (error) {
						if (cancelled) throw new VoiceError('Cancelled.', false);
						if (error instanceof VoiceError && error.transient) continue;
						throw error;
					}
				}
				const preferred = members[0];
				if (!preferred) throw new VoiceError('There is no voice profile to send to.', false);
				return answered(await takeOf(preferred, 0).finish(audio, 'wait'), 0);
			} finally {
				stopOthers(() => false);
			}
		},
		suspend() {
			for (const member of members) if (!member.stopped) member.take?.suspend?.();
		},
		/** Every member's profile and key as stored now: a take begun for the Retry starts from them. */
		refresh() {
			for (const member of members) {
				const fresh = member.source.reread?.();
				if (fresh) member.source = { ...member.source, profile: fresh.profile, secret: fresh.secret };
				member.take?.refresh?.();
			}
		},
		cancel() {
			cancelled = true;
			stopOthers(() => false);
		},
	};
}
