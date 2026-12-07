import {
  IqConnectorRateLimitError,
  getIqConnectorCooldown,
  getIqConnectorCoordinatorSnapshot,
  parseIqConnectorConfig,
  runWithIqConnectorCoordinator,
} from './brokers/iqOption.ts';

export type Timeframe = '1m' | '5m' | '15m' | '30m' | '1h' | '4h';

export const SUPPORTED_TIMEFRAMES: Timeframe[] = ['1m', '5m', '15m', '30m', '1h', '4h'];

export const TIMEFRAME_SECONDS_MAP: Record<Timeframe, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
};

export interface Candle {
  time: number; // unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface AssetDefinition {
  symbol: string;
  name: string;
  category: 'FX' | 'CRYPTO' | 'COMMODITY' | 'STOCKS' | 'CFD';
  instrumentType: 'FOREX' | 'CRYPTO' | 'COMMODITY' | 'STOCKS' | 'CFD' | 'BINARY';
  krakenFiatPair?: string; // strictly fiat-to-fiat pairs on Kraken REST
  krakenCryptoPair?: string; // Kraken REST crypto pair
  krakenWsPair?: string; // Kraken WebSocket v2 slash pair e.g. 'EUR/USD', 'BTC/USD'
  binanceSymbol?: string;
  yahooSymbol?: string;
  decimals: number;
  binaryOptionsOfferedByBroker?: boolean;
}

export const SUPPORTED_ASSETS: AssetDefinition[] = [
  { symbol: 'EURUSD', name: 'EUR / USD', category: 'FX', instrumentType: 'FOREX', yahooSymbol: 'EURUSD=X', krakenFiatPair: 'EURUSD', krakenWsPair: 'EUR/USD', decimals: 5 },
  { symbol: 'GBPUSD', name: 'GBP / USD', category: 'FX', instrumentType: 'FOREX', yahooSymbol: 'GBPUSD=X', krakenFiatPair: 'GBPUSD', krakenWsPair: 'GBP/USD', decimals: 5 },
  { symbol: 'USDJPY', name: 'USD / JPY', category: 'FX', instrumentType: 'FOREX', yahooSymbol: 'USDJPY=X', krakenFiatPair: 'USDJPY', krakenWsPair: 'USD/JPY', decimals: 3 },
  { symbol: 'EURJPY', name: 'EUR / JPY', category: 'FX', instrumentType: 'FOREX', yahooSymbol: 'EURJPY=X', krakenWsPair: 'EUR/JPY', decimals: 3 },
  { symbol: 'AUDUSD', name: 'AUD / USD', category: 'FX', instrumentType: 'FOREX', yahooSymbol: 'AUDUSD=X', krakenFiatPair: 'AUDUSD', krakenWsPair: 'AUD/USD', decimals: 5 },
  { symbol: 'USDCAD', name: 'USD / CAD', category: 'FX', instrumentType: 'FOREX', yahooSymbol: 'USDCAD=X', krakenFiatPair: 'USDCAD', krakenWsPair: 'USD/CAD', decimals: 5 },
  { symbol: 'USDCHF', name: 'USD / CHF', category: 'FX', instrumentType: 'FOREX', yahooSymbol: 'USDCHF=X', krakenWsPair: 'USD/CHF', decimals: 5 },
  { symbol: 'EURGBP', name: 'EUR / GBP', category: 'FX', instrumentType: 'FOREX', yahooSymbol: 'EURGBP=X', krakenWsPair: 'EUR/GBP', decimals: 5 },
  { symbol: 'NZDUSD', name: 'NZD / USD', category: 'FX', instrumentType: 'FOREX', yahooSymbol: 'NZDUSD=X', decimals: 5 },
  { symbol: 'BTCUSD', name: 'BTC / USD', category: 'CRYPTO', instrumentType: 'CRYPTO', binanceSymbol: 'BTCUSDT', krakenCryptoPair: 'XBTUSD', krakenWsPair: 'BTC/USD', decimals: 2 },
  { symbol: 'ETHUSD', name: 'ETH / USD', category: 'CRYPTO', instrumentType: 'CRYPTO', binanceSymbol: 'ETHUSDT', krakenCryptoPair: 'ETHUSD', krakenWsPair: 'ETH/USD', decimals: 2 },
  { symbol: 'SOLUSD', name: 'SOL / USD', category: 'CRYPTO', instrumentType: 'CRYPTO', binanceSymbol: 'SOLUSDT', krakenCryptoPair: 'SOLUSD', krakenWsPair: 'SOL/USD', decimals: 2 },
  { symbol: 'XAUUSD', name: 'Gold Futures (GC=F)', category: 'COMMODITY', instrumentType: 'COMMODITY', yahooSymbol: 'GC=F', decimals: 2 },
  { symbol: 'XAGUSD', name: 'Silver Futures (SI=F)', category: 'COMMODITY', instrumentType: 'COMMODITY', yahooSymbol: 'SI=F', decimals: 3 },
  { symbol: 'USOIL', name: 'WTI Crude Oil (CL=F)', category: 'COMMODITY', instrumentType: 'COMMODITY', yahooSymbol: 'CL=F', decimals: 2 },
  { symbol: 'AAPL', name: 'Apple Inc. (AAPL)', category: 'STOCKS', instrumentType: 'STOCKS', yahooSymbol: 'AAPL', decimals: 2 },
  { symbol: 'MSFT', name: 'Microsoft Corp. (MSFT)', category: 'STOCKS', instrumentType: 'STOCKS', yahooSymbol: 'MSFT', decimals: 2 },
  { symbol: 'NVDA', name: 'NVIDIA Corp. (NVDA)', category: 'STOCKS', instrumentType: 'STOCKS', yahooSymbol: 'NVDA', decimals: 2 },
  { symbol: 'TSLA', name: 'Tesla Inc. (TSLA)', category: 'STOCKS', instrumentType: 'STOCKS', yahooSymbol: 'TSLA', decimals: 2 },
  { symbol: 'US500', name: 'S&P 500 Index (^GSPC)', category: 'CFD', instrumentType: 'CFD', yahooSymbol: '^GSPC', decimals: 2 },
  { symbol: 'NAS100', name: 'Nasdaq 100 Index (^NDX)', category: 'CFD', instrumentType: 'CFD', yahooSymbol: '^NDX', decimals: 2 },
];

