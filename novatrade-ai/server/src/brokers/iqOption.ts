// IQ Option broker adapter with concurrency and single-flight optimizations
import type {
  BrokerAccountContext,
  BrokerAdapter,
  BrokerAssetClass,
  BrokerAssetInfo,
  BrokerCandle,
  BrokerCapabilities,
  BrokerConnectorDiagnostics,
  BrokerOrderPlacementResult,
  BrokerOrderReconciliationResult,
  BrokerOrderRequest,
  BrokerOrderType,
  BrokerOrderValidationResult,
  BrokerPosition,
  BrokerQuote,
  BrokerStatusSnapshot,
  BrokerTradeHistoryResult,
  InstrumentCompatibilityResult,
  IqAvailableWallet,
  IqCompanionDeliveryDiag,
  IqConnectEarlyReturnReason,
  IqConnectFlowAttempt,
  IqConnectFlowStage,
  IqConnectionFlowDiagnostics,
  IqConnectionFlowSummary,
} from './types.ts';

const IQ_LIMITATIONS = [
  'IQ Option does not provide an officially documented public retail trading API; NovaTrade connects directly via your self-hosted iq-connector.',
  'Direct IQ Option authentication lists available wallets; explicit user PRACTICE wallet selection is required before trading.',
  'REAL-money trading is unconditionally disabled across NovaTrade server and connector.',
  'Accounts requiring 2FA, captcha verification, or restricted by jurisdiction cannot authenticate automatically.',
];

function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeDynamicAccountId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return String(Math.trunc(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^(iq-real|iq-practice|none|null|undefined)$/i.test(trimmed)) return null;
    return trimmed;
  }
  return null;
}

export type VerifiedIqAccountMode = 'PRACTICE' | 'REAL' | 'UNVERIFIED';

export function parseVerifiedIqMode(rawMode: unknown, modeVerified?: boolean): VerifiedIqAccountMode {
  if (modeVerified === false) return 'UNVERIFIED';
  const normalized = String(rawMode || '').trim().toUpperCase();
  if (normalized === 'PRACTICE') return 'PRACTICE';
  if (normalized === 'REAL') return 'REAL';
  return 'UNVERIFIED';
}

export function isIqRealTradingDisabledByEnv(): boolean {
  // Unconditional safeguard: REAL-money execution and wallet selection remain disabled regardless of env vars.
  return true;
}

export function normalizeAvailableWallets(raw: unknown): IqAvailableWallet[] {
  if (!Array.isArray(raw)) return [];
  const wallets: IqAvailableWallet[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawMode = String(obj.mode || obj.accountType || '').trim().toUpperCase();
    if (rawMode !== 'PRACTICE' && rawMode !== 'REAL') continue;
    const balanceId = normalizeDynamicAccountId(obj.balanceId ?? obj.id ?? obj.accountId);
    if (!balanceId || seen.has(balanceId)) continue;
    seen.add(balanceId);
    const currency = String(obj.currency || 'USD').trim().toUpperCase() || 'USD';
    const balance = toFiniteNumber(obj.balance ?? obj.amount);
    const isPractice = rawMode === 'PRACTICE';
    wallets.push({
      balanceId,
      mode: rawMode,
      currency,
      balance,
      isActive: Boolean(obj.isActive),
      selectable: isPractice && obj.selectable !== false,
      executionAllowed: isPractice && obj.executionAllowed !== false,
    });
  }
  wallets.sort((a, b) => {
    if (a.mode !== b.mode) return a.mode === 'PRACTICE' ? -1 : 1;
    if (a.currency !== b.currency) return a.currency.localeCompare(b.currency);
    return a.balanceId.localeCompare(b.balanceId);
  });
  return wallets;
}

export function sanitizeIqDiagnosticMessage(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? '');
  return text
    .replace(/https?:\/\/[^\s)'"]+/gi, '[connector-url]')
    .replace(/wss?:\/\/[^\s)'"]+/gi, '[connector-ws]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .trim()
    .slice(0, 240);
}

export interface ParsedIqConnectorConfig {
  configured: boolean;
  url: string | null;
  urlValid: boolean;
  hadVarNamePrefix: boolean;
  hadEndpointSuffix: boolean;
  urlSource?: 'env' | 'vault' | 'env_overrode_stale_vault' | 'missing';
  isLocalhost: boolean;
  targetHost: string | null;
  tokenConfigured: boolean;
  warnings: string[];
}

export function parseIqConnectorConfig(
  rawInput = process.env.IQ_CONNECTOR_URL || '',
  tokenInput = process.env.IQ_CONNECTOR_TOKEN || ''
): ParsedIqConnectorConfig {
  let raw = rawInput.trim();
  const tokenConfigured = Boolean(tokenInput.trim());
  if (!raw) {
    return {
      configured: false,
      url: null,
      urlValid: false,
      hadVarNamePrefix: false,
      hadEndpointSuffix: false,
      isLocalhost: false,
      targetHost: null,
      tokenConfigured,
      warnings: [],
    };
  }

  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim();
  }

  const warnings: string[] = [];
  let hadVarNamePrefix = false;
  if (/^IQ_CONNECTOR_URL\s*=/i.test(raw)) {
    hadVarNamePrefix = true;
    raw = raw.replace(/^IQ_CONNECTOR_URL\s*=\s*/i, '').trim();
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      raw = raw.slice(1, -1).trim();
    }
    warnings.push(
      'IQ_CONNECTOR_URL contained the "IQ_CONNECTOR_URL=" variable name prefix. Store only the URL value (e.g. https://your-connector.example).'
    );
  }

  if (!raw) {
    return {
      configured: true,
      url: null,
      urlValid: false,
      hadVarNamePrefix,
      hadEndpointSuffix: false,
      isLocalhost: false,
      targetHost: null,
      tokenConfigured,
      warnings: [...warnings, 'IQ_CONNECTOR_URL is empty after stripping the variable name prefix.'],
    };
  }

  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        configured: true,
        url: null,
        urlValid: false,
        hadVarNamePrefix,
        hadEndpointSuffix: false,
        isLocalhost: false,
        targetHost: null,
        tokenConfigured,
        warnings: [...warnings, 'IQ_CONNECTOR_URL must use http:// or https:// protocol.'],
      };
    }

    const host = parsed.hostname.toLowerCase();
    const isLocalhost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
    if (isLocalhost) {
      warnings.push(
        `IQ_CONNECTOR_URL points to ${parsed.hostname}, which refers to this container itself. Deploy novatrade-ai/iq-connector separately and set its public HTTPS URL.`
      );
    }

    let cleanPathname = parsed.pathname.replace(/\/+$/, '');
    let hadEndpointSuffix = false;
    const suffixMatch = cleanPathname.match(/\/(health|connect|account|disconnect)$/i);
    if (suffixMatch) {
      hadEndpointSuffix = true;
      cleanPathname = cleanPathname.slice(0, -suffixMatch[0].length).replace(/\/+$/, '');
      warnings.push(
        `IQ_CONNECTOR_URL included an endpoint path suffix (${suffixMatch[0]}); normalized to the connector base URL so POST /connect reaches the root service.`
      );
    }

    const normalized = `${parsed.origin}${cleanPathname}`;
    return {
      configured: true,
      url: normalized,
      urlValid: true,
      hadVarNamePrefix,
      hadEndpointSuffix,
      isLocalhost,
      targetHost: parsed.host,
      tokenConfigured,
      warnings,
    };
  } catch {
    return {
      configured: true,
      url: null,
      urlValid: false,
      hadVarNamePrefix,
      hadEndpointSuffix: false,
      isLocalhost: false,
      targetHost: null,
      tokenConfigured,
      warnings: [...warnings, 'IQ_CONNECTOR_URL is not a valid URL. Provide only the http(s) base URL.'],
    };
  }
}

export interface IqConnectorCooldownStatus {
  active: boolean;
  remainingMs: number;
  retryAfterSeconds: number;
  untilMs: number;
  consecutiveHits: number;
}

export class IqConnectorRateLimitError extends Error {
  readonly status = 429;
  readonly nonRetryable = true;
  readonly isRateLimited = true;
  readonly retryAfterMs: number;
  readonly retryAfterSeconds: number;
  readonly cooldownUntil: string;
  readonly fromHtmlGateway: boolean;

  constructor(
    message: string,
    opts: { retryAfterMs: number; retryAfterSeconds: number; untilMs: number; fromHtmlGateway?: boolean }
  ) {
    super(message);
    this.name = 'IqConnectorRateLimitError';
    this.retryAfterMs = opts.retryAfterMs;
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.cooldownUntil = new Date(opts.untilMs).toISOString();
    this.fromHtmlGateway = Boolean(opts.fromHtmlGateway);
  }
}

interface ConnectorCooldownEntry {
  untilMs: number;
  consecutiveHits: number;
  lastHitAt: number;
  source: 'retry-after' | 'default-backoff';
}

export type IqCoordinatorPhase = 'normal' | 'cooldown' | 'half_open_probe' | 'recovering';
export type IqRequestClass = 'interactive' | 'status' | 'background';

interface ConnectorCoordinatorState {
  phase: IqCoordinatorPhase;
  probeInFlight: boolean;
  recoverySuccessesRemaining: number;
  nextAllowedAtMs: number;
  queueTail: Promise<void>;
  dispatchTimestamps: number[];
}

const connectorCooldowns = new Map<string, ConnectorCooldownEntry>();
const connectorCoordinators = new Map<string, ConnectorCoordinatorState>();

function normalizeConnectorUrlKey(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function getOrCreateCoordinator(normalizedUrl: string): ConnectorCoordinatorState {
  let coord = connectorCoordinators.get(normalizedUrl);
  if (!coord) {
    coord = {
      phase: 'normal',
      probeInFlight: false,
      recoverySuccessesRemaining: 0,
      nextAllowedAtMs: 0,
      queueTail: Promise.resolve(),
      dispatchTimestamps: [],
    };
    connectorCoordinators.set(normalizedUrl, coord);
  }
  return coord;
}

function getMinRequestIntervalMs(): number {
  const raw = Number(process.env.IQ_CONNECTOR_MIN_REQUEST_INTERVAL_MS);
  if (Number.isFinite(raw) && raw >= 0 && raw <= 10_000) return raw;
  return 120;
}

function getRecoveryRequestIntervalMs(): number {
  const raw = Number(process.env.IQ_CONNECTOR_RECOVERY_INTERVAL_MS);
  if (Number.isFinite(raw) && raw >= 0 && raw <= 30_000) return raw;
  return 650;
}

function pruneRecentDispatches(coord: ConnectorCoordinatorState, nowMs: number): number {
  const cutoff = nowMs - 60_000;
  while (coord.dispatchTimestamps.length > 0 && coord.dispatchTimestamps[0] < cutoff) {
    coord.dispatchTimestamps.shift();
  }
  return coord.dispatchTimestamps.length;
}

function getRateLimitBounds(): { minMs: number; defaultMs: number; maxMs: number } {
  const envMin = Number(process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS);
  const envDefault = Number(process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS);
  const envMax = Number(process.env.IQ_CONNECTOR_429_MAX_COOLDOWN_MS);
  const minMs = Number.isFinite(envMin) && envMin >= 20 && envMin <= 60_000 ? envMin : 1_000;
  const maxMs = Number.isFinite(envMax) && envMax >= minMs && envMax <= 300_000 ? envMax : 120_000;
  const defaultMs =
    Number.isFinite(envDefault) && envDefault >= minMs && envDefault <= maxMs
      ? envDefault
      : Math.min(maxMs, Math.max(minMs, 30_000));
  return { minMs, defaultMs, maxMs };
}

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const raw = headerValue.trim();
  if (!raw) return null;
  const { minMs, maxMs } = getRateLimitBounds();

  if (/^\d+(\.\d+)?$/.test(raw)) {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.max(minMs, Math.min(maxMs, Math.round(secs * 1000)));
    }
  }

  const parsedDateMs = Date.parse(raw);
  if (Number.isFinite(parsedDateMs)) {
    const deltaMs = parsedDateMs - nowMs;
    return Math.max(minMs, Math.min(maxMs, deltaMs));
  }

  return null;
}

export function getIqConnectorCooldown(url: string, nowMs = Date.now()): IqConnectorCooldownStatus | null {
  const normalized = normalizeConnectorUrlKey(url);
  if (!normalized) return null;
  const entry = connectorCooldowns.get(normalized);
  if (!entry || entry.untilMs <= nowMs) {
    return null;
  }
  const remainingMs = entry.untilMs - nowMs;
  return {
    active: true,
    remainingMs,
    retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
    untilMs: entry.untilMs,
    consecutiveHits: entry.consecutiveHits,
  };
}

export function getIqConnectorCoordinatorSnapshot(url: string, nowMs = Date.now()): {
  phase: IqCoordinatorPhase;
  cooldownActive: boolean;
  probeInFlight: boolean;
  recoverySuccessesRemaining: number;
  requestsLast60s: number;
  consecutiveHits: number;
} {
  const normalized = normalizeConnectorUrlKey(url);
  const coord = getOrCreateCoordinator(normalized);
  const cd = getIqConnectorCooldown(normalized, nowMs);
  const stored = connectorCooldowns.get(normalized);
  return {
    phase: cd ? 'cooldown' : coord.phase,
    cooldownActive: Boolean(cd?.active),
    probeInFlight: coord.probeInFlight,
    recoverySuccessesRemaining: coord.recoverySuccessesRemaining,
    requestsLast60s: pruneRecentDispatches(coord, nowMs),
    consecutiveHits: stored?.consecutiveHits ?? 0,
  };
}

export function recordIqConnectorRateLimit(
  url: string,
  retryAfterHeader?: string | null,
  nowMs = Date.now()
): { delayMs: number; retryAfterSeconds: number; untilMs: number; consecutiveHits: number } {
  const normalized = normalizeConnectorUrlKey(url);
  const { defaultMs, maxMs } = getRateLimitBounds();
  const existing = connectorCooldowns.get(normalized);

  // Concurrency safety: multiple in-flight requests from the same burst window must not
  // compound consecutiveHits exponentially or shorten an already-active longer cooldown.
  const inSameBurstWindow = Boolean(existing && (existing.untilMs > nowMs || nowMs - existing.lastHitAt < 2_000));
  const consecutiveHits = inSameBurstWindow
    ? existing!.consecutiveHits
    : existing && nowMs - existing.untilMs < 120_000
      ? Math.min(existing.consecutiveHits + 1, 4)
      : 1;

  const parsedHeaderMs = parseRetryAfterMs(retryAfterHeader, nowMs);
  const computedDelayMs =
    parsedHeaderMs !== null
      ? parsedHeaderMs
      : Math.min(maxMs, defaultMs * Math.pow(2, Math.min(consecutiveHits - 1, 2)));

  const untilMs = Math.max(existing?.untilMs ?? 0, nowMs + computedDelayMs);
  connectorCooldowns.set(normalized, {
    untilMs,
    consecutiveHits,
    lastHitAt: nowMs,
    source: parsedHeaderMs !== null ? 'retry-after' : 'default-backoff',
  });

  const coord = getOrCreateCoordinator(normalized);
  coord.phase = 'cooldown';
  coord.probeInFlight = false;
  coord.recoverySuccessesRemaining = 0;
  coord.nextAllowedAtMs = Math.max(coord.nextAllowedAtMs, untilMs);

  const remainingMs = Math.max(0, untilMs - nowMs);
  return {
    delayMs: remainingMs,
    retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
    untilMs,
    consecutiveHits,
  };
}

export function clearIqConnectorCooldown(url: string): void {
  const normalized = normalizeConnectorUrlKey(url);
  if (!normalized) return;
  connectorCooldowns.delete(normalized);
  const coord = connectorCoordinators.get(normalized);
  if (coord) {
    coord.phase = 'normal';
    coord.probeInFlight = false;
    coord.recoverySuccessesRemaining = 0;
  }
}

export function resetIqConnectorCooldowns(url?: string): void {
  if (url) {
    const normalized = normalizeConnectorUrlKey(url);
    connectorCooldowns.delete(normalized);
    connectorCoordinators.delete(normalized);
  } else {
    connectorCooldowns.clear();
    connectorCoordinators.clear();
  }
}

function sanitizeEndpointForLog(path: string): string {
  const qIdx = path.indexOf('?');
  const base = qIdx >= 0 ? path.slice(0, qIdx) : path;
  return base || '/';
}

function classifyIqEndpoint(path: string, callerClassOverride?: IqRequestClass): IqRequestClass {
  if (callerClassOverride) return callerClassOverride;
  const base = sanitizeEndpointForLog(path);
  if (base === '/connect' || base === '/order' || base.endsWith('/close')) return 'interactive';
  if (base === '/candles' || base === '/assets' || base.startsWith('/price/') || base === '/companion-observation') {
    return 'background';
  }
  return 'status';
}

