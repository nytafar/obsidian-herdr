import { describe, expect, it } from 'vitest';
import { NO_SSH_HOST, remotePathWord, shCommand, shellQuote, sshHost } from '../src/remoteLaunch';

describe('remoteLaunch', () => {
	it('quotes only words the shell would read', () => {
		expect(shellQuote('~/.local/bin/hc')).toBe("'~/.local/bin/hc'");
		expect(shellQuote('/usr/bin/herdr')).toBe('/usr/bin/herdr');
		expect(shellQuote("it's")).toBe("'it'\\''s'");
		expect(shellQuote('')).toBe("''");
	});

	it('reads a leading ~/ as the remote home', () => {
		expect(remotePathWord('~/.local/bin/hc')).toBe('"$HOME"/.local/bin/hc');
		expect(remotePathWord('~/my bin/hc')).toBe(`"$HOME"/'my bin/hc'`);
		expect(remotePathWord('/opt/x y')).toBe("'/opt/x y'");
		expect(remotePathWord('~')).toBe("'~'");
	});

	it('wraps a script in sh -c', () => {
		expect(shCommand('exec "$p" connect')).toBe(`sh -c 'exec "$p" connect'`);
	});

	it('trims the SSH host or throws the shared message', () => {
		expect(sshHost('  asher ')).toBe('asher');
		expect(() => sshHost('  ')).toThrow(new Error(NO_SSH_HOST));
		expect(NO_SSH_HOST).toBe('the runtime has no SSH host');
	});
});