export type MarketStatus = 'LIVE' | 'DELAYED' | 'MARKET_CLOSED' | 'UNAVAILABLE' | 'OPEN' | 'DELAYED_OR_CLOSED';
export type StreamConnectionStatus = 'LIVE' | 'DELAYED' | 'DISCONNECTED';

export interface MarketDataResult {
  ok: boolean;
  symbol: string;
  instrumentType: AssetDefinition['instrumentType'];
  timeframe: Timeframe;
  candles: Candle[];
  currentPrice: number | null;
  priceChangePct: number | null;
  provider: string;
  marketStatus: MarketStatus;
  streamStatus?: StreamConnectionStatus;
  fetchedAt: string;
  lastBarAt: string | null;
  lastUpdateAt?: string | null;
  latencyMs: number;
  isStale: boolean;
  error?: string;
}

const cache = new Map<string, { expiresAt: number; result: MarketDataResult }>();

const TTL_MS: Record<Timeframe, number> = {
  '1m': 8_000,
  '5m': 20_000,
  '15m': 40_000,
  '30m': 50_000,
  '1h': 60_000,
  '4h': 90_000,
};

export const KRAKEN_INTERVAL: Record<Timeframe, number> = {
  '1m': 1,
  '5m': 5,
  '15m': 15,
  '30m': 30,
  '1h': 60,
  '4h': 240,
};

export const BINANCE_INTERVAL: Record<Timeframe, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '1h': '1h',
  '4h': '4h',
};

const YAHOO_INTERVAL: Record<Timeframe, { interval: string; range: string }> = {
  '1m': { interval: '1m', range: '1d' },
  '5m': { interval: '5m', range: '5d' },
  '15m': { interval: '15m', range: '5d' },
  '30m': { interval: '30m', range: '1mo' },
  '1h': { interval: '1h', range: '1mo' },
  '4h': { interval: '1h', range: '3mo' },
};

const KRAKEN_WS_SUPPORTED_FIAT: Record<string, { rest: string; ws: string }> = {
  EURUSD: { rest: 'EURUSD', ws: 'EUR/USD' },
  GBPUSD: { rest: 'GBPUSD', ws: 'GBP/USD' },
  USDJPY: { rest: 'USDJPY', ws: 'USD/JPY' },
  AUDUSD: { rest: 'AUDUSD', ws: 'AUD/USD' },
  USDCAD: { rest: 'USDCAD', ws: 'USD/CAD' },
  USDCHF: { rest: 'USDCHF', ws: 'USD/CHF' },
  EURGBP: { rest: 'EURGBP', ws: 'EUR/GBP' },
  EURJPY: { rest: 'EURJPY', ws: 'EUR/JPY' },
  EURCAD: { rest: 'EURCAD', ws: 'EUR/CAD' },
  EURCHF: { rest: 'EURCHF', ws: 'EUR/CHF' },
  GBPJPY: { rest: 'GBPJPY', ws: 'GBP/JPY' },
  AUDJPY: { rest: 'AUDJPY', ws: 'AUD/JPY' },
};