export async function runWithIqConnectorCoordinator<T>(
  url: string,
  path: string,
  opts: {
    callerClass?: IqRequestClass;
    isHealthProbe?: boolean;
    onRateLimited?: () => void;
  },
  fn: (meta: { endpoint: string; freqLast60s: number; phaseBeforeDispatch: IqCoordinatorPhase; isRecoveryProbe: boolean }) => Promise<{
    httpStatus: number;
    retryAfterHeader?: string | null;
    isTransientGatewayError?: boolean;
    value?: T;
  }>
): Promise<T> {
  const normalized = normalizeConnectorUrlKey(url);
  const coord = getOrCreateCoordinator(normalized);
  const endpoint = sanitizeEndpointForLog(path);
  const callerClass = classifyIqEndpoint(path, opts.callerClass);

  // Serialize slot acquisition + spacing per connector URL so concurrent loops never stampede,
  // but release the queue lock BEFORE awaiting HTTP I/O so slow endpoints never block unrelated calls.
  const prevTail = coord.queueTail;
  let releaseTail!: () => void;
  const myTail = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  coord.queueTail = prevTail.catch(() => undefined).then(() => myTail);

  let releasedTail = false;
  const releaseOnce = () => {
    if (!releasedTail) {
      releasedTail = true;
      releaseTail();
    }
  };

  await prevTail.catch(() => undefined);

  let acquiredProbe = false;
  try {
    const now = Date.now();
    const activeCooldown = getIqConnectorCooldown(normalized, now);
    const freqLast60s = pruneRecentDispatches(coord, now);

    if (activeCooldown) {
      coord.phase = 'cooldown';
      opts.onRateLimited?.();
      console.warn('[iq-connector] request_blocked', {
        endpoint,
        callerClass,
        phase: 'cooldown',
        freqLast60s,
        retryAfterSeconds: activeCooldown.retryAfterSeconds,
        consecutiveHits: activeCooldown.consecutiveHits,
        reason: 'rate_limit_cooldown_active',
      });
      throw new IqConnectorRateLimitError(
        `IQ Option connector gateway is temporarily rate-limited (HTTP 429). Retrying after ${activeCooldown.retryAfterSeconds}s cooldown.`,
        {
          retryAfterMs: activeCooldown.remainingMs,
          retryAfterSeconds: activeCooldown.retryAfterSeconds,
          untilMs: activeCooldown.untilMs,
          fromHtmlGateway: true,
        }
      );
    }

    // Cooldown just expired -> gate through a single half-open health/status/interactive probe before resuming normal traffic
    let isRecoveryProbe = false;
    if (coord.phase === 'cooldown' || coord.phase === 'half_open_probe') {
      if (coord.probeInFlight) {
        opts.onRateLimited?.();
        console.warn('[iq-connector] request_deferred', {
          endpoint,
          callerClass,
          phase: coord.phase,
          freqLast60s,
          reason: 'half_open_probe_in_progress',
        });
        throw new IqConnectorRateLimitError(
          'IQ Option connector recovery probe in progress; deferring concurrent request.',
          {
            retryAfterMs: 2_000,
            retryAfterSeconds: 2,
            untilMs: now + 2_000,
            fromHtmlGateway: true,
          }
        );
      }
      if (callerClass === 'background') {
        opts.onRateLimited?.();
        console.warn('[iq-connector] request_deferred', {
          endpoint,
          callerClass,
          phase: coord.phase,
          freqLast60s,
          reason: 'post_cooldown_awaiting_health_probe',
        });
        throw new IqConnectorRateLimitError(
          'IQ Option connector post-cooldown recovery awaiting primary health probe.',
          {
            retryAfterMs: 2_000,
            retryAfterSeconds: 2,
            untilMs: now + 2_000,
            fromHtmlGateway: true,
          }
        );
      }
      coord.phase = 'half_open_probe';
      coord.probeInFlight = true;
      acquiredProbe = true;
      isRecoveryProbe = true;
      console.info('[iq-connector] recovery_probe_started', {
        endpoint,
        callerClass,
        freqLast60s,
        reason: 'cooldown_expired_half_open_probe',
      });
    } else if (coord.phase === 'recovering' && callerClass === 'background' && coord.recoverySuccessesRemaining > 1) {
      opts.onRateLimited?.();
      console.warn('[iq-connector] request_deferred', {
        endpoint,
        callerClass,
        phase: 'recovering',
        freqLast60s,
        recoverySuccessesRemaining: coord.recoverySuccessesRemaining,
        reason: 'gradual_recovery_defer_background',
      });
      throw new IqConnectorRateLimitError(
        'IQ Option connector is gradually recovering from rate limit; deferring background traffic.',
        {
          retryAfterMs: 2_000,
          retryAfterSeconds: 2,
          untilMs: now + 2_000,
          fromHtmlGateway: true,
        }
      );
    }

    // Enforce minimum inter-request spacing (+ recovery pacing + small jitter) inside the gate
    const waitMs = Math.max(0, coord.nextAllowedAtMs - Date.now());
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
      const postWaitCd = getIqConnectorCooldown(normalized, Date.now());
      if (postWaitCd) {
        opts.onRateLimited?.();
        throw new IqConnectorRateLimitError(
          `IQ Option connector gateway is temporarily rate-limited (HTTP 429). Retrying after ${postWaitCd.retryAfterSeconds}s cooldown.`,
          {
            retryAfterMs: postWaitCd.remainingMs,
            retryAfterSeconds: postWaitCd.retryAfterSeconds,
            untilMs: postWaitCd.untilMs,
            fromHtmlGateway: true,
          }
        );
      }
    }

    const dispatchNow = Date.now();
    coord.dispatchTimestamps.push(dispatchNow);
    const updatedFreq = pruneRecentDispatches(coord, dispatchNow);
    const phaseBeforeDispatch = coord.phase;
    const baseSpacing =
      phaseBeforeDispatch === 'recovering' || phaseBeforeDispatch === 'half_open_probe'
        ? getRecoveryRequestIntervalMs()
        : getMinRequestIntervalMs();
    const jitterMs = baseSpacing >= 250 ? Math.floor(Math.random() * 75) : 0;
    coord.nextAllowedAtMs = dispatchNow + baseSpacing + jitterMs;

    // Release coordinator queue BEFORE awaiting network round-trip so /candles, /assets, /account run concurrently.
    releaseOnce();

    const outcome = await fn({
      endpoint,
      freqLast60s: updatedFreq,
      phaseBeforeDispatch,
      isRecoveryProbe,
    });

    if (outcome.httpStatus === 429) {
      opts.onRateLimited?.();
      const cd = recordIqConnectorRateLimit(normalized, outcome.retryAfterHeader);
      console.warn('[iq-connector] rate_limit_hit', {
        endpoint,
        callerClass,
        httpStatus: 429,
        freqLast60s: updatedFreq,
        retryAfterSeconds: cd.retryAfterSeconds,
        consecutiveHits: cd.consecutiveHits,
        phaseBeforeDispatch,
        reason: outcome.retryAfterHeader ? 'retry_after_header' : 'default_exponential_backoff',
      });
      throw new IqConnectorRateLimitError(
        `IQ Option connector temporarily rate-limited (HTTP 429). Pausing connector requests for ${cd.retryAfterSeconds}s.`,
        {
          retryAfterMs: cd.delayMs,
          retryAfterSeconds: cd.retryAfterSeconds,
          untilMs: cd.untilMs,
          fromHtmlGateway: false,
        }
      );
    }

    if (!outcome.isTransientGatewayError) {
      if (isRecoveryProbe) {
        coord.phase = 'recovering';
        coord.recoverySuccessesRemaining = 2;
        console.info('[iq-connector] recovery_probe_succeeded', {
          endpoint,
          httpStatus: outcome.httpStatus,
          freqLast60s: updatedFreq,
          nextPhase: 'recovering',
        });
      } else if (coord.phase === 'recovering') {
        coord.recoverySuccessesRemaining = Math.max(0, coord.recoverySuccessesRemaining - 1);
        if (coord.recoverySuccessesRemaining === 0) {
          clearIqConnectorCooldown(normalized);
          console.info('[iq-connector] recovery_completed', {
            endpoint,
            httpStatus: outcome.httpStatus,
            freqLast60s: updatedFreq,
          });
        }
      }
    } else if (isRecoveryProbe) {
      // Probe hit transient 502/503/504 — allow next probe after brief recovery spacing without falsely marking healthy
      coord.phase = 'cooldown';
    }

    return outcome.value as T;
  } catch (err) {
    if (acquiredProbe && !(err instanceof IqConnectorRateLimitError) && coord.phase === 'half_open_probe') {
      coord.phase = 'cooldown';
    }
    throw err;
  } finally {
    if (acquiredProbe) {
      coord.probeInFlight = false;
    }
    releaseOnce();
  }
}

export class IQOptionAdapter implements BrokerAdapter {
  readonly brokerId = 'iq_option' as const;
  readonly brokerName = 'IQ Option';

  private readonly inflightConnect = new Map<
    string,
    Promise<{
      connected: boolean;
      accountType: string | null;
      balance: number | null;
      equity: number | null;
      currency: string | null;
      externalAccountId: string | null;
      message: string;
    }>
  >();

  private readonly inflightStatus = new Map<string, Promise<BrokerStatusSnapshot>>();

  private readonly statusCache = new Map<string, { snapshot: BrokerStatusSnapshot; expiresAt: number }>();

  private readonly inflightAssets = new Map<
    string,
    Promise<{ assets: BrokerAssetInfo[]; count: number; source: string }>
  >();

  private readonly assetsCache = new Map<
    string,
    { result: { assets: BrokerAssetInfo[]; count: number; source: string }; expiresAt: number }
  >();

  private readonly inflightWake = new Map<
    string,
    Promise<{
      httpStatus: number | null;
      durationMs: number;
      connectorVersion: string | null;
      connectorReportedConnectCount: number | null;
    }>
  >();

  private readonly lastReachableAt = new Map<string, number>();

  private readonly lastDetectedAccount = new Map<
    string,
    { externalAccountId: string | null; accountType: string | null }
  >();

  private readonly lastSyncedBalance = new Map<
    string,
    {
      externalAccountId: string;
      accountType: 'PRACTICE' | 'REAL';
      balance: number | null;
      currency: string;
      syncedAt: number;
    }
  >();

  private readonly lastCompanionPush = new Map<
    string,
    {
      signature: string;
      deliveredAt: number;
      ttlMs: number;
      mode: string | null;
      detectedBalance: number | null;
      expiresAt: number;
    }
  >();

  private flowSequence = 0;
  private flowStats = {
    totalConnectRequests: 0,
    totalOutboundDispatches: 0,
    totalEarlyReturns: 0,
    totalSuccesses: 0,
    totalFailures: 0,
  };
  private readonly flowAttempts = new Map<number, IqConnectFlowAttempt>();
  private readonly recentFlowAttempts: IqConnectFlowAttempt[] = [];
  private lastCompanionDelivery: IqCompanionDeliveryDiag | null = null;
  private readonly lastCompanionDeliveryByUser = new Map<string, IqCompanionDeliveryDiag>();
  private readonly lastValidCompanionObservationByScope = new Map<
    string,
    {
      mode: 'PRACTICE' | 'REAL';
      appPackage: string;
      detectedBalance: number | null;
      detectedCurrency: string | null;
      userId: string | null;
      accountId: string | null;
      deviceId: string | null;
      updatedAt: number;
      expiresAt: number;
    }
  >();

  private getScopeKey(cfgUrl?: string | null, ctx?: BrokerAccountContext): string {
    const base = cfgUrl || 'unconfigured';
    const userPart = (ctx?.userId || 'default').trim() || 'default';
    const acctPart = (ctx?.accountId || 'default').trim() || 'default';
    return `${base}:${userPart}:${acctPart}`;
  }

  private getObsScopeKey(input?: { userId?: string | null; deviceId?: string | null; accountId?: string | null }): string {
    const u = (input?.userId || 'default').trim() || 'default';
    const a = (input?.accountId || 'default').trim() || 'default';
    const d = (input?.deviceId || 'default').trim() || 'default';
    return `${u}:${a}:${d}`;
  }

  private evictExpiredCompanionObservations(now = Date.now()): void {
    for (const [k, v] of this.lastValidCompanionObservationByScope.entries()) {
      if (v.expiresAt <= now) {
        this.lastValidCompanionObservationByScope.delete(k);
      }
    }
  }

  getLastCompanionDelivery(userId?: string | null): IqCompanionDeliveryDiag | null {
    if (userId) {
      const scoped = this.lastCompanionDeliveryByUser.get(userId);
      if (scoped) return { ...scoped };
      return null;
    }
    return this.lastCompanionDelivery ? { ...this.lastCompanionDelivery } : null;
  }

  getLastValidCompanionObservation(scope?: {
    userId?: string | null;
    deviceId?: string | null;
    accountId?: string | null;
  }): {
    mode: 'PRACTICE' | 'REAL';
    appPackage: string;
    detectedBalance: number | null;
    detectedCurrency: string | null;
    userId: string | null;
    accountId: string | null;
    deviceId: string | null;
    updatedAt: number;
    expiresAt: number;
  } | null {
    const now = Date.now();
    this.evictExpiredCompanionObservations(now);

    if (scope && (scope.userId !== undefined || scope.deviceId !== undefined || scope.accountId !== undefined)) {
      const targetUser = (scope.userId || '').trim() || null;
      const targetDevice = (scope.deviceId || '').trim() || null;
      const targetAccount = (scope.accountId || '').trim() || null;
      let best: {
        mode: 'PRACTICE' | 'REAL';
        appPackage: string;
        detectedBalance: number | null;
        detectedCurrency: string | null;
        userId: string | null;
        accountId: string | null;
        deviceId: string | null;
        updatedAt: number;
        expiresAt: number;
      } | null = null;
      for (const item of this.lastValidCompanionObservationByScope.values()) {
        if (targetUser && item.userId && item.userId !== targetUser) continue;
        if (targetUser && !item.userId) continue;
        if (targetDevice && item.deviceId && item.deviceId !== targetDevice) continue;
        if (targetDevice && !item.deviceId) continue;
        if (targetAccount && item.accountId && item.accountId !== targetAccount) continue;
        if (!best || item.updatedAt > best.updatedAt) {
          best = item;
        }
      }
      return best ? { ...best } : null;
    }

    let latest: {
      mode: 'PRACTICE' | 'REAL';
      appPackage: string;
      detectedBalance: number | null;
      detectedCurrency: string | null;
      userId: string | null;
      accountId: string | null;
      deviceId: string | null;
      updatedAt: number;
      expiresAt: number;
    } | null = null;
    for (const item of this.lastValidCompanionObservationByScope.values()) {
      if (!latest || item.updatedAt > latest.updatedAt) {
        latest = item;
      }
    }
    return latest ? { ...latest } : null;
  }

  clearLastValidCompanionObservation(scope?: {
    userId?: string | null;
    deviceId?: string | null;
    accountId?: string | null;
  }): void {
    if (!scope || (scope.userId === undefined && scope.deviceId === undefined && scope.accountId === undefined)) {
      this.lastValidCompanionObservationByScope.clear();
      return;
    }
    const targetUser = (scope.userId || '').trim() || null;
    const targetDevice = (scope.deviceId || '').trim() || null;
    const targetAccount = (scope.accountId || '').trim() || null;
    for (const [k, item] of this.lastValidCompanionObservationByScope.entries()) {
      if (targetUser && item.userId !== targetUser) continue;
      if (targetDevice && item.deviceId !== targetDevice) continue;
      if (targetAccount && item.accountId !== targetAccount) continue;
      this.lastValidCompanionObservationByScope.delete(k);
    }
  }

  beginConnectFlowAttempt(route: IqConnectFlowAttempt['route']): number {
    this.flowSequence += 1;
    this.flowStats.totalConnectRequests += 1;
    const attempt: IqConnectFlowAttempt = {
      attemptId: this.flowSequence,
      route,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      durationMs: null,
      stage: 'route_entry',
      outcome: 'in_progress',
      earlyReturnReason: null,
      adapterSelected: null,
      connectorUrlConfigured: null,
      connectorUrlValid: null,
      connectorUrlSource: null,
      connectorHadEndpointSuffix: null,
      connectorIsLocalhost: null,
      connectorTokenConfigured: null,
      credentialSource: null,
      wakeOutcome: 'not_run',
      wakeDurationMs: null,
      wakeHttpStatus: null,
      outboundDispatched: false,
      outboundAttemptCount: 0,
      outboundHttpStatus: null,
      outboundDurationMs: null,
      responseAuthenticated: null,
      responseConnected: null,
      responseAccountType: null,
      responseModeVerified: null,
      responseStatusCode: null,
      connectorVersion: null,
      connectorReportedConnectCount: null,
      responseKeys: null,
      verificationFailureReason: null,
      errorSummary: null,
    };
    this.flowAttempts.set(attempt.attemptId, attempt);
    this.recentFlowAttempts.unshift(attempt);
    if (this.recentFlowAttempts.length > 10) {
      const evicted = this.recentFlowAttempts.pop();
      if (evicted && evicted.finishedAt) {
        this.flowAttempts.delete(evicted.attemptId);
      }
    }
    return attempt.attemptId;
  }

  updateConnectFlowAttempt(attemptId: number | undefined, patch: Partial<IqConnectFlowAttempt>): void {
    if (!attemptId) return;
    const attempt = this.flowAttempts.get(attemptId);
    if (!attempt) return;
    Object.assign(attempt, patch);
  }

