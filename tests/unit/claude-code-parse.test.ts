import { describe, expect, it } from 'vitest';
import { parseClaudeUsageResponse } from '../../src/providers/claude-code-parse';

describe('parseClaudeUsageResponse', () => {
	it('selects the more exhausted window and shapes quota windows', () => {
		const result = parseClaudeUsageResponse({
			five_hour: { utilization: 31.2, resets_at: '2026-03-10T12:00:00Z' },
			seven_day: { utilization: 64.8, resets_at: '2026-03-15T12:00:00Z' },
		}, 'Claude Code', new Date('2026-03-10T10:00:00Z'));

		expect(result.totalUsed).toBe(65);
		expect(result.resetTime?.toISOString()).toBe('2026-03-15T12:00:00.000Z');
		expect(result.quotaWindows?.map(window => window.label)).toEqual(['5 Hour', '1 Week']);
		expect(result.lastUpdated.toISOString()).toBe('2026-03-10T10:00:00.000Z');
	});

	it('prefers the longer cooldown when both windows are nearly exhausted', () => {
		const result = parseClaudeUsageResponse({
			five_hour: { utilization: 99, resets_at: '2026-03-10T12:00:00Z' },
			seven_day: { utilization: 97, resets_at: '2026-03-14T12:00:00Z' },
		});

		expect(result.totalUsed).toBe(97);
		expect(result.resetTime?.toISOString()).toBe('2026-03-14T12:00:00.000Z');
	});

	it('skips windows whose utilization is null instead of reporting 0% used', () => {
		const result = parseClaudeUsageResponse({
			five_hour: { utilization: null, resets_at: null },
			seven_day: { utilization: 40, resets_at: '2026-03-15T12:00:00Z' },
			seven_day_sonnet: null,
		});

		expect(result.quotaWindows?.map(window => window.label)).toEqual(['1 Week']);
		expect(result.totalUsed).toBe(40);
	});

	it('adds Sonnet-only and per-model weekly windows from the new response shape', () => {
		const result = parseClaudeUsageResponse({
			five_hour: { utilization: 12, resets_at: '2026-03-10T12:00:00Z' },
			seven_day: { utilization: 30, resets_at: '2026-03-15T12:00:00Z' },
			seven_day_sonnet: { utilization: 8, resets_at: '2026-03-15T12:00:00Z' },
			limits: [
				{ kind: 'session', group: 'session', percent: 12, resets_at: '2026-03-10T12:00:00Z', severity: 'normal', is_active: false },
				{ kind: 'weekly_all', group: 'weekly', percent: 30, resets_at: '2026-03-15T12:00:00Z', severity: 'normal', is_active: false },
				{ kind: 'weekly_scoped', group: 'weekly', percent: 8, resets_at: '2026-03-15T12:00:00Z', severity: 'normal', is_active: false, scope: { model: { display_name: 'Sonnet' } } },
				{ kind: 'weekly_scoped', group: 'weekly', percent: 91.6, resets_at: '2026-03-14T00:00:00Z', severity: 'warning', is_active: true, scope: { model: { display_name: 'Fable' } } },
			],
		});

		expect(result.quotaWindows?.map(window => [window.label, window.used])).toEqual([
			['5 Hour', 12],
			['1 Week', 30],
			['1 Week (Sonnet)', 8],
			['1 Week (Fable)', 92],
		]);
		// The server's is_active row is the headline, not the legacy max(5h, 7d).
		expect(result.totalUsed).toBe(92);
		expect(result.resetTime?.toISOString()).toBe('2026-03-14T00:00:00.000Z');
	});

	it('falls back to limits[] rows when the legacy keys are missing', () => {
		const result = parseClaudeUsageResponse({
			limits: [
				{ kind: 'session', group: 'session', percent: 55, resets_at: '2026-03-10T12:00:00Z', severity: 'normal', is_active: true },
				{ kind: 'weekly_all', group: 'weekly', percent: 20, resets_at: null, severity: 'normal', is_active: false },
				{ kind: 'something_new', group: 'other', percent: 99, resets_at: null, severity: 'critical', is_active: false },
			],
		});

		expect(result.quotaWindows?.map(window => window.label)).toEqual(['5 Hour', '1 Week']);
		expect(result.quotaWindows?.[1].resetTime).toBeUndefined();
		expect(result.totalUsed).toBe(55);
	});

	it('clamps out-of-range utilization', () => {
		const result = parseClaudeUsageResponse({
			five_hour: { utilization: 104.2, resets_at: '2026-03-10T12:00:00Z' },
		});

		expect(result.totalUsed).toBe(100);
		expect(result.quotaWindows?.[0].used).toBe(100);
	});

	it('returns an empty headline when nothing usable came back', () => {
		const result = parseClaudeUsageResponse({ five_hour: null, seven_day: null, limits: null });

		expect(result.totalUsed).toBe(0);
		expect(result.quotaWindows).toBeUndefined();
	});
});