const CFD_INDEX_YAHOO_MAP: Record<string, { yahoo: string; name: string }> = {
  US500: { yahoo: '^GSPC', name: 'S&P 500 Index (^GSPC)' },
  SPX500: { yahoo: '^GSPC', name: 'S&P 500 Index (^GSPC)' },
  SP500: { yahoo: '^GSPC', name: 'S&P 500 Index (^GSPC)' },
  NAS100: { yahoo: '^NDX', name: 'Nasdaq 100 Index (^NDX)' },
  USTEC: { yahoo: '^NDX', name: 'Nasdaq 100 Index (^NDX)' },
  NDX100: { yahoo: '^NDX', name: 'Nasdaq 100 Index (^NDX)' },
  US30: { yahoo: '^DJI', name: 'Dow Jones 30 (^DJI)' },
  DJ30: { yahoo: '^DJI', name: 'Dow Jones 30 (^DJI)' },
  UK100: { yahoo: '^FTSE', name: 'FTSE 100 (^FTSE)' },
  FTSE100: { yahoo: '^FTSE', name: 'FTSE 100 (^FTSE)' },
  GER40: { yahoo: '^GDAXI', name: 'DAX 40 (^GDAXI)' },
  DE40: { yahoo: '^GDAXI', name: 'DAX 40 (^GDAXI)' },
  DAX40: { yahoo: '^GDAXI', name: 'DAX 40 (^GDAXI)' },
  JPN225: { yahoo: '^N225', name: 'Nikkei 225 (^N225)' },
  JP225: { yahoo: '^N225', name: 'Nikkei 225 (^N225)' },
};

const COMMODITY_YAHOO_MAP: Record<string, { yahoo: string; decimals: number }> = {
  XAUUSD: { yahoo: 'GC=F', decimals: 2 },
  GOLD: { yahoo: 'GC=F', decimals: 2 },
  XAGUSD: { yahoo: 'SI=F', decimals: 3 },
  SILVER: { yahoo: 'SI=F', decimals: 3 },
  USOIL: { yahoo: 'CL=F', decimals: 2 },
  WTI: { yahoo: 'CL=F', decimals: 2 },
  XTIUSD: { yahoo: 'CL=F', decimals: 2 },
  BRENT: { yahoo: 'BZ=F', decimals: 2 },
  UKOIL: { yahoo: 'BZ=F', decimals: 2 },
  XBRUSD: { yahoo: 'BZ=F', decimals: 2 },
  NATGAS: { yahoo: 'NG=F', decimals: 3 },
  XNGUSD: { yahoo: 'NG=F', decimals: 3 },
};

const KNOWN_STOCK_TICKERS = new Set([
  'AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN', 'GOOGL', 'GOOG', 'META', 'NFLX', 'AMD',
  'INTC', 'SPY', 'QQQ', 'DIA', 'IWM', 'BABA', 'PLTR', 'COIN', 'JPM', 'BAC',
]);

const KNOWN_CRYPTO_BASES = new Set([
  'BTC', 'ETH', 'SOL', 'XRP', 'LTC', 'BCH', 'ADA', 'DOGE', 'BNB', 'DOT',
  'AVAX', 'LINK', 'UNI', 'MATIC', 'POL', 'SHIB', 'TON', 'SUI', 'TRX', 'XLM', 'NEAR', 'ARB', 'OP',
]);

const FX_CODES = new Set(['EUR', 'USD', 'GBP', 'JPY', 'AUD', 'CAD', 'CHF', 'NZD', 'SGD', 'HKD', 'NOK', 'SEK', 'MXN', 'ZAR']);