  finishConnectFlowAttempt(
    attemptId: number | undefined,
    patch: Partial<IqConnectFlowAttempt> & {
      outcome: 'connected' | 'unverified' | 'failed' | 'early_return';
      stage: IqConnectFlowStage;
    }
  ): void {
    if (!attemptId) return;
    const attempt = this.flowAttempts.get(attemptId);
    if (!attempt) return;
    const alreadyFinished = attempt.finishedAt !== null;
    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - Date.parse(attempt.startedAt));
    Object.assign(attempt, patch, {
      finishedAt,
      durationMs,
      errorSummary: patch.errorSummary ? sanitizeIqDiagnosticMessage(patch.errorSummary) : attempt.errorSummary,
    });
    if (!alreadyFinished) {
      if (patch.outcome === 'connected') {
        this.flowStats.totalSuccesses += 1;
      } else if (patch.outcome === 'early_return') {
        this.flowStats.totalEarlyReturns += 1;
      } else {
        this.flowStats.totalFailures += 1;
      }
    }
  }

  recordConnectEarlyReturn(
    route: IqConnectFlowAttempt['route'],
    reason: Exclude<IqConnectEarlyReturnReason, null>,
    responseStatusCode: number,
    errorSummary: string,
    stage: IqConnectFlowStage = reason === 'auth_rejected' ? 'auth_rejected' : 'account_lookup'
  ): number {
    const attemptId = this.beginConnectFlowAttempt(route);
    this.finishConnectFlowAttempt(attemptId, {
      stage,
      outcome: 'early_return',
      earlyReturnReason: reason,
      responseStatusCode,
      errorSummary,
    });
    return attemptId;
  }

  getConnectionFlowSummary(): IqConnectionFlowSummary {
    const last = this.recentFlowAttempts[0] ?? null;
    const neverConnectedSinceBoot = this.flowStats.totalConnectRequests === 0;
    return {
      totalConnectRequests: this.flowStats.totalConnectRequests,
      totalOutboundDispatches: this.flowStats.totalOutboundDispatches,
      totalEarlyReturns: this.flowStats.totalEarlyReturns,
      totalSuccesses: this.flowStats.totalSuccesses,
      totalFailures: this.flowStats.totalFailures,
      neverConnectedSinceBoot,
      connectRequiredReason: neverConnectedSinceBoot
        ? 'No IQ Option connect request has been sent since server boot; click Connect IQ Option to authenticate (Android Companion observation cannot establish a broker session).'
        : null,
      lastStage: last?.stage ?? 'never_attempted',
      lastOutcome: last?.outcome ?? 'never_attempted',
      lastEarlyReturnReason: last?.earlyReturnReason ?? null,
      lastOutboundHttpStatus: last?.outboundHttpStatus ?? null,
      lastConnectorVersion: last?.connectorVersion ?? null,
      lastConnectorReportedConnectCount: last?.connectorReportedConnectCount ?? null,
      lastVerificationFailureReason: last?.verificationFailureReason ?? null,
      lastAttemptAt: last?.startedAt ?? null,
    };
  }

  getConnectionFlowDiagnostics(): IqConnectionFlowDiagnostics {
    const envCfg = parseIqConnectorConfig();
    const cooldown = envCfg.url ? getIqConnectorCooldown(envCfg.url) : null;
    const summary = this.getConnectionFlowSummary();
    return {
      ...summary,
      connectorEnvConfigured: envCfg.configured,
      connectorEnvUrlValid: envCfg.urlValid,
      connectorEnvHadVarNamePrefix: envCfg.hadVarNamePrefix,
      connectorEnvHadEndpointSuffix: envCfg.hadEndpointSuffix,
      connectorEnvIsLocalhost: envCfg.isLocalhost,
      connectorTokenConfigured: envCfg.tokenConfigured,
      cooldownActive: Boolean(cooldown?.active),
      cooldownRetryAfterSeconds: cooldown?.retryAfterSeconds ?? null,
      lastAttempt: this.recentFlowAttempts[0] ? { ...this.recentFlowAttempts[0] } : null,
      recentAttempts: this.recentFlowAttempts.map((item) => ({ ...item })),
      lastCompanionDelivery: this.lastCompanionDelivery ? { ...this.lastCompanionDelivery } : null,
    };
  }

  resetConnectionFlowDiagnostics(): void {
    this.flowSequence = 0;
    this.flowStats = {
      totalConnectRequests: 0,
      totalOutboundDispatches: 0,
      totalEarlyReturns: 0,
      totalSuccesses: 0,
      totalFailures: 0,
    };
    this.flowAttempts.clear();
    this.recentFlowAttempts.length = 0;
  }

  private getStatusCacheTtlMs(): number {
    const raw = process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS;
    if (raw !== undefined && raw.trim() !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 120_000) {
        return parsed;
      }
    }
    return 30_000;
  }

  private getAssetsCacheTtlMs(): number {
    const raw = process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS;
    if (raw !== undefined && raw.trim() !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 300_000) {
        return parsed;
      }
    }
    return 180_000;
  }

  private getBalanceSyncTtlMs(): number {
    const raw = process.env.IQ_CONNECTOR_BALANCE_SYNC_TTL_MS;
    if (raw !== undefined && raw.trim() !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 300_000) {
        return parsed;
      }
    }
    return 60_000;
  }

  private invalidateReadCaches(url?: string | null, scopeKey?: string | null): void {
    if (!url && !scopeKey) return;
    if (scopeKey) {
      const prefix = `${scopeKey}:`;
      for (const key of this.statusCache.keys()) {
        if (key === scopeKey || key.startsWith(prefix)) {
          this.statusCache.delete(key);
        }
      }
      for (const key of this.assetsCache.keys()) {
        if (key === scopeKey || key.startsWith(prefix)) {
          this.assetsCache.delete(key);
        }
      }
      this.lastSyncedBalance.delete(scopeKey);
      return;
    }
    if (!url) return;
    const prefix = `${url}:`;
    for (const key of this.statusCache.keys()) {
      if (key === url || key.startsWith(prefix)) {
        this.statusCache.delete(key);
      }
    }
    for (const key of this.assetsCache.keys()) {
      if (key === url || key.startsWith(prefix)) {
        this.assetsCache.delete(key);
      }
    }
    for (const key of this.lastSyncedBalance.keys()) {
      if (key === url || key.startsWith(prefix)) {
        this.lastSyncedBalance.delete(key);
      }
    }
  }

  private getConfig(ctx?: BrokerAccountContext): ParsedIqConnectorConfig {
    const envRawUrl = (process.env.IQ_CONNECTOR_URL || '').trim();
    const envRawToken = (process.env.IQ_CONNECTOR_TOKEN || '').trim();
    const envCfg = parseIqConnectorConfig(envRawUrl, envRawToken);
    const vaultRawUrl = (ctx?.credentials.bridgeUrl || '').trim();
    const vaultRawToken = (ctx?.credentials.bridgeToken || '').trim();
    const isProduction = process.env.NODE_ENV === 'production';

    if (vaultRawUrl) {
      const vaultCfg = parseIqConnectorConfig(vaultRawUrl, vaultRawToken || envRawToken);
      if (isProduction && envCfg.urlValid) {
        const differs = !vaultCfg.urlValid || vaultCfg.url !== envCfg.url;
        return {
          ...envCfg,
          urlSource: differs ? 'env_overrode_stale_vault' : 'env',
          warnings: differs
            ? [
                ...envCfg.warnings,
                'Ignored legacy vaulted IQ connector URL in production; using managed IQ_CONNECTOR_URL.',
              ]
            : [...envCfg.warnings],
        };
      }
      if (envCfg.urlValid && !envCfg.isLocalhost && (!vaultCfg.urlValid || vaultCfg.isLocalhost)) {
        return {
          ...envCfg,
          urlSource: 'env_overrode_stale_vault',
          warnings: [
            ...envCfg.warnings,
            'Ignored invalid or localhost vaulted IQ connector URL; using managed IQ_CONNECTOR_URL.',
          ],
        };
      }
      return {
        ...vaultCfg,
        urlSource: 'vault',
      };
    }

    if (envCfg.configured) {
      return {
        ...envCfg,
        tokenConfigured: Boolean(
          isProduction
            ? envRawToken
            : vaultRawToken || envRawToken
        ),
        urlSource: 'env',
      };
    }

    return {
      ...envCfg,
      urlSource: 'missing',
    };
  }

  private getHeaders(ctx?: BrokerAccountContext): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-iq-mode': 'AUTO',
    };
    const cfg = this.getConfig(ctx);
    const isProduction = process.env.NODE_ENV === 'production';
    const envToken = (process.env.IQ_CONNECTOR_TOKEN || '').trim();
    const vaultToken = (ctx?.credentials.bridgeToken || '').trim();
    const token =
      cfg.urlSource === 'env_overrode_stale_vault'
        ? envToken
        : isProduction && envToken
          ? envToken
          : vaultToken || envToken;
    if (token) headers['x-connector-token'] = token;
    return headers;
  }

  private getWakeTiming(): { budgetMs: number; baseBackoffMs: number; healthTimeoutMs: number; maxHealthAttempts: number } {
    const envBudget = Number(process.env.IQ_CONNECTOR_WAKE_BUDGET_MS);
    const envBackoff = Number(process.env.IQ_CONNECTOR_WAKE_BACKOFF_MS);
    const envHealthTimeout = Number(process.env.IQ_CONNECTOR_HEALTH_TIMEOUT_MS);
    const budgetMs = Number.isFinite(envBudget) && envBudget >= 500 && envBudget <= 90000 ? envBudget : 60000;
    const baseBackoffMs = Number.isFinite(envBackoff) && envBackoff >= 20 && envBackoff <= 10000 ? envBackoff : 1500;
    const healthTimeoutMs =
      Number.isFinite(envHealthTimeout) && envHealthTimeout >= 500 && envHealthTimeout <= 45000 ? envHealthTimeout : 20000;
    return { budgetMs, baseBackoffMs, healthTimeoutMs, maxHealthAttempts: 20 };
  }

  private async ensureConnectorAwake(
    ctx?: BrokerAccountContext,
    force = false
  ): Promise<{
    outcome: 'skipped_recent' | 'coalesced' | 'ok';
    durationMs: number;
    httpStatus: number | null;
    connectorVersion: string | null;
    connectorReportedConnectCount: number | null;
  }> {
    const cfg = this.getConfig(ctx);
    if (!cfg.configured) {
      throw new Error('IQ_CONNECTOR_URL is not configured.');
    }
    if (!cfg.urlValid || !cfg.url) {
      throw new Error(cfg.warnings[0] || 'IQ_CONNECTOR_URL is invalid.');
    }
    const lastSeen = this.lastReachableAt.get(cfg.url) || 0;
    if (!force && lastSeen > 0 && Date.now() - lastSeen < 60_000) {
      return { outcome: 'skipped_recent', durationMs: 0, httpStatus: null, connectorVersion: null, connectorReportedConnectCount: null };
    }
    const existing = this.inflightWake.get(cfg.url);
    if (existing) {
      const res = await existing;
      return { outcome: 'coalesced', durationMs: res.durationMs, httpStatus: res.httpStatus, connectorVersion: res.connectorVersion, connectorReportedConnectCount: res.connectorReportedConnectCount };
    }
    const startedAt = Date.now();
    let observedStatus: number | null = null;
    const wakePromise = this.requestConnector<Record<string, unknown>>(
      '/health',
      {},
      ctx,
      {
        purpose: 'wake',
        onHttpResponse: (status) => {
          observedStatus = status;
        },
      }
    )
      .then((health) => ({
        httpStatus: observedStatus ?? 200,
        durationMs: Date.now() - startedAt,
        connectorVersion: typeof health.version === 'string' ? health.version : null,
        connectorReportedConnectCount: typeof health.connectRequestCount === 'number' && Number.isFinite(health.connectRequestCount) ? health.connectRequestCount : null,
      }))
      .finally(() => {
        if (this.inflightWake.get(cfg.url!) === wakePromise) {
          this.inflightWake.delete(cfg.url!);
        }
      });
    this.inflightWake.set(cfg.url, wakePromise);
    const result = await wakePromise;
    return { outcome: 'ok', durationMs: result.durationMs, httpStatus: result.httpStatus, connectorVersion: result.connectorVersion, connectorReportedConnectCount: result.connectorReportedConnectCount };
  }

  private async requestConnector<T>(
    path: string,
    init: RequestInit = {},
    ctx?: BrokerAccountContext,
    hooks?: { onHttpResponse?: (status: number) => void; purpose?: 'wake' | 'status' | 'interactive' | 'background' }
  ): Promise<T> {
    const cfg = this.getConfig(ctx);
    if (!cfg.configured) {
      throw new Error('IQ_CONNECTOR_URL is not configured.');
    }
    if (!cfg.urlValid || !cfg.url) {
      throw new Error(cfg.warnings[0] || 'IQ_CONNECTOR_URL is invalid.');
    }

    const basePath = sanitizeEndpointForLog(path);
    const isHealth = basePath === '/health';
    const isWake = isHealth && hooks?.purpose === 'wake';
    const isConnect = basePath === '/connect';
    const isOrder = basePath === '/order';
    const isAssets = basePath === '/assets';
    const wake = this.getWakeTiming();
    // Only cold-start wake probes during explicit connect() may poll up to wake.maxHealthAttempts;
    // routine status /health checks must NEVER fire a 20-attempt retry storm.
    const maxAttempts = isWake ? wake.maxHealthAttempts : isHealth ? 2 : isOrder ? 1 : isAssets ? 2 : 2;
    const timeoutMs = isHealth ? wake.healthTimeoutMs : isOrder ? 45000 : isConnect ? 28000 : isAssets ? 19000 : 18000;
    const baseBackoffMs = isHealth ? wake.baseBackoffMs : isConnect ? 2000 : isAssets ? 500 : 1200;
    const callerClass: IqRequestClass =
      hooks?.purpose === 'wake' || hooks?.purpose === 'interactive'
        ? 'interactive'
        : hooks?.purpose === 'background'
          ? 'background'
          : classifyIqEndpoint(path);
    const startedAt = Date.now();
    let lastErr: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const elapsedMs = Date.now() - startedAt;
      const attemptTimeoutMs = isHealth
        ? Math.max(1000, Math.min(timeoutMs, wake.budgetMs - elapsedMs))
        : timeoutMs;

      try {
        const resPayload = await runWithIqConnectorCoordinator<{
          status: number;
          text: string;
          looksHtml: boolean;
          retryAfterHeader: string | null;
        }>(
          cfg.url,
          path,
          {
            callerClass,
            isHealthProbe: isHealth,
            onRateLimited: () => {
              this.lastReachableAt.delete(cfg.url!);
              this.invalidateReadCaches(cfg.url);
            },
          },
          async ({ endpoint, freqLast60s, phaseBeforeDispatch }) => {
            const res = await fetch(`${cfg.url}${path}`, {
              ...init,
              headers: { ...this.getHeaders(ctx), ...(init.headers || {}) },
              signal: AbortSignal.timeout(attemptTimeoutMs),
            });
            hooks?.onHttpResponse?.(res.status);

            const contentType = (res.headers.get('content-type') || '').toLowerCase();
            const text = await res.text();
            const trimmed = text.trimStart();
            const looksHtml =
              contentType.includes('text/html') ||
              (trimmed.startsWith('<') && /^(<!doctype\s+html|<html|<head|<body|<title|<h1)/i.test(trimmed));
            const retryAfterHeader = res.headers.get('retry-after');
            const isTransientGatewayError = res.status === 502 || res.status === 503 || res.status === 504;

            if (res.status === 429) {
              this.lastReachableAt.delete(cfg.url!);
              this.invalidateReadCaches(cfg.url);
              const cd = recordIqConnectorRateLimit(cfg.url!, retryAfterHeader);
              console.warn('[iq-connector] rate_limit_hit', {
                endpoint,
                callerClass,
                httpStatus: 429,
                fromHtmlGateway: looksHtml,
                freqLast60s,
                retryAfterSeconds: cd.retryAfterSeconds,
                consecutiveHits: cd.consecutiveHits,
                phaseBeforeDispatch,
                reason: looksHtml ? 'external_gateway_429_html' : 'gateway_429_json',
              });
              const detailSuffix = looksHtml
                ? 'external gateway returned HTTP 429 HTML'
                : 'gateway returned HTTP 429';
              throw new IqConnectorRateLimitError(
                `IQ Option connector temporarily rate-limited (${detailSuffix}). Pausing connector requests for ${cd.retryAfterSeconds}s.`,
                {
                  retryAfterMs: cd.delayMs,
                  retryAfterSeconds: cd.retryAfterSeconds,
                  untilMs: cd.untilMs,
                  fromHtmlGateway: looksHtml,
                }
              );
            }

            if (isTransientGatewayError || attempt > 1) {
              console.info('[iq-connector] request_dispatched', {
                endpoint,
                callerClass,
                httpStatus: res.status,
                attempt,
                freqLast60s,
                phaseBeforeDispatch,
                reason: attempt > 1 ? 'transient_retry' : 'primary_attempt',
              });
            }

            return {
              httpStatus: res.status,
              retryAfterHeader,
              isTransientGatewayError,
              value: { status: res.status, text, looksHtml, retryAfterHeader },
            };
          }
        );

        const { status: resStatus, text, looksHtml } = resPayload;
        const trimmed = text.trimStart();
        const resOk = resStatus >= 200 && resStatus < 300;

        if (looksHtml) {
          if (resStatus === 502 || resStatus === 503 || resStatus === 504) {
            this.lastReachableAt.delete(cfg.url);
            const remainingBudgetMs = isHealth ? wake.budgetMs - (Date.now() - startedAt) : Number.POSITIVE_INFINITY;
            const sleepMs = Math.min(4000, baseBackoffMs * attempt);
            if (attempt < maxAttempts && (!isHealth || remainingBudgetMs > 250)) {
              await new Promise((r) => setTimeout(r, isHealth ? Math.min(sleepMs, remainingBudgetMs) : sleepMs));
              continue;
            }
            const waitedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
            const htmlErr = new Error(
              `IQ Option connector gateway returned HTTP ${resStatus} HTML after ${waitedSec}s (service cold start or upstream timeout).`
            ) as Error & { status?: number; nonRetryable?: boolean; isGatewayColdStart?: boolean };
            htmlErr.status = resStatus;
            htmlErr.nonRetryable = true;
            htmlErr.isGatewayColdStart = true;
            throw htmlErr;
          }
          const htmlErr = new Error(`IQ Option connector returned an unexpected HTML response (HTTP ${resStatus}).`) as Error & {
            status?: number;
            nonRetryable?: boolean;
          };
          htmlErr.status = resStatus;
          htmlErr.nonRetryable = true;
          throw htmlErr;
        }

        let json: Record<string, unknown> = {};
        if (trimmed) {
          try {
            const parsed: unknown = JSON.parse(text);
            if (parsed && typeof parsed === 'object') {
              json = parsed as Record<string, unknown>;
            }
          } catch {
            if (!resOk) {
              if ((resStatus === 502 || resStatus === 503 || resStatus === 504) && attempt < maxAttempts) {
                this.lastReachableAt.delete(cfg.url);
                const remainingBudgetMs = isHealth ? wake.budgetMs - (Date.now() - startedAt) : Number.POSITIVE_INFINITY;
                const sleepMs = Math.min(4000, baseBackoffMs * attempt);
                if (!isHealth || remainingBudgetMs > 250) {
                  await new Promise((r) => setTimeout(r, isHealth ? Math.min(sleepMs, remainingBudgetMs) : sleepMs));
                  continue;
                }
              }
              const parseErr = new Error(`IQ Option connector HTTP ${resStatus}.`) as Error & {
                status?: number;
                nonRetryable?: boolean;
                isGatewayColdStart?: boolean;
              };
              parseErr.status = resStatus;
              parseErr.nonRetryable = true;
              if (resStatus === 502 || resStatus === 503 || resStatus === 504) {
                parseErr.isGatewayColdStart = true;
              }
              throw parseErr;
            }
            throw new Error('IQ Option connector returned a non-JSON response.');
          }
        }
        // Valid JSON from the connector confirms uvicorn is awake and serving requests
        if (resStatus !== 502 && resStatus !== 503 && resStatus !== 504) {
          this.lastReachableAt.set(cfg.url, Date.now());
        }
        if (!resOk) {
          const msg = String(json.detail || json.error || `Connector HTTP ${resStatus}`);
          const isConnectorBusy =
            resStatus === 503 &&
            /busy with an upstream broker operation|busy retrieving the market catalogue|connector is busy/i.test(msg);
          // Do NOT blindly retry explicit 503 busy-operation responses (prevents retry amplification);
          // only retry genuine transient 502/504 or WebSocket reconnect states.
          const retryableStatus =
            isConnectorBusy
              ? false
              : isConnect || isOrder
                ? resStatus === 502 || resStatus === 503
                : resStatus === 502 || resStatus === 503 || resStatus === 504;
          if (retryableStatus && attempt < maxAttempts) {
            const remainingBudgetMs = isHealth ? wake.budgetMs - (Date.now() - startedAt) : Number.POSITIVE_INFINITY;
            const sleepMs = Math.min(4000, baseBackoffMs * attempt);
            if (!isHealth || remainingBudgetMs > 250) {
              await new Promise((r) => setTimeout(r, isHealth ? Math.min(sleepMs, remainingBudgetMs) : sleepMs));
              continue;
            }
          }
          const httpErr = new Error(msg) as Error & {
            status?: number;
            nonRetryable?: boolean;
            isConnectorBusy?: boolean;
          };
          httpErr.status = resStatus;
          httpErr.nonRetryable = true;
          if (isConnectorBusy) {
            httpErr.isConnectorBusy = true;
          }
          throw httpErr;
        }
        return json as T;
      } catch (err) {
        if (err instanceof IqConnectorRateLimitError) {
          throw err;
        }
        lastErr = err;
        const tagged = err as Error & { nonRetryable?: boolean; name?: string };
        if (tagged?.nonRetryable) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const isClientTimeout =
          tagged?.name === 'TimeoutError' ||
          tagged?.name === 'AbortError' ||
          /aborted due to timeout|operation was aborted/i.test(msg);
        if ((isConnect || isOrder) && isClientTimeout) {
          throw new Error(
            `IQ Option connector timed out during ${path} after ${Math.round(timeoutMs / 1000)}s (broker handshake did not complete in time).`
          );
        }
        const isTransient = /timeout|timed out|abort|econnreset|etimedout|econnrefused|fetch failed|gateway returned http 50[234]|502|503|504/i.test(msg);
        if (!isTransient) {
          throw err;
        }
        this.lastReachableAt.delete(cfg.url);
        const remainingBudgetMs = isHealth ? wake.budgetMs - (Date.now() - startedAt) : Number.POSITIVE_INFINITY;
        const sleepMs = Math.min(4000, baseBackoffMs * attempt);
        if (attempt < maxAttempts && (!isHealth || remainingBudgetMs > 250)) {
          await new Promise((r) => setTimeout(r, isHealth ? Math.min(sleepMs, remainingBudgetMs) : sleepMs));
          continue;
        }
        break;
      }
    }

    const errMsg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new Error(`IQ connector unreachable or timed out after ${maxAttempts} attempts (${errMsg}).`);
  }

  async getCapabilities(ctx?: BrokerAccountContext): Promise<BrokerCapabilities> {
    const cfg = this.getConfig(ctx);
    return {
      brokerId: this.brokerId,
      broker: this.brokerName,
      apiType: 'unofficial_connector',
      isOfficialApi: false,
      isPreparedAdapterOnly: !cfg.urlValid,
      adapterInstalled: cfg.urlValid,
      authorisedApiVerified: false,
      connectorConfigured: cfg.urlValid,
      demoSupported: cfg.urlValid,
      realAccountSupported: cfg.urlValid,
      orderExecutionSupported: cfg.urlValid,
      marketDataSupported: cfg.urlValid,
      accountSyncSupported: cfg.urlValid,
      positionsSyncSupported: cfg.urlValid,
      historySupported: cfg.urlValid,
      demoOrderPlacementSupported: cfg.urlValid,
      liveOrderPlacementSupported: false,
      supportedAssetClasses: ['FOREX', 'CRYPTO', 'COMMODITY', 'STOCKS', 'CFD', 'BINARY'],
      supportedOrderTypes: ['BINARY_FIXED_EXPIRY'],
      environment: cfg.urlValid ? (ctx?.environment === 'real' ? 'real' : 'demo') : null,
      message: !cfg.configured
        ? 'IQ_CONNECTOR_URL is not set. Configure your iq-connector instance to connect IQ Option.'
        : !cfg.urlValid
          ? cfg.warnings[0] || 'IQ_CONNECTOR_URL is malformed.'
          : `IQ Option connector active (${cfg.targetHost}). Direct session authentication without Android Companion; requires explicit PRACTICE wallet selection.`,
      credentialFields: [
        {
          key: 'email',
          label: 'Email',
          secret: false,
          required: true,
          placeholder: 'your-email@example.com',
        },
        {
          key: 'apiSecret',
          label: 'Password',
          secret: true,
          required: true,
          placeholder: 'IQ Option password',
        },
      ],
    };
  }

  private async buildRateLimitedStatusSnapshot(
    ctx: BrokerAccountContext | undefined,
    cfg: ParsedIqConnectorConfig,
    cooldown: { retryAfterSeconds: number; untilMs: number },
    errorMessage?: string
  ): Promise<BrokerStatusSnapshot> {
    const caps = await this.getCapabilities(ctx);
    const checkedAt = new Date().toISOString();
    const errText =
      errorMessage ||
      `IQ Option connector gateway is temporarily rate-limited (HTTP 429). Retrying after ${cooldown.retryAfterSeconds}s cooldown.`;
    const diagnostics: BrokerConnectorDiagnostics = {
      configured: cfg.configured,
      urlValid: cfg.urlValid,
      hadVarNamePrefix: cfg.hadVarNamePrefix,
      hadEndpointSuffix: cfg.hadEndpointSuffix,
      urlSource: cfg.urlSource,
      isLocalhost: cfg.isLocalhost,
      reachable: false,
      authenticated: false,
      credentialsConfigured: null,
      tokenConfigured: cfg.tokenConfigured,
      latencyMs: null,
      targetHost: cfg.targetHost,
      warnings: [...cfg.warnings],
      lastConnectorError: errText,
      rateLimited: true,
      temporaryUnavailable: true,
      retryAfterSeconds: cooldown.retryAfterSeconds,
      cooldownUntil: new Date(cooldown.untilMs).toISOString(),
      connectionFlow: this.getConnectionFlowSummary(),
    };
    return {
      ...caps,
      connected: false,
      executionEnabled: false,
      accountType: null,
      externalAccountId: null,
      accountVerified: false,
      balance: null,
      equity: null,
      currency: null,
      connectorUrlConfigured: cfg.configured,
      lastCheckedAt: checkedAt,
      message: `IQ Option connector gateway temporarily unavailable (HTTP 429 rate limit; retry in ${cooldown.retryAfterSeconds}s). Session status is unverified until gateway recovers — not confirmed disconnected.`,
      limitations: IQ_LIMITATIONS,
      diagnostics,
    };
  }

  async getStatus(ctx?: BrokerAccountContext, options?: { forceRefresh?: boolean }): Promise<BrokerStatusSnapshot> {
    const cfg = this.getConfig(ctx);
    const forceRefresh = Boolean(options?.forceRefresh);
    const scopeKey = this.getScopeKey(cfg.url, ctx);
    const cacheKey = `${scopeKey}:AUTO`;

    if (cfg.configured && cfg.urlValid && cfg.url) {
      const activeCooldown = getIqConnectorCooldown(cfg.url);
      if (activeCooldown) {
        // Never serve a stale cached connected snapshot while the gateway is rate-limited
        this.invalidateReadCaches(cfg.url);
        return this.buildRateLimitedStatusSnapshot(ctx, cfg, activeCooldown);
      }

      if (!forceRefresh) {
        const cached = this.statusCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now() && !cached.snapshot.diagnostics?.rateLimited) {
          return {
            ...cached.snapshot,
            diagnostics: cached.snapshot.diagnostics
              ? { ...cached.snapshot.diagnostics, cached: true }
              : undefined,
          };
        }
      }
    }

    const inflightKey = forceRefresh ? `${cacheKey}:fresh` : cacheKey;
    const existingFresh = this.inflightStatus.get(`${cacheKey}:fresh`);
    if (existingFresh) return existingFresh;
    const existing = this.inflightStatus.get(inflightKey);
    if (existing) return existing;

    const promise = this.getStatusInternal(ctx, forceRefresh)
      .then((snapshot) => {
        if (cfg.configured && cfg.urlValid && cfg.url) {
          if (snapshot.diagnostics?.rateLimited) {
            this.invalidateReadCaches(cfg.url);
          } else {
            const ttlMs = this.getStatusCacheTtlMs();
            if (ttlMs > 0) {
              this.statusCache.set(cacheKey, {
                snapshot,
                expiresAt: Date.now() + ttlMs,
              });
            }
          }
        }
        return snapshot;
      })
      .finally(() => {
        if (this.inflightStatus.get(inflightKey) === promise) {
          this.inflightStatus.delete(inflightKey);
        }
      });
    this.inflightStatus.set(inflightKey, promise);
    return promise;
  }

  private async getStatusInternal(ctx?: BrokerAccountContext, forceRefresh = false): Promise<BrokerStatusSnapshot> {
    const caps = await this.getCapabilities(ctx);
    const cfg = this.getConfig(ctx);
    const checkedAt = new Date().toISOString();

    const baseDiagnostics: BrokerConnectorDiagnostics = {
      configured: cfg.configured,
      urlValid: cfg.urlValid,
      hadVarNamePrefix: cfg.hadVarNamePrefix,
      hadEndpointSuffix: cfg.hadEndpointSuffix,
      urlSource: cfg.urlSource,
      isLocalhost: cfg.isLocalhost,
      reachable: false,
      authenticated: false,
      credentialsConfigured: null,
      tokenConfigured: cfg.tokenConfigured,
      latencyMs: null,
      targetHost: cfg.targetHost,
      warnings: [...cfg.warnings],
      lastConnectorError: null,
      connectionFlow: this.getConnectionFlowSummary(),
    };

    if (!cfg.configured || !cfg.urlValid || !cfg.url) {
      return {
        ...caps,
        connected: false,
        executionEnabled: false,
        accountType: null,
        externalAccountId: null,
        accountVerified: false,
        balance: null,
        equity: null,
        currency: null,
        connectorUrlConfigured: cfg.configured,
        lastCheckedAt: checkedAt,
        limitations: IQ_LIMITATIONS,
        diagnostics: baseDiagnostics,
      };
    }

    const started = Date.now();
    try {
      const health = await this.requestConnector<{
        connected?: boolean;
        authenticated?: boolean;
        busy?: boolean;
        connectInFlight?: boolean;
        mode?: string | null;
        activeMode?: string | null;
        accountType?: string | null;
        accountId?: string | number | null;
        balanceId?: string | number | null;
        externalAccountId?: string | number | null;
        accountVerified?: boolean;
        modeVerified?: boolean;
        brokerWalletConfirmed?: boolean;
        availableWallets?: unknown[];
        walletSelectionRequired?: boolean;
        orderExecutionSupported?: boolean;
        credentialsConfigured?: boolean;
        connectRequestCount?: number | null;
        lastConnectStage?: string | null;
        lastConnectAttempt?: Record<string, unknown> | null;
        modeDetection?: Record<string, unknown> | null;
        companionObservationActive?: boolean | null;
        companionMatchDiag?: Record<string, unknown> | null;
        lastError?: string | null;
      }>('/health', {}, ctx, { purpose: 'status' });
      const latencyMs = Date.now() - started;

      const healthAuthenticated = Boolean(health.authenticated ?? health.connected);
      let healthAvailableWallets = normalizeAvailableWallets(health.availableWallets);
      if (healthAuthenticated && !health.connectInFlight && healthAvailableWallets.length === 0) {
        try {
          const walletRes = await this.requestConnector<{ availableWallets?: unknown[] }>(
            '/wallets',
            {},
            ctx,
            { purpose: 'status' }
          );
          const fetchedWallets = normalizeAvailableWallets(walletRes?.availableWallets);
          if (fetchedWallets.length > 0) {
            healthAvailableWallets = fetchedWallets;
          }
        } catch {
          // Older connector builds or mock test servers may omit GET /wallets; fail closed safely.
        }
      }
      const healthAccountId = normalizeDynamicAccountId(
        health.externalAccountId ?? health.accountId ?? health.balanceId
      );
      const healthParsedMode = parseVerifiedIqMode(
        health.activeMode || health.accountType || health.mode,
        health.modeVerified === false || health.accountVerified === false ? false : health.modeVerified
      );
      const isAuthenticatedUnverified =
        healthAuthenticated &&
        (health.modeVerified === false ||
          health.accountVerified === false ||
          healthParsedMode === 'UNVERIFIED' ||
          healthAccountId === null);

      let balance: number | null = null;
      let accountType: string | null = isAuthenticatedUnverified
        ? 'UNVERIFIED'
        : health.connected && healthParsedMode !== 'UNVERIFIED'
          ? healthParsedMode
          : null;
      let externalAccountId: string | null =
        !isAuthenticatedUnverified && health.connected ? healthAccountId : null;
      let currency: string | null = null;
      let accountSyncError: string | null = isAuthenticatedUnverified
        ? health.lastError ||
          'Account Not Verified — IQ Option active account identity or account type could not be confirmed.'
        : null;
      let modeConfirmed =
        Boolean(health.connected) &&
        healthAuthenticated &&
        !isAuthenticatedUnverified &&
        externalAccountId !== null;

      // Avoid hammering /account?fresh=true on every routine polling tick when /health already
      // confirms the same verified accountId & mode within balanceSyncTtlMs.
      // Explicit forceRefresh (Sync / Check Health), account switches, missing balance, or TTL expiry
      // still query live /account?fresh=true, and validateOrder/placeOrder ALWAYS bypass read caches.
      const scopeKey = this.getScopeKey(cfg.url, ctx);
      const balanceSyncTtlMs = this.getBalanceSyncTtlMs();
      const cachedBal = this.lastSyncedBalance.get(scopeKey);
      const canReuseCachedBalance =
        !forceRefresh &&
        modeConfirmed &&
        (accountType === 'PRACTICE' || accountType === 'REAL') &&
        externalAccountId !== null &&
        cachedBal !== undefined &&
        cachedBal.externalAccountId === externalAccountId &&
        cachedBal.accountType === accountType &&
        cachedBal.balance !== null &&
        balanceSyncTtlMs > 0 &&
        Date.now() - cachedBal.syncedAt < balanceSyncTtlMs;

      if (canReuseCachedBalance && cachedBal) {
        balance = cachedBal.balance;
        currency = cachedBal.currency;
      } else if (healthAuthenticated && !health.connectInFlight) {
        if (!forceRefresh && isAuthenticatedUnverified) {
          this.lastSyncedBalance.delete(scopeKey);
        } else {
          try {
            const accountPath = forceRefresh ? '/account?fresh=true' : '/account';
            const acct = await this.requestConnector<{
              accountType?: string;
              activeMode?: string;
              mode?: string;
              accountId?: string | number | null;
              balanceId?: string | number | null;
              externalAccountId?: string | number | null;
              accountVerified?: boolean;
              modeVerified?: boolean;
              balance?: number;
              currency?: string;
              orderExecutionSupported?: boolean;
            }>(accountPath, {}, ctx, { purpose: forceRefresh ? 'interactive' : 'status' });
            const reportedMode = parseVerifiedIqMode(
              acct.activeMode || acct.accountType || acct.mode,
              acct.modeVerified === false || acct.accountVerified === false ? false : acct.modeVerified
            );
            const reportedAccountId = normalizeDynamicAccountId(
              acct.externalAccountId ?? acct.accountId ?? acct.balanceId ?? healthAccountId
            );
            if (reportedMode === 'UNVERIFIED' || reportedAccountId === null) {
              accountType = 'UNVERIFIED';
              externalAccountId = null;
              modeConfirmed = false;
              balance = null;
              currency = null;
              this.lastSyncedBalance.delete(scopeKey);
              accountSyncError =
                'Account Not Verified — IQ Option active account identity or account type could not be verified.';
            } else {
              accountType = reportedMode;
              externalAccountId = reportedAccountId;
              modeConfirmed = true;
              balance = toFiniteNumber(acct.balance);
              currency = acct.currency || 'USD';
              if (balance !== null) {
                this.lastSyncedBalance.set(scopeKey, {
                  externalAccountId: reportedAccountId,
                  accountType: reportedMode,
                  balance,
                  currency,
                  syncedAt: Date.now(),
                });
              } else {
                this.lastSyncedBalance.delete(scopeKey);
              }
              accountSyncError =
                balance === null
                  ? 'IQ Option connector did not return a valid numeric balance.'
                  : null;
            }
          } catch (acctErr) {
            if (acctErr instanceof IqConnectorRateLimitError) {
              throw acctErr;
            }
            this.lastSyncedBalance.delete(scopeKey);
            const taggedAcctErr = acctErr as Error & { status?: number };
            const errMsg = acctErr instanceof Error ? acctErr.message : 'Temporary balance sync timeout.';
            if (
              taggedAcctErr?.status === 409 ||
              /unverified|account not verified|could not verify active account mode/i.test(errMsg)
            ) {
              accountType = 'UNVERIFIED';
              externalAccountId = null;
              modeConfirmed = false;
              balance = null;
              currency = null;
              accountSyncError = /account not verified/i.test(errMsg)
                ? errMsg
                : `Account Not Verified — ${errMsg}`;
            } else if (taggedAcctErr?.status === 401) {
              accountType = null;
              externalAccountId = null;
              modeConfirmed = false;
              balance = null;
              currency = null;
              accountSyncError = errMsg;
            } else {
              // A transient /account timeout must NOT mark an already-verified session disconnected,
              // while never fabricating or reusing an unrelated balance.
              accountSyncError = errMsg;
              balance = null;
            }
          }
        }
      } else {
        this.lastSyncedBalance.delete(scopeKey);
      }

      const verifiedConnected =
        modeConfirmed &&
        (accountType === 'PRACTICE' || accountType === 'REAL') &&
        externalAccountId !== null;

      // Detect account switch (or verification loss) and immediately invalidate cached assets/status from prior account
      const prevDetected = this.lastDetectedAccount.get(scopeKey);
      const nextDetectedId = verifiedConnected ? externalAccountId : null;
      const nextDetectedType = verifiedConnected ? accountType : accountType === 'UNVERIFIED' ? 'UNVERIFIED' : null;
      if (
        prevDetected &&
        (prevDetected.externalAccountId !== nextDetectedId || prevDetected.accountType !== nextDetectedType)
      ) {
        this.invalidateReadCaches(cfg.url, scopeKey);
      }
      this.lastDetectedAccount.set(scopeKey, {
        externalAccountId: nextDetectedId,
        accountType: nextDetectedType,
      });

      const detectedEnv: 'real' | 'demo' = verifiedConnected && accountType === 'REAL' ? 'real' : 'demo';
      const safeModeDetection =
        health.modeDetection && typeof health.modeDetection === 'object' ? health.modeDetection : null;
      const safeLastConnectAttempt =
        health.lastConnectAttempt && typeof health.lastConnectAttempt === 'object' ? health.lastConnectAttempt : null;
      const connectRequestCount =
        typeof health.connectRequestCount === 'number' && Number.isFinite(health.connectRequestCount)
          ? health.connectRequestCount
          : null;
      const lastConnectStage =
        typeof health.lastConnectStage === 'string' ? health.lastConnectStage : null;
      const flowSummary = this.getConnectionFlowSummary();
      const rawCompanionMatchDiag =
        health.companionMatchDiag && typeof health.companionMatchDiag === 'object' ? health.companionMatchDiag : null;
      const verificationFailureReason = verifiedConnected
        ? null
        : !healthAuthenticated
          ? 'no_authenticated_broker_session'
          : typeof safeModeDetection?.verificationFailureReason === 'string'
            ? safeModeDetection.verificationFailureReason
            : typeof rawCompanionMatchDiag?.rejectionReason === 'string'
              ? rawCompanionMatchDiag.rejectionReason
              : 'unverified_active_wallet';
      if (!verifiedConnected && accountType === 'UNVERIFIED') {
        console.warn('[iq-option] Active wallet UNVERIFIED during status check', {
          lastConnectStage,
          verificationFailureReason,
          source: safeModeDetection?.source ?? null,
          availableModes: safeModeDetection?.availableModes ?? null,
          userSettingsResponseName: safeModeDetection?.userSettingsResponseName ?? null,
          userSettingsResponseStatus: safeModeDetection?.userSettingsResponseStatus ?? null,
          profileDiag: safeModeDetection?.profileDiag ?? null,
          wsTelemetry: safeModeDetection?.wsTelemetry ?? null,
        });
      }
      const walletSelectionRequired =
        healthAuthenticated &&
        !verifiedConnected &&
        (Boolean(health.walletSelectionRequired) || healthAvailableWallets.length > 0);
      const userScopedDelivery = this.getLastCompanionDelivery(ctx?.userId);
      const diagnostics: BrokerConnectorDiagnostics = {
        ...baseDiagnostics,
        reachable: true,
        authenticated: healthAuthenticated,
        credentialsConfigured:
          typeof health.credentialsConfigured === 'boolean' ? health.credentialsConfigured : null,
        latencyMs,
        lastConnectorError: accountSyncError || (verifiedConnected ? null : health.lastError || null),
        verificationFailureReason,
        neverConnectedSinceBoot: flowSummary.neverConnectedSinceBoot,
        connectRequiredReason: !healthAuthenticated ? flowSummary.connectRequiredReason : null,
        lastConnectStage,
        connectRequestCount,
        lastConnectAttempt: safeLastConnectAttempt,
        modeDetection: safeModeDetection,
        availableWallets: healthAvailableWallets,
        walletSelectionRequired,
        companionObservationActive:
          typeof health.companionObservationActive === 'boolean' ? health.companionObservationActive : null,
        companionMatchDiag: rawCompanionMatchDiag,
        companionDelivery: userScopedDelivery ?? (this.lastCompanionDelivery ? { ...this.lastCompanionDelivery } : null),
        connectionFlow: flowSummary,
      };

      const warningSuffix = cfg.warnings.length > 0 ? ` (${cfg.warnings[0]})` : '';
      return {
        ...caps,
        environment: detectedEnv,
        connected: verifiedConnected,
        executionEnabled:
          verifiedConnected &&
          accountType === 'PRACTICE' &&
          health.orderExecutionSupported !== false,
        accountType: verifiedConnected ? accountType : accountType === 'UNVERIFIED' ? 'UNVERIFIED' : null,
        externalAccountId: verifiedConnected ? externalAccountId : null,
        accountVerified: verifiedConnected,
        balance: verifiedConnected ? balance : null,
        equity: verifiedConnected ? balance : null,
        currency: verifiedConnected ? currency : null,
        availableWallets: healthAvailableWallets,
        walletSelectionRequired,
        connectorUrlConfigured: true,
        lastCheckedAt: checkedAt,
        message: verifiedConnected
          ? accountSyncError
            ? `Connected to IQ Option (${accountType} · ID ${externalAccountId}, ${latencyMs}ms) — live balance sync delayed (${accountSyncError}).${warningSuffix}`
            : accountType === 'REAL'
              ? `IQ Option REAL wallet detected (ID ${externalAccountId}, ${latencyMs}ms) — REAL-money trading is unconditionally disabled. Select your PRACTICE wallet.${warningSuffix}`
              : `Connected to IQ Option (${accountType} · ID ${externalAccountId} verified directly from IQ Option, ${latencyMs}ms).${warningSuffix}`
          : accountType === 'UNVERIFIED'
            ? `Wallet selection required (${latencyMs}ms) — IQ Option session authenticated; select your PRACTICE wallet to verify and trade.${warningSuffix}`
            : health.connectInFlight
              ? `IQ connector reachable (${latencyMs}ms); establishing broker session, please wait...${warningSuffix}`
              : health.credentialsConfigured
                ? `IQ connector reachable (${latencyMs}ms); not authenticated (${health.lastError || 'click Connect IQ Option to authenticate'}).${warningSuffix}`
                : `IQ connector reachable (${latencyMs}ms); sign in with your IQ Option email & password to connect.${warningSuffix}`,
        limitations: IQ_LIMITATIONS,
        diagnostics,
      };
    } catch (err) {
      if (err instanceof IqConnectorRateLimitError) {
        const cd = getIqConnectorCooldown(cfg.url) ?? {
          retryAfterSeconds: err.retryAfterSeconds,
          untilMs: Date.parse(err.cooldownUntil) || Date.now() + err.retryAfterMs,
        };
        return this.buildRateLimitedStatusSnapshot(ctx, cfg, cd, err.message);
      }
      const errMsg = err instanceof Error ? err.message : 'connection failed';
      const diagnostics: BrokerConnectorDiagnostics = {
        ...baseDiagnostics,
        reachable: false,
        latencyMs: Date.now() - started,
        lastConnectorError: errMsg,
      };
      const warningHint = cfg.warnings.length > 0 ? ` ${cfg.warnings.join(' ')}` : '';
      return {
        ...caps,
        connected: false,
        executionEnabled: false,
        accountType: null,
        externalAccountId: null,
        accountVerified: false,
        balance: null,
        equity: null,
        currency: null,
        connectorUrlConfigured: true,
        lastCheckedAt: checkedAt,
        message: `IQ connector unreachable (${errMsg}).${warningHint}`,
        limitations: IQ_LIMITATIONS,
        diagnostics,
      };
    }
  }

  async connect(
    ctx?: BrokerAccountContext,
    options?: {
      flowAttemptId?: number;
      route?: IqConnectFlowAttempt['route'];
      selectedWalletId?: string | null;
      selectedMode?: 'PRACTICE' | 'REAL' | null;
    }
  ) {
    const flowAttemptId =
      options?.flowAttemptId ?? this.beginConnectFlowAttempt(options?.route ?? 'direct_adapter');
    const cfg = this.getConfig(ctx);
    const key = `${cfg.url || 'unconfigured'}:${(ctx?.credentials.email || 'env').trim().toLowerCase()}`;
    const existing = this.inflightConnect.get(key);
    if (existing) {
      console.info('[iq-option] connect_inflight_coalesced', {
        attemptId: flowAttemptId,
        connectorUrlConfigured: cfg.configured,
        connectorUrlValid: cfg.urlValid,
        connectorUrlSource: cfg.urlSource ?? null,
      });
      this.updateConnectFlowAttempt(flowAttemptId, {
        stage: 'dispatch_connect',
        adapterSelected: 'iq_option',
        connectorUrlConfigured: cfg.configured,
        connectorUrlValid: cfg.urlValid,
        connectorUrlSource: cfg.urlSource ?? null,
        connectorHadEndpointSuffix: cfg.hadEndpointSuffix,
        connectorIsLocalhost: cfg.isLocalhost,
        connectorTokenConfigured: cfg.tokenConfigured,
        earlyReturnReason: 'inflight_coalesced',
      });
      return existing.then(
        (result) => {
          this.finishConnectFlowAttempt(flowAttemptId, {
            stage: result.connected ? 'completed' : 'failed',
            outcome: result.connected
              ? 'connected'
              : result.accountType === 'UNVERIFIED'
                ? 'unverified'
                : 'failed',
            earlyReturnReason: 'inflight_coalesced',
            responseConnected: result.connected,
            responseAccountType: result.accountType,
          });
          return result;
        },
        (err) => {
          this.finishConnectFlowAttempt(flowAttemptId, {
            stage: 'failed',
            outcome: 'failed',
            earlyReturnReason: 'inflight_coalesced',
            errorSummary: sanitizeIqDiagnosticMessage(err),
          });
          throw err;
        }
      );
    }

    const promise = this.connectInternal(ctx, flowAttemptId, {
      selectedWalletId: options?.selectedWalletId ?? null,
      selectedMode: options?.selectedMode ?? null,
    }).finally(() => {
      if (this.inflightConnect.get(key) === promise) {
        this.inflightConnect.delete(key);
      }
    });
    this.inflightConnect.set(key, promise);
    return promise;
  }

  private async connectInternal(
    ctx?: BrokerAccountContext,
    flowAttemptId?: number,
    selection?: { selectedWalletId?: string | null; selectedMode?: 'PRACTICE' | 'REAL' | null }
  ) {
    const cfg = this.getConfig(ctx);
    this.invalidateReadCaches(cfg.url);
    const creds = ctx?.credentials || {};
    if (selection?.selectedMode === 'REAL') {
      const err = new Error('Real-money wallet selection and trading are disabled unconditionally. Select a PRACTICE wallet.') as Error & { status?: number; nonRetryable?: boolean };
      err.status = 403;
      err.nonRetryable = true;
      throw err;
    }
    const hasEmail = Boolean((creds.email || '').trim());
    const hasPassword = Boolean((creds.apiSecret || '').trim());
    const credentialSource: 'request_body' | 'connector_env' =
      hasEmail && hasPassword ? 'request_body' : 'connector_env';

    this.updateConnectFlowAttempt(flowAttemptId, {
      stage: 'config_check',
      adapterSelected: 'iq_option',
      connectorUrlConfigured: cfg.configured,
      connectorUrlValid: cfg.urlValid,
      connectorUrlSource: cfg.urlSource ?? null,
      connectorHadEndpointSuffix: cfg.hadEndpointSuffix,
      connectorIsLocalhost: cfg.isLocalhost,
      connectorTokenConfigured: cfg.tokenConfigured,
      credentialSource,
    });

    console.info('[iq-option] connect_dispatch_start', {
      attemptId: flowAttemptId ?? null,
      connectorUrlConfigured: cfg.configured,
      connectorUrlValid: cfg.urlValid,
      connectorUrlSource: cfg.urlSource ?? null,
      hadVarNamePrefix: cfg.hadVarNamePrefix,
      hadEndpointSuffix: cfg.hadEndpointSuffix,
      isLocalhost: cfg.isLocalhost,
      tokenConfigured: cfg.tokenConfigured,
      credentialSource,
      hasEmail,
      hasPassword,
    });

    if (!cfg.configured) {
      const msg = 'IQ_CONNECTOR_URL is not configured.';
      console.warn('[iq-option] connect_early_return', {
        attemptId: flowAttemptId ?? null,
        earlyReturnReason: 'connector_url_missing',
        connectorUrlConfigured: false,
      });
      this.finishConnectFlowAttempt(flowAttemptId, {
        stage: 'config_check',
        outcome: 'early_return',
        earlyReturnReason: 'connector_url_missing',
        responseStatusCode: 422,
        errorSummary: msg,
      });
      throw new Error(msg);
    }

    if (!cfg.urlValid || !cfg.url) {
      const msg = cfg.warnings[0] || 'IQ_CONNECTOR_URL is invalid.';
      console.warn('[iq-option] connect_early_return', {
        attemptId: flowAttemptId ?? null,
        earlyReturnReason: 'connector_url_invalid',
        connectorUrlConfigured: true,
        connectorUrlValid: false,
      });
      this.finishConnectFlowAttempt(flowAttemptId, {
        stage: 'config_check',
        outcome: 'early_return',
        earlyReturnReason: 'connector_url_invalid',
        responseStatusCode: 422,
        errorSummary: msg,
      });
      throw new Error(msg);
    }

    this.updateConnectFlowAttempt(flowAttemptId, { stage: 'cooldown_check' });
    const preCooldown = getIqConnectorCooldown(cfg.url);
    if (preCooldown) {
      this.invalidateReadCaches(cfg.url);
      const err = new IqConnectorRateLimitError(
        `IQ Option connector gateway is temporarily rate-limited (HTTP 429). Retrying after ${preCooldown.retryAfterSeconds}s cooldown.`,
        {
          retryAfterMs: preCooldown.remainingMs,
          retryAfterSeconds: preCooldown.retryAfterSeconds,
          untilMs: preCooldown.untilMs,
          fromHtmlGateway: true,
        }
      );
      console.warn('[iq-option] connect_early_return', {
        attemptId: flowAttemptId ?? null,
        earlyReturnReason: 'rate_limit_cooldown_active',
        retryAfterSeconds: preCooldown.retryAfterSeconds,
      });
      this.finishConnectFlowAttempt(flowAttemptId, {
        stage: 'cooldown_check',
        outcome: 'early_return',
        earlyReturnReason: 'rate_limit_cooldown_active',
        responseStatusCode: 429,
        errorSummary: err.message,
      });
      throw err;
    }

    // Ensure sleeping Render connector is awake before transmitting POST /connect
    // so Render's edge proxy does not drop /connect with HTTP 502 HTML during cold start.
    this.updateConnectFlowAttempt(flowAttemptId, { stage: 'wake_check' });
    const wakeStartedAt = Date.now();
    try {
      const wakeResult = await this.ensureConnectorAwake(ctx);
      this.updateConnectFlowAttempt(flowAttemptId, {
        wakeOutcome: wakeResult.outcome,
        wakeDurationMs: wakeResult.durationMs,
        wakeHttpStatus: wakeResult.httpStatus,
        connectorVersion: wakeResult.connectorVersion,
        connectorReportedConnectCount: wakeResult.connectorReportedConnectCount,
      });
      console.info('[iq-option] connector_wake_done', {
        attemptId: flowAttemptId ?? null,
        wakeOutcome: wakeResult.outcome,
        wakeHttpStatus: wakeResult.httpStatus,
        durationMs: Date.now() - wakeStartedAt,
      });
    } catch (wakeErr) {
      const taggedWake = wakeErr as Error & { status?: number; isRateLimited?: boolean };
      const isRateLimited =
        wakeErr instanceof IqConnectorRateLimitError ||
        Boolean(taggedWake?.isRateLimited) ||
        taggedWake?.status === 429;
      const wakeReason: Exclude<IqConnectEarlyReturnReason, null> = isRateLimited
        ? 'rate_limit_cooldown_active'
        : 'wake_failed';
      const wakeDur = Date.now() - wakeStartedAt;
      console.warn('[iq-option] connector_wake_failed', {
        attemptId: flowAttemptId ?? null,
        earlyReturnReason: wakeReason,
        wakeHttpStatus: taggedWake?.status ?? null,
        durationMs: wakeDur,
        error: sanitizeIqDiagnosticMessage(wakeErr),
      });
      this.finishConnectFlowAttempt(flowAttemptId, {
        stage: 'wake_check',
        outcome: 'early_return',
        earlyReturnReason: wakeReason,
        wakeOutcome: 'failed',
        wakeDurationMs: wakeDur,
        wakeHttpStatus: taggedWake?.status ?? null,
        responseStatusCode: isRateLimited ? 429 : 424,
        errorSummary: sanitizeIqDiagnosticMessage(wakeErr),
      });
      throw wakeErr;
    }

    type ConnectPayload = {
      authenticated?: boolean;
      connected?: boolean;
      accountType?: string | null;
      activeMode?: string | null;
      mode?: string | null;
      accountId?: string | number | null;
      balanceId?: string | number | null;
      externalAccountId?: string | number | null;
      accountVerified?: boolean;
      modeVerified?: boolean;
      brokerWalletConfirmed?: boolean;
      availableWallets?: unknown[];
      walletSelectionRequired?: boolean;
      modeDetection?: Record<string, unknown> | null;
      lastConnectAttempt?: Record<string, unknown> | null;
      detail?: string | null;
    };

    let outboundAttemptCount = 0;
    let lastOutboundHttpStatus: number | null = null;

    const sendConnect = () => {
      outboundAttemptCount += 1;
      this.flowStats.totalOutboundDispatches += 1;
      this.updateConnectFlowAttempt(flowAttemptId, {
        stage: 'dispatch_connect',
        outboundDispatched: true,
        outboundAttemptCount,
      });
      console.info('[iq-option] post_connect_sending', {
        attemptId: flowAttemptId ?? null,
        outboundAttemptCount,
        connectorUrlConfigured: cfg.configured,
        connectorUrlValid: cfg.urlValid,
        connectorUrlSource: cfg.urlSource ?? null,
        credentialSource,
        hasEmail,
        hasPassword,
        tokenConfigured: cfg.tokenConfigured,
      });
      const selWalletId =
        selection?.selectedMode === 'PRACTICE' && selection?.selectedWalletId
          ? String(selection.selectedWalletId).trim()
          : undefined;
      return this.requestConnector<ConnectPayload>(
        '/connect',
        {
          method: 'POST',
          body: JSON.stringify({
            email: creds.email || undefined,
            password: creds.apiSecret || undefined,
            selectedWalletId: selWalletId || undefined,
            selectedMode: selWalletId ? 'PRACTICE' : undefined,
          }),
        },
        ctx,
        {
          onHttpResponse: (status) => {
            lastOutboundHttpStatus = status;
            this.updateConnectFlowAttempt(flowAttemptId, {
              outboundHttpStatus: status,
            });
          },
        }
      );
    };

    const connectStartedAt = Date.now();
    let res: ConnectPayload;
    try {
      res = await sendConnect();
    } catch (err) {
      const tagged = err as Error & { isGatewayColdStart?: boolean; status?: number; isRateLimited?: boolean };
      const errStatus = tagged?.status ?? lastOutboundHttpStatus ?? null;
      console.warn('[iq-option] post_connect_failed', {
        attemptId: flowAttemptId ?? null,
        durationMs: Date.now() - connectStartedAt,
        httpStatus: errStatus,
        isGatewayColdStart: Boolean(tagged?.isGatewayColdStart),
        isRateLimited: Boolean(tagged?.isRateLimited || err instanceof IqConnectorRateLimitError),
        error: sanitizeIqDiagnosticMessage(err),
      });
      if (tagged?.isGatewayColdStart) {
        // Edge returned 502/503/504 HTML before uvicorn received POST /connect — wake via /health and retry once
        try {
          const retryWake = await this.ensureConnectorAwake(ctx, true);
          this.updateConnectFlowAttempt(flowAttemptId, {
            wakeOutcome: retryWake.outcome,
            wakeDurationMs: retryWake.durationMs,
            wakeHttpStatus: retryWake.httpStatus,
          });
          res = await sendConnect();
        } catch (retryErr) {
          const retryTagged = retryErr as Error & { status?: number; isRateLimited?: boolean };
          const finalStatus = retryTagged?.status ?? lastOutboundHttpStatus ?? null;
          const finalReason = this.classifyConnectErrorReason(retryErr, finalStatus);
          this.finishConnectFlowAttempt(flowAttemptId, {
            stage: 'failed',
            outcome: 'failed',
            earlyReturnReason: finalReason,
            outboundHttpStatus: finalStatus,
            outboundDurationMs: Date.now() - connectStartedAt,
            responseStatusCode: finalStatus ?? 424,
            errorSummary: sanitizeIqDiagnosticMessage(retryErr),
          });
          throw retryErr;
        }
      } else {
        const finalReason = this.classifyConnectErrorReason(err, errStatus);
        this.finishConnectFlowAttempt(flowAttemptId, {
          stage: 'failed',
          outcome: 'failed',
          earlyReturnReason: finalReason,
          outboundHttpStatus: errStatus,
          outboundDurationMs: Date.now() - connectStartedAt,
          responseStatusCode: errStatus ?? 424,
          errorSummary: sanitizeIqDiagnosticMessage(err),
        });
        throw err;
      }
    }

    const outboundDurationMs = Date.now() - connectStartedAt;
    const responseHttpStatus = lastOutboundHttpStatus ?? 200;
    const rawAccountType = res.activeMode || res.accountType || res.mode || null;
    const responseKeys = Object.keys(res || {}).sort().slice(0, 25);
    const md = res.modeDetection && typeof res.modeDetection === 'object' ? (res.modeDetection as Record<string, unknown>) : null;
    const verificationFailureReason = typeof md?.verificationFailureReason === 'string' ? md.verificationFailureReason : (!res.connected ? 'connector_returned_unverified' : null);

    this.updateConnectFlowAttempt(flowAttemptId, {
      stage: 'response_received',
      outboundHttpStatus: responseHttpStatus,
      outboundDurationMs,
      responseAuthenticated: Boolean(res.authenticated),
      responseConnected: Boolean(res.connected),
      responseAccountType: rawAccountType,
      responseModeVerified: typeof res.modeVerified === 'boolean' ? res.modeVerified : null,
      responseKeys,
      verificationFailureReason,
    });

    console.info('[iq-option] post_connect_response', {
      attemptId: flowAttemptId ?? null,
      httpStatus: responseHttpStatus,
      durationMs: outboundDurationMs,
      authenticated: Boolean(res.authenticated),
      connected: Boolean(res.connected),
      accountType: rawAccountType,
      modeVerified: typeof res.modeVerified === 'boolean' ? res.modeVerified : null,
      attemptOutcome:
        res.lastConnectAttempt && typeof res.lastConnectAttempt === 'object'
          ? (res.lastConnectAttempt.outcome ?? null)
          : null,
      hasDetail: Boolean(res.detail),
    });

    const reportedMode = parseVerifiedIqMode(
      res.activeMode || res.accountType || res.mode,
      res.modeVerified === false || res.accountVerified === false ? false : res.modeVerified
    );
    let confirmedAccountId = normalizeDynamicAccountId(
      res.externalAccountId ?? res.accountId ?? res.balanceId
    );
    let balance: number | null = null;
    let currency: string | null = 'USD';
    let confirmedAccountType: VerifiedIqAccountMode = reportedMode;
    let balanceWarning: string | null = null;

    const connectAvailableWallets = normalizeAvailableWallets(res.availableWallets);
    const connectWalletSelectionRequired =
      Boolean(res.walletSelectionRequired) ||
      (Boolean(res.authenticated) && (!res.connected || reportedMode === 'UNVERIFIED') && connectAvailableWallets.length > 0);

    if (!res.connected || reportedMode === 'UNVERIFIED') {
      const isUnverifiedSession =
        Boolean(res.authenticated) ||
        String(res.mode || res.accountType || '').toUpperCase() === 'UNVERIFIED';
      if (isUnverifiedSession) {
        const md = res.modeDetection && typeof res.modeDetection === 'object' ? res.modeDetection : null;
        console.warn('[iq-option] Active wallet UNVERIFIED after POST /connect', {
          attemptId: flowAttemptId ?? null,
          source: md?.source ?? null,
          verificationFailureReason: md?.verificationFailureReason ?? null,
          availableModes: md?.availableModes ?? null,
          walletSelectionRequired: connectWalletSelectionRequired,
          userSettingsResponseName: md?.userSettingsResponseName ?? null,
          userSettingsResponseStatus: md?.userSettingsResponseStatus ?? null,
          profileDiag: md?.profileDiag ?? null,
          wsTelemetry: md?.wsTelemetry ?? null,
        });
      }
      const message =
        res.detail ||
        (isUnverifiedSession
          ? 'Wallet selection required — IQ Option session authenticated; select your PRACTICE wallet to continue.'
          : 'IQ Option connector did not confirm an active session.');
      this.finishConnectFlowAttempt(flowAttemptId, {
        stage: 'failed',
        outcome: isUnverifiedSession ? 'unverified' : 'failed',
        earlyReturnReason: isUnverifiedSession ? 'unverified_session' : 'upstream_error',
        responseStatusCode: isUnverifiedSession ? 409 : 401,
        errorSummary: message,
      });
      return {
        connected: false,
        accountType: isUnverifiedSession ? 'UNVERIFIED' : null,
        balance: null,
        equity: null,
        currency: null,
        externalAccountId: null,
        availableWallets: connectAvailableWallets,
        walletSelectionRequired: connectWalletSelectionRequired,
        message,
      };
    }

    try {
      const acct = await this.getBalance(ctx, true);
      balance = toFiniteNumber(acct.balance);
      currency = acct.currency;
      if (acct.accountType === 'REAL' || acct.accountType === 'PRACTICE') {
        confirmedAccountType = acct.accountType;
      }
      if (acct.externalAccountId) {
        confirmedAccountId = acct.externalAccountId;
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Balance unavailable from broker.';
      if (/unverified|account not verified|could not verify active account mode/i.test(errMsg)) {
        this.finishConnectFlowAttempt(flowAttemptId, {
          stage: 'failed',
          outcome: 'unverified',
          earlyReturnReason: 'unverified_session',
          responseAccountType: 'UNVERIFIED',
          responseConnected: false,
          responseStatusCode: 409,
          errorSummary: errMsg,
        });
        return {
          connected: false,
          accountType: 'UNVERIFIED',
          balance: null,
          equity: null,
          currency: null,
          externalAccountId: null,
          availableWallets: connectAvailableWallets,
          walletSelectionRequired: connectAvailableWallets.length > 0,
          message: errMsg,
        };
      }
      balance = null;
      balanceWarning = errMsg;
    }

    if (!confirmedAccountId) {
      const msg = 'Account Not Verified — IQ Option connector did not return a verified active account ID.';
      this.finishConnectFlowAttempt(flowAttemptId, {
        stage: 'failed',
        outcome: 'unverified',
        earlyReturnReason: 'unverified_session',
        responseAccountType: 'UNVERIFIED',
        responseConnected: false,
        responseStatusCode: 409,
        errorSummary: msg,
      });
      return {
        connected: false,
        accountType: 'UNVERIFIED',
        balance: null,
        equity: null,
        currency: null,
        externalAccountId: null,
        availableWallets: connectAvailableWallets,
        walletSelectionRequired: connectAvailableWallets.length > 0,
        message: msg,
      };
    }

    this.invalidateReadCaches(cfg.url);
    if (cfg.url) {
      const scopeKey = this.getScopeKey(cfg.url, ctx);
      this.lastDetectedAccount.set(scopeKey, {
        externalAccountId: confirmedAccountId,
        accountType: confirmedAccountType,
      });
    }
    this.finishConnectFlowAttempt(flowAttemptId, {
      stage: 'completed',
      outcome: 'connected',
      earlyReturnReason: null,
      responseConnected: true,
      responseAuthenticated: true,
      responseAccountType: confirmedAccountType,
      responseModeVerified: true,
      responseStatusCode: 200,
      errorSummary: null,
    });
    return {
      connected: true,
      accountType: confirmedAccountType,
      balance,
      equity: balance,
      currency,
      externalAccountId: confirmedAccountId,
      availableWallets: connectAvailableWallets,
      walletSelectionRequired: false,
      message: balanceWarning
        ? `Authenticated with IQ Option (${confirmedAccountType} · ID ${confirmedAccountId}), but balance sync was delayed (${balanceWarning}).`
        : `Authenticated with IQ Option (${confirmedAccountType} · ID ${confirmedAccountId} verified from IQ Option).`,
    };
  }

  async selectWallet(
    ctx: BrokerAccountContext | undefined,
    input: { balanceId: string; mode?: 'PRACTICE' | 'REAL' }
  ): Promise<{
    connected: boolean;
    accountType: 'PRACTICE';
    balance: number | null;
    equity: number | null;
    currency: string | null;
    externalAccountId: string;
    availableWallets: IqAvailableWallet[];
    walletSelectionRequired: boolean;
    message: string;
  }> {
    if (input.mode === 'REAL') {
      const err = new Error('Real-money wallet selection and trading are disabled unconditionally. Select a PRACTICE wallet.') as Error & {
        status?: number;
        nonRetryable?: boolean;
      };
      err.status = 403;
      err.nonRetryable = true;
      throw err;
    }
    const cleanId = (input.balanceId || '').trim();
    if (!cleanId) {
      const err = new Error('A valid PRACTICE wallet balanceId is required.') as Error & { status?: number; nonRetryable?: boolean };
      err.status = 400;
      err.nonRetryable = true;
      throw err;
    }
    const cfg = this.getConfig(ctx);
    const res = await this.requestConnector<{
      authenticated?: boolean;
      connected?: boolean;
      mode?: string | null;
      activeMode?: string | null;
      accountType?: string | null;
      accountId?: string | number | null;
      balanceId?: string | number | null;
      externalAccountId?: string | number | null;
      accountVerified?: boolean;
      modeVerified?: boolean;
      balance?: number | null;
      currency?: string | null;
      availableWallets?: unknown[];
      walletSelectionRequired?: boolean;
    }>(
      '/select-wallet',
      {
        method: 'POST',
        body: JSON.stringify({
          balanceId: cleanId,
          mode: 'PRACTICE',
        }),
      },
      ctx
    );

    const verifiedMode = parseVerifiedIqMode(
      res.activeMode || res.accountType || res.mode,
      res.modeVerified === false || res.accountVerified === false ? false : res.modeVerified
    );
    const verifiedAccountId = normalizeDynamicAccountId(
      res.externalAccountId ?? res.accountId ?? res.balanceId ?? cleanId
    );
    if (verifiedMode === 'REAL') {
      const err = new Error('Real-money wallet selection and trading are disabled unconditionally.') as Error & {
        status?: number;
        nonRetryable?: boolean;
      };
      err.status = 403;
      err.nonRetryable = true;
      throw err;
    }
    if (verifiedMode !== 'PRACTICE' || !verifiedAccountId) {
      const err = new Error('IQ Option connector could not confirm selected PRACTICE wallet.') as Error & {
        status?: number;
        nonRetryable?: boolean;
      };
      err.status = 409;
      err.nonRetryable = true;
      throw err;
    }

    const bal = toFiniteNumber(res.balance);
    const currency = res.currency || 'USD';
    const availableWallets = normalizeAvailableWallets(res.availableWallets);
    this.invalidateReadCaches(cfg.url);
    if (cfg.url) {
      const scopeKey = this.getScopeKey(cfg.url, ctx);
      this.lastDetectedAccount.set(scopeKey, {
        externalAccountId: verifiedAccountId,
        accountType: 'PRACTICE',
      });
      if (bal !== null) {
        this.lastSyncedBalance.set(scopeKey, {
          externalAccountId: verifiedAccountId,
          accountType: 'PRACTICE',
          balance: bal,
          currency,
          syncedAt: Date.now(),
        });
      }
    }

    return {
      connected: true,
      accountType: 'PRACTICE',
      balance: bal,
      equity: bal,
      currency,
      externalAccountId: verifiedAccountId,
      availableWallets,
      walletSelectionRequired: false,
      message: `Selected verified IQ Option PRACTICE wallet (ID ${verifiedAccountId}).`,
    };
  }

  private classifyConnectErrorReason(
    err: unknown,
    httpStatus: number | null
  ): Exclude<IqConnectEarlyReturnReason, null> {
    if (err instanceof IqConnectorRateLimitError || httpStatus === 429) {
      return 'rate_limit_cooldown_active';
    }
    if (httpStatus === 401 || httpStatus === 403) {
      return 'token_rejected';
    }
    if (httpStatus === 409) {
      return 'unverified_session';
    }
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (/timed out|timeout|aborted/i.test(msg)) {
      return 'connector_timeout';
    }
    if (/unreachable|econnrefused|enotfound|fetch failed|http 50[234]|cold start/i.test(msg)) {
      return 'connector_unreachable';
    }
    return 'upstream_error';
  }

  async disconnect(ctx?: BrokerAccountContext): Promise<{ connected: boolean; message: string }> {
    const cfg = this.getConfig(ctx);
    this.invalidateReadCaches(cfg.url);
    if (cfg.url) {
      const prefix = `${cfg.url}:`;
      for (const k of this.lastDetectedAccount.keys()) {
        if (k === cfg.url || k.startsWith(prefix)) this.lastDetectedAccount.delete(k);
      }
      for (const k of this.lastCompanionPush.keys()) {
        if (k === cfg.url || k.startsWith(prefix)) this.lastCompanionPush.delete(k);
      }
    }
    if (!cfg.configured || !cfg.urlValid) {
      return { connected: false, message: 'No valid IQ Option connector configured.' };
    }
    await this.requestConnector('/disconnect', { method: 'POST' }, ctx).catch(() => undefined);
    this.invalidateReadCaches(cfg.url);
    this.clearLastValidCompanionObservation();
    return { connected: false, message: 'Disconnected from IQ Option connector.' };
  }

  async pushCompanionObservation(
    ctx: BrokerAccountContext | undefined,
    input: {
      active: boolean;
      appPackage?: string | null;
      mode?: 'PRACTICE' | 'REAL' | 'DEMO' | null;
      detectedBalance?: number | null;
      detectedCurrency?: string | null;
      source?: string;
      userId?: string | null;
      accountId?: string | null;
      deviceId?: string | null;
      ttlSeconds?: number;
    }
  ): Promise<{
    accepted?: boolean;
    cleared?: boolean;
    authenticatedSession?: boolean;
    mode?: string | null;
    reason?: string | null;
  }> {
    const startedAt = Date.now();
    const cfg = this.getConfig(ctx);
    const source = input.source || 'android_companion';
    const userId = (input.userId ?? ctx?.userId ?? null) || null;
    const accountId = (input.accountId ?? ctx?.accountId ?? null) || null;
    const deviceId = input.deviceId ?? null;
    const normMode = input.mode === 'DEMO' ? 'PRACTICE' : (input.mode ?? null);
    const normPackage = input.appPackage ?? 'com.iqoption';
    const incomingBal = typeof input.detectedBalance === 'number' && Number.isFinite(input.detectedBalance) ? input.detectedBalance : null;
    const incomingCurr = input.detectedCurrency ?? null;
    const ttlSeconds = input.ttlSeconds ?? 60;
    const ttlMs = Math.max(5_000, Math.min(180_000, ttlSeconds * 1000));

    const obsScopeKey = this.getObsScopeKey({ userId, accountId, deviceId });
    const now = Date.now();
    this.evictExpiredCompanionObservations(now);
    const existingObs = this.lastValidCompanionObservationByScope.get(obsScopeKey);

    // Null-balance overwrite protection: preserve prior OCR balance ONLY if unexpired, same mode, and same (user, account, device) scope.
    let normBalance = incomingBal;
    let normCurrency = incomingCurr;
    if (
      input.active &&
      normBalance === null &&
      (normMode === 'PRACTICE' || normMode === 'REAL') &&
      existingObs &&
      existingObs.expiresAt > now &&
      existingObs.mode === normMode &&
      existingObs.userId === userId &&
      existingObs.accountId === accountId &&
      existingObs.deviceId === deviceId
    ) {
      normBalance = existingObs.detectedBalance;
      if (normCurrency === null) {
        normCurrency = existingObs.detectedCurrency;
      }
    }

    const recordDelivery = (diag: IqCompanionDeliveryDiag) => {
      this.lastCompanionDelivery = diag;
      if (userId) {
        this.lastCompanionDeliveryByUser.set(userId, diag);
      }
    };

    if (!cfg.configured || !cfg.urlValid || !cfg.url) {
      recordDelivery({
        timestamp: new Date().toISOString(),
        targetConfigured: Boolean(cfg.configured),
        targetUrlValid: Boolean(cfg.urlValid),
        httpStatus: null,
        accepted: false,
        cleared: false,
        authenticatedSession: false,
        mode: normMode,
        source,
        userId,
        accountId,
        deviceId,
        durationMs: Date.now() - startedAt,
        deliveryResult: 'not_configured',
        rejectionReason: cfg.warnings[0] || 'IQ Option connector is not configured.',
      });
      return { accepted: false, cleared: false, authenticatedSession: false, mode: null, reason: 'connector_not_configured' };
    }

    const scopeKey = this.getScopeKey(cfg.url, ctx);
    const pushKey = `${scopeKey}:${deviceId || 'default'}`;

    // Deduplicate unchanged keepalive heartbeat observations within 60% of TTL (max 35s)
    // so 18s Android heartbeats never flood the connector or wipe read caches.
    const signature = `${input.active}:${normMode || ''}:${normPackage}:${normBalance ?? ''}:${normCurrency || ''}:${userId || ''}:${accountId || ''}:${deviceId || ''}`;
    const prevPush = this.lastCompanionPush.get(pushKey);
    if (
      input.active &&
      (normMode === 'PRACTICE' || normMode === 'REAL') &&
      prevPush &&
      prevPush.expiresAt > now &&
      prevPush.signature === signature &&
      now - prevPush.deliveredAt < Math.max(5_000, Math.min(Math.floor(ttlMs * 0.6), 35_000))
    ) {
      return {
        accepted: true,
        cleared: false,
        authenticatedSession: true,
        mode: normMode,
        reason: 'deduplicated_unchanged_within_ttl',
      };
    }

    let observedStatus: number | null = null;
    try {
      const res = await this.requestConnector<{
        accepted?: boolean;
        cleared?: boolean;
        authenticatedSession?: boolean;
        mode?: string | null;
        detectedBalance?: number | null;
        detectedCurrency?: string | null;
        reason?: string | null;
      }>(
        '/companion-observation',
        {
          method: 'POST',
          body: JSON.stringify({
            active: input.active,
            appPackage: normPackage,
            mode: normMode,
            detectedBalance: normBalance,
            detectedCurrency: normCurrency,
            source,
            userId,
            accountId,
            deviceId,
            ttlSeconds,
          }),
        },
        ctx,
        {
          purpose: 'background',
          onHttpResponse: (status) => {
            observedStatus = status;
          },
        }
      );

      const isAccepted = Boolean(res?.accepted);
      const nextObsMode = res?.mode ?? normMode;
      const effectiveBal =
        typeof res?.detectedBalance === 'number' && Number.isFinite(res.detectedBalance)
          ? res.detectedBalance
          : normBalance;
      const effectiveCurr = res?.detectedCurrency ?? normCurrency;
      const cachedBal = this.lastSyncedBalance.get(scopeKey);
      const obsChanged =
        !input.active ||
        Boolean(res?.cleared) ||
        !isAccepted ||
        (prevPush
          ? prevPush.mode !== nextObsMode || prevPush.detectedBalance !== effectiveBal
          : !cachedBal ||
            cachedBal.accountType !== nextObsMode ||
            (effectiveBal !== null && cachedBal.balance !== effectiveBal));

      // Only invalidate read caches when mode, active flag, verification rejection, or balance actually changed!
      // Routine TTL keepalive heartbeats must NEVER wipe statusCache/assetsCache.
      if (obsChanged) {
        this.invalidateReadCaches(cfg.url, scopeKey);
      }

      if (isAccepted && (normMode === 'PRACTICE' || normMode === 'REAL')) {
        const nowDone = Date.now();
        this.lastCompanionPush.set(pushKey, {
          signature,
          deliveredAt: nowDone,
          ttlMs,
          mode: res?.mode ?? normMode,
          detectedBalance: effectiveBal,
          expiresAt: nowDone + ttlMs,
        });
        this.lastValidCompanionObservationByScope.set(obsScopeKey, {
          mode: normMode,
          appPackage: normPackage,
          detectedBalance: effectiveBal,
          detectedCurrency: effectiveCurr,
          userId,
          accountId,
          deviceId,
          updatedAt: nowDone,
          expiresAt: nowDone + ttlMs,
        });
      } else if (res?.cleared || !input.active || !isAccepted) {
        this.lastCompanionPush.delete(pushKey);
        this.lastValidCompanionObservationByScope.delete(obsScopeKey);
      }

      recordDelivery({
        timestamp: new Date().toISOString(),
        targetConfigured: true,
        targetUrlValid: true,
        httpStatus: observedStatus ?? 200,
        accepted: isAccepted,
        cleared: Boolean(res?.cleared),
        authenticatedSession:
          typeof res?.authenticatedSession === 'boolean' ? res.authenticatedSession : isAccepted,
        mode: res?.mode ?? (isAccepted ? normMode : null),
        source,
        userId,
        accountId,
        deviceId,
        durationMs: Date.now() - startedAt,
        deliveryResult: isAccepted ? 'delivered' : 'rejected',
        rejectionReason: isAccepted ? null : (res?.reason ?? 'Connector rejected observation.'),
      });
      return res;
    } catch (err) {
      const errMsg = sanitizeIqDiagnosticMessage(err);
      const errStatus = (err as { status?: number })?.status ?? observedStatus ?? null;
      this.lastCompanionPush.delete(pushKey);
      recordDelivery({
        timestamp: new Date().toISOString(),
        targetConfigured: true,
        targetUrlValid: true,
        httpStatus: errStatus,
        accepted: false,
        cleared: false,
        authenticatedSession: false,
        mode: normMode,
        source,
        userId,
        accountId,
        deviceId,
        durationMs: Date.now() - startedAt,
        deliveryResult: 'failed',
        rejectionReason: errMsg,
      });
      return { accepted: false, cleared: false, authenticatedSession: false, mode: null, reason: errMsg };
    }
  }

  async getBalance(ctx?: BrokerAccountContext, fresh = false) {
    const path = fresh ? '/account?fresh=true' : '/account';
    const acct = await this.requestConnector<{
      balance?: number;
      accountType?: string;
      activeMode?: string;
      mode?: string;
      accountId?: string | number | null;
      balanceId?: string | number | null;
      externalAccountId?: string | number | null;
      accountVerified?: boolean;
      modeVerified?: boolean;
      currency?: string;
      source?: string;
    }>(path, {}, ctx);
    const verifiedMode = parseVerifiedIqMode(
      acct.activeMode || acct.accountType || acct.mode,
      acct.modeVerified === false || acct.accountVerified === false ? false : acct.modeVerified
    );
    const verifiedAccountId = normalizeDynamicAccountId(
      acct.externalAccountId ?? acct.accountId ?? acct.balanceId
    );
    if (verifiedMode === 'UNVERIFIED' || verifiedAccountId === null) {
      throw new Error(
        'Account Not Verified — IQ Option active account identity or account type could not be verified.'
      );
    }
    const bal = toFiniteNumber(acct.balance);
    if (bal === null) {
      throw new Error('IQ Option connector returned a missing or non-numeric account balance.');
    }
    return {
      balance: bal,
      equity: bal,
      accountType: verifiedMode,
      externalAccountId: verifiedAccountId,
      currency: acct.currency || 'USD',
      source: acct.source || 'IQ_OPTION_UNOFFICIAL',
    };
  }

  async getAssets(
    ctx?: BrokerAccountContext,
    options?: {
      forceRefresh?: boolean;
      skipCacheWrite?: boolean;
      purpose?: 'interactive' | 'background';
    }
  ): Promise<{ assets: BrokerAssetInfo[]; count: number; source: string }> {
    const cfg = this.getConfig(ctx);
    const scopeKey = this.getScopeKey(cfg.url, ctx);
    const cacheKey = `${scopeKey}:ASSETS`;
    const forceRefresh = Boolean(options?.forceRefresh);
    const skipCacheWrite = Boolean(options?.skipCacheWrite);
    const purpose = options?.purpose ?? 'interactive';

    const freshInflightKey = `${cacheKey}:FRESH`;
    const inflightKey = forceRefresh ? freshInflightKey : cacheKey;

    if (!forceRefresh && cfg.configured && cfg.urlValid && cfg.url) {
      const cached = this.assetsCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now() && !getIqConnectorCooldown(cfg.url)) {
        return {
          ...cached.result,
          assets: [...cached.result.assets],
        };
      }
    }

    const existing = forceRefresh
      ? this.inflightAssets.get(freshInflightKey)
      : this.inflightAssets.get(cacheKey) || this.inflightAssets.get(freshInflightKey);
    if (existing) return existing;

    const fetchOnce = async (): Promise<{ assets?: BrokerAssetInfo[]; count?: number; source?: string }> => {
      if (purpose !== 'background') {
        await this.ensureConnectorAwake(ctx);
      }
      const assetPath = forceRefresh ? '/assets?include_closed=true&fresh=true' : '/assets?include_closed=true';
      let lastErr: unknown = null;
      let rateLimitRetried = false;
      let coldStartRetried = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await this.requestConnector<{ assets?: BrokerAssetInfo[]; count?: number; source?: string }>(
            assetPath,
            {},
            ctx,
            { purpose }
          );
        } catch (err) {
          lastErr = err;
          const tagged = err as Error & { isGatewayColdStart?: boolean; isConnectorBusy?: boolean };
          if (tagged?.isConnectorBusy) {
            throw err;
          }
          if (
            err instanceof IqConnectorRateLimitError &&
            !rateLimitRetried &&
            err.retryAfterMs > 0 &&
            err.retryAfterMs <= 3500
          ) {
            rateLimitRetried = true;
            await new Promise((r) => setTimeout(r, Math.min(err.retryAfterMs + 60, 3600)));
            continue;
          }
          if (tagged?.isGatewayColdStart && !coldStartRetried && purpose !== 'background') {
            coldStartRetried = true;
            await this.ensureConnectorAwake(ctx, true);
            continue;
          }
          throw err;
        }
      }
      throw lastErr;
    };

    const promise = fetchOnce()
      .then((res) => {
        if (!res || !Array.isArray(res.assets)) {
          throw new Error('IQ Option connector returned an invalid asset catalogue payload.');
        }
        const rawAssets = res.assets;
        const assets: BrokerAssetInfo[] = [];
        for (const item of rawAssets) {
          if (!item || typeof item !== 'object') continue;
          const symbol = String(item.symbol || '').trim().toUpperCase().replace(/\//g, '');
          if (!symbol) continue;
          const category = String(item.category || 'binary').trim().toLowerCase();
          const rawStatus = String(item.status || (item.open ? 'OPEN' : 'CLOSED')).toUpperCase();
          const status =
            rawStatus === 'SUSPENDED' || rawStatus === 'CLOSED' || rawStatus === 'OPEN' || rawStatus === 'UNAVAILABLE'
              ? rawStatus
              : item.open
                ? 'OPEN'
                : 'CLOSED';
          const isOpen = typeof item.open === 'boolean' ? item.open : status === 'OPEN';
          const digits =
            typeof item.decimals === 'number'
              ? item.decimals
              : typeof item.digits === 'number'
                ? item.digits
                : symbol.includes('JPY')
                  ? 3
                  : 5;
          const inferredClass = item.assetClass || (
            category.includes('crypto') || /^(BTC|ETH|SOL|XRP|LTC|ADA|DOGE)/.test(symbol)
              ? 'CRYPTO'
              : category.includes('commod') || /(XAU|XAG|GOLD|SILVER|OIL|WTI|BRENT)/.test(symbol)
                ? 'COMMODITY'
                : category.includes('stock')
                  ? 'STOCKS'
                  : category === 'cfd' || category === 'indices'
                    ? 'CFD'
                    : category === 'forex'
                      ? 'FOREX'
                      : 'BINARY'
          );
          assets.push({
            ...item,
            symbol,
            brokerSymbol: item.brokerSymbol || symbol,
            name: item.name || symbol,
            category,
            assetClass: inferredClass,
            open: isOpen,
            status,
            digits,
            decimals: digits,
            brokerId: this.brokerId,
            accountId: ctx?.accountId,
            supportedOrderTypes: ['BINARY_FIXED_EXPIRY'],
          });
        }
        const result = {
          assets,
          count: typeof res.count === 'number' ? res.count : assets.length,
          source: res.source || 'IQ_OPTION_UNOFFICIAL',
        };
        const ttlMs = this.getAssetsCacheTtlMs();
        if (!skipCacheWrite && assets.length > 0 && cfg.configured && cfg.urlValid && cfg.url && ttlMs > 0) {
          this.assetsCache.set(cacheKey, {
            result,
            expiresAt: Date.now() + ttlMs,
          });
        }
        return result;
      })
      .finally(() => {
        if (this.inflightAssets.get(inflightKey) === promise) {
          this.inflightAssets.delete(inflightKey);
        }
      });

    this.inflightAssets.set(inflightKey, promise);
    return promise;
  }

  private async verifyAssetAvailability(
    ctx: BrokerAccountContext,
    cleanSymbol: string
  ): Promise<{ available: boolean; checked: boolean; reason: string | null }> {
    try {
      const catalogue = await this.getAssets(ctx);
      if (!catalogue.assets || catalogue.assets.length === 0) {
        return { available: true, checked: false, reason: null };
      }
      const matches = catalogue.assets.filter(
        (a) =>
          a.symbol.toUpperCase() === cleanSymbol ||
          String(a.brokerSymbol || '').toUpperCase() === cleanSymbol
      );
      if (matches.length === 0) {
        return {
          available: false,
          checked: true,
          reason: `Instrument ${cleanSymbol} is unavailable or not offered in IQ Option's live market catalogue.`,
        };
      }
      const isOpenAny = matches.some((m) => m.open);
      if (!isOpenAny) {
        const statuses = Array.from(new Set(matches.map((m) => m.status || 'CLOSED')));
        const buckets = Array.from(new Set(matches.map((m) => m.category).filter(Boolean)));
        return {
          available: false,
          checked: true,
          reason: `Instrument ${cleanSymbol} is currently ${statuses.join('/')} on IQ Option${buckets.length ? ` (${buckets.join(', ')})` : ''} and cannot accept new orders.`,
        };
      }
      return { available: true, checked: true, reason: null };
    } catch (err) {
      const status = (err as { status?: number })?.status;
      const msg = err instanceof Error ? err.message : String(err);
      if (status === 404 || /404|not found/i.test(msg)) {
        return { available: true, checked: false, reason: null };
      }
      return { available: true, checked: false, reason: null };
    }
  }

  async getQuote(symbol: string, ctx?: BrokerAccountContext): Promise<BrokerQuote> {
    const clean = symbol.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    try {
      const res = await this.requestConnector<BrokerQuote>(`/price/${encodeURIComponent(clean)}`, {}, ctx);
      const last = toFiniteNumber(res.last);
      if (last !== null && last > 0) {
        return {
          symbol: res.symbol || clean,
          bid: toFiniteNumber(res.bid),
          ask: toFiniteNumber(res.ask),
          last,
          spread: toFiniteNumber(res.spread),
          time: toFiniteNumber(res.time),
          source: res.source || 'IQ_OPTION_UNOFFICIAL',
          note: res.note,
        };
      }
    } catch (err) {
      const tagged = err as Error & { status?: number; nonRetryable?: boolean };
      const msg = err instanceof Error ? err.message : String(err);
      if (
        tagged?.nonRetryable &&
        tagged.status !== 404 &&
        tagged.status !== 405
      ) {
        throw err;
      }
      if (/IQ_CONNECTOR_URL|unreachable or timed out after/i.test(msg)) {
        throw err;
      }
    }

    const fallback = await this.getCandles(clean, 60, 2, ctx);
    const latest = fallback.candles[fallback.candles.length - 1];
    return {
      symbol: clean,
      bid: null,
      ask: null,
      last: latest ? latest.close : null,
      spread: null,
      time: latest ? latest.time : null,
      source: fallback.source || 'IQ_OPTION_UNOFFICIAL',
      note: 'Derived from latest unofficial 1m candle close.',
    };
  }

  async getCandles(
    symbol: string,
    intervalSeconds = 60,
    count = 100,
    ctx?: BrokerAccountContext
  ): Promise<{ candles: BrokerCandle[]; source: string; note?: string }> {
    const clean = symbol.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const safeInterval = Math.max(5, Math.min(86400, Math.round(Number(intervalSeconds) || 60)));
    const safeCount = Math.max(1, Math.min(500, Math.round(Number(count) || 100)));
    const res = await this.requestConnector<{ candles?: BrokerCandle[]; source?: string; note?: string }>(
      '/candles',
      {
        method: 'POST',
        body: JSON.stringify({ symbol: clean, interval: safeInterval, count: safeCount }),
      },
      ctx
    );
    const rawCandles = Array.isArray(res.candles) ? res.candles : [];
    const validCandles: BrokerCandle[] = [];
    for (const c of rawCandles) {
      if (!c || typeof c !== 'object') continue;
      const time = toFiniteNumber(c.time);
      const open = toFiniteNumber(c.open);
      const high = toFiniteNumber(c.high);
      const low = toFiniteNumber(c.low);
      const close = toFiniteNumber(c.close);
      const vol = toFiniteNumber(c.volume);
      if (
        time === null ||
        time <= 0 ||
        open === null ||
        open <= 0 ||
        high === null ||
        high <= 0 ||
        low === null ||
        low <= 0 ||
        close === null ||
        close <= 0
      ) {
        continue;
      }
      validCandles.push({
        time: Math.trunc(time),
        open,
        high,
        low,
        close,
        volume: vol !== null && vol >= 0 ? vol : 0,
      });
    }
    if (validCandles.length === 0) {
      throw new Error(`IQ Option connector returned no valid candlestick data for ${clean}.`);
    }
    return {
      candles: validCandles,
      source: res.source || 'IQ_OPTION_UNOFFICIAL',
      note: res.note,
    };
  }

  async getPositions(ctx?: BrokerAccountContext): Promise<{
    supported: boolean;
    positions: BrokerPosition[];
    source: string;
    note?: string;
  }> {
    const res = await this.requestConnector<{
      supported?: boolean;
      positions?: BrokerPosition[];
      source?: string;
      note?: string;
      mode?: string;
    }>('/positions', {}, ctx);
    const positions = Array.isArray(res.positions) ? res.positions : [];
    return {
      supported: res.supported !== false,
      positions,
      source: res.source || 'IQ_OPTION_UNOFFICIAL',
      note: res.note || `Active IQ Option positions (${res.mode || 'ACTIVE'}).`,
    };
  }

  checkInstrumentCompatibility(
    symbol: string,
    assetClass: BrokerAssetClass,
    orderType: BrokerOrderType = 'BINARY_FIXED_EXPIRY'
  ): InstrumentCompatibilityResult {
    const clean = symbol.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (orderType === 'LIMIT') {
      return {
        compatible: false,
        brokerId: this.brokerId,
        symbol: clean,
        mappedSymbol: null,
        assetClass,
        supportedOrderTypes: ['BINARY_FIXED_EXPIRY'],
        reason: 'IQ Option supports fixed-expiry binary/digital trades (BINARY_FIXED_EXPIRY), not pending LIMIT orders.',
      };
    }
    return {
      compatible: true,
      brokerId: this.brokerId,
      symbol: clean,
      mappedSymbol: clean,
      assetClass,
      supportedOrderTypes: ['BINARY_FIXED_EXPIRY'],
      reason: `IQ Option fixed-expiry execution ready for ${clean} (automatically follows IQ Option's active PRACTICE/REAL mode).`,
    };
  }

  async validateOrder(
    ctx: BrokerAccountContext,
    order: BrokerOrderRequest
  ): Promise<BrokerOrderValidationResult> {
    const clean = (order.mappedSymbol || order.symbol).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    try {
      const liveAcct = await this.getBalance(ctx, true);
      if (liveAcct.accountType !== 'REAL' && liveAcct.accountType !== 'PRACTICE') {
        throw new Error('Account Not Verified — IQ Option active account mode is UNVERIFIED; orders are blocked.');
      }
      const liveMode = liveAcct.accountType;
      const liveEnv = liveMode === 'REAL' ? ('real' as const) : ('demo' as const);
      if (liveMode === 'REAL' || isIqRealTradingDisabledByEnv()) {
        if (liveMode === 'REAL') {
          return {
            valid: false,
            compatible: true,
            environment: liveEnv,
            symbol: order.symbol.toUpperCase(),
            mappedSymbol: clean,
            direction: order.direction,
            orderType: 'BINARY_FIXED_EXPIRY',
            amount: order.amount,
            normalizedVolume: order.amount,
            estimatedMargin: order.amount,
            freeMargin: liveAcct.balance,
            reason: 'Real-money IQ Option trading is unconditionally disabled. Select a verified PRACTICE wallet.',
            source: 'IQ_OPTION_LIVE_VERIFIER',
          };
        }
      }
      if (order.environment && order.environment !== liveEnv) {
        return {
          valid: false,
          compatible: true,
          environment: liveEnv,
          symbol: order.symbol.toUpperCase(),
          mappedSymbol: clean,
          direction: order.direction,
          orderType: 'BINARY_FIXED_EXPIRY',
          amount: order.amount,
          normalizedVolume: order.amount,
          estimatedMargin: order.amount,
          freeMargin: liveAcct.balance,
          reason: `Account environment mismatch: order requested ${order.environment.toUpperCase()}, but live IQ Option session is ${liveMode}. Re-sync account before placing orders.`,
          source: 'IQ_OPTION_LIVE_VERIFIER',
        };
      }
      if (liveAcct.balance !== null && order.amount > liveAcct.balance) {
        return {
          valid: false,
          compatible: true,
          environment: liveEnv,
          symbol: order.symbol.toUpperCase(),
          mappedSymbol: clean,
          direction: order.direction,
          orderType: 'BINARY_FIXED_EXPIRY',
          amount: order.amount,
          normalizedVolume: order.amount,
          estimatedMargin: order.amount,
          freeMargin: liveAcct.balance,
          reason: `Insufficient IQ Option ${liveMode} balance ($${liveAcct.balance.toFixed(2)}) for $${order.amount.toFixed(2)} stake.`,
          source: 'IQ_OPTION_LIVE_VERIFIER',
        };
      }
      const avail = await this.verifyAssetAvailability(ctx, clean);
      if (avail.checked && !avail.available) {
        return {
          valid: false,
          compatible: false,
          environment: liveEnv,
          symbol: order.symbol.toUpperCase(),
          mappedSymbol: null,
          direction: order.direction,
          orderType: 'BINARY_FIXED_EXPIRY',
          amount: order.amount,
          normalizedVolume: order.amount,
          estimatedMargin: order.amount,
          freeMargin: liveAcct.balance,
          reason: avail.reason || `Instrument ${clean} is closed or unavailable on IQ Option.`,
          source: 'IQ_OPTION_MARKET_CATALOGUE',
        };
      }
      return {
        valid: true,
        compatible: true,
        environment: liveEnv,
        symbol: order.symbol.toUpperCase(),
        mappedSymbol: clean,
        direction: order.direction,
        orderType: 'BINARY_FIXED_EXPIRY',
        amount: order.amount,
        normalizedVolume: order.amount,
        estimatedMargin: order.amount,
        freeMargin: liveAcct.balance,
        reason: `Verified live IQ Option ${liveMode} account (ID ${liveAcct.externalAccountId}, balance $${(liveAcct.balance ?? 0).toFixed(2)} ${liveAcct.currency}). Order will route strictly to ${liveMode}.`,
        source: 'IQ_OPTION_LIVE_VERIFIER',
      };
    } catch (err) {
      return {
        valid: false,
        compatible: true,
        environment: 'demo',
        symbol: order.symbol.toUpperCase(),
        mappedSymbol: clean,
        direction: order.direction,
        orderType: 'BINARY_FIXED_EXPIRY',
        amount: order.amount,
        normalizedVolume: null,
        estimatedMargin: null,
        freeMargin: null,
        reason: err instanceof Error ? err.message : 'Unable to verify active IQ Option account mode before order.',
        source: 'IQ_OPTION_LIVE_VERIFIER',
      };
    }
  }

  async placeOrder(
    ctx: BrokerAccountContext,
    order: BrokerOrderRequest
  ): Promise<BrokerOrderPlacementResult> {
    const clean = (order.mappedSymbol || order.symbol).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    // Verify the live active mode directly from IQ Option before every single order
    const liveAcct = await this.getBalance(ctx, true);
    if (liveAcct.accountType !== 'REAL' && liveAcct.accountType !== 'PRACTICE') {
      throw new Error('Account Not Verified — IQ Option active account mode is UNVERIFIED; orders are blocked.');
    }
    const verifiedLiveMode = liveAcct.accountType;
    if (verifiedLiveMode === 'REAL') {
      throw new Error(
        'Real-money IQ Option order execution is unconditionally disabled. Select a verified PRACTICE wallet.'
      );
    }
    const liveEnv = 'demo' as const;
    if (order.environment && order.environment !== liveEnv) {
      throw new Error(
        `Account environment mismatch: order requested ${order.environment.toUpperCase()}, but live IQ Option session is ${verifiedLiveMode}.`
      );
    }
    const availPrecheck = await this.verifyAssetAvailability(ctx, clean);
    if (availPrecheck.checked && !availPrecheck.available) {
      throw new Error(
        availPrecheck.reason || `Instrument ${clean} is currently closed or unavailable on IQ Option.`
      );
    }

    let res: {
      accepted?: boolean;
      brokerOrderId?: string | null;
      status?: 'SUBMITTED' | 'FILLED' | 'PARTIAL' | 'PENDING_RECONCILIATION' | 'REJECTED' | 'CANCELLED' | 'CLOSED';
      mappedSymbol?: string;
      filledPrice?: number | null;
      filledUnits?: number | null;
      rawStatus?: string;
      mode?: string;
      accountType?: string;
      modeVerified?: boolean;
      message?: string;
      submittedAt?: string;
    };
    const submittedAtIso = new Date().toISOString();
    try {
      res = await this.requestConnector(
        '/order',
        {
          method: 'POST',
          body: JSON.stringify({
            symbol: clean,
            direction: order.direction,
            amount: order.amount,
            expirySeconds: order.expirySeconds || 60,
            instrumentType: 'auto',
            expectedMode: verifiedLiveMode,
            idempotencyKey: order.idempotencyKey,
          }),
        },
        ctx
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeoutLike = /timed out|timeout|aborted/i.test(msg);
      if (!isTimeoutLike) {
        throw err;
      }
      // Read-only reconciliation check (NEVER retries /order)
      let rec: BrokerOrderReconciliationResult | null = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          rec = await this.reconcilePendingOrder(ctx, {
            symbol: order.symbol,
            mappedSymbol: clean,
            direction: order.direction,
            amount: order.amount,
            createdAt: submittedAtIso,
            idempotencyKey: order.idempotencyKey,
          });
          break;
        } catch (recErr) {
          const recMsg = recErr instanceof Error ? recErr.message : String(recErr);
          const recStatus = (recErr as { status?: number })?.status;
          const isBusyOrTransient = recStatus === 503 || /busy|503/i.test(recMsg);
          if (attempt === 1 && isBusyOrTransient) {
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          rec = null;
          break;
        }
      }
      if (rec && rec.found && rec.brokerOrderId) {
        return {
          accepted: true,
          brokerOrderId: rec.brokerOrderId,
          status: rec.status === 'CLOSED' ? 'CLOSED' : 'FILLED',
          mappedSymbol: clean,
          filledPrice: rec.filledPrice,
          filledUnits: order.amount,
          rawStatus: rec.status === 'CLOSED' ? 'CLOSED' : 'OPEN',
          message: rec.note,
          submittedAt: submittedAtIso,
        };
      }
      return {
        accepted: false,
        brokerOrderId: '',
        status: 'PENDING_RECONCILIATION',
        mappedSymbol: clean,
        filledPrice: null,
        filledUnits: order.amount,
        rawStatus: 'PENDING_RECONCILIATION',
        message: `IQ Option order placement timed out for ${order.direction} ${clean}; acceptance unconfirmed. Pending reconciliation (no automatic retry).`,
        submittedAt: submittedAtIso,
      };
    }

    const confirmedMode = parseVerifiedIqMode(res.mode || res.accountType || verifiedLiveMode, res.modeVerified);
    if (confirmedMode !== verifiedLiveMode) {
      throw new Error(
        `IQ Option connector did not confirm verified ${verifiedLiveMode} account mode on order response (got ${confirmedMode}).`
      );
    }
    const brokerOrderId = String(res.brokerOrderId || '').trim();
    const isPendingReconciliation = res.status === 'PENDING_RECONCILIATION';
    const hasConfirmedTicket = Boolean(brokerOrderId) && res.accepted === true && !isPendingReconciliation;
    const normalizedStatus: BrokerOrderPlacementResult['status'] = isPendingReconciliation
      ? 'PENDING_RECONCILIATION'
      : !hasConfirmedTicket || res.status === 'REJECTED' || res.status === 'CANCELLED'
        ? res.status === 'CANCELLED'
          ? 'CANCELLED'
          : 'REJECTED'
        : res.status || 'FILLED';

    return {
      accepted: hasConfirmedTicket && normalizedStatus !== 'REJECTED' && normalizedStatus !== 'CANCELLED' && normalizedStatus !== 'PENDING_RECONCILIATION',
      brokerOrderId,
      status: normalizedStatus,
      mappedSymbol: res.mappedSymbol || clean,
      filledPrice: toFiniteNumber(res.filledPrice),
      filledUnits: toFiniteNumber(res.filledUnits) ?? order.amount,
      rawStatus: res.rawStatus || (isPendingReconciliation ? 'PENDING_RECONCILIATION' : confirmedMode),
      message:
        res.message ||
        (hasConfirmedTicket
          ? `Executed on IQ Option (${confirmedMode} mode verified).`
          : isPendingReconciliation
            ? `IQ Option order placement timed out for ${order.direction} ${clean}; acceptance unconfirmed. Pending reconciliation (no automatic retry).`
            : `IQ Option did not confirm order placement for ${clean} (${confirmedMode}).`),
      submittedAt: res.submittedAt || submittedAtIso,
    };
  }

  async reconcilePendingOrder(
    ctx: BrokerAccountContext,
    pending: {
      symbol: string;
      mappedSymbol?: string;
      direction: 'CALL' | 'PUT';
      amount: number;
      createdAt: string;
      idempotencyKey: string;
    }
  ): Promise<BrokerOrderReconciliationResult> {
    const cleanSymbol = (pending.mappedSymbol || pending.symbol).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const nowIso = new Date().toISOString();

    try {
      const res = await this.requestConnector<{
        found?: boolean;
        brokerOrderId?: string | null;
        status?: BrokerOrderReconciliationResult['status'];
        filledPrice?: number | null;
        realizedPnl?: number | null;
        updatedAt?: string;
        note?: string;
      }>(
        '/orders/reconcile-pending',
        {
          method: 'POST',
          body: JSON.stringify({
            symbol: cleanSymbol,
            direction: pending.direction,
            amount: pending.amount,
            submittedAt: pending.createdAt,
            idempotencyKey: pending.idempotencyKey,
            expectedMode: 'PRACTICE',
            includeClosed: true,
          }),
        },
        ctx
      );
      const isConcludedTerminal = res.status === 'REJECTED' || res.status === 'CANCELLED';
      const isConfirmedFound = Boolean(res.found && (res.brokerOrderId || isConcludedTerminal));
      return {
        found: isConfirmedFound,
        brokerOrderId: String(res.brokerOrderId || ''),
        status: res.status || (res.found ? 'FILLED' : 'PENDING_RECONCILIATION'),
        filledPrice: toFiniteNumber(res.filledPrice),
        realizedPnl: toFiniteNumber(res.realizedPnl),
        updatedAt: res.updatedAt || nowIso,
        note: res.note || `Checked IQ Option pending order reconciliation for ${pending.direction} ${cleanSymbol}.`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/404/.test(msg)) {
        throw err;
      }
    }

    // Read-only fallback if connector deployment does not yet expose /orders/reconcile-pending
    const targetEpochMs = Date.parse(pending.createdAt) || Date.now();
    const expectedSide = pending.direction === 'CALL' ? 'BUY' : 'SELL';
    const matches: Array<{
      brokerOrderId: string;
      status: BrokerOrderReconciliationResult['status'];
      filledPrice: number | null;
      realizedPnl: number | null;
      note: string;
    }> = [];

    const openSnap = await this.getPositions(ctx).catch(() => null);
    if (openSnap && Array.isArray(openSnap.positions)) {
      for (const pos of openSnap.positions) {
        const posSym = String(pos.symbol || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '');
        const posTs = pos.openedAt ? Date.parse(pos.openedAt) : targetEpochMs;
        if (
          posSym === cleanSymbol &&
          pos.side === expectedSide &&
          Math.abs(Number(pos.volume) - pending.amount) < 0.01 &&
          Math.abs(posTs - targetEpochMs) <= 120_000
        ) {
          matches.push({
            brokerOrderId: String(pos.ticket),
            status: 'FILLED',
            filledPrice: toFiniteNumber(pos.openPrice),
            realizedPnl: toFiniteNumber(pos.profit),
            note: `Reconciled delayed IQ Option position ${pos.ticket}.`,
          });
        }
      }
    }

    let histSnap: BrokerTradeHistoryResult | null = null;
    if (matches.length === 0) {
      histSnap = await this.getTradeHistory(ctx).catch(() => null);
      if (histSnap && Array.isArray(histSnap.trades)) {
        for (const tr of histSnap.trades) {
          const rec = tr as Record<string, unknown>;
          const trId = rec.id != null ? String(rec.id) : '';
          const trSym = String(rec.symbol || rec.active || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '');
          const rawDir = String(rec.direction || '').toUpperCase();
          const trDir = rawDir === 'BUY' ? 'CALL' : rawDir === 'SELL' ? 'PUT' : rawDir;
          const trAmt = toFiniteNumber(rec.amount);
          const trTs =
            typeof rec.openedAt === 'string'
              ? Date.parse(rec.openedAt)
              : typeof rec.closedAt === 'string'
                ? Date.parse(rec.closedAt)
                : targetEpochMs;
          if (
            trId &&
            trSym === cleanSymbol &&
            trDir === pending.direction &&
            trAmt !== null &&
            Math.abs(trAmt - pending.amount) < 0.01 &&
            Math.abs(trTs - targetEpochMs) <= 240_000
          ) {
            matches.push({
              brokerOrderId: trId,
              status: 'CLOSED',
              filledPrice: toFiniteNumber(rec.openPrice),
              realizedPnl: toFiniteNumber(rec.pnl),
              note: `Reconciled delayed IQ Option closed trade ${trId}.`,
            });
          }
        }
      }
    }

    if (matches.length === 1) {
      const m = matches[0];
      return {
        found: true,
        brokerOrderId: m.brokerOrderId,
        status: m.status,
        filledPrice: m.filledPrice,
        realizedPnl: m.realizedPnl,
        updatedAt: nowIso,
        note: m.note,
      };
    }

    if (matches.length === 0 && openSnap !== null && histSnap !== null && Date.now() - targetEpochMs >= 300_000) {
      return {
        found: true,
        brokerOrderId: '',
        status: 'REJECTED',
        filledPrice: null,
        realizedPnl: 0,
        updatedAt: nowIso,
        note: `Reconciled: Order absent from IQ Option open positions and trade history after 5-minute settlement window. Broker did not accept order.`,
      };
    }

    return {
      found: false,
      brokerOrderId: '',
      status: 'PENDING_RECONCILIATION',
      filledPrice: null,
      realizedPnl: null,
      updatedAt: nowIso,
      note: `Acceptance unconfirmed; pending reconciliation for ${pending.direction} ${cleanSymbol}.`,
    };
  }

  async getOrderStatus(
    ctx: BrokerAccountContext,
    brokerOrderId: string
  ): Promise<BrokerOrderReconciliationResult> {
    const res = await this.requestConnector<{
      found?: boolean;
      brokerOrderId?: string;
      status?: BrokerOrderReconciliationResult['status'];
      filledPrice?: number | null;
      realizedPnl?: number | null;
      updatedAt?: string;
      note?: string;
    }>(`/orders/${encodeURIComponent(brokerOrderId)}`, {}, ctx);
    return {
      found: Boolean(res.found),
      brokerOrderId: res.brokerOrderId || brokerOrderId,
      status: res.status || 'UNKNOWN',
      filledPrice: toFiniteNumber(res.filledPrice),
      realizedPnl: toFiniteNumber(res.realizedPnl),
      updatedAt: res.updatedAt || new Date().toISOString(),
      note: res.note || 'Checked IQ Option order status.',
    };
  }

  async closePosition(
    ctx: BrokerAccountContext,
    brokerOrderId: string
  ): Promise<{
    closed: boolean;
    brokerOrderId: string;
    status: string;
    realizedPnl: number | null;
    mode?: string | null;
    message: string;
    closedAt?: string | null;
  }> {
    const res = await this.requestConnector<{
      closed?: boolean;
      brokerOrderId?: string;
      status?: string;
      realizedPnl?: number | null;
      mode?: string | null;
      message?: string;
      closedAt?: string | null;
    }>(`/positions/${encodeURIComponent(brokerOrderId)}/close`, { method: 'POST' }, ctx);
    return {
      closed: Boolean(res.closed),
      brokerOrderId: res.brokerOrderId || brokerOrderId,
      status: res.status || (res.closed ? 'CLOSED' : 'OPEN'),
      realizedPnl: toFiniteNumber(res.realizedPnl),
      mode: res.mode || null,
      message: res.message || (res.closed ? 'Closed IQ Option position.' : 'Unable to close IQ Option position.'),
      closedAt: res.closedAt || new Date().toISOString(),
    };
  }

  async getTradeHistory(ctx?: BrokerAccountContext): Promise<BrokerTradeHistoryResult> {
    const cfg = this.getConfig(ctx);
    if (!cfg.configured || !cfg.urlValid) {
      return {
        supported: false,
        trades: [],
        note: cfg.warnings[0] || 'IQ_CONNECTOR_URL is not configured.',
      };
    }
    const res = await this.requestConnector<BrokerTradeHistoryResult & { mode?: string }>(
      '/history',
      {},
      ctx
    );
    return {
      supported: Boolean(res.supported),
      trades: Array.isArray(res.trades) ? res.trades : [],
      note: res.note || `Retrieved from IQ Option connector (${res.mode || 'ACTIVE'}).`,
    };
  }
}
