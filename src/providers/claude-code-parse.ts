import { QuotaWindowUsage, UsageData } from '../types';

/**
 * A single legacy utilization window. Newer Claude Code builds treat both
 * fields as nullable: a window with `utilization: null` carries no data and
 * must not be rendered as "0% used".
 */
export interface AnthropicUsageWindow {
	utilization: number | null;
	resets_at: string | null;
}

/**
 * A row of the server-ordered `limits[]` array added to the usage endpoint.
 * `kind` is the meter type ('session', 'weekly_all', 'weekly_scoped', ...),
 * `percent` is 0-100, and `is_active` marks the row a single-value indicator
 * should show.
 */
export interface AnthropicUsageLimit {
	kind: string;
	group?: string;
	percent: number;
	resets_at: string | null;
	severity?: string;
	is_active?: boolean;
	scope?: {
		model?: { display_name: string } | null;
		surface?: { display_name: string } | null;
	} | null;
}

/**
 * Anthropic OAuth usage API response.
 */
export interface AnthropicUsageResponse {
	five_hour?: AnthropicUsageWindow | null;
	seven_day?: AnthropicUsageWindow | null;
	seven_day_opus?: AnthropicUsageWindow | null;
	seven_day_sonnet?: AnthropicUsageWindow | null;
	seven_day_oauth_apps?: AnthropicUsageWindow | null;
	extra_usage?: {
		is_enabled: boolean;
		monthly_limit: number | null;
		used_credits: number | null;
		utilization: number | null;
		currency?: string | null;
	} | null;
	limits?: AnthropicUsageLimit[] | null;
}

interface ParsedWindow {
	window: QuotaWindowUsage;
	/** Exact (unrounded, clamped) utilization used for headline selection */
	utilization: number;
	kind: 'session' | 'weekly_all' | 'scoped';
	/** Lower-cased scope label, for scoped windows only */
	scopeKey?: string;
}

const SESSION_LABEL = '5 Hour';
const WEEKLY_LABEL = '1 Week';

function clampPercent(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.min(100, Math.max(0, value));
}

function parseResetTime(value: string | null | undefined): Date | undefined {
	if (!value) return undefined;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? undefined : date;
}

function fromLegacyWindow(
	source: AnthropicUsageWindow | null | undefined,
	label: string,
	kind: ParsedWindow['kind'],
	scopeKey?: string,
): ParsedWindow | null {
	if (!source || typeof source.utilization !== 'number') return null;
	const utilization = clampPercent(source.utilization);
	return {
		window: {
			label,
			used: Math.round(utilization),
			limit: 100,
			resetTime: parseResetTime(source.resets_at),
		},
		utilization,
		kind,
		scopeKey,
	};
}

function getScopeName(limit: AnthropicUsageLimit): string | undefined {
	const name = limit.scope?.model?.display_name ?? limit.scope?.surface?.display_name;
	return typeof name === 'string' && name.trim() ? name.trim() : undefined;
}

function getGroupLabel(limit: AnthropicUsageLimit): string {
	if (limit.kind === 'session' || limit.group === 'session') return SESSION_LABEL;
	if (limit.group === 'weekly' || limit.kind.startsWith('weekly')) return WEEKLY_LABEL;
	const group = limit.group?.trim() || limit.kind;
	return group.charAt(0).toUpperCase() + group.slice(1).replace(/_/g, ' ');
}

function fromLimitRow(limit: AnthropicUsageLimit): ParsedWindow | null {
	if (!limit || typeof limit.percent !== 'number' || typeof limit.kind !== 'string') return null;
	const scopeName = getScopeName(limit);
	let kind: ParsedWindow['kind'];
	let label: string;

	if (limit.kind === 'session' && !scopeName) {
		kind = 'session';
		label = SESSION_LABEL;
	} else if (limit.kind === 'weekly_all' && !scopeName) {
		kind = 'weekly_all';
		label = WEEKLY_LABEL;
	} else if (scopeName) {
		kind = 'scoped';
		label = `${getGroupLabel(limit)} (${scopeName})`;
	} else {
		// Unscoped row of a kind we don't know: nothing meaningful to label it with.
		return null;
	}

	const utilization = clampPercent(limit.percent);
	return {
		window: {
			label,
			used: Math.round(utilization),
			limit: 100,
			resetTime: parseResetTime(limit.resets_at),
		},
		utilization,
		kind,
		scopeKey: scopeName?.toLowerCase(),
	};
}

/**
 * Legacy headline selection: the more exhausted of the 5-hour and weekly
 * windows, preferring the longer cooldown when both are nearly exhausted.
 */
function pickLegacyHeadline(session: ParsedWindow | undefined, weekly: ParsedWindow | undefined): ParsedWindow | undefined {
	if (!session) return weekly;
	if (!weekly) return session;

	let useWeekly = weekly.utilization > session.utilization;
	if (session.utilization >= 95 && weekly.utilization >= 95) {
		const sessionReset = session.window.resetTime?.getTime() ?? 0;
		const weeklyReset = weekly.window.resetTime?.getTime() ?? 0;
		useWeekly = weeklyReset > sessionReset;
	}
	return useWeekly ? weekly : session;
}

export function parseClaudeUsageResponse(
	response: AnthropicUsageResponse,
	serviceName = 'Claude Code',
	lastUpdated = new Date()
): UsageData {
	const limitRows = Array.isArray(response.limits)
		? response.limits.map(limit => ({ limit, parsed: fromLimitRow(limit) }))
		: [];

	// Session and all-models weekly windows: legacy keys first, then the
	// matching limits[] rows for accounts where the legacy keys are absent/null.
	const session = fromLegacyWindow(response.five_hour, SESSION_LABEL, 'session')
		?? limitRows.find(row => row.parsed?.kind === 'session')?.parsed
		?? undefined;
	const weekly = fromLegacyWindow(response.seven_day, WEEKLY_LABEL, 'weekly_all')
		?? limitRows.find(row => row.parsed?.kind === 'weekly_all')?.parsed
		?? undefined;

	const scoped: ParsedWindow[] = [];
	const seenScopes = new Set<string>();
	const addScoped = (parsed: ParsedWindow | null | undefined) => {
		if (!parsed || !parsed.scopeKey || seenScopes.has(parsed.scopeKey)) return;
		seenScopes.add(parsed.scopeKey);
		scoped.push(parsed);
	};

	addScoped(fromLegacyWindow(response.seven_day_sonnet, `${WEEKLY_LABEL} (Sonnet)`, 'scoped', 'sonnet'));
	addScoped(fromLegacyWindow(response.seven_day_opus, `${WEEKLY_LABEL} (Opus)`, 'scoped', 'opus'));
	for (const row of limitRows) {
		if (row.parsed?.kind === 'scoped') addScoped(row.parsed);
	}

	const windows = [session, weekly, ...scoped].filter((window): window is ParsedWindow => Boolean(window));

	// Headline: the server's `is_active` pick when it sent one, otherwise the
	// legacy 5-hour vs weekly comparison.
	const headline = limitRows.find(row => row.limit?.is_active === true && row.parsed)?.parsed
		?? pickLegacyHeadline(session, weekly);

	return {
		serviceId: 'claudeCode',
		serviceName,
		totalUsed: headline ? Math.round(headline.utilization) : 0,
		totalLimit: 100,
		resetTime: headline?.window.resetTime,
		quotaWindows: windows.length > 0 ? windows.map(window => window.window) : undefined,
		models: [],
		lastUpdated,
	};
}