export function getAssetDefinition(
  symbol: string,
  assetClassHint?: AssetDefinition['instrumentType']
): AssetDefinition {
  const clean = symbol.trim().toUpperCase().replace(/[^A-Z0-9._-]/g, '');
  const withoutSuffix = clean.replace(/-OTC$/i, '').replace(/\.[A-Z0-9_-]+$/i, '');
  const alphaNum = withoutSuffix.replace(/[^A-Z0-9]/g, '');

  const found = SUPPORTED_ASSETS.find(
    (a) => a.symbol === clean || a.symbol === withoutSuffix || a.symbol === alphaNum
  );
  if (found) {
    return clean === found.symbol
      ? found
      : { ...found, symbol: clean, name: `${found.name} (${clean})` };
  }

  if (CFD_INDEX_YAHOO_MAP[alphaNum] || assetClassHint === 'CFD') {
    const mapped = CFD_INDEX_YAHOO_MAP[alphaNum];
    return {
      symbol: clean,
      name: mapped?.name || clean,
      category: 'CFD',
      instrumentType: 'CFD',
      yahooSymbol: mapped?.yahoo || withoutSuffix,
      decimals: 2,
    };
  }

  if (COMMODITY_YAHOO_MAP[alphaNum] || /(XAU|XAG|GOLD|SILVER|OIL|WTI|BRENT|NATGAS)/.test(alphaNum) || assetClassHint === 'COMMODITY') {
    const mapped = COMMODITY_YAHOO_MAP[alphaNum];
    return {
      symbol: clean,
      name: clean,
      category: 'COMMODITY',
      instrumentType: 'COMMODITY',
      yahooSymbol: mapped?.yahoo || withoutSuffix,
      decimals: mapped?.decimals ?? 2,
    };
  }

  const cryptoBase = alphaNum.replace(/(USDT|USD|EUR|BTC)$/i, '');
  const isCrypto =
    assetClassHint === 'CRYPTO' ||
    KNOWN_CRYPTO_BASES.has(alphaNum) ||
    KNOWN_CRYPTO_BASES.has(cryptoBase);
  if (isCrypto) {
    const coin = KNOWN_CRYPTO_BASES.has(alphaNum) ? alphaNum : cryptoBase || alphaNum;
    const krakenRestCoin = coin === 'BTC' ? 'XBT' : coin;
    return {
      symbol: clean,
      name: `${coin} / USD`,
      category: 'CRYPTO',
      instrumentType: 'CRYPTO',
      binanceSymbol: `${coin}USDT`,
      krakenCryptoPair: `${krakenRestCoin}USD`,
      krakenWsPair: `${coin}/USD`,
      decimals: coin === 'DOGE' || coin === 'XRP' || coin === 'ADA' || coin === 'SHIB' || coin === 'TRX' ? 4 : 2,
    };
  }

  const looksLikeFxPair =
    alphaNum.length === 6 &&
    FX_CODES.has(alphaNum.slice(0, 3)) &&
    FX_CODES.has(alphaNum.slice(3, 6));
  const isStock =
    assetClassHint === 'STOCKS' ||
    (!looksLikeFxPair && (KNOWN_STOCK_TICKERS.has(alphaNum) || clean.endsWith('.US')));
  if (isStock) {
    return {
      symbol: clean,
      name: clean,
      category: 'STOCKS',
      instrumentType: 'STOCKS',
      yahooSymbol: withoutSuffix,
      decimals: 2,
    };
  }

  const krakenFx = KRAKEN_WS_SUPPORTED_FIAT[alphaNum];
  return {
    symbol: clean,
    name: clean,
    category: 'FX',
    instrumentType: 'FOREX',
    yahooSymbol: `${alphaNum}=X`,
    krakenFiatPair: krakenFx?.rest,
    krakenWsPair: krakenFx?.ws,
    decimals: alphaNum.includes('JPY') ? 3 : 5,
  };
}

