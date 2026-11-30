/**
 * Phone photos made fit to send (`src/native/imageScale.ts`), and the prompt
 * box's attach button that picks them (`imagePicker`, `prepareImage`).
 */
import { describe, expect, it, vi } from 'vitest';
import { hostEl, type FakeElement } from './fixtures/dom';
import { Menu } from './fixtures/obsidian';
import {
	fitImage,
	JPEG_QUALITY,
	JPEG_QUALITY_SMALLER,
	MAX_IMAGE_SIDE,
	renamed,
	scaledSize,
	scalePlan,
	type DecodedImage,
	type ImageCodec,
	type ScalableFile,
} from '../src/native/imageScale';
import { MAX_PROMPT_IMAGE_BYTES } from '../src/native/promptImages';
import { PromptBox, type ImageFile } from '../src/native/promptBox';
import type { PromptSender } from '../src/native/promptSender';

const MB = 1024 * 1024;

function file(name: string, type: string, size: number): ScalableFile {
	return { name, type, size, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) };
}

/** A codec over made-up dimensions, recording each encode, answering with the sizes it is told. */
function codec(width: number, height: number, sizes: number[] = [MB]) {
	const encodes: { width: number; height: number; type: string; quality?: number }[] = [];
	let closed = 0;
	const fake: ImageCodec & { encodes: typeof encodes; closed: () => number } = {
		encodes,
		closed: () => closed,
		decode: (): Promise<DecodedImage> => Promise.resolve({ width, height, close: () => void closed++ }),
		encode: (_image, w, h, type, quality) => {
			encodes.push({ width: w, height: h, type, ...(quality === undefined ? {} : { quality }) });
			return Promise.resolve(file('', type, sizes[encodes.length - 1] ?? MB));
		},
	};
	return fake;
}

describe('the size a photo is sent at', () => {
	it('fits the longest side to 2048 px, keeps the aspect, and never enlarges', () => {
		expect(MAX_IMAGE_SIDE).toBe(2048);
		expect(scaledSize(4032, 3024)).toEqual({ width: 2048, height: 1536 });
		expect(scaledSize(3024, 4032)).toEqual({ width: 1536, height: 2048 });
		expect(scaledSize(1200, 800)).toEqual({ width: 1200, height: 800 });
		expect(scaledSize(2048, 10)).toEqual({ width: 2048, height: 10 });
		expect(scaledSize(100_000, 1)).toEqual({ width: 2048, height: 1 });
	});

	it('encodes every photo again as JPEG, keeps a GIF and a PNG that fits, and scales a PNG that does not', () => {
		expect(scalePlan({ type: 'image/jpeg', size: 300_000 }, 800, 600)).toEqual({
			keep: false,
			width: 800,
			height: 600,
			type: 'image/jpeg',
			quality: JPEG_QUALITY,
		});
		expect(scalePlan({ type: 'image/heic', size: 3 * MB }, 4032, 3024)).toMatchObject({ type: 'image/jpeg', width: 2048 });
		expect(scalePlan({ type: 'image/gif', size: 9 * MB }, 4000, 4000)).toEqual({ keep: true });
		expect(scalePlan({ type: 'image/png', size: MB }, 1920, 1080)).toEqual({ keep: true });
		expect(scalePlan({ type: 'image/png', size: MB }, 2880, 1800)).toEqual({
			keep: false,
			width: 2048,
			height: 1280,
			type: 'image/png',
		});
		expect(scalePlan({ type: 'image/png', size: MAX_PROMPT_IMAGE_BYTES + 1 }, 1000, 1000)).toMatchObject({ keep: false });
	});

	it('names the result for its type', () => {
		expect(renamed('IMG_2041.HEIC', 'image/jpeg')).toBe('IMG_2041.jpg');
		expect(renamed('screen.png', 'image/png')).toBe('screen.png');
		expect(renamed('', 'image/jpeg')).toBe('Photo.jpg');
	});
});

describe('fitting a picked image', () => {
	it('scales a camera photo down as JPEG under its own name, and lets the decoded image go', async () => {
		const photo = file('IMG_2041.jpg', 'image/jpeg', 6 * MB);
		const fake = codec(4032, 3024, [700_000]);
		const out = await fitImage(photo, fake);
		expect(fake.encodes).toEqual([{ width: 2048, height: 1536, type: 'image/jpeg', quality: JPEG_QUALITY }]);
		expect(out).toMatchObject({ name: 'IMG_2041.jpg', type: 'image/jpeg', size: 700_000 });
		expect(fake.closed()).toBe(1);
	});

	it('tries once more, smaller, when the first encoding is still over the cap', async () => {
		const fake = codec(4032, 3024, [6 * MB, 3 * MB]);
		const out = await fitImage(file('a.jpg', 'image/jpeg', 9 * MB), fake);
		expect(fake.encodes.map((each) => [each.type, each.quality])).toEqual([
			['image/jpeg', JPEG_QUALITY],
			['image/jpeg', JPEG_QUALITY_SMALLER],
		]);
		expect(out.size).toBe(3 * MB);

		const png = codec(5000, 5000, [7 * MB, 2 * MB]);
		const fromPng = await fitImage(file('scan.png', 'image/png', 30 * MB), png);
		expect(png.encodes.map((each) => each.type)).toEqual(['image/png', 'image/jpeg']);
		expect(fromPng).toMatchObject({ name: 'scan.jpg', type: 'image/jpeg' });
	});

	it('keeps what needs nothing, and what this device cannot decode', async () => {
		const shot = file('shot.png', 'image/png', MB);
		const fake = codec(1600, 900);
		expect(await fitImage(shot, fake)).toBe(shot);
		expect(fake.encodes).toEqual([]);

		const broken: ImageCodec = {
			decode: () => Promise.reject(new Error('no')),
			encode: () => Promise.reject(new Error('never')),
		};
		const odd = file('odd.heic', 'image/heic', MB);
		expect(await fitImage(odd, broken)).toBe(odd);
	});
});

