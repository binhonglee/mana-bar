import { UsageProvider } from './base';
import { ServiceHealth, UsageData } from '../types';
import { fileExists, readJsonFile, joinPath, getHomeDir } from '../utils';
import * as https from 'https';
import { createDecipheriv, createHash } from 'crypto';
import { exec } from 'child_process';
import { promisify } from 'util';
import { AnthropicUsageResponse, parseClaudeUsageResponse } from './claude-code-parse';
import { getCacheExpiry, getCachedValue, hasValidCache, withStaleFallback } from './cache';
import { debugLog } from '../logger';

const execAsync = promisify(exec);

/**
 * Credentials structure from ~/.claude/.credentials.json or the macOS keychain
 */
interface ClaudeCredentials {
	claudeAiOauth?: {
		accessToken: string;
		refreshToken: string;
		expiresAt: number;
	};
	organizationUuid?: string;
	/**
	 * Newer Claude Code builds move part of a keychain item that grew too large
	 * into an AES-256-GCM encrypted `<service>-overflow-<slot>` item and leave
	 * this pointer (with the base64 key) in the main item.
	 */
	keychainOverflow?: {
		slot: string;
		key: string;
		login?: string;
		organizationUuid?: string;
	};
}

const KEYCHAIN_OVERFLOW_SLOTS = ['a', 'b'];
const OVERFLOW_IV_BYTES = 12;
const OVERFLOW_TAG_BYTES = 16;

/**
 * Decrypt a keychain overflow payload: base64(iv[12] | ciphertext | authTag[16]).
 */
export function decryptKeychainOverflow(base64Key: string, payload: string): ClaudeCredentials | null {
	try {
		const data = Buffer.from(payload.trim(), 'base64');
		if (data.length <= OVERFLOW_IV_BYTES + OVERFLOW_TAG_BYTES) return null;
		const decipher = createDecipheriv(
			'aes-256-gcm',
			Buffer.from(base64Key, 'base64'),
			data.subarray(0, OVERFLOW_IV_BYTES),
			{ authTagLength: OVERFLOW_TAG_BYTES }
		);
		decipher.setAuthTag(data.subarray(-OVERFLOW_TAG_BYTES));
		const plaintext = decipher.update(data.subarray(OVERFLOW_IV_BYTES, -OVERFLOW_TAG_BYTES), undefined, 'utf8') + decipher.final('utf8');
		return JSON.parse(plaintext) as ClaudeCredentials;
	} catch {
		return null;
	}
}

/**
 * Keychain service name Claude Code stores its credentials under. A custom
 * CLAUDE_CONFIG_DIR adds a short hash of that directory as a suffix.
 */
export function getClaudeKeychainService(env: NodeJS.ProcessEnv, configDir: string): string {
	const secureStorageDir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
	const noSuffix = secureStorageDir !== undefined ? !secureStorageDir : !env.CLAUDE_CONFIG_DIR;
	if (noSuffix) return 'Claude Code-credentials';
	const hashSource = (secureStorageDir ?? configDir).normalize('NFC');
	return `Claude Code-credentials-${createHash('sha256').update(hashSource).digest('hex').substring(0, 8)}`;
}