export function aggregateCandlesToInterval(candles: Candle[], intervalSeconds: number): Candle[] {
  if (candles.length === 0 || intervalSeconds <= 0) return [];
  const buckets = new Map<number, Candle>();
  for (const c of candles) {
    if (!Number.isFinite(c.time) || !Number.isFinite(c.close) || c.close <= 0) continue;
    const bucket = Math.floor(c.time / intervalSeconds) * intervalSeconds;
    const existing = buckets.get(bucket);
    if (!existing) {
      buckets.set(bucket, {
        time: bucket,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: Number(c.volume || 0),
      });
    } else {
      existing.high = Math.max(existing.high, c.high);
      existing.low = Math.min(existing.low, c.low);
      existing.close = c.close;
      existing.volume = Number((existing.volume + (c.volume || 0)).toFixed(6));
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

export interface YahooChartLiveSnapshot {
  candles: Candle[];
  regularMarketPrice: number | null;
  regularMarketTime: number | null;
  marketState: string | null;
}

export async function fetchYahooChartSnapshot(
  yahooSymbol: string,
  timeframe: Timeframe,
  limit: number
): Promise<YahooChartLiveSnapshot> {
  const cfg = YAHOO_INTERVAL[timeframe];
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=${cfg.interval}&range=${cfg.range}`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(6500),
    headers: { 'User-Agent': 'NovaTradeAI/1.0' },
  });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const payload = (await res.json()) as {
    chart?: {
      result?: Array<{
        meta?: {
          regularMarketPrice?: number;
          regularMarketTime?: number;
          marketState?: string;
        };
        timestamp?: number[];
        indicators?: {
          quote?: Array<{
            open?: Array<number | null>;
            high?: Array<number | null>;
            low?: Array<number | null>;
            close?: Array<number | null>;
            volume?: Array<number | null>;
          }>;
        };
      }>;
    };
  };
  const result = payload.chart?.result?.[0];
  const timestamps = result?.timestamp || [];
  const quote = result?.indicators?.quote?.[0];
  if (!quote || timestamps.length < 10) throw new Error('Yahoo returned insufficient candles');

  let candles: Candle[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const o = quote.open?.[i];
    const h = quote.high?.[i];
    const l = quote.low?.[i];
    const c = quote.close?.[i];
    if (o != null && h != null && l != null && c != null && c > 0) {
      candles.push({
        time: Number(timestamps[i]),
        open: Number(o),
        high: Number(h),
        low: Number(l),
        close: Number(c),
        volume: Number(quote.volume?.[i] ?? 0),
      });
    }
  }
  if (timeframe === '4h') {
    candles = aggregateCandlesToInterval(candles, TIMEFRAME_SECONDS_MAP['4h']);
  }
  if (candles.length < 10) throw new Error('Yahoo returned insufficient valid bars');

  const meta = result?.meta;
  const regPrice =
    typeof meta?.regularMarketPrice === 'number' && Number.isFinite(meta.regularMarketPrice) && meta.regularMarketPrice > 0
      ? meta.regularMarketPrice
      : null;
  const regTime =
    typeof meta?.regularMarketTime === 'number' && Number.isFinite(meta.regularMarketTime) && meta.regularMarketTime > 0
      ? Math.floor(meta.regularMarketTime)
      : null;

  return {
    candles: candles.slice(-limit),
    regularMarketPrice: regPrice,
    regularMarketTime: regTime,
    marketState: typeof meta?.marketState === 'string' ? meta.marketState : null,
  };
}

export async function fetchYahooCandles(yahooSymbol: string, timeframe: Timeframe, limit: number): Promise<Candle[]> {
  const snap = await fetchYahooChartSnapshot(yahooSymbol, timeframe, limit);
  return snap.candles;
}

export async function fetchKrakenCandles(pair: string, timeframe: Timeframe, limit: number): Promise<Candle[]> {
  const interval = KRAKEN_INTERVAL[timeframe];
  const url = `https://api.kraken.com/0/public/OHLC?pair=${encodeURIComponent(pair)}&interval=${interval}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(6500) });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const payload = (await res.json()) as { error?: string[]; result?: Record<string, unknown> };
  if (payload.error && payload.error.length > 0) {
    throw new Error(`Kraken API: ${payload.error.join(', ')}`);
  }
  const resultObj = payload.result || {};
  const dataKey = Object.keys(resultObj).find((k) => k !== 'last');
  if (!dataKey || !Array.isArray(resultObj[dataKey])) {
    throw new Error('Kraken returned empty OHLC series');
  }
  const rows = resultObj[dataKey] as Array<[number, string, string, string, string, string, string, number]>;
  const candles: Candle[] = rows
    .map((r) => ({
      time: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[6] || 0),
    }))
    .filter((c) => Number.isFinite(c.open) && Number.isFinite(c.close) && c.close > 0);
  if (candles.length < 10) throw new Error('Kraken returned insufficient candles');
  return candles.slice(-limit);
}

export async function fetchBinanceCandles(symbol: string, timeframe: Timeframe, limit: number): Promise<Candle[]> {
  const interval = BINANCE_INTERVAL[timeframe];
  const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${Math.min(limit, 1000)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(6500) });
  if (!res.ok) throw new Error(`Binance HTTP ${res.status}`);
  const rows = (await res.json()) as Array<[number, string, string, string, string, string]>;
  if (!Array.isArray(rows) || rows.length < 10) throw new Error('Binance returned insufficient candles');
  return rows.map((r) => ({
    time: Math.floor(Number(r[0]) / 1000),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[5] || 0),
  }));
}

const iqMarketHealthCache = new Map<string, { ready: boolean; expiresAt: number }>();
const iqMarketHealthInflight = new Map<string, Promise<boolean>>();

function getIqMarketHealthTtlMs(): number {
  const raw = process.env.IQ_CONNECTOR_MARKETDATA_HEALTH_TTL_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 120_000) {
      return parsed;
    }
  }
  return 30_000;
}

