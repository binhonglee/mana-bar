import { createCipheriv, randomBytes } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeCodeProvider, decryptKeychainOverflow, getClaudeKeychainService } from '../../src/providers/claude-code';
import { FixedClock } from '../support/provider-test-utils';

const SUCCESS_RESPONSE = {
	five_hour: {
		utilization: 35,
		resets_at: '2026-03-10T18:00:00.000Z',
	},
	seven_day: {
		utilization: 65,
		resets_at: '2026-03-12T18:00:00.000Z',
	},
};

describe('ClaudeCodeProvider', () => {
	it('prefers the macOS keychain token over file credentials', async () => {
		const clock = new FixedClock(Date.parse('2026-03-10T10:00:00.000Z'));
		const request = vi.fn(async () => ({
			statusCode: 200,
			body: JSON.stringify(SUCCESS_RESPONSE),
		}));
		const provider = new ClaudeCodeProvider({
			now: clock.now,
			platform: 'darwin',
			homeDir: '/Users/test',
			fileExists: async () => true,
			exec: async () => ({
				stdout: JSON.stringify({
					claudeAiOauth: {
						accessToken: 'keychain-token',
					},
				}),
			}),
			readJsonFile: async () => ({
				claudeAiOauth: {
					accessToken: 'file-token',
					refreshToken: 'refresh',
					expiresAt: clock.now() + 60_000,
				},
			}),
			request,
		});

		const usage = await provider.getUsage();

		expect(usage?.totalUsed).toBe(65);
		expect(request).toHaveBeenCalledWith(expect.objectContaining({
			headers: expect.objectContaining({
				Authorization: 'Bearer keychain-token',
			}),
		}));
	});

	it('falls back to file credentials when keychain lookup fails', async () => {
		const request = vi.fn(async () => ({
			statusCode: 200,
			body: JSON.stringify(SUCCESS_RESPONSE),
		}));
		const provider = new ClaudeCodeProvider({
			platform: 'darwin',
			homeDir: '/Users/test',
			fileExists: async () => true,
			exec: async () => {
				throw new Error('missing keychain');
			},
			readJsonFile: async () => ({
				claudeAiOauth: {
					accessToken: 'file-token',
					refreshToken: 'refresh',
					expiresAt: Date.now() + 60_000,
				},
			}),
			request,
		});

		await provider.getUsage();

		expect(request).toHaveBeenCalledWith(expect.objectContaining({
			headers: expect.objectContaining({
				Authorization: 'Bearer file-token',
			}),
		}));
	});

	it('reports unavailable when the Claude directory or token is missing', async () => {
		const missingDir = new ClaudeCodeProvider({
			fileExists: async () => false,
		});
		const missingToken = new ClaudeCodeProvider({
			fileExists: async () => true,
			platform: 'linux',
			readJsonFile: async () => null,
		});

		await expect(missingDir.isAvailable()).resolves.toBe(false);
		await expect(missingToken.isAvailable()).resolves.toBe(false);
		await expect(missingToken.getUsage()).resolves.toBeNull();
	});

	it('returns cached data on 429 responses after the cache expires', async () => {
		const clock = new FixedClock(Date.parse('2026-03-10T10:00:00.000Z'));
		const request = vi.fn(async () => ({
			statusCode: 200,
			body: JSON.stringify(SUCCESS_RESPONSE),
		}));
		const provider = new ClaudeCodeProvider({
			now: clock.now,
			platform: 'linux',
			fileExists: async () => true,
			readJsonFile: async () => ({
				claudeAiOauth: {
					accessToken: 'file-token',
					refreshToken: 'refresh',
					expiresAt: clock.now() + 60_000,
				},
			}),
			request,
		});

		const first = await provider.getUsage();
		clock.advance(181_000);
		request.mockResolvedValueOnce({
			statusCode: 429,
			body: '',
		});

		const second = await provider.getUsage();

		expect(second).toEqual(first);
		expect(request).toHaveBeenCalledTimes(2);
	});

	it('returns stale cached data when the API request throws', async () => {
		const clock = new FixedClock(Date.parse('2026-03-10T10:00:00.000Z'));
		const request = vi.fn(async () => ({
			statusCode: 200,
			body: JSON.stringify(SUCCESS_RESPONSE),
		}));
		const provider = new ClaudeCodeProvider({
			now: clock.now,
			platform: 'linux',
			fileExists: async () => true,
			readJsonFile: async () => ({
				claudeAiOauth: {
					accessToken: 'file-token',
					refreshToken: 'refresh',
					expiresAt: clock.now() + 60_000,
				},
			}),
			request,
		});

		const first = await provider.getUsage();
		clock.advance(181_000);
		request.mockRejectedValueOnce(new Error('network'));

		const second = await provider.getUsage();

		expect(second).toEqual(first);
	});

	describe('keychain overflow', () => {
		function encryptOverflow(key: Buffer, value: unknown): string {
			const iv = randomBytes(12);
			const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
			const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
			return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64');
		}

		function makeProvider(items: Record<string, string>, request: ReturnType<typeof vi.fn>) {
			const commands: string[] = [];
			const provider = new ClaudeCodeProvider({
				platform: 'darwin',
				homeDir: '/Users/test',
				env: {},
				fileExists: async () => true,
				exec: async (command: string) => {
					commands.push(command);
					const service = /-s '([^']+)'/.exec(command)?.[1] ?? '';
					if (!(service in items)) throw new Error('not found');
					return { stdout: `${items[service]}\n` };
				},
				readJsonFile: async () => null,
				request,
			});
			return { provider, commands };
		}

		it('reads the login from the encrypted overflow item when the main item points to it', async () => {
			const key = randomBytes(32);
			const request = vi.fn(async () => ({ statusCode: 200, body: JSON.stringify(SUCCESS_RESPONSE) }));
			const { provider, commands } = makeProvider({
				'Claude Code-credentials': JSON.stringify({
					mcpOAuth: { big: { accessToken: 'x' } },
					keychainOverflow: { slot: 'b', key: key.toString('base64'), login: 'abc123' },
				}),
				'Claude Code-credentials-overflow-b': encryptOverflow(key, {
					claudeAiOauth: { accessToken: 'overflow-token', refreshToken: 'r', expiresAt: 0 },
				}),
			}, request);

			await expect(provider.isAvailable()).resolves.toBe(true);
			await provider.getUsage();

			expect(commands).toContain(`security find-generic-password -s 'Claude Code-credentials-overflow-b' -w 2>/dev/null`);
			expect(request).toHaveBeenCalledWith(expect.objectContaining({
				headers: expect.objectContaining({ Authorization: 'Bearer overflow-token' }),
			}));
		});

		it('ignores an overflow login that belongs to another organization', async () => {
			const key = randomBytes(32);
			const request = vi.fn();
			const { provider } = makeProvider({
				'Claude Code-credentials': JSON.stringify({
					organizationUuid: 'org-current',
					keychainOverflow: { slot: 'a', key: key.toString('base64'), login: 'abc', organizationUuid: 'org-old' },
				}),
				'Claude Code-credentials-overflow-a': encryptOverflow(key, {
					claudeAiOauth: { accessToken: 'stale-token', refreshToken: 'r', expiresAt: 0 },
				}),
			}, request);

			await expect(provider.isAvailable()).resolves.toBe(false);
			expect(request).not.toHaveBeenCalled();
		});

		it('returns null for payloads that fail authentication', () => {
			const key = randomBytes(32);
			const payload = Buffer.from(encryptOverflow(key, { claudeAiOauth: { accessToken: 't' } }), 'base64');
			payload[payload.length - 1] ^= 0xff;

			expect(decryptKeychainOverflow(key.toString('base64'), payload.toString('base64'))).toBeNull();
			expect(decryptKeychainOverflow(key.toString('base64'), 'AAAA')).toBeNull();
			expect(decryptKeychainOverflow(randomBytes(32).toString('base64'), encryptOverflow(key, {}))).toBeNull();
		});
	});

	describe('CLAUDE_CONFIG_DIR', () => {
		it('uses the default keychain service without a custom config dir', () => {
			expect(getClaudeKeychainService({}, '/Users/test/.claude')).toBe('Claude Code-credentials');
			expect(getClaudeKeychainService({ CLAUDE_SECURESTORAGE_CONFIG_DIR: '' }, '/custom')).toBe('Claude Code-credentials');
		});

		it('suffixes the keychain service with a hash of the config dir', () => {
			// sha256('/custom/claude').slice(0, 8)
			expect(getClaudeKeychainService({ CLAUDE_CONFIG_DIR: '/custom/claude' }, '/custom/claude')).toBe('Claude Code-credentials-7427f042');
		});

		it('reads credentials from the custom config dir', async () => {
			const readJsonFile = vi.fn(async () => ({ claudeAiOauth: { accessToken: 'custom-token', refreshToken: 'r', expiresAt: 0 } }));
			const fileExists = vi.fn(async () => true);
			const request = vi.fn(async () => ({ statusCode: 200, body: JSON.stringify(SUCCESS_RESPONSE) }));
			const provider = new ClaudeCodeProvider({
				platform: 'linux',
				homeDir: '/home/test',
				env: { CLAUDE_CONFIG_DIR: '/custom/claude' },
				fileExists,
				readJsonFile,
				request,
			});

			await provider.getUsage();
			await provider.isAvailable();

			expect(readJsonFile).toHaveBeenCalledWith(expect.stringMatching(/^[\\/]custom[\\/]claude[\\/]\.credentials\.json$/));
			expect(fileExists).toHaveBeenCalledWith('/custom/claude');
		});
	});
});