function quoteShellArg(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

interface ClaudeHttpResponse {
	statusCode?: number;
	body: string;
}

export interface ClaudeCodeProviderDeps {
	now?: () => number;
	platform?: NodeJS.Platform;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
	fileExists?: (filePath: string) => Promise<boolean>;
	readJsonFile?: <T>(filePath: string) => Promise<T | null>;
	exec?: (command: string) => Promise<{ stdout: string; stderr?: string }>;
	request?: (options: https.RequestOptions) => Promise<ClaudeHttpResponse>;
}

function defaultClaudeRequest(options: https.RequestOptions): Promise<ClaudeHttpResponse> {
	return new Promise((resolve, reject) => {
		const req = https.request(options, (res) => {
			let data = '';

			res.on('data', (chunk) => {
				data += chunk;
			});

			res.on('end', () => {
				resolve({
					statusCode: res.statusCode,
					body: data,
				});
			});
		});

		req.on('error', (error) => {
			reject(error);
		});

		req.on('timeout', () => {
			req.destroy();
			reject(new Error('Request timeout'));
		});

		req.end();
	});
}

/**
 * Provider for Claude Code usage tracking
 *
 * Uses Anthropic OAuth usage API endpoint to fetch quota information.
 * This endpoint is read-only and does NOT count against user quota.
 *
 * Implementation based on ccstatusline:
 * - API: https://api.anthropic.com/api/oauth/usage
 * - Auth: OAuth bearer token from keychain (macOS) or .credentials.json
 * - Cache: 180 seconds to avoid API hammering
 */
export class ClaudeCodeProvider extends UsageProvider {
	readonly serviceId = 'claudeCode' as const;
	private readonly CACHE_TTL = 180 * 1000; // 3 minutes
	private readonly claudeDir: string;
	private readonly credentialsFile: string;
	private readonly keychainService: string;
	private readonly deps: Required<ClaudeCodeProviderDeps>;

	private cachedData: UsageData | null = null;
	private cacheExpiry: number = 0;
	private rateLimitExpiry: number = 0;
	private lastHealth: ServiceHealth | null = null;

	constructor(deps: ClaudeCodeProviderDeps = {}) {
		super();
		this.deps = {
			now: deps.now ?? Date.now,
			platform: deps.platform ?? process.platform,
			homeDir: deps.homeDir ?? getHomeDir(),
			env: deps.env ?? process.env,
			fileExists: deps.fileExists ?? fileExists,
			readJsonFile: deps.readJsonFile ?? readJsonFile,
			exec: deps.exec ?? execAsync,
			request: deps.request ?? defaultClaudeRequest,
		};
		this.claudeDir = (this.deps.env.CLAUDE_CONFIG_DIR || joinPath(this.deps.homeDir, '.claude')).normalize('NFC');
		this.credentialsFile = joinPath(this.claudeDir, '.credentials.json');
		this.keychainService = getClaudeKeychainService(this.deps.env, this.claudeDir);
	}

	getServiceName(): string {
		return 'Claude Code';
	}

	async isAvailable(): Promise<boolean> {
		// Check if ~/.claude directory exists and we can get auth token
		if (!await this.deps.fileExists(this.claudeDir)) {
			return false;
		}

		try {
			const token = await this.getAuthToken();
			return token !== null;
		} catch {
			return false;
		}
	}

	async getUsage(): Promise<UsageData | null> {
		// Respect rate limit cooldown even on forced refresh
		if (hasValidCache(this.rateLimitExpiry, this.deps.now())) {
			debugLog('[ClaudeCode] Rate limited, returning cached data');
			return this.cachedData;
		}

		const cachedData = getCachedValue(this.cachedData, this.cacheExpiry, this.deps.now());
		if (cachedData) {
			debugLog('[ClaudeCode] Returning cached data');
			return cachedData;
		}

		return withStaleFallback(async () => {
			const token = await this.getAuthToken();
			debugLog('[ClaudeCode] Got auth token:', token ? `${token.substring(0, 10)}...` : 'null');
			if (!token) {
				debugLog('[ClaudeCode] No auth token, returning null');
				return null;
			}

			const usageData = await this.fetchUsageFromAPI(token);
			debugLog('[ClaudeCode] Fetched usage data:', usageData);
			if (usageData) {
				this.lastHealth = null;
				this.cachedData = usageData;
				this.cacheExpiry = getCacheExpiry(this.deps.now(), this.CACHE_TTL);
			}

			return usageData;
		}, this.cachedData, (error) => {
			console.error('[ClaudeCode] Failed to fetch usage:', error);
		});
	}

	override clearCache(): void {
		this.cachedData = null;
		this.cacheExpiry = 0;
	}

	override getLastServiceHealth(): ServiceHealth | null {
		return this.lastHealth;
	}

	async getModels(): Promise<string[]> {
		return [];
	}

	/**
	 * Get OAuth access token from keychain (macOS) or .credentials.json
	 */
	private async getAuthToken(): Promise<string | null> {
		// Try macOS keychain first
		if (this.deps.platform === 'darwin') {
			const token = await this.getKeychainToken();
			if (token) {
				return token;
			}
		}

		// Try .credentials.json
		const credentials = await this.deps.readJsonFile<ClaudeCredentials>(this.credentialsFile);
		return credentials?.claudeAiOauth?.accessToken || null;
	}

	private async readKeychainItem(service: string): Promise<string | null> {
		try {
			const { stdout } = await this.deps.exec(
				`security find-generic-password -s ${quoteShellArg(service)} -w 2>/dev/null`
			);
			return stdout.trim() || null;
		} catch {
			return null;
		}
	}

	private async getKeychainToken(): Promise<string | null> {
		const raw = await this.readKeychainItem(this.keychainService);
		if (!raw) return null;

		let main: ClaudeCredentials;
		try {
			main = JSON.parse(raw) as ClaudeCredentials;
		} catch {
			return null;
		}
		if (main?.claudeAiOauth?.accessToken) {
			return main.claudeAiOauth.accessToken;
		}

		// The login may have been moved into the encrypted overflow item.
		const pointer = main?.keychainOverflow;
		if (!pointer || !KEYCHAIN_OVERFLOW_SLOTS.includes(pointer.slot) || typeof pointer.key !== 'string') {
			return null;
		}
		// Same guard Claude Code uses: only trust an overflowed login that belongs
		// to the organization the main item is signed in to.
		if (pointer.login === undefined || pointer.organizationUuid !== main.organizationUuid) {
			debugLog('[ClaudeCode] Keychain overflow does not match the current login, ignoring');
			return null;
		}

		const payload = await this.readKeychainItem(`${this.keychainService}-overflow-${pointer.slot}`);
		if (!payload) return null;
		const overflow = decryptKeychainOverflow(pointer.key, payload);
		debugLog('[ClaudeCode] Keychain overflow', overflow ? 'decrypted' : 'could not be decrypted');
		return overflow?.claudeAiOauth?.accessToken || null;
	}

	/**
	 * Fetch usage data from Anthropic OAuth API
	 */
	private async fetchUsageFromAPI(token: string): Promise<UsageData | null> {
		debugLog('[ClaudeCode] fetchUsageFromAPI called');
		const response = await this.deps.request({
			hostname: 'api.anthropic.com',
			path: '/api/oauth/usage',
			method: 'GET',
			headers: {
				'Authorization': `Bearer ${token}`,
				'anthropic-beta': 'oauth-2025-04-20'
			},
			timeout: 5000
		});

		if (response.statusCode === 200) {
			try {
				return this.parseUsageResponse(JSON.parse(response.body) as AnthropicUsageResponse);
			} catch (error) {
				throw new Error(`Failed to parse response: ${error}`);
			}
		}

		if (response.statusCode === 429) {
			this.lastHealth = {
				kind: 'rateLimited',
				summary: 'Claude Code is rate limited (429).',
				detail: 'The Anthropic API has temporarily limited requests. Usage data may be stale.',
				lastUpdated: new Date(this.deps.now()),
			};
			this.rateLimitExpiry = getCacheExpiry(this.deps.now(), 120 * 1000);
			return this.cachedData;
		}

		if (response.statusCode === 529) {
			this.lastHealth = {
				kind: 'unavailable',
				summary: 'Claude Code is overloaded (529).',
				detail: 'Anthropic API is temporarily overloaded. Usage data may be stale.',
				lastUpdated: new Date(this.deps.now()),
			};
			this.rateLimitExpiry = getCacheExpiry(this.deps.now(), 120 * 1000);
			return this.cachedData;
		}

		// Catchall: surface the error in the UI instead of silently swallowing it
		this.lastHealth = {
			kind: 'unavailable',
			summary: `Claude Code API error (${response.statusCode ?? 'unknown'}).`,
			detail: response.body ? response.body.substring(0, 200) : undefined,
			lastUpdated: new Date(this.deps.now()),
		};
		debugLog(`[ClaudeCode] Unexpected status ${response.statusCode}: ${response.body}`);
		return this.cachedData;
	}

	/**
	 * Parse Anthropic API response into our UsageData format
	 */
	private parseUsageResponse(response: AnthropicUsageResponse): UsageData {
		return parseClaudeUsageResponse(response, this.getServiceName(), new Date(this.deps.now()));
	}
}