export function resetIqMarketDataHealthCache(url?: string): void {
  if (url) {
    const normalized = url.trim().replace(/\/+$/, '');
    iqMarketHealthCache.delete(normalized);
  } else {
    iqMarketHealthCache.clear();
  }
}

async function isIqConnectorReadyForMarketData(url: string): Promise<boolean> {
  const snap = getIqConnectorCoordinatorSnapshot(url);
  if (
    snap.cooldownActive ||
    snap.phase === 'cooldown' ||
    snap.phase === 'half_open_probe' ||
    (snap.phase === 'recovering' && snap.recoverySuccessesRemaining > 1)
  ) {
    iqMarketHealthCache.delete(url);
    return false;
  }

  const cached = iqMarketHealthCache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.ready;
  }

  const existing = iqMarketHealthInflight.get(url);
  if (existing) {
    return existing;
  }

  const probe = (async (): Promise<boolean> => {
    const ttlMs = getIqMarketHealthTtlMs();
    try {
      const headers: Record<string, string> = { 'x-iq-mode': 'AUTO' };
      const token = (process.env.IQ_CONNECTOR_TOKEN || '').trim();
      if (token) {
        headers['x-connector-token'] = token;
      }
      return await runWithIqConnectorCoordinator(
        url,
        '/health',
        {
          callerClass: 'background',
          isHealthProbe: true,
          onRateLimited: () => iqMarketHealthCache.delete(url),
        },
        async () => {
          const healthRes = await fetch(`${url}/health`, {
            headers,
            signal: AbortSignal.timeout(3000),
          });
          if (healthRes.status === 429) {
            return {
              httpStatus: 429,
              retryAfterHeader: healthRes.headers.get('retry-after'),
            };
          }
          if (!healthRes.ok) {
            if (ttlMs > 0) iqMarketHealthCache.set(url, { ready: false, expiresAt: Date.now() + ttlMs });
            return {
              httpStatus: healthRes.status,
              isTransientGatewayError: healthRes.status >= 502 && healthRes.status <= 504,
              value: false,
            };
          }
          const contentType = (healthRes.headers.get('content-type') || '').toLowerCase();
          if (!contentType.includes('application/json')) {
            if (ttlMs > 0) iqMarketHealthCache.set(url, { ready: false, expiresAt: Date.now() + ttlMs });
            return {
              httpStatus: healthRes.status,
              isTransientGatewayError: true,
              value: false,
            };
          }
          const health = (await healthRes.json()) as {
            connected?: boolean;
            busy?: boolean;
            connectInFlight?: boolean;
          };
          const ready = Boolean(health.connected && !health.busy && !health.connectInFlight);
          if (ttlMs > 0) {
            iqMarketHealthCache.set(url, { ready, expiresAt: Date.now() + ttlMs });
          }
          return {
            httpStatus: healthRes.status,
            value: ready,
          };
        }
      );
    } catch (err) {
      if (err instanceof IqConnectorRateLimitError) {
        iqMarketHealthCache.delete(url);
        return false;
      }
      if (ttlMs > 0) iqMarketHealthCache.set(url, { ready: false, expiresAt: Date.now() + ttlMs });
      return false;
    }
  })().finally(() => {
    if (iqMarketHealthInflight.get(url) === probe) {
      iqMarketHealthInflight.delete(url);
    }
  });

  iqMarketHealthInflight.set(url, probe);
  return probe;
}

export async function fetchIqConnectorCandles(
  symbol: string,
  timeframe: Timeframe,
  limit: number
): Promise<Candle[] | null> {
  const cfg = parseIqConnectorConfig();
  if (!cfg.urlValid || !cfg.url) return null;

  // Never trigger an unsolicited broker connect, spam /health, or contend with an active 429 cooldown from background market-data fallbacks
  const ready = await isIqConnectorReadyForMarketData(cfg.url);
  if (!ready || getIqConnectorCooldown(cfg.url)) {
    return null;
  }

  const cleanSymbol = symbol.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-iq-mode': 'AUTO',
  };
  const token = (process.env.IQ_CONNECTOR_TOKEN || '').trim();
  if (token) {
    headers['x-connector-token'] = token;
  }
  try {
    return await runWithIqConnectorCoordinator(
      cfg.url,
      '/candles',
      {
        callerClass: 'background',
        onRateLimited: () => iqMarketHealthCache.delete(cfg.url!),
      },
      async () => {
        const res = await fetch(`${cfg.url}/candles`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ symbol: cleanSymbol, interval: TIMEFRAME_SECONDS_MAP[timeframe], count: limit }),
          signal: AbortSignal.timeout(10000),
        });
        if (res.status === 429) {
          return {
            httpStatus: 429,
            retryAfterHeader: res.headers.get('retry-after'),
          };
        }
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (!res.ok || !contentType.includes('application/json')) {
          return {
            httpStatus: res.status,
            isTransientGatewayError: res.status >= 502 && res.status <= 504,
            value: null,
          };
        }
        const data = (await res.json()) as { candles?: Candle[] };
        if (!Array.isArray(data.candles) || data.candles.length === 0) {
          return {
            httpStatus: res.status,
            value: null,
          };
        }
        return {
          httpStatus: res.status,
          value: data.candles,
        };
      }
    );
  } catch (err) {
    if (err instanceof IqConnectorRateLimitError) {
      iqMarketHealthCache.delete(cfg.url);
      return null;
    }
    throw err;
  }
}