describe('the attach button', () => {
	function boxWith(options: { reason?: string | null; prepare?: (file: ImageFile) => Promise<ImageFile> } = {}) {
		const { el, host } = hostEl();
		const notices: string[] = [];
		const sender: PromptSender = {
			send: () => Promise.resolve(),
			imagesUnavailable: () => options.reason ?? null,
		};
		const box = new PromptBox({
			paneId: () => 't1',
			sender,
			notify: (message) => notices.push(message),
			readFile: async (image) => `bytes-of-${image.name}`,
			imagePicker: true,
			...(options.prepare ? { prepareImage: options.prepare } : {}),
		});
		box.mount(host);
		box.setStatus('idle');
		return { box, el, notices };
	}

	/** Opens the `+` menu and picks its first item, attaching images. */
	async function pickFromPlus(el: FakeElement): Promise<void> {
		Menu.shown = [];
		el.find('herdr-native-prompt-attach').dispatch('click', { clientX: 1, clientY: 2 });
		await vi.waitFor(() => expect(Menu.shown).toHaveLength(1));
		Menu.shown[0]?.items[0]?.click?.();
	}

	it('opens the picker, and attaches what was picked once it is made fit', async () => {
		const prepare = vi.fn(async (picked: ImageFile) => ({ ...picked, name: `small-${picked.name}`, size: 1000 }));
		const { box, el } = boxWith({ prepare });
		const input = el.find('herdr-native-prompt-file') as FakeElement & { click?: () => void; files?: unknown };
		expect(input.getAttribute('accept')).toBe('image/*');
		const click = vi.fn();
		input.click = click;
		await pickFromPlus(el);
		expect(click).toHaveBeenCalledOnce();

		input.files = [file('IMG_1.jpg', 'image/jpeg', 6 * MB)];
		input.value = 'C:\\fakepath\\IMG_1.jpg';
		input.dispatch('change');
		await vi.waitFor(() => expect(box.attachedImages).toHaveLength(1));
		expect(prepare).toHaveBeenCalledOnce();
		// Fit first, so the 6 MB photo is under the cap when the box checks it.
		expect(box.attachedImages[0]).toEqual({ mediaType: 'image/jpeg', data: 'bytes-of-small-IMG_1.jpg', name: 'small-IMG_1.jpg' });
		// Picking the same photo again is a change too.
		expect(input.value).toBe('');
	});

	it('says why and opens nothing where the runtime cannot take images', async () => {
		const { el, notices } = boxWith({ reason: 'this herdr-core has no terminal.put' });
		const input = el.find('herdr-native-prompt-file') as FakeElement & { click?: () => void };
		const click = vi.fn();
		input.click = click;
		await pickFromPlus(el);
		expect(click).not.toHaveBeenCalled();
		expect(notices).toEqual(['Gjetr: images cannot be sent here (this herdr-core has no terminal.put).']);
	});

	it.each(['rounded', 'divided', 'joined', 'floating'] as const)('opens the picker from the + menu in the %s style', async (style) => {
		Menu.shown = [];
		const { box, el } = boxWith();
		box.setStyle(style);
		const input = el.find('herdr-native-prompt-file') as FakeElement & { click?: () => void };
		const click = vi.fn();
		input.click = click;
		el.find('herdr-native-prompt-attach').dispatch('click', { clientX: 1, clientY: 2 });
		await vi.waitFor(() => expect(Menu.shown).toHaveLength(1));
		expect(click).not.toHaveBeenCalled();
		const menu = Menu.shown[0];
		expect(menu?.items.map((item) => item.title)).toEqual(['Attach images']);
		menu?.items[0]?.click?.();
		expect(click).toHaveBeenCalledOnce();
	});

	it('is not there unless asked for', () => {
		const { el, host } = hostEl();
		new PromptBox({ paneId: () => 't1', sender: { send: () => Promise.resolve() } }).mount(host);
		expect(el.findAll('herdr-native-prompt-attach')).toEqual([]);
	});
});