export function evaluateMarketSession(instrumentType: AssetDefinition['instrumentType'], date = new Date()): MarketStatus {
  if (instrumentType === 'CRYPTO') {
    return 'OPEN';
  }
  const day = date.getUTCDay(); // 0 = Sun, 6 = Sat
  const hour = date.getUTCHours();
  const minute = date.getUTCMinutes();
  const totalMin = hour * 60 + minute;

  // Weekend checks
  if (day === 6) {
    return 'MARKET_CLOSED';
  }
  if (day === 0 && totalMin < 22 * 60) {
    return 'MARKET_CLOSED'; // Sunday before 22:00 UTC
  }
  if (day === 5 && totalMin >= 21 * 60) {
    return 'MARKET_CLOSED'; // Friday after 21:00 UTC
  }

  if (instrumentType === 'STOCKS') {
    // NYSE hours: 13:30 UTC to 21:00 UTC (09:30 - 16:00 ET)
    if (totalMin < 13 * 60 + 30 || totalMin >= 21 * 60) {
      return 'MARKET_CLOSED';
    }
  }

  if (instrumentType === 'COMMODITY') {
    // Daily maintenance break: 21:00 to 22:00 UTC Mon-Fri
    if (totalMin >= 21 * 60 && totalMin < 22 * 60) {
      return 'MARKET_CLOSED';
    }
  }

  return 'OPEN';
}

export function normalizeStreamStatus(marketStatus: MarketStatus, ok = true): StreamConnectionStatus {
  if (!ok || marketStatus === 'UNAVAILABLE') return 'DISCONNECTED';
  if (marketStatus === 'LIVE' || marketStatus === 'OPEN') return 'LIVE';
  return 'DELAYED';
}

export async function fetchMarketCandles(
  symbol: string,
  timeframe: Timeframe = '1m',
  limit = 160,
  bypassCache = false,
  assetClassHint?: AssetDefinition['instrumentType']
): Promise<MarketDataResult> {
  const asset = getAssetDefinition(symbol, assetClassHint);
  const key = `${asset.symbol}:${asset.instrumentType}:${timeframe}:${limit}`;
  const now = Date.now();

  if (!bypassCache) {
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
  }

  const started = Date.now();
  const errors: string[] = [];

  const attempt = async (providerName: string, loader: () => Promise<Candle[]>): Promise<MarketDataResult | null> => {
    try {
      const candles = await loader();
      const latest = candles[candles.length - 1];
      const first = candles[0];
      const changePct = first && first.close > 0 ? ((latest.close - first.close) / first.close) * 100 : 0;
      const nowEpoch = Math.floor(Date.now() / 1000);
      const ageSeconds = nowEpoch - latest.time;
      const maxStale =
        timeframe === '1m'
          ? 300
          : timeframe === '5m'
            ? 900
            : timeframe === '15m'
              ? 2700
              : timeframe === '30m'
                ? 5400
                : timeframe === '1h'
                  ? 7200
                  : 28800;

      const currentDate = new Date();
      const sessionStatus = evaluateMarketSession(asset.instrumentType, currentDate);

      let marketStatus: MarketStatus = sessionStatus;
      if (sessionStatus === 'OPEN') {
        if (ageSeconds > maxStale * 3) {
          marketStatus = 'MARKET_CLOSED';
        } else if (ageSeconds > maxStale) {
          marketStatus = 'DELAYED';
        } else {
          marketStatus = 'LIVE';
        }
      }
      const isStale = marketStatus !== 'LIVE';
      const nowIso = new Date().toISOString();

      const result: MarketDataResult = {
        ok: true,
        symbol: asset.symbol,
        instrumentType: asset.instrumentType,
        timeframe,
        candles,
        currentPrice: latest.close,
        priceChangePct: Number(changePct.toFixed(4)),
        provider: providerName,
        marketStatus,
        streamStatus: normalizeStreamStatus(marketStatus, true),
        fetchedAt: nowIso,
        lastUpdateAt: nowIso,
        lastBarAt: new Date(latest.time * 1000).toISOString(),
        latencyMs: Date.now() - started,
        isStale,
      };
      cache.set(key, { expiresAt: now + TTL_MS[timeframe], result });
      return result;
    } catch (err) {
      errors.push(`${providerName}: ${err instanceof Error ? err.message : 'unavailable'}`);
      return null;
    }
  };

  // Strict asset-class separation: Forex/Stocks/Commodities NEVER fall back to Crypto data.
  if (asset.instrumentType === 'FOREX') {
    if (asset.yahooSymbol) {
      const yahooFx = await attempt('Yahoo Finance FX (Currency Feed)', () => fetchYahooCandles(asset.yahooSymbol!, timeframe, limit));
      if (yahooFx) return yahooFx;
    }
    if (asset.krakenFiatPair) {
      const krakenFx = await attempt('Kraken Spot Fiat FX', () => fetchKrakenCandles(asset.krakenFiatPair!, timeframe, limit));
      if (krakenFx) return krakenFx;
    }
  } else if (asset.instrumentType === 'CRYPTO') {
    if (asset.binanceSymbol) {
      const binance = await attempt('Binance Spot Klines (Crypto)', () => fetchBinanceCandles(asset.binanceSymbol!, timeframe, limit));
      if (binance) return binance;
    }
    if (asset.krakenCryptoPair) {
      const krakenCrypto = await attempt('Kraken Spot Crypto OHLC', () => fetchKrakenCandles(asset.krakenCryptoPair!, timeframe, limit));
      if (krakenCrypto) return krakenCrypto;
    }
  } else if (asset.instrumentType === 'COMMODITY') {
    if (asset.yahooSymbol) {
      const yahooCmd = await attempt('Yahoo Finance Commodity Futures', () => fetchYahooCandles(asset.yahooSymbol!, timeframe, limit));
      if (yahooCmd) return yahooCmd;
    }
  } else if (asset.instrumentType === 'STOCKS' || asset.instrumentType === 'CFD') {
    if (asset.yahooSymbol) {
      const label = asset.instrumentType === 'STOCKS' ? 'Yahoo Finance Equities Feed' : 'Yahoo Finance Index Feed';
      const yahooEq = await attempt(label, () => fetchYahooCandles(asset.yahooSymbol!, timeframe, limit));
      if (yahooEq) return yahooEq;
    }
  }

  const iqCfg = parseIqConnectorConfig();
  if (iqCfg.urlValid && iqCfg.url) {
    const iq = await attempt('IQ Option Live Connector', async () => {
      const c = await fetchIqConnectorCandles(asset.symbol, timeframe, limit);
      if (!c) throw new Error('IQ Connector returned no candles');
      return c;
    });
    if (iq) return iq;
  }

  const nowIso = new Date().toISOString();
  return {
    ok: false,
    symbol: asset.symbol,
    instrumentType: asset.instrumentType,
    timeframe,
    candles: [],
    currentPrice: null,
    priceChangePct: null,
    provider: 'unavailable',
    marketStatus: 'UNAVAILABLE',
    streamStatus: 'DISCONNECTED',
    fetchedAt: nowIso,
    lastUpdateAt: nowIso,
    lastBarAt: null,
    latencyMs: Date.now() - started,
    isStale: true,
    error: errors.join(' | ') || `No verified ${asset.instrumentType} market-data provider available for ${asset.symbol}.`,
  };
}

export async function getMarketDataProviderStatus() {
  const sample = await fetchMarketCandles('EURUSD', '1m', 40);
  const crypto = await fetchMarketCandles('BTCUSD', '1m', 40);
  const iqCfg = parseIqConnectorConfig();
  return {
    fxAvailable: sample.ok,
    fxProvider: sample.provider,
    fxPrice: sample.currentPrice,
    fxMarketStatus: sample.marketStatus,
    cryptoAvailable: crypto.ok,
    cryptoProvider: crypto.provider,
    cryptoPrice: crypto.currentPrice,
    iqConnectorConfigured: iqCfg.configured,
    iqConnectorUrlValid: iqCfg.urlValid,
    binaryOptionsAvailable: false,
    binaryOptionsNote: 'Binary options instruments are only enabled when an authorised/connected broker feed confirms open contracts.',
    checkedAt: new Date().toISOString(),
  };
}
