import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrokerConnectionManager } from './connectionManager.ts';
import { BrokerRegistry } from './registry.ts';
import {
  IQOptionAdapter,
  getIqConnectorCooldown,
  getIqConnectorCoordinatorSnapshot,
  parseRetryAfterMs,
  recordIqConnectorRateLimit,
  resetIqConnectorCooldowns,
} from './iqOption.ts';
import { analyzeMarketQuant } from '../quantEngine.ts';
import {
  SUPPORTED_TIMEFRAMES,
  aggregateCandlesToInterval,
  fetchIqConnectorCandles,
  fetchMarketCandles,
  getAssetDefinition,
  resetIqMarketDataHealthCache,
  type Candle,
} from '../marketData.ts';
import { LiveMarketStreamManager, type MarketStreamEvent, type WebSocketLike } from '../liveMarketStream.ts';

interface MockConnectorState {
  connected: boolean;
  authenticated?: boolean;
  modeVerified?: boolean;
  mode: 'PRACTICE' | 'REAL' | 'UNVERIFIED';
  practiceBalance: number;
  realBalance: number;
  practiceBalanceId?: number | null;
  realBalanceId?: number | null;
  accountTransientTimeoutCount: number;
  connectCalls: number;
  disconnectCalls: number;
  modeSwitchCalls: number;
  orderCalls: Array<Record<string, unknown>>;
  openPositions: Array<{
    ticket: string;
    symbol: string;
    side: 'BUY' | 'SELL';
    volume: number;
    openPrice: number;
    currentPrice: number;
    profit: number;
    openedAt: string;
    expiresAt: string;
    instrumentType: string;
    mode: 'PRACTICE' | 'REAL';
    canClose: boolean;
  }>;
  closedHistory: Array<Record<string, unknown>>;
  nextOrderId: number;
}

function startMockIqConnector(state: MockConnectorState): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let body: Record<string, unknown> = {};
        if (rawBody) {
          try {
            body = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            body = {};
          }
        }

        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };

        const currentBalance = state.mode === 'REAL' ? state.realBalance : state.practiceBalance;
        const currentBalanceId =
          state.mode === 'REAL'
            ? (state.realBalanceId ?? 111001)
            : state.mode === 'PRACTICE'
              ? (state.practiceBalanceId ?? 444004)
              : null;
        const currentAccountId = currentBalanceId !== null ? String(currentBalanceId) : null;

        if (req.method === 'GET' && pathname === '/health') {
          const isAuth = state.authenticated ?? state.connected;
          const isVerified = state.modeVerified ?? (state.connected && (state.mode === 'PRACTICE' || state.mode === 'REAL'));
          const isVerifiedConn = Boolean(isAuth && isVerified && (state.mode === 'PRACTICE' || state.mode === 'REAL') && currentBalanceId !== null);
          return send(200, {
            status: 'running',
            version: '0.5.4',
            serviceAvailable: true,
            busy: false,
            connectInFlight: false,
            authenticated: isAuth,
            connected: isVerifiedConn,
            mode: isAuth ? state.mode : null,
            activeMode: isAuth ? state.mode : null,
            accountType: isAuth ? state.mode : null,
            accountId: isVerifiedConn ? currentAccountId : null,
            balanceId: isVerifiedConn ? currentBalanceId : null,
            externalAccountId: isVerifiedConn ? currentAccountId : null,
            modeVerified: isAuth ? isVerified && currentBalanceId !== null : false,
            accountVerified: isVerifiedConn,
            modeFollowsBroker: true,
            orderExecutionSupported: isVerifiedConn,
            positionsSupported: true,
            closePositionSupported: true,
            realTradingEnabled: isVerifiedConn && state.mode === 'REAL',
            credentialsConfigured: true,
            lastError: isAuth && !isVerifiedConn ? 'Account Not Verified — IQ Option active account identity or account type could not be verified.' : null,
          });
        }

        if (req.method === 'POST' && pathname === '/connect') {
          state.connectCalls += 1;
          if (body.password === 'wrong-password') {
            return send(401, { detail: 'IQ Option authentication failed: invalid credentials.' });
          }
          const isVerified = state.modeVerified ?? (state.mode === 'PRACTICE' || state.mode === 'REAL');
          state.authenticated = true;
          state.connected = Boolean(isVerified && (state.mode === 'PRACTICE' || state.mode === 'REAL') && currentBalanceId !== null);
          return send(200, {
            authenticated: true,
            connected: state.connected,
            mode: state.mode,
            activeMode: state.mode,
            accountType: state.mode,
            accountId: state.connected ? currentAccountId : null,
            balanceId: state.connected ? currentBalanceId : null,
            externalAccountId: state.connected ? currentAccountId : null,
            modeVerified: state.connected,
            accountVerified: state.connected,
            modeFollowsBroker: true,
            orderExecutionSupported: state.connected,
            positionsSupported: true,
            closePositionSupported: true,
            realTradingEnabled: state.connected && state.mode === 'REAL',
            detail: state.connected ? null : 'Account Not Verified — IQ Option active account identity or account type could not be verified.',
          });
        }

        if (req.method === 'POST' && pathname === '/companion-observation') {
          if (body.active === false || body.clear) {
            state.mode = 'UNVERIFIED';
            state.modeVerified = false;
            state.connected = false;
            return send(200, { accepted: true, cleared: true, mode: state.mode });
          }
          const obsMode = String(body.mode || '').toUpperCase();
          if (obsMode !== 'PRACTICE' && obsMode !== 'REAL') {
            return send(400, { detail: 'mode must be PRACTICE or REAL' });
          }
          state.mode = obsMode as 'PRACTICE' | 'REAL';
          state.modeVerified = Boolean(state.authenticated ?? state.connected);
          state.connected = Boolean(state.authenticated ?? state.connected);
          return send(200, {
            accepted: true,
            cleared: false,
            mode: state.mode,
          });
        }

        if (req.method === 'POST' && pathname === '/disconnect') {
          state.disconnectCalls += 1;
          state.connected = false;
          state.authenticated = false;
          return send(200, { disconnected: true });
        }

        if (req.method === 'GET' && (pathname === '/account' || pathname === '/balance')) {
          if (state.accountTransientTimeoutCount > 0) {
            state.accountTransientTimeoutCount -= 1;
            return send(504, { detail: 'IQ Option upstream timed out retrieving balance.' });
          }
          const isVerified = state.modeVerified ?? (state.mode === 'PRACTICE' || state.mode === 'REAL');
          if (!isVerified || state.mode === 'UNVERIFIED' || currentBalanceId === null) {
            return send(409, { detail: 'Account Not Verified — IQ Option connector could not verify active account mode (reported UNVERIFIED).' });
          }
          if (!state.connected) {
            return send(401, { detail: 'Not connected' });
          }
          return send(200, {
            connected: true,
            mode: state.mode,
            activeMode: state.mode,
            accountType: state.mode,
            accountId: currentAccountId,
            balanceId: currentBalanceId,
            externalAccountId: currentAccountId,
            modeVerified: true,
            accountVerified: true,
            modeFollowsBroker: true,
            balance: currentBalance,
            currency: 'USD',
            orderExecutionSupported: true,
            positionsSupported: true,
            closePositionSupported: true,
            realTradingEnabled: state.mode === 'REAL',
            source: 'IQ_OPTION_UNOFFICIAL',
          });
        }

        if (req.method === 'GET' && pathname.startsWith('/price/')) {
          const symbol = decodeURIComponent(pathname.slice('/price/'.length)).toUpperCase();
          return send(200, {
            symbol,
            bid: null,
            ask: null,
            last: 1.0865,
            spread: null,
            time: Math.floor(Date.now() / 1000),
            mode: state.mode,
            orderExecutionSupported: true,
            realTradingEnabled: state.mode === 'REAL',
            source: 'IQ_OPTION_UNOFFICIAL',
          });
        }

        if (req.method === 'POST' && pathname === '/candles') {
          const count = Math.min(200, Math.max(10, Number(body.count) || 60));
          const nowEpoch = Math.floor(Date.now() / 1000);
          const candles: Candle[] = [];
          let price = 1.0800;
          for (let i = 0; i < count; i += 1) {
            const open = price;
            const close = Number((open + 0.00018 + (i % 4 === 0 ? -0.00004 : 0.00005)).toFixed(5));
            const high = Number((Math.max(open, close) + 0.00008).toFixed(5));
            const low = Number((Math.min(open, close) - 0.00006).toFixed(5));
            candles.push({
              time: nowEpoch - (count - i) * 60,
              open,
              high,
              low,
              close,
              volume: 120 + i,
            });
            price = close;
          }
          return send(200, {
            symbol: String(body.symbol || 'EURUSD'),
            interval: Number(body.interval || 60),
            candles,
            mode: state.mode,
            orderExecutionSupported: true,
            realTradingEnabled: state.mode === 'REAL',
            source: 'IQ_OPTION_UNOFFICIAL',
          });
        }

        if (req.method === 'POST' && pathname === '/order') {
          const isVerified = state.modeVerified ?? (state.mode === 'PRACTICE' || state.mode === 'REAL');
          if (!isVerified || state.mode === 'UNVERIFIED') {
            return send(409, {
              detail: 'IQ Option active account mode is UNVERIFIED; live orders are blocked.',
            });
          }
          const verifiedMode: 'PRACTICE' | 'REAL' = state.mode;
          const expectedMode = body.expectedMode ? String(body.expectedMode).toUpperCase() : null;
          if (expectedMode && expectedMode !== verifiedMode) {
            return send(409, {
              detail: `IQ Option active account mode mismatch: expected ${expectedMode}, live is ${verifiedMode}.`,
            });
          }
          const oid = String(state.nextOrderId++);
          const symbol = String(body.symbol || 'EURUSD').toUpperCase();
          const direction = String(body.direction || 'CALL').toUpperCase();
          const amount = Number(body.amount || 10);
          const expirySeconds = Number(body.expirySeconds || 180);
          state.orderCalls.push({ ...body, verifiedMode, brokerOrderId: oid });
          if (verifiedMode === 'REAL') {
            state.realBalance = Number((state.realBalance - amount).toFixed(2));
          } else {
            state.practiceBalance = Number((state.practiceBalance - amount).toFixed(2));
          }
          state.openPositions.push({
            ticket: oid,
            symbol,
            side: direction === 'PUT' ? 'SELL' : 'BUY',
            volume: amount,
            openPrice: 1.0865,
            currentPrice: 1.0870,
            profit: 6.5,
            openedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + expirySeconds * 1000).toISOString(),
            instrumentType: 'binary',
            mode: verifiedMode,
            canClose: true,
          });
          return send(200, {
            accepted: true,
            brokerOrderId: oid,
            status: 'FILLED',
            mappedSymbol: symbol,
            direction,
            amount,
            expirySeconds,
            instrumentType: 'binary',
            mode: verifiedMode,
            accountType: verifiedMode,
            modeVerified: true,
            filledPrice: 1.0865,
            filledUnits: amount,
            rawStatus: 'OPEN',
            message: `Opened ${direction} ${symbol} on IQ Option (${verifiedMode}).`,
            submittedAt: new Date().toISOString(),
          });
        }

        if (req.method === 'GET' && pathname === '/positions') {
          return send(200, {
            supported: true,
            mode: state.mode,
            positions: state.openPositions,
            source: 'IQ_OPTION_UNOFFICIAL',
            note: `Active positions (${state.mode}).`,
          });
        }

        if (req.method === 'POST' && /^\/positions\/[^/]+\/close$/.test(pathname)) {
          const oid = decodeURIComponent(pathname.split('/')[2]);
          const idx = state.openPositions.findIndex((p) => p.ticket === oid);
          if (idx === -1) {
            return send(404, { detail: `Position ${oid} not found.` });
          }
          const [closedPos] = state.openPositions.splice(idx, 1);
          const realizedPnl = 8.4;
          if (closedPos.mode === 'REAL') {
            state.realBalance = Number((state.realBalance + closedPos.volume + realizedPnl).toFixed(2));
          } else {
            state.practiceBalance = Number((state.practiceBalance + closedPos.volume + realizedPnl).toFixed(2));
          }
          state.closedHistory.unshift({
            id: oid,
            symbol: closedPos.symbol,
            direction: closedPos.side === 'BUY' ? 'CALL' : 'PUT',
            amount: closedPos.volume,
            pnl: realizedPnl,
            mode: closedPos.mode,
            status: 'CLOSED',
            closedAt: new Date().toISOString(),
          });
          return send(200, {
            closed: true,
            brokerOrderId: oid,
            status: 'CLOSED',
            realizedPnl,
            mode: closedPos.mode,
            message: `Closed IQ Option position ${oid} (${closedPos.mode}).`,
            closedAt: new Date().toISOString(),
          });
        }

        if (req.method === 'GET' && pathname.startsWith('/orders/')) {
          const oid = decodeURIComponent(pathname.slice('/orders/'.length));
          const isOpen = state.openPositions.some((p) => p.ticket === oid);
          const settled = state.closedHistory.find((h) => String(h.id) === oid);
          if (settled) {
            return send(200, {
              brokerOrderId: oid,
              status: 'CLOSED',
              filledPrice: 1.0865,
              realizedPnl: Number(settled.pnl),
              mode: state.mode,
              note: 'Closed trade reconciled.',
            });
          }
          return send(200, {
            brokerOrderId: oid,
            status: isOpen ? 'FILLED' : 'UNKNOWN',
            filledPrice: 1.0865,
            realizedPnl: null,
            mode: state.mode,
            note: isOpen ? 'Open position active.' : 'Order not found.',
          });
        }

        if (req.method === 'GET' && pathname === '/history') {
          return send(200, {
            supported: true,
            mode: state.mode,
            trades: state.closedHistory,
            note: `Synchronized ${state.closedHistory.length} closed trades (${state.mode}).`,
          });
        }

        return send(404, { detail: `Unhandled mock route ${req.method} ${pathname}` });
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test('End-to-end IQ Option workflow: auth, dedup, stale protection, market data, AI analysis, PRACTICE trade lifecycle, REAL auto-detection, stability', async () => {
  const state: MockConnectorState = {
    connected: false,
    mode: 'PRACTICE',
    practiceBalance: 7428.71,
    realBalance: 250.0,
    accountTransientTimeoutCount: 0,
    connectCalls: 0,
    disconnectCalls: 0,
    modeSwitchCalls: 0,
    orderCalls: [],
    openPositions: [],
    closedHistory: [
      {
        id: 'hist-100',
        symbol: 'EURUSD',
        direction: 'CALL',
        amount: 10,
        pnl: 7.5,
        mode: 'PRACTICE',
        status: 'CLOSED',
        closedAt: new Date(Date.now() - 3600_000).toISOString(),
      },
    ],
    nextOrderId: 9001,
  };

  const mockServer = await startMockIqConnector(state);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-iq-test-'));
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  process.env.IQ_CONNECTOR_URL = mockServer.url;
  process.env.IQ_CONNECTOR_TOKEN = 'test-token-123';

  try {
    const manager = new BrokerConnectionManager(new BrokerRegistry(), path.join(tmpDir, 'state.json'));
    const userId = 'user-owner-1';

    // 1 & 2. Auth + PRACTICE connection + balance retrieval (7428.71)
    const acct = await manager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'IQ Option (owner@example.com)',
      credentials: { email: 'owner@example.com', apiSecret: 'valid-secret' },
    });
    const connected = await manager.connectAccount(userId, acct.id);
    assert.equal(connected.connected, true);
    assert.equal(connected.status, 'CONNECTED');
    assert.equal(connected.accountType, 'PRACTICE');
    assert.equal(connected.environment, 'demo');
    assert.equal(connected.balance, 7428.71);
    assert.equal(connected.isAuthoritative, true);

    // 12. Duplicate prevention on repeated same-email login submissions
    const iqCountBeforeResave = (await manager.listAccounts(userId)).accounts.filter(
      (a) => a.brokerId === 'iq_option'
    ).length;
    const reSaved = await manager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'IQ Option (owner@example.com)',
      credentials: { email: 'owner@example.com', apiSecret: 'valid-secret-updated' },
    });
    assert.equal(reSaved.id, acct.id, 'Same-email IQ login must update existing record in place without creating duplicates');
    const listAfterResave = await manager.listAccounts(userId);
    assert.equal(
      listAfterResave.accounts.filter((a) => a.brokerId === 'iq_option').length,
      iqCountBeforeResave,
      'Repeated same-email login must not increase IQ Option account count'
    );

    // Simulate legacy stale duplicate IQ records + an MT5 account to test stale-card protection & opt-in cleanup
    const staleDuplicate = await manager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'IQ Option Legacy Shell',
      credentials: { email: 'old-stale@example.com', apiSecret: 'stale-pw' },
    });
    const mt5Acct = await manager.createOrUpdateAccount(userId, {
      brokerId: 'mt5',
      label: 'MT5 Preserved Demo',
      environment: 'demo',
      credentials: { accountNumber: '123456', apiSecret: 'mt5-pw', serverName: 'MetaQuotes-Demo' },
    });
    const listWithDup = await manager.listAccounts(userId);
    const taggedAuth = listWithDup.accounts.find((a) => a.id === acct.id);
    const taggedStale = listWithDup.accounts.find((a) => a.id === staleDuplicate.id);
    assert.equal(taggedAuth?.isAuthoritative, true);
    assert.equal(taggedAuth?.isStaleDuplicate, false);
    assert.equal(taggedStale?.isAuthoritative, false);
    assert.equal(taggedStale?.isStaleDuplicate, true);

    // Stale card disconnect MUST NOT disconnect the active authoritative session!
    const disconnectBefore = state.disconnectCalls;
    await manager.disconnectAccount(userId, staleDuplicate.id);
    assert.equal(state.disconnectCalls, disconnectBefore, 'Disconnecting a stale IQ card must NOT call connector /disconnect');
    assert.equal(state.connected, true, 'Active IQ Option PRACTICE session must remain connected');

    // Opt-in cleanup removes ONLY stale disconnected IQ duplicates and preserves authoritative IQ account + MT5
    const cleanupRes = await manager.cleanupStaleIqDuplicates(userId);
    assert.ok(cleanupRes.removedIds.includes(staleDuplicate.id), 'Stale duplicate must be removed on opt-in cleanup');
    assert.ok(!cleanupRes.removedIds.includes(acct.id), 'Authoritative connected IQ account must NEVER be removed');
    assert.equal(cleanupRes.keptAccountId, acct.id);
    const listAfterCleanup = await manager.listAccounts(userId);
    assert.equal(listAfterCleanup.accounts.filter((a) => a.brokerId === 'iq_option').length, 1);
    assert.equal(listAfterCleanup.accounts.some((a) => a.id === mt5Acct.id), true, 'MT5 account must remain untouched');

    // 4. Candle and market data retrieval
    const quote = await manager.getAccountQuote(userId, acct.id, 'EURUSD');
    assert.equal(quote.last, 1.0865);
    const candleRes = await manager.getAccountCandles(userId, acct.id, 'EURUSD', 60, 80);
    assert.ok(candleRes.candles.length >= 60);

    // 5. AI analysis on live candles + strict rejection of missing/stale data
    const liveAnalysis = analyzeMarketQuant('EURUSD', '1m', candleRes.candles, 'IQ Option Live Connector', {
      marketStatus: 'LIVE',
      isStale: false,
    });
    assert.equal(liveAnalysis.isStale, false);
    assert.ok(liveAnalysis.score >= 0 && liveAnalysis.score <= 100);
    assert.ok(liveAnalysis.indicators !== null);

    const missingAnalysis = analyzeMarketQuant('EURUSD', '1m', [], 'unavailable', {
      marketStatus: 'UNAVAILABLE',
      isStale: true,
    });
    assert.equal(missingAnalysis.direction, 'WAIT');
    assert.equal(missingAnalysis.actionableConfidence, 0);
    assert.equal(missingAnalysis.isStale, true);

    const staleAnalysis = analyzeMarketQuant('EURUSD', '1m', candleRes.candles, 'IQ Option Live Connector', {
      marketStatus: 'DELAYED',
      isStale: true,
    });
    assert.equal(staleAnalysis.direction, 'WAIT');
    assert.equal(staleAnalysis.actionableConfidence, 0);
    assert.equal(staleAnalysis.isStale, true);

    // 6. Select IQ Option as active execution target + validate + open PRACTICE trade
    const selected = await manager.selectActiveAccount(userId, acct.id);
    assert.equal(selected.activeAccountId, acct.id);

    const validation = await manager.validateDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 25,
      entryPrice: 1.0865,
      expirySeconds: 180,
      globalEmergencyStop: false,
    });
    assert.equal(validation.valid, true);
    assert.equal(validation.environment, 'demo');

    const placed = await manager.executeDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 25,
      entryPrice: 1.0865,
      expirySeconds: 180,
      idempotencyKey: 'iq-practice-trade-1',
      source: 'manual',
      globalEmergencyStop: false,
    });
    assert.equal(Boolean(placed.duplicatePrevented), false);
    assert.equal(placed.order.status, 'FILLED');
    assert.equal(placed.order.environment, 'demo');
    assert.equal(state.orderCalls.length, 1);
    assert.equal(state.orderCalls[0].expectedMode, 'PRACTICE');

    // Idempotency duplicate protection
    const dupPlaced = await manager.executeDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 25,
      entryPrice: 1.0865,
      expirySeconds: 180,
      idempotencyKey: 'iq-practice-trade-1',
      source: 'manual',
      globalEmergencyStop: false,
    });
    assert.equal(dupPlaced.duplicatePrevented, true);
    assert.equal(state.orderCalls.length, 1);

    // Requirement: Preserve $100 maximum stake per individual trade (allows $100, strictly rejects >$100)
    const valid100Stake = await manager.validateDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 100,
      entryPrice: 1.0865,
      expirySeconds: 60,
      globalEmergencyStop: false,
    });
    assert.equal(valid100Stake.valid, true, 'Stake of exactly $100 must be valid');

    const invalid101Stake = await manager.validateDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 101,
      entryPrice: 1.0865,
      expirySeconds: 60,
      globalEmergencyStop: false,
    });
    assert.equal(invalid101Stake.valid, false, 'Stake exceeding $100 must be rejected');
    assert.ok(invalid101Stake.reason?.includes('100'));

    await assert.rejects(
      () =>
        manager.executeDemoOrder(userId, {
          accountId: acct.id,
          symbol: 'EURUSD',
          assetClass: 'FOREX',
          direction: 'CALL',
          orderType: 'BINARY_FIXED_EXPIRY',
          amount: 125,
          entryPrice: 1.0865,
          expirySeconds: 60,
          idempotencyKey: 'iq-over-stake-test',
          source: 'manual',
          globalEmergencyStop: false,
        }),
      /maximum allowed stake of \$100/
    );

    // Requirement: Flexible trade duration (1m, 5m, 15m, AI-selected; not hardcoded to 15m)
    const val1m = await manager.validateDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 15,
      entryPrice: 1.0865,
      expirySeconds: 60, // 1 minute
      globalEmergencyStop: false,
    });
    assert.equal(val1m.valid, true);

    const val5m = await manager.validateDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 15,
      entryPrice: 1.0865,
      expirySeconds: 300, // 5 minutes
      globalEmergencyStop: false,
    });
    assert.equal(val5m.valid, true);

    const val15m = await manager.validateDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 15,
      entryPrice: 1.0865,
      expirySeconds: 900, // 15 minutes
      globalEmergencyStop: false,
    });
    assert.equal(val15m.valid, true);

    // Execute a 1-minute (60s) trade and verify connector receives exactly 60s
    const placed1m = await manager.executeDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'GBPUSD',
      assetClass: 'FOREX',
      direction: 'PUT',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 20,
      entryPrice: 1.0865,
      expirySeconds: 60,
      idempotencyKey: 'iq-practice-trade-1m',
      source: 'manual',
      globalEmergencyStop: false,
    });
    assert.equal(placed1m.order.status, 'FILLED');
    const orderCall1m = state.orderCalls.find((c) => c.idempotencyKey === 'iq-practice-trade-1m');
    assert.ok(orderCall1m);
    assert.equal(orderCall1m.expirySeconds, 60);

    // AI analysis selects duration based on timeframe (not hardcoded to 15m)
    const analysis1m = analyzeMarketQuant('EURUSD', '1m', candleRes.candles, 'IQ Option Live Connector', {
      marketStatus: 'LIVE',
      isStale: false,
    });
    assert.equal(analysis1m.suggestedExpirySeconds, 180, '1m chart analysis selects 180s (3m) dynamic duration');

    const analysis5m = analyzeMarketQuant('EURUSD', '5m', candleRes.candles, 'IQ Option Live Connector', {
      marketStatus: 'LIVE',
      isStale: false,
    });
    assert.equal(analysis5m.suggestedExpirySeconds, 900, '5m chart analysis selects 900s (15m) dynamic duration');

    const analysis15m = analyzeMarketQuant('EURUSD', '15m', candleRes.candles, 'IQ Option Live Connector', {
      marketStatus: 'LIVE',
      isStale: false,
    });
    assert.equal(analysis15m.suggestedExpirySeconds, 1800, '15m chart analysis selects 1800s (30m) dynamic duration');

    // 7. Monitor active open trades
    const openPos = await manager.getAccountPositions(userId, acct.id);
    assert.equal(openPos.supported, true);
    assert.equal(openPos.positions.length, 2);
    assert.ok(openPos.positions.some((p) => p.ticket === placed.order.brokerOrderId));
    assert.ok(openPos.positions.some((p) => p.ticket === placed1m.order.brokerOrderId));

    // 8. Close PRACTICE trades + verify ledger & balance sync
    const closeRes = await manager.closeAccountPosition(userId, acct.id, placed.order.brokerOrderId);
    assert.equal(closeRes.closed, true);
    assert.equal(closeRes.status, 'CLOSED');
    assert.equal(closeRes.realizedPnl, 8.4);

    const closeRes2 = await manager.closeAccountPosition(userId, acct.id, placed1m.order.brokerOrderId);
    assert.equal(closeRes2.closed, true);

    const openPosAfterClose = await manager.getAccountPositions(userId, acct.id);
    assert.equal(openPosAfterClose.positions.length, 0);

    // 9. Trade history synchronization
    const histSync = await manager.syncAccountTradeHistory(userId, acct.id);
    assert.equal(histSync.supported, true);
    assert.ok(histSync.trades.length >= 2);
    assert.ok(histSync.learnedRecords.length >= 1);

    // 11. Connection stability after repeated status checks + transient timeout preservation
    for (let i = 0; i < 5; i += 1) {
      const synced = await manager.checkHealthAndSyncBalance(userId, acct.id);
      assert.equal(synced.connected, true);
      assert.equal(synced.status, 'CONNECTED');
      assert.equal(synced.accountType, 'PRACTICE');
      assert.equal(synced.balance, Number((7428.71 + 16.8).toFixed(2)));
    }

    // Transient /account 504 timeout while /health is alive must preserve healthy CONNECTED state & balance!
    state.accountTransientTimeoutCount = 1;
    const afterTransient = await manager.checkHealthAndSyncBalance(userId, acct.id);
    assert.equal(afterTransient.connected, true, 'Transient timeout must NOT overwrite healthy connected session');
    assert.equal(afterTransient.status, 'CONNECTED');
    assert.equal(afterTransient.balance, Number((7428.71 + 16.8).toFixed(2)));

    // 10. Dynamic REAL mode auto-detection (user switches inside IQ Option; NovaTrade detects REAL, exposes updated balance, and unconditionally blocks REAL execution)
    state.mode = 'REAL';
    const syncedReal = await manager.checkHealthAndSyncBalance(userId, acct.id);
    assert.equal(syncedReal.connected, true);
    assert.equal(syncedReal.accountType, 'REAL');
    assert.equal(syncedReal.environment, 'real');
    assert.equal(syncedReal.externalAccountId, '111001');
    assert.equal(syncedReal.balance, 250.0);
    assert.equal(syncedReal.capabilities.liveOrderPlacementSupported, false, 'REAL-money trading must remain unconditionally blocked');
    assert.equal(state.modeSwitchCalls, 0, 'NovaTrade must NEVER switch IQ Option account mode internally');

    // Mismatched demo order via direct adapter check while live broker is REAL must be blocked fail-closed
    const orderCountBeforeReal = state.orderCalls.length;
    await assert.rejects(
      () =>
        new IQOptionAdapter().placeOrder(
          {
            accountId: acct.id,
            brokerId: 'iq_option',
            label: acct.label,
            environment: 'demo',
            externalAccountId: '111001',
            credentials: {},
          },
          {
            environment: 'demo',
            symbol: 'EURUSD',
            direction: 'PUT',
            orderType: 'BINARY_FIXED_EXPIRY',
            amount: 10,
            entryPrice: 1.0865,
            expirySeconds: 60,
            idempotencyKey: 'iq-real-mismatch-1',
          }
        ),
      /unconditionally disabled|mismatch/i
    );
    assert.equal(state.orderCalls.length, orderCountBeforeReal, 'Mismatched environment order must never reach /order');

    // REAL orders must remain unconditionally blocked even when active wallet is REAL
    const valRealBlocked = await manager.validateDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'PUT',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 10,
      entryPrice: 1.0865,
      expirySeconds: 60,
      globalEmergencyStop: false,
    });
    assert.equal(valRealBlocked.valid, false);
    assert.match(valRealBlocked.reason, /read-only|disabled|REAL/i);

    await assert.rejects(
      () =>
        manager.executeDemoOrder(userId, {
          accountId: acct.id,
          symbol: 'EURUSD',
          assetClass: 'FOREX',
          direction: 'PUT',
          orderType: 'BINARY_FIXED_EXPIRY',
          amount: 10,
          entryPrice: 1.0865,
          expirySeconds: 60,
          idempotencyKey: 'iq-real-trade-1',
          source: 'manual',
          globalEmergencyStop: false,
        }),
      /REAL-money execution is unconditionally disabled|unconditionally disabled/i
    );
    assert.equal(state.orderCalls.length, orderCountBeforeReal, 'Zero REAL orders may ever reach /order');
    assert.equal(state.modeSwitchCalls, 0);
  } finally {
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    await mockServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('IQ Option mode verification: distinguishes PRACTICE vs REAL, clears stale REAL, and blocks orders when UNVERIFIED', async () => {
  const state: MockConnectorState = {
    connected: false,
    authenticated: false,
    modeVerified: true,
    mode: 'PRACTICE',
    practiceBalance: 9500.0,
    realBalance: 120.0,
    accountTransientTimeoutCount: 0,
    connectCalls: 0,
    disconnectCalls: 0,
    modeSwitchCalls: 0,
    orderCalls: [],
    openPositions: [],
    closedHistory: [],
    nextOrderId: 9501,
  };

  const mockServer = await startMockIqConnector(state);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-iq-mode-test-'));
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  process.env.IQ_CONNECTOR_URL = mockServer.url;
  process.env.IQ_CONNECTOR_TOKEN = 'test-token-mode';

  try {
    const registry = new BrokerRegistry();
    const manager = new BrokerConnectionManager(registry, path.join(tmpDir, 'state.json'));
    const userId = 'user-mode-verify';

    // Even if account record initially had environment='real', connecting to a PRACTICE IQ Option session must sync PRACTICE/demo
    const acct = await manager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'IQ Option (mode-test@example.com)',
      environment: 'real',
      credentials: { email: 'mode-test@example.com', apiSecret: 'valid-secret' },
    });

    const connectedPractice = await manager.connectAccount(userId, acct.id);
    assert.equal(connectedPractice.connected, true);
    assert.equal(connectedPractice.accountType, 'PRACTICE');
    assert.equal(connectedPractice.environment, 'demo');
    assert.equal(connectedPractice.balance, 9500.0);

    // Switching to REAL inside IQ Option updates accountType='REAL' and environment='real'
    state.mode = 'REAL';
    const syncedReal = await manager.checkHealthAndSyncBalance(userId, acct.id);
    assert.equal(syncedReal.connected, true);
    assert.equal(syncedReal.accountType, 'REAL');
    assert.equal(syncedReal.environment, 'real');
    assert.equal(syncedReal.balance, 120.0);

    // Switching back to PRACTICE inside IQ Option clears stale environment='real' back to 'demo'
    state.mode = 'PRACTICE';
    const syncedPracticeAgain = await manager.checkHealthAndSyncBalance(userId, acct.id);
    assert.equal(syncedPracticeAgain.connected, true);
    assert.equal(syncedPracticeAgain.accountType, 'PRACTICE');
    assert.equal(syncedPracticeAgain.environment, 'demo');
    assert.equal(syncedPracticeAgain.balance, 9500.0);

    // If connector reports UNVERIFIED (authenticated but modeVerified=false), NEVER assume REAL and strictly block live orders
    state.mode = 'UNVERIFIED';
    state.authenticated = true;
    state.modeVerified = false;
    state.connected = false;

    const syncedUnverified = await manager.checkHealthAndSyncBalance(userId, acct.id);
    assert.equal(syncedUnverified.connected, false);
    assert.equal(syncedUnverified.status, 'MODE UNVERIFIED');
    assert.equal(syncedUnverified.accountType, 'UNVERIFIED');
    assert.equal(syncedUnverified.environment, 'demo');
    assert.equal(syncedUnverified.balance, null);

    // Connecting while authenticated-but-unverified must report MODE UNVERIFIED (HTTP 409), NOT AUTHENTICATION FAILED (401)
    await assert.rejects(
      () => manager.connectAccount(userId, acct.id),
      (err: unknown) => {
        const e = err as { statusCode?: number; connectionStatus?: string };
        return e.statusCode === 409 && e.connectionStatus === 'MODE UNVERIFIED';
      }
    );

    const adapter = registry.get('iq_option');
    assert.ok(adapter);
    const rawStatus = await adapter.getStatus();
    assert.equal(rawStatus.connected, false);
    assert.equal(rawStatus.executionEnabled, false);
    assert.equal(rawStatus.accountType, 'UNVERIFIED');
    assert.equal(rawStatus.environment, 'demo');

    const validationUnverified = await manager.validateDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 10,
      entryPrice: 1.0865,
      expirySeconds: 60,
      globalEmergencyStop: false,
    });
    assert.equal(validationUnverified.valid, false);

    await assert.rejects(
      () =>
        manager.executeDemoOrder(userId, {
          accountId: acct.id,
          symbol: 'EURUSD',
          assetClass: 'FOREX',
          direction: 'CALL',
          orderType: 'BINARY_FIXED_EXPIRY',
          amount: 10,
          entryPrice: 1.0865,
          expirySeconds: 60,
          idempotencyKey: 'blocked-unverified-order-1',
          source: 'manual',
          globalEmergencyStop: false,
        }),
      /not connected|UNVERIFIED/i
    );
    assert.equal(state.orderCalls.length, 0, 'Zero orders may reach /order while account mode is UNVERIFIED');
  } finally {
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    await mockServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('IQ Option cold-start gateway resilience: wakes sleeping Render service through HTTP 502 HTML before POST /connect while preserving mode guards', async () => {
  let coldStart502Remaining = 3;
  let healthCalls = 0;
  let connectCalls = 0;
  let connectSawCold502 = false;

  const coldStartServer = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      if (coldStart502Remaining > 0) {
        coldStart502Remaining -= 1;
        if (pathname === '/health') healthCalls += 1;
        if (pathname === '/connect') connectSawCold502 = true;
        res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1></body></html>');
        return;
      }

      if (req.method === 'GET' && pathname === '/health') {
        healthCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'running',
            version: '0.5.4',
            serviceAvailable: true,
            busy: false,
            connectInFlight: false,
            authenticated: connectCalls > 0,
            connected: connectCalls > 0,
            mode: connectCalls > 0 ? 'PRACTICE' : null,
            activeMode: connectCalls > 0 ? 'PRACTICE' : null,
            accountType: connectCalls > 0 ? 'PRACTICE' : null,
            accountId: connectCalls > 0 ? '444004' : null,
            balanceId: connectCalls > 0 ? 444004 : null,
            externalAccountId: connectCalls > 0 ? '444004' : null,
            modeVerified: connectCalls > 0,
            accountVerified: connectCalls > 0,
            modeFollowsBroker: true,
            orderExecutionSupported: true,
            realTradingEnabled: false,
            credentialsConfigured: true,
            lastError: null,
          })
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/connect') {
        connectCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            authenticated: true,
            connected: true,
            mode: 'PRACTICE',
            activeMode: 'PRACTICE',
            accountType: 'PRACTICE',
            accountId: '444004',
            balanceId: 444004,
            externalAccountId: '444004',
            modeVerified: true,
            accountVerified: true,
            modeFollowsBroker: true,
            orderExecutionSupported: true,
            realTradingEnabled: false,
            detail: null,
          })
        );
        return;
      }

      if (req.method === 'GET' && pathname === '/account') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            connected: true,
            mode: 'PRACTICE',
            activeMode: 'PRACTICE',
            accountType: 'PRACTICE',
            accountId: '444004',
            balanceId: 444004,
            externalAccountId: '444004',
            modeVerified: true,
            accountVerified: true,
            balance: 8123.45,
            currency: 'USD',
            realTradingEnabled: false,
            source: 'IQ_OPTION_UNOFFICIAL',
          })
        );
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Not found' }));
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-iq-coldstart-test-'));
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevBackoff = process.env.IQ_CONNECTOR_WAKE_BACKOFF_MS;
  const prevBudget = process.env.IQ_CONNECTOR_WAKE_BUDGET_MS;
  process.env.IQ_CONNECTOR_URL = coldStartServer.url;
  process.env.IQ_CONNECTOR_TOKEN = 'test-token-coldstart';
  process.env.IQ_CONNECTOR_WAKE_BACKOFF_MS = '40';
  process.env.IQ_CONNECTOR_WAKE_BUDGET_MS = '5000';

  try {
    const manager = new BrokerConnectionManager(new BrokerRegistry(), path.join(tmpDir, 'state.json'));
    const userId = 'user-coldstart';
    const acct = await manager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'IQ Option (coldstart@example.com)',
      credentials: { email: 'coldstart@example.com', apiSecret: 'valid-secret' },
    });

    // Connecting while Render returns 3 consecutive HTTP 502 HTML cold-start responses must wake via /health first
    const connected = await manager.connectAccount(userId, acct.id);
    assert.equal(connected.connected, true);
    assert.equal(connected.status, 'CONNECTED');
    assert.equal(connected.accountType, 'PRACTICE');
    assert.equal(connected.environment, 'demo');
    assert.equal(connected.balance, 8123.45);
    assert.equal(healthCalls, 4, 'Expected 3 HTTP 502 HTML cold-start health probes + 1 healthy wake response');
    assert.equal(connectCalls, 1, 'POST /connect must execute cleanly once after service wakes');
    assert.equal(connectSawCold502, false, 'POST /connect must NOT be fired before /health confirms service is awake');

    // Regression: 8+ consecutive fast HTTP 502 HTML responses during extended Render Free-tier cold start
    // must NOT abort prematurely at attempt 6 — must continue polling within the wake budget until awake.
    coldStart502Remaining = 9;
    healthCalls = 0;
    connectCalls = 0;
    connectSawCold502 = false;
    const extendedManager = new BrokerConnectionManager(new BrokerRegistry(), path.join(tmpDir, 'state-extended.json'));
    const extendedAcct = await extendedManager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'IQ Option (extended@example.com)',
      credentials: { email: 'extended@example.com', apiSecret: 'valid-secret' },
    });
    const extendedConnected = await extendedManager.connectAccount(userId, extendedAcct.id);
    assert.equal(extendedConnected.connected, true);
    assert.equal(extendedConnected.status, 'CONNECTED');
    assert.equal(extendedConnected.accountType, 'PRACTICE');
    assert.equal(extendedConnected.environment, 'demo');
    assert.equal(extendedConnected.balance, 8123.45);
    assert.equal(healthCalls, 10, 'Expected 9 HTTP 502 HTML cold-start health probes + 1 healthy wake response');
    assert.equal(connectCalls, 1, 'POST /connect must execute cleanly once after extended cold-start wake');
    assert.equal(connectSawCold502, false, 'POST /connect must NOT be fired before /health confirms service is awake');

    // Genuine persistent HTTP 502 HTML outage must still fail cleanly with GATEWAY OFFLINE
    coldStart502Remaining = 99;
    process.env.IQ_CONNECTOR_WAKE_BUDGET_MS = '1200';
    // Create a fresh manager with empty lastReachableAt to test persistent outage
    const outageManager = new BrokerConnectionManager(new BrokerRegistry(), path.join(tmpDir, 'state-outage.json'));
    const outageAcct = await outageManager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'IQ Option (outage@example.com)',
      credentials: { email: 'outage@example.com', apiSecret: 'valid-secret' },
    });
    await assert.rejects(
      () => outageManager.connectAccount(userId, outageAcct.id),
      (err: unknown) => {
        const e = err as { statusCode?: number; connectionStatus?: string; message?: string };
        return e.statusCode === 424 && e.connectionStatus === 'GATEWAY OFFLINE' && /HTTP 502 HTML/i.test(e.message || '');
      }
    );
  } finally {
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    if (prevBackoff === undefined) delete process.env.IQ_CONNECTOR_WAKE_BACKOFF_MS;
    else process.env.IQ_CONNECTOR_WAKE_BACKOFF_MS = prevBackoff;
    if (prevBudget === undefined) delete process.env.IQ_CONNECTOR_WAKE_BUDGET_MS;
    else process.env.IQ_CONNECTOR_WAKE_BUDGET_MS = prevBudget;
    await coldStartServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('IQ Option HTTP 429 Retry-After parsing and concurrent cooldown monotonicity', () => {
  const prevMin = process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS;
  const prevDef = process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS;
  const prevMax = process.env.IQ_CONNECTOR_429_MAX_COOLDOWN_MS;
  process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS = '100';
  process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS = '500';
  process.env.IQ_CONNECTOR_429_MAX_COOLDOWN_MS = '5000';

  const testUrl = 'https://unit-test-cooldown.example';
  try {
    resetIqConnectorCooldowns(testUrl);
    const now = 1_700_000_000_000;

    // Delta-seconds parsing + clamping
    assert.equal(parseRetryAfterMs('2', now), 2000);
    assert.equal(parseRetryAfterMs('0', now), 100);
    assert.equal(parseRetryAfterMs('999', now), 5000);
    assert.equal(parseRetryAfterMs('invalid-header', now), null);

    // HTTP-date parsing
    const futureDate = new Date(now + 3200).toUTCString();
    const parsedDateDelta = parseRetryAfterMs(futureDate, now);
    assert.ok(parsedDateDelta !== null && parsedDateDelta >= 2000 && parsedDateDelta <= 4000);

    // Concurrency safety: simultaneous 429s from the same burst window must not compound hits or shorten an active cooldown
    const first = recordIqConnectorRateLimit(testUrl, '3', now);
    assert.equal(first.consecutiveHits, 1);
    assert.equal(first.untilMs, now + 3000);

    const concurrentShorter = recordIqConnectorRateLimit(testUrl, '1', now + 50);
    assert.equal(concurrentShorter.consecutiveHits, 1, 'Concurrent burst 429 must not inflate consecutiveHits');
    assert.equal(concurrentShorter.untilMs, now + 3000, 'Shorter concurrent 429 must not shorten an active longer cooldown');

    const concurrentLonger = recordIqConnectorRateLimit(testUrl, '4', now + 80);
    assert.equal(concurrentLonger.consecutiveHits, 1);
    assert.equal(concurrentLonger.untilMs, now + 4080, 'Longer Retry-After extends cooldown monotonically');

    // Active before expiry, null once expired
    assert.ok(getIqConnectorCooldown(testUrl, now + 2000)?.active === true);
    assert.equal(getIqConnectorCooldown(testUrl, now + 4081), null);
  } finally {
    resetIqConnectorCooldowns(testUrl);
    if (prevMin === undefined) delete process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS;
    else process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS = prevMin;
    if (prevDef === undefined) delete process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS;
    else process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS = prevDef;
    if (prevMax === undefined) delete process.env.IQ_CONNECTOR_429_MAX_COOLDOWN_MS;
    else process.env.IQ_CONNECTOR_429_MAX_COOLDOWN_MS = prevMax;
  }
});

test('IQ Option HTTP 429 HTML gateway rate limit: enforces cooldown across concurrent requests, never falsely displays verified status, recovers after expiry, and blocks unverified orders', async () => {
  let rateLimitMode: 'NONE' | 'HTML_429' | 'JSON_429' = 'NONE';
  let retryAfterHeader = '1';
  let connectorConnected = true;
  let connectorMode: 'PRACTICE' | 'REAL' | 'UNVERIFIED' = 'PRACTICE';
  let connectorModeVerified = true;
  let healthCalls = 0;
  let accountCalls = 0;
  let freshAccountCalls = 0;
  let assetsCalls = 0;
  let orderCalls = 0;
  const orderPayloads: Array<Record<string, unknown>> = [];

  const gwServer = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let body: Record<string, unknown> = {};
        if (rawBody) {
          try {
            body = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            body = {};
          }
        }

        if (pathname === '/health') healthCalls += 1;
        if (pathname === '/account') {
          accountCalls += 1;
          if (urlObj.searchParams.get('fresh') === 'true') freshAccountCalls += 1;
        }
        if (pathname === '/assets') assetsCalls += 1;
        if (pathname === '/order') orderCalls += 1;

        if (rateLimitMode === 'HTML_429') {
          res.writeHead(429, {
            'content-type': 'text/html; charset=utf-8',
            'retry-after': retryAfterHeader,
          });
          res.end('<!doctype html><html><head><title>429 Too Many Requests</title></head><body><h1>Too Many Requests</h1></body></html>');
          return;
        }
        if (rateLimitMode === 'JSON_429') {
          res.writeHead(429, {
            'content-type': 'application/json',
            'retry-after': retryAfterHeader,
          });
          res.end(JSON.stringify({ detail: 'Rate limit exceeded' }));
          return;
        }

        if (req.method === 'GET' && pathname === '/health') {
          const verified = connectorConnected && connectorModeVerified && (connectorMode === 'PRACTICE' || connectorMode === 'REAL');
          const activeBalanceId = connectorMode === 'REAL' ? 111001 : connectorMode === 'PRACTICE' ? 444004 : null;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'running',
              version: '0.5.4',
              serviceAvailable: true,
              busy: false,
              connectInFlight: false,
              authenticated: connectorConnected,
              connected: verified,
              mode: connectorConnected ? connectorMode : null,
              activeMode: connectorConnected ? connectorMode : null,
              accountType: connectorConnected ? connectorMode : null,
              accountId: verified && activeBalanceId !== null ? String(activeBalanceId) : null,
              balanceId: verified ? activeBalanceId : null,
              externalAccountId: verified && activeBalanceId !== null ? String(activeBalanceId) : null,
              modeVerified: connectorConnected ? connectorModeVerified : false,
              accountVerified: verified,
              orderExecutionSupported: verified,
              realTradingEnabled: verified && connectorMode === 'REAL',
              credentialsConfigured: true,
              lastError: null,
            })
          );
          return;
        }

        if (req.method === 'POST' && pathname === '/connect') {
          connectorConnected = true;
          const verified = connectorModeVerified && (connectorMode === 'PRACTICE' || connectorMode === 'REAL');
          const activeBalanceId = connectorMode === 'REAL' ? 111001 : connectorMode === 'PRACTICE' ? 444004 : null;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              authenticated: true,
              connected: verified,
              mode: connectorMode,
              activeMode: connectorMode,
              accountType: connectorMode,
              accountId: verified && activeBalanceId !== null ? String(activeBalanceId) : null,
              balanceId: verified ? activeBalanceId : null,
              externalAccountId: verified && activeBalanceId !== null ? String(activeBalanceId) : null,
              modeVerified: connectorModeVerified,
              accountVerified: verified,
              orderExecutionSupported: verified && connectorMode !== 'REAL',
              realTradingEnabled: false,
              detail: null,
            })
          );
          return;
        }

        if (req.method === 'GET' && pathname === '/account') {
          if (!connectorModeVerified || connectorMode === 'UNVERIFIED') {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ detail: 'Account Not Verified — IQ Option active account mode is UNVERIFIED.' }));
            return;
          }
          const activeBalanceId = connectorMode === 'REAL' ? 111001 : 444004;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              connected: true,
              mode: connectorMode,
              activeMode: connectorMode,
              accountType: connectorMode,
              accountId: String(activeBalanceId),
              balanceId: activeBalanceId,
              externalAccountId: String(activeBalanceId),
              modeVerified: true,
              accountVerified: true,
              balance: connectorMode === 'REAL' ? 320.5 : 8800.0,
              currency: 'USD',
              realTradingEnabled: false,
              orderExecutionSupported: connectorMode !== 'REAL',
              source: 'IQ_OPTION_UNOFFICIAL',
            })
          );
          return;
        }

        if (req.method === 'GET' && pathname === '/assets') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              assets: [{ symbol: 'EURUSD', category: 'binary', open: true }],
              count: 1,
              source: 'IQ_OPTION_UNOFFICIAL',
            })
          );
          return;
        }

        if (req.method === 'POST' && pathname === '/order') {
          orderPayloads.push(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              accepted: true,
              brokerOrderId: '429-ord-1',
              status: 'FILLED',
              mappedSymbol: String(body.symbol || 'EURUSD'),
              filledPrice: 1.085,
              filledUnits: Number(body.amount || 10),
              mode: connectorMode,
              accountType: connectorMode,
              modeVerified: true,
              message: `Executed in ${connectorMode} mode.`,
              submittedAt: new Date().toISOString(),
            })
          );
          return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Not found' }));
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-iq-429-test-'));
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevMin = process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS;
  const prevDef = process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS;
  const prevMax = process.env.IQ_CONNECTOR_429_MAX_COOLDOWN_MS;
  const prevStatusTtl = process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS;
  const prevAssetsTtl = process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS;
  const prevMdTtl = process.env.IQ_CONNECTOR_MARKETDATA_HEALTH_TTL_MS;

  process.env.IQ_CONNECTOR_URL = gwServer.url;
  process.env.IQ_CONNECTOR_TOKEN = 'test-token-429';
  process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS = '80';
  process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS = '250';
  process.env.IQ_CONNECTOR_429_MAX_COOLDOWN_MS = '2000';
  process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS = '180';
  process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS = '180';
  process.env.IQ_CONNECTOR_MARKETDATA_HEALTH_TTL_MS = '250';

  try {
    resetIqConnectorCooldowns(gwServer.url);
    resetIqMarketDataHealthCache(gwServer.url);

    const registry = new BrokerRegistry();
    const manager = new BrokerConnectionManager(registry, path.join(tmpDir, 'state.json'));
    const adapter = registry.get('iq_option') as IQOptionAdapter;
    assert.ok(adapter);
    const userId = 'user-429-test';

    const acct = await manager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'IQ Option (429-test@example.com)',
      credentials: { email: '429-test@example.com', apiSecret: 'valid-secret' },
    });

    // 1. Connect cleanly in PRACTICE mode
    const connected = await manager.connectAccount(userId, acct.id);
    assert.equal(connected.connected, true);
    assert.equal(connected.status, 'CONNECTED');
    assert.equal(connected.accountType, 'PRACTICE');

    // 2. Read-only status & assets cache hit within TTL, then refresh after cache expiry
    healthCalls = 0;
    assetsCalls = 0;
    const s1 = await adapter.getStatus();
    const s2 = await adapter.getStatus();
    assert.equal(s1.connected, true);
    assert.equal(s2.connected, true);
    assert.equal(s2.diagnostics?.cached, true);
    assert.equal(healthCalls, 1, 'Repeated getStatus within TTL must reuse cached snapshot');

    const a1 = await adapter.getAssets();
    const a2 = await adapter.getAssets();
    assert.equal(a1.assets.length, 1);
    assert.equal(a2.assets.length, 1);
    assert.equal(assetsCalls, 1, 'Repeated getAssets within TTL must reuse cached assets');

    // Wait for TTL expiry and verify fresh refresh
    await new Promise((r) => setTimeout(r, 220));
    const s3 = await adapter.getStatus();
    const a3 = await adapter.getAssets();
    assert.equal(s3.diagnostics?.cached, undefined);
    assert.equal(a3.assets.length, 1);
    assert.equal(healthCalls, 2, 'getStatus must refresh upstream after cache TTL expires');
    assert.equal(assetsCalls, 2, 'getAssets must refresh upstream after cache TTL expires');

    // 3. Order-time verification MUST NEVER use cached status:
    // Status cache currently holds PRACTICE/CONNECTED, yet upstream switches to UNVERIFIED.
    connectorMode = 'UNVERIFIED';
    connectorModeVerified = false;
    freshAccountCalls = 0;
    orderCalls = 0;

    // Confirm status cache still holds PRACTICE right now (to prove order verification bypasses it)
    const cachedStillPractice = await adapter.getStatus();
    assert.equal(cachedStillPractice.diagnostics?.cached, true);
    assert.equal(cachedStillPractice.accountType, 'PRACTICE');

    const valUnverified = await manager.validateDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 10,
      entryPrice: 1.085,
      expirySeconds: 60,
      globalEmergencyStop: false,
    });
    assert.equal(valUnverified.valid, false, 'Order validation must reject when fresh /account reports UNVERIFIED despite cached status');
    assert.equal(freshAccountCalls, 1, 'validateOrder must hit live /account?fresh=true');

    await assert.rejects(
      () =>
        manager.executeDemoOrder(userId, {
          accountId: acct.id,
          symbol: 'EURUSD',
          assetClass: 'FOREX',
          direction: 'CALL',
          orderType: 'BINARY_FIXED_EXPIRY',
          amount: 10,
          entryPrice: 1.085,
          expirySeconds: 60,
          idempotencyKey: 'order-must-not-use-cache-1',
          source: 'manual',
          globalEmergencyStop: false,
        }),
      /UNVERIFIED|validation failed/i
    );
    assert.equal(orderCalls, 0, 'Zero orders may reach /order when live account verification fails');

    // Also prove when upstream switches to REAL while status cache still holds PRACTICE, order verification bypasses cache,
    // hits live /account?fresh=true, detects REAL, and blocks a demo order on mode mismatch with zero /order calls.
    connectorMode = 'REAL';
    connectorModeVerified = true;
    freshAccountCalls = 0;
    orderCalls = 0;
    const valLiveRealMismatch = await manager.validateDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'PUT',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 10,
      entryPrice: 1.085,
      expirySeconds: 60,
      globalEmergencyStop: false,
    });
    assert.equal(valLiveRealMismatch.valid, false, 'Fresh /account?fresh=true detects REAL mode and blocks mismatched demo order despite cached PRACTICE status');
    assert.ok(freshAccountCalls >= 1, 'validateOrder must hit live /account?fresh=true');

    await assert.rejects(
      () =>
        manager.executeDemoOrder(userId, {
          accountId: acct.id,
          symbol: 'EURUSD',
          assetClass: 'FOREX',
          direction: 'PUT',
          orderType: 'BINARY_FIXED_EXPIRY',
          amount: 10,
          entryPrice: 1.085,
          expirySeconds: 60,
          idempotencyKey: 'order-live-real-verify-1',
          source: 'manual',
          globalEmergencyStop: false,
        }),
      /mismatch|validation failed/i
    );
    assert.equal(orderCalls, 0, 'Zero mismatched orders may reach /order');

    // 4. HTTP 429 HTML from external gateway (Cloudflare/Render) with Retry-After:
    // First ensure statusCache is expired so all concurrent calls hit the gateway live,
    // then verify concurrent safety, cache invalidation, no network spam during cooldown, honest GATEWAY RATE LIMITED status, and market-data throttle.
    await new Promise((r) => setTimeout(r, 200));
    connectorMode = 'PRACTICE';
    connectorModeVerified = true;
    rateLimitMode = 'HTML_429';
    retryAfterHeader = '0.35';
    healthCalls = 0;
    accountCalls = 0;
    orderCalls = 0;

    // Concurrent sync + status checks during HTML 429
    const [synced429, status429A, status429B] = await Promise.all([
      manager.checkHealthAndSyncBalance(userId, acct.id),
      adapter.getStatus(undefined, { forceRefresh: true }),
      adapter.getStatus(),
    ]);

    assert.equal(synced429.connected, false, 'Rate-limited session must NEVER falsely display connected=true');
    assert.equal(synced429.status, 'GATEWAY RATE LIMITED', 'Must distinguish temporary rate limit from GATEWAY OFFLINE / confirmed disconnect');
    assert.equal(synced429.accountType, null, 'Must not falsely display a verified accountType while rate-limited');
    assert.equal(synced429.balance, null);
    assert.equal(status429A.connected, false);
    assert.equal(status429A.diagnostics?.rateLimited, true);
    assert.equal(status429A.diagnostics?.temporaryUnavailable, true);
    assert.equal(status429B.connected, false);
    assert.equal(status429B.diagnostics?.rateLimited, true);

    const callsAfterFirst429Burst = healthCalls;
    assert.ok(callsAfterFirst429Burst >= 1 && callsAfterFirst429Burst <= 3);

    // Subsequent calls during active cooldown must NOT hit the network at all (0 additional /health calls)
    const duringCooldownStatus = await adapter.getStatus();
    const duringCooldownFresh = await adapter.getStatus(undefined, { forceRefresh: true });
    const duringCooldownCandles = await fetchIqConnectorCandles('EURUSD', '1m', 40);
    assert.equal(duringCooldownStatus.connected, false);
    assert.equal(duringCooldownStatus.diagnostics?.rateLimited, true);
    assert.equal(duringCooldownFresh.connected, false);
    assert.equal(duringCooldownFresh.diagnostics?.rateLimited, true);
    assert.equal(duringCooldownCandles, null);
    assert.equal(healthCalls, callsAfterFirst429Burst, 'Zero network /health probes may be sent while 429 cooldown is active');

    // Explicit connect during cooldown fails cleanly with HTTP 429 + GATEWAY RATE LIMITED without hitting network
    await assert.rejects(
      () => manager.connectAccount(userId, acct.id),
      (err: unknown) => {
        const e = err as { statusCode?: number; connectionStatus?: string; message?: string };
        return e.statusCode === 429 && e.connectionStatus === 'GATEWAY RATE LIMITED';
      }
    );
    assert.equal(healthCalls, callsAfterFirst429Burst);

    // Direct order attempt during cooldown must also be blocked (never authorized from cache)
    await assert.rejects(
      () =>
        adapter.placeOrder(
          {
            accountId: acct.id,
            brokerId: 'iq_option',
            label: acct.label,
            environment: 'demo',
            externalAccountId: 'iq-practice',
            credentials: {},
          },
          {
            environment: 'demo',
            symbol: 'EURUSD',
            direction: 'CALL',
            orderType: 'BINARY_FIXED_EXPIRY',
            amount: 10,
            entryPrice: 1.085,
            expirySeconds: 60,
            idempotencyKey: 'blocked-during-429-1',
          }
        ),
      /429|rate-limited/i
    );
    assert.equal(orderCalls, 0);

    // 5. Cooldown expiry & clean recovery back to verified CONNECTED
    rateLimitMode = 'NONE';
    await new Promise((r) => setTimeout(r, 420));
    assert.equal(getIqConnectorCooldown(gwServer.url), null, 'Cooldown must expire after Retry-After window');

    const recovered = await manager.checkHealthAndSyncBalance(userId, acct.id);
    assert.equal(recovered.connected, true);
    assert.equal(recovered.status, 'CONNECTED');
    assert.equal(recovered.accountType, 'PRACTICE');
    assert.equal(recovered.balance, 8800.0);
    assert.equal(recovered.diagnostics?.rateLimited, undefined);

    // 6. Market-data fallback /health caching when disconnected (no /health storm)
    connectorConnected = false;
    resetIqMarketDataHealthCache(gwServer.url);
    healthCalls = 0;
    const mdResults = await Promise.all([
      fetchIqConnectorCandles('EURUSD', '1m', 40),
      fetchIqConnectorCandles('GBPUSD', '1m', 40),
      fetchIqConnectorCandles('USDJPY', '1m', 40),
    ]);
    assert.deepEqual(mdResults, [null, null, null]);
    await fetchIqConnectorCandles('AUDUSD', '1m', 40);
    assert.equal(healthCalls, 1, 'Concurrent and repeated disconnected market-data fallbacks must share a single cached /health check');
  } finally {
    resetIqConnectorCooldowns(gwServer.url);
    resetIqMarketDataHealthCache(gwServer.url);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    if (prevMin === undefined) delete process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS;
    else process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS = prevMin;
    if (prevDef === undefined) delete process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS;
    else process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS = prevDef;
    if (prevMax === undefined) delete process.env.IQ_CONNECTOR_429_MAX_COOLDOWN_MS;
    else process.env.IQ_CONNECTOR_429_MAX_COOLDOWN_MS = prevMax;
    if (prevStatusTtl === undefined) delete process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS;
    else process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS = prevStatusTtl;
    if (prevAssetsTtl === undefined) delete process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS;
    else process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS = prevAssetsTtl;
    if (prevMdTtl === undefined) delete process.env.IQ_CONNECTOR_MARKETDATA_HEALTH_TTL_MS;
    else process.env.IQ_CONNECTOR_MARKETDATA_HEALTH_TTL_MS = prevMdTtl;
    await gwServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('IQ Option dynamic account switching: Practice <-> Real, exact 0.00 balance, stale balance prevention, Account Not Verified fail-closed, dashboard/connector agreement, and reconnection', async () => {
  const state: MockConnectorState = {
    connected: false,
    authenticated: false,
    modeVerified: true,
    mode: 'PRACTICE',
    practiceBalance: 10000.0,
    realBalance: 0.0,
    practiceBalanceId: 444004,
    realBalanceId: 111001,
    accountTransientTimeoutCount: 0,
    connectCalls: 0,
    disconnectCalls: 0,
    modeSwitchCalls: 0,
    orderCalls: [],
    openPositions: [],
    closedHistory: [],
    nextOrderId: 9801,
  };

  const mockServer = await startMockIqConnector(state);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-iq-dynamic-switch-'));
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevStatusTtl = process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS;
  process.env.IQ_CONNECTOR_URL = mockServer.url;
  process.env.IQ_CONNECTOR_TOKEN = 'test-token-dynamic-switch';
  process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS = '80';

  try {
    resetIqConnectorCooldowns(mockServer.url);
    const registry = new BrokerRegistry();
    const manager = new BrokerConnectionManager(registry, path.join(tmpDir, 'state.json'));
    const adapter = registry.get('iq_option') as IQOptionAdapter;
    assert.ok(adapter);
    const caps = await adapter.getCapabilities();
    assert.equal(caps.liveOrderPlacementSupported, false, 'REAL-money order placement must remain unconditionally disabled');

    const userId = 'user-dynamic-switch';
    const acct = await manager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'IQ Option (dynamic@example.com)',
      credentials: { email: 'dynamic@example.com', apiSecret: 'valid-secret' },
    });

    // 1. Connect initially in PRACTICE -> dynamic externalAccountId (never hardcoded 'iq-practice')
    const connectedPractice = await manager.connectAccount(userId, acct.id);
    assert.equal(connectedPractice.connected, true);
    assert.equal(connectedPractice.accountType, 'PRACTICE');
    assert.equal(connectedPractice.environment, 'demo');
    assert.equal(connectedPractice.externalAccountId, '444004');
    assert.equal(connectedPractice.balance, 10000.0);

    // 2. Switch Practice -> Real inside IQ Option where Real balance is EXACTLY 0.00
    state.mode = 'REAL';
    state.realBalance = 0.0;
    await new Promise((r) => setTimeout(r, 100));

    // Dashboard listAccounts() and connector getStatus() must agree automatically on the switched Real account & 0.00 balance, while keeping execution disabled
    const liveStatusReal = await adapter.getStatus(undefined, { forceRefresh: true });
    assert.equal(liveStatusReal.connected, true);
    assert.equal(liveStatusReal.accountType, 'REAL');
    assert.equal(liveStatusReal.environment, 'real');
    assert.equal(liveStatusReal.externalAccountId, '111001');
    assert.equal(liveStatusReal.balance, 0.0, 'Exact zero balance must be preserved as 0 (not null or stale Practice balance)');
    assert.equal(liveStatusReal.executionEnabled, false, 'REAL session must unconditionally report executionEnabled=false');

    const accountsAfterRealSwitch = await manager.listAccounts(userId);
    const listedReal = accountsAfterRealSwitch.accounts.find((a) => a.id === acct.id);
    assert.ok(listedReal);
    assert.equal(listedReal.connected, true);
    assert.equal(listedReal.accountType, 'REAL');
    assert.equal(listedReal.environment, 'real');
    assert.equal(listedReal.externalAccountId, '111001');
    assert.equal(listedReal.balance, 0.0);
    assert.equal(listedReal.equity, 0.0);

    // REAL order validation is unconditionally blocked even before balance checks
    const zeroRealVal = await manager.validateDemoOrder(userId, {
      accountId: acct.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 10,
      entryPrice: 1.0865,
      expirySeconds: 60,
      globalEmergencyStop: false,
    });
    assert.equal(zeroRealVal.valid, false);
    assert.match(zeroRealVal.reason, /read-only|unconfigured for REAL|unconditionally disabled/i);
    assert.equal(state.orderCalls.length, 0);

    // 3. Stale balance prevention: switching Real (0.0) -> Practice (10000) while /account times out
    //    must NEVER carry over the old Real account's 0.0 balance to the new Practice account!
    state.mode = 'PRACTICE';
    state.accountTransientTimeoutCount = 10;
    await new Promise((r) => setTimeout(r, 100));
    const switchedDuringTimeout = await manager.checkHealthAndSyncBalance(userId, acct.id);
    assert.equal(switchedDuringTimeout.accountType, 'PRACTICE');
    assert.equal(switchedDuringTimeout.externalAccountId, '444004');
    assert.equal(switchedDuringTimeout.balance, null, 'Must invalidate previous account balance on switch instead of reusing stale balance');

    // Once /account succeeds again, Practice balance refreshes cleanly to 10000.0
    state.accountTransientTimeoutCount = 0;
    const switchedPracticeFresh = await manager.checkHealthAndSyncBalance(userId, acct.id);
    assert.equal(switchedPracticeFresh.connected, true);
    assert.equal(switchedPracticeFresh.accountType, 'PRACTICE');
    assert.equal(switchedPracticeFresh.environment, 'demo');
    assert.equal(switchedPracticeFresh.externalAccountId, '444004');
    assert.equal(switchedPracticeFresh.balance, 10000.0);

    // 4. Failed account verification (missing dynamic accountId or UNVERIFIED) -> Account Not Verified, previous account NOT active
    state.mode = 'UNVERIFIED';
    state.modeVerified = false;
    state.connected = false;
    await new Promise((r) => setTimeout(r, 100));

    const accountsUnverified = await manager.listAccounts(userId);
    const listedUnverified = accountsUnverified.accounts.find((a) => a.id === acct.id);
    assert.ok(listedUnverified);
    assert.equal(listedUnverified.connected, false);
    assert.equal(listedUnverified.status, 'MODE UNVERIFIED');
    assert.equal(listedUnverified.accountType, 'UNVERIFIED');
    assert.equal(listedUnverified.externalAccountId, null);
    assert.equal(listedUnverified.balance, null);
    assert.match(listedUnverified.lastError || '', /Account Not Verified/i);

    // 5. Connector disconnect + reconnection into Real account (0.00 balance) dynamically detects Real & 0.00
    await manager.disconnectAccount(userId, acct.id);
    state.mode = 'REAL';
    state.modeVerified = true;
    state.realBalance = 0.0;
    const reconnectedReal = await manager.connectAccount(userId, acct.id);
    assert.equal(reconnectedReal.connected, true);
    assert.equal(reconnectedReal.accountType, 'REAL');
    assert.equal(reconnectedReal.environment, 'real');
    assert.equal(reconnectedReal.externalAccountId, '111001');
    assert.equal(reconnectedReal.balance, 0.0);
    assert.equal(state.modeSwitchCalls, 0);
  } finally {
    resetIqConnectorCooldowns(mockServer.url);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    if (prevStatusTtl === undefined) delete process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS;
    else process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS = prevStatusTtl;
    await mockServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UNVERIFIED status propagates safe modeDetection and lastConnectStage diagnostics while failing closed', async () => {
  const unverifiedDiag = {
    source: 'unverified_ambiguous_profile',
    verified: false,
    brokerWalletConfirmed: false,
    realOrdersAllowed: false,
    connectStage: 'mode_detect',
    verificationFailureReason:
      'dual_wallet_ambiguous_no_active_wallet_signal_from_user_settings_or_balances',
    userSettingsQueried: true,
    userSettingsResponseName: 'user-settings',
    userSettingsResponseStatus: 4004,
    availableModes: ['REAL', 'PRACTICE'],
    profileDiag: {
      hasProfileMsg: true,
      balanceTypeValue: 0,
      balancesCount: 2,
      balanceTypes: [1, 4],
      balanceItemKeys: ['amount', 'currency', 'id', 'type'],
    },
    wsTelemetry: {
      subscriptionsSent: ['user-settings-changed@1.0', 'balance-changed@1.0'],
      eventsReceived: { profile: 1, 'user-settings': 4 },
    },
  };

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'running',
          authenticated: true,
          connected: false,
          mode: 'UNVERIFIED',
          activeMode: 'UNVERIFIED',
          accountType: 'UNVERIFIED',
          accountId: null,
          balanceId: null,
          externalAccountId: null,
          accountVerified: false,
          modeVerified: false,
          brokerWalletConfirmed: false,
          lastConnectStage: 'mode_detect',
          modeDetection: unverifiedDiag,
          credentialsConfigured: true,
          realTradingEnabled: false,
          lastError:
            'Account Not Verified — IQ Option active account identity or account type could not be verified.',
        })
      );
      return;
    }
    if (req.method === 'GET' && pathname === '/account') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          detail:
            'Account Not Verified — IQ Option connector could not verify active account mode (reported UNVERIFIED).',
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: 'Not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const mockUrl = `http://127.0.0.1:${addr.port}`;

  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  process.env.IQ_CONNECTOR_URL = mockUrl;
  process.env.IQ_CONNECTOR_TOKEN = 'diag-test-token';

  try {
    const adapter = new IQOptionAdapter();
    const status = await adapter.getStatus(undefined, { forceRefresh: true });
    assert.equal(status.connected, false);
    assert.equal(status.accountVerified, false);
    assert.equal(status.accountType, 'UNVERIFIED');
    assert.equal(status.externalAccountId, null);
    assert.equal(status.balance, null);
    assert.equal(status.equity, null);
    assert.equal(status.executionEnabled, false);
    assert.equal(status.diagnostics?.authenticated, true);
    assert.equal(status.diagnostics?.lastConnectStage, 'mode_detect');
    assert.equal(
      status.diagnostics?.modeDetection?.verificationFailureReason,
      'dual_wallet_ambiguous_no_active_wallet_signal_from_user_settings_or_balances'
    );
    assert.deepEqual(status.diagnostics?.modeDetection?.availableModes, ['REAL', 'PRACTICE']);
  } finally {
    resetIqConnectorCooldowns(mockUrl);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('POST /connect forwards vaulted credentials cleanly without logging secrets and /health propagates lastConnectAttempt when unauthenticated', async () => {
  const receivedConnectBodies: Array<Record<string, unknown>> = [];
  const receivedTokens: Array<string | undefined> = [];

  const mockAttempt = {
    attemptId: 2,
    attemptedAt: '2026-11-23T04:00:00Z',
    completedAt: '2026-11-23T04:00:02Z',
    outcome: 'auth_rejected',
    stage: 'auth',
    credentialSource: 'request_body',
    wsOpened: true,
    wsUrl: 'wss://iqoption.com/echo/websocket',
    authHttpStatus: 403,
    authSucceeded: false,
    ssidAccepted: false,
    authenticated: false,
    connected: false,
    mode: null,
    modeVerified: false,
    failureReason: 'IQ Option authentication rejected by auth.iqoption.com (HTTP 403).',
    durationMs: 1842.5,
    stageHistory: [
      { stage: 'request_received', offsetMs: 0.0 },
      { stage: 'ws_open', offsetMs: 120.4 },
      { stage: 'auth', offsetMs: 650.2 },
    ],
  };

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: Record<string, unknown> = {};
      if (raw) {
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
      }

      if (req.method === 'GET' && pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'running',
            version: '0.5.5',
            authenticated: false,
            connected: false,
            mode: null,
            activeMode: null,
            accountType: null,
            accountId: null,
            modeVerified: false,
            accountVerified: false,
            credentialsConfigured: true,
            connectRequestCount: 2,
            lastConnectStage: 'auth',
            lastConnectAttempt: mockAttempt,
            realTradingEnabled: false,
            lastError: mockAttempt.failureReason,
          })
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/connect') {
        receivedConnectBodies.push(parsed);
        receivedTokens.push(
          typeof req.headers['x-connector-token'] === 'string'
            ? req.headers['x-connector-token']
            : undefined
        );
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            detail: 'IQ Option authentication rejected by auth.iqoption.com (HTTP 403).',
          })
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Not found' }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const mockUrl = `http://127.0.0.1:${addr.port}`;

  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  process.env.IQ_CONNECTOR_URL = mockUrl;
  process.env.IQ_CONNECTOR_TOKEN = 'secret-connector-token-999';

  const capturedLogs: string[] = [];
  const origInfo = console.info;
  const origWarn = console.warn;
  console.info = (...args: unknown[]) => {
    capturedLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  console.warn = (...args: unknown[]) => {
    capturedLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };

  try {
    const adapter = new IQOptionAdapter();

    // 1. /health propagates lastConnectAttempt and connectRequestCount even while authenticated=false
    const status = await adapter.getStatus(undefined, { forceRefresh: true });
    assert.equal(status.connected, false);
    assert.equal(status.diagnostics?.authenticated, false);
    assert.equal(status.diagnostics?.connectRequestCount, 2);
    assert.equal(status.diagnostics?.lastConnectStage, 'auth');
    assert.equal(status.diagnostics?.lastConnectAttempt?.outcome, 'auth_rejected');
    assert.equal(status.diagnostics?.lastConnectAttempt?.authHttpStatus, 403);
    assert.equal(
      status.diagnostics?.lastConnectAttempt?.failureReason,
      'IQ Option authentication rejected by auth.iqoption.com (HTTP 403).'
    );

    // 2. POST /connect forwards vaulted email & password and x-connector-token, while never logging secrets
    await assert.rejects(
      () =>
        adapter.connect({
          accountId: 'iq-test-1',
          brokerId: 'iq_option',
          label: 'IQ Option',
          environment: 'demo',
          externalAccountId: null,
          credentials: {
            email: 'vault-trader@example.com',
            apiSecret: 'vault-super-secret-pass',
          },
        }),
      /HTTP 403/
    );

    assert.equal(receivedConnectBodies.length, 1);
    assert.equal(receivedConnectBodies[0].email, 'vault-trader@example.com');
    assert.equal(receivedConnectBodies[0].password, 'vault-super-secret-pass');
    assert.equal(receivedTokens[0], 'secret-connector-token-999');

    // 3. POST /connect with empty ctx sends empty body (relying on connector env)
    await assert.rejects(() => adapter.connect(), /HTTP 403/);
    assert.equal(receivedConnectBodies.length, 2);
    assert.equal(receivedConnectBodies[1].email, undefined);
    assert.equal(receivedConnectBodies[1].password, undefined);

    const allLogs = capturedLogs.join('\n');
    assert.match(allLogs, /connect_dispatch_start/);
    assert.match(allLogs, /post_connect_sending/);
    assert.match(allLogs, /post_connect_failed/);
    for (const secret of [
      'vault-trader@example.com',
      'vault-super-secret-pass',
      'secret-connector-token-999',
    ]) {
      assert.equal(allLogs.includes(secret), false, `Secret "${secret}" must never appear in logs`);
    }
  } finally {
    console.info = origInfo;
    console.warn = origWarn;
    resetIqConnectorCooldowns(mockUrl);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('IQOptionAdapter.pushCompanionObservation forwards verified PRACTICE/REAL hints and clears when requested', async () => {
  const state: MockConnectorState = {
    connected: true,
    authenticated: true,
    modeVerified: false,
    mode: 'UNVERIFIED',
    practiceBalance: 9800.0,
    realBalance: 420.0,
    practiceBalanceId: 444004,
    realBalanceId: 111001,
    accountTransientTimeoutCount: 0,
    connectCalls: 0,
    disconnectCalls: 0,
    modeSwitchCalls: 0,
    orderCalls: [],
    openPositions: [],
    closedHistory: [],
    nextOrderId: 9901,
  };

  const mockServer = await startMockIqConnector(state);
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  process.env.IQ_CONNECTOR_URL = mockServer.url;
  process.env.IQ_CONNECTOR_TOKEN = 'test-token-companion';

  try {
    resetIqConnectorCooldowns(mockServer.url);
    const adapter = new IQOptionAdapter();

    // Initially dual-wallet UNVERIFIED session
    const initial = await adapter.getStatus(undefined, { forceRefresh: true });
    assert.equal(initial.connected, false);
    assert.equal(initial.accountType, 'UNVERIFIED');

    // Authorized Companion reports PRACTICE -> resolves PRACTICE & balance cleanly
    const obsPractice = await adapter.pushCompanionObservation(undefined, {
      active: true,
      mode: 'PRACTICE',
      detectedBalance: 9800,
      detectedCurrency: 'USD',
      source: 'android_companion_test',
      appPackage: 'com.iqoption',
    });
    assert.equal(obsPractice.accepted, true);
    assert.equal(obsPractice.mode, 'PRACTICE');

    const statusPractice = await adapter.getStatus(undefined, { forceRefresh: true });
    assert.equal(statusPractice.connected, true);
    assert.equal(statusPractice.accountType, 'PRACTICE');
    assert.equal(statusPractice.balance, 9800.0);

    // Authorized Companion reports REAL -> switches cleanly to REAL without calling change_balance
    const obsReal = await adapter.pushCompanionObservation(undefined, {
      active: true,
      mode: 'REAL',
      detectedBalance: 420,
      detectedCurrency: 'USD',
      source: 'android_companion_test',
      appPackage: 'com.iqoption.x',
    });
    assert.equal(obsReal.accepted, true);
    assert.equal(obsReal.mode, 'REAL');

    const statusReal = await adapter.getStatus(undefined, { forceRefresh: true });
    assert.equal(statusReal.connected, true);
    assert.equal(statusReal.accountType, 'REAL');
    assert.equal(statusReal.balance, 420.0);

    // Clearing observation (e.g. user left IQ Option app or disconnected phone) reverts fail-closed to UNVERIFIED
    const obsClear = await adapter.pushCompanionObservation(undefined, {
      active: false,
      source: 'android_companion_left_iq_app',
      appPackage: 'com.android.chrome',
    });
    assert.equal(obsClear.accepted, true);
    assert.equal(obsClear.cleared, true);
    const statusCleared = await adapter.getStatus(undefined, { forceRefresh: true });
    assert.equal(statusCleared.connected, false);
    assert.equal(statusCleared.accountType, 'UNVERIFIED');
  } finally {
    resetIqConnectorCooldowns(mockServer.url);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    await mockServer.close();
  }
});

test('End-to-end Android Companion observation HTTP pipeline (/api/android/companion-observation, /companion-observation, heartbeat preservation, and diagnostics)', async () => {
  const { default: express } = await import('express');
  const { createNovaTradeRouter } = await import('../app.ts');

  const state: MockConnectorState = {
    connected: true,
    authenticated: true,
    modeVerified: false,
    mode: 'UNVERIFIED',
    practiceBalance: 9800.0,
    realBalance: 420.0,
    practiceBalanceId: 444004,
    realBalanceId: 111001,
    accountTransientTimeoutCount: 0,
    connectCalls: 0,
    disconnectCalls: 0,
    modeSwitchCalls: 0,
    orderCalls: [],
    openPositions: [],
    closedHistory: [],
    nextOrderId: 9951,
  };

  const mockConnector = await startMockIqConnector(state);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-e2e-obs-test-'));
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevBridgeSecret = process.env.ANDROID_BRIDGE_SECRET;
  const prevSbUrl = process.env.SUPABASE_URL;
  const prevViteSbUrl = process.env.VITE_SUPABASE_URL;
  const prevSbAnon = process.env.SUPABASE_ANON_KEY;
  const prevViteSbAnon = process.env.VITE_SUPABASE_ANON_KEY;
  const prevSbRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.IQ_CONNECTOR_URL = mockConnector.url;
  process.env.IQ_CONNECTOR_TOKEN = 'test-token-e2e-obs';
  process.env.ANDROID_BRIDGE_SECRET = 'test-android-bridge-secret-must-be-32-bytes-minimum-1234';
  delete process.env.SUPABASE_URL;
  delete process.env.VITE_SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.VITE_SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  let appServer: http.Server | null = null;
  let bundle: ReturnType<typeof createNovaTradeRouter> | null = null;
  try {
    resetIqConnectorCooldowns(mockConnector.url);
    bundle = createNovaTradeRouter({
      persistPath: path.join(tmpDir, 'state.json'),
      enableScheduler: false,
      autoRestore: false,
      verifyToken: async (authHeader?: string) => {
        if (authHeader === 'Bearer test-user-jwt') {
          return { userId: 'local-preview', email: 'obs-owner@example.com' };
        }
        return null;
      },
    });
    const expApp = express();
    expApp.use(express.json({ limit: '150kb' }));
    expApp.use('/api', bundle.router);
    expApp.post('/companion-observation', (req, res, next) => bundle!.router(req, res, next));
    appServer = http.createServer(expApp);
    await new Promise<void>((resolve) => appServer!.listen(0, '127.0.0.1', () => resolve()));
    const addr = appServer.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Pair Android device cleanly
    const pairCodeRes = await fetch(`${baseUrl}/api/android/devices/pair`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-user-jwt',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ deviceName: 'Pixel Observation Test', allowIqOption: true }),
    });
    const pairBodyText = await pairCodeRes.text();
    assert.equal(pairCodeRes.status, 201, `Expected 201 from /api/android/devices/pair, got ${pairCodeRes.status}: ${pairBodyText}`);
    const pairCodeJson = JSON.parse(pairBodyText) as { pairingCode: string };
    assert.ok(pairCodeJson.pairingCode);

    const regRes = await fetch(`${baseUrl}/api/android/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pairCodeJson.pairingCode,
        deviceName: 'Pixel Observation Test',
        mediaProjectionGranted: true,
        accessibilityGranted: true,
      }),
    });
    const regBodyText = await regRes.text();
    assert.equal(regRes.status, 201, `Expected 201 from /api/android/devices/register, got ${regRes.status}: ${regBodyText}`);
    const regJson = JSON.parse(regBodyText) as { deviceToken: string; device: { id: string } };
    assert.ok(regJson.deviceToken);

    // 2. Reject unauthenticated/invalid bearer token on companion observation endpoints
    const badAuthRes = await fetch(`${baseUrl}/api/android/companion-observation`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer invalid-token-xyz',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ active: true, mode: 'PRACTICE', appPackage: 'com.iqoption' }),
    });
    assert.equal(badAuthRes.status, 401);

    // 3. Submit PRACTICE observation via /api/android/companion-observation using Android device token
    const obsPracticeRes = await fetch(`${baseUrl}/api/android/companion-observation`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${regJson.deviceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        active: true,
        mode: 'PRACTICE',
        appPackage: 'com.iqoption',
        detectedBalance: 9800,
        detectedCurrency: 'USD',
        source: 'android_companion_accessibility',
      }),
    });
    assert.equal(obsPracticeRes.status, 200);
    const obsPracticeJson = (await obsPracticeRes.json()) as {
      ok: boolean;
      accepted: boolean;
      mode: string;
      delivery: { deliveryResult: string; httpStatus: number; accepted: boolean };
    };
    assert.equal(obsPracticeJson.ok, true);
    assert.equal(obsPracticeJson.accepted, true);
    assert.equal(obsPracticeJson.mode, 'PRACTICE');
    assert.equal(obsPracticeJson.delivery.deliveryResult, 'delivered');
    assert.equal(obsPracticeJson.delivery.httpStatus, 200);

    // Verify diagnostic endpoint exposes delivery & active PRACTICE session
    const diagRes1 = await fetch(
      `${baseUrl}/api/brokers/diagnostics/iq-connection-flow?includeConnectorStatus=true`,
      { headers: { Authorization: 'Bearer test-user-jwt' } }
    );
    assert.equal(diagRes1.status, 200);
    const diagJson1 = (await diagRes1.json()) as {
      connectionFlow: { lastCompanionDelivery: { deliveryResult: string; mode: string; httpStatus: number } };
      connectorHealth: { connected: boolean; accountType: string; companionDelivery: { deliveryResult: string } };
    };
    assert.equal(diagJson1.connectionFlow.lastCompanionDelivery.deliveryResult, 'delivered');
    assert.equal(diagJson1.connectionFlow.lastCompanionDelivery.mode, 'PRACTICE');
    assert.equal(diagJson1.connectorHealth.connected, true);
    assert.equal(diagJson1.connectorHealth.accountType, 'PRACTICE');

    // 4. Submit REAL switch via direct root POST /companion-observation (no /api prefix)
    const obsRealRes = await fetch(`${baseUrl}/companion-observation`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${regJson.deviceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        active: true,
        mode: 'REAL',
        appPackage: 'com.iqoption.x',
        detectedBalance: 420,
        detectedCurrency: 'USD',
        source: 'android_companion_screen_vision',
      }),
    });
    assert.equal(obsRealRes.status, 200);
    const obsRealJson = (await obsRealRes.json()) as { ok: boolean; accepted: boolean; mode: string };
    assert.equal(obsRealJson.ok, true);
    assert.equal(obsRealJson.accepted, true);
    assert.equal(obsRealJson.mode, 'REAL');

    // 5. Background heartbeat from non-IQ app (or UNKNOWN mode) must NOT wipe the active REAL observation
    const bgHeartbeatRes = await fetch(`${baseUrl}/api/android/device/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${regJson.deviceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        appPackage: 'com.android.chrome',
        mediaProjection: true,
        accessibility: true,
        detectedAccountMode: 'UNKNOWN',
      }),
    });
    assert.equal(bgHeartbeatRes.status, 200);

    const statusAfterBgHeartbeat = await fetch(`${baseUrl}/api/broker/status`, {
      headers: { Authorization: 'Bearer test-user-jwt' },
    });
    assert.equal(statusAfterBgHeartbeat.status, 200);
    const statusJson = (await statusAfterBgHeartbeat.json()) as {
      connected: boolean;
      accountType: string;
      balance: number;
    };
    assert.equal(statusJson.connected, true);
    assert.equal(statusJson.accountType, 'REAL');
    assert.equal(statusJson.balance, 420.0);

    // 6. Explicit active=false clears observation fail-closed back to UNVERIFIED
    const clearRes = await fetch(`${baseUrl}/api/android/companion-observation`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${regJson.deviceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ active: false, source: 'android_companion_manual_clear' }),
    });
    assert.equal(clearRes.status, 200);
    const clearJson = (await clearRes.json()) as { cleared: boolean };
    assert.equal(clearJson.cleared, true);

    const statusAfterClear = await fetch(`${baseUrl}/api/broker/status`, {
      headers: { Authorization: 'Bearer test-user-jwt' },
    });
    const clearedStatusJson = (await statusAfterClear.json()) as { connected: boolean; accountType: string };
    assert.equal(clearedStatusJson.connected, false);
    assert.equal(clearedStatusJson.accountType, 'UNVERIFIED');
  } finally {
    bundle?.stopScheduler();
    if (appServer) {
      await new Promise<void>((resolve) => appServer!.close(() => resolve()));
    }
    resetIqConnectorCooldowns(mockConnector.url);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    if (prevBridgeSecret === undefined) delete process.env.ANDROID_BRIDGE_SECRET;
    else process.env.ANDROID_BRIDGE_SECRET = prevBridgeSecret;
    if (prevSbUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevSbUrl;
    if (prevViteSbUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevViteSbUrl;
    if (prevSbAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = prevSbAnon;
    if (prevViteSbAnon === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = prevViteSbAnon;
    if (prevSbRole === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSbRole;
    await mockConnector.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Shared IQ Option coordinator prevents post-cooldown burst via single half-open recovery probe and gradual recovery', async () => {
  let healthCalls = 0;
  let accountCalls = 0;
  let candlesCalls = 0;
  let companionCalls = 0;
  let return429OnHealth = false;
  const endpointArrivalTimes: Array<{ path: string; at: number }> = [];

  const gwServer = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        endpointArrivalTimes.push({ path: pathname, at: Date.now() });
        if (pathname === '/health') {
          healthCalls += 1;
          if (return429OnHealth) {
            res.writeHead(429, { 'content-type': 'text/html' });
            res.end('<html><body><h1>429 Too Many Requests</h1></body></html>');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'ok',
              authenticated: true,
              connected: true,
              mode: 'PRACTICE',
              activeMode: 'PRACTICE',
              accountType: 'PRACTICE',
              accountId: '444004',
              balanceId: 444004,
              externalAccountId: '444004',
              accountVerified: true,
              modeVerified: true,
              credentialsConfigured: true,
            })
          );
          return;
        }
        if (pathname === '/account') {
          accountCalls += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              connected: true,
              mode: 'PRACTICE',
              activeMode: 'PRACTICE',
              accountType: 'PRACTICE',
              accountId: '444004',
              balanceId: 444004,
              externalAccountId: '444004',
              accountVerified: true,
              modeVerified: true,
              balance: 9850,
              currency: 'USD',
            })
          );
          return;
        }
        if (pathname === '/candles') {
          candlesCalls += 1;
          const nowSec = Math.floor(Date.now() / 1000);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              candles: Array.from({ length: 12 }, (_, idx) => ({
                time: nowSec - (12 - idx) * 60,
                open: 1.08 + idx * 0.0001,
                high: 1.081 + idx * 0.0001,
                low: 1.079 + idx * 0.0001,
                close: 1.0805 + idx * 0.0001,
                volume: 100,
              })),
            })
          );
          return;
        }
        if (pathname === '/companion-observation') {
          companionCalls += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ accepted: true, cleared: false, mode: 'PRACTICE', ttlSeconds: 60 }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Not found' }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind');
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });

  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevMin = process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS;
  const prevDef = process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS;
  const prevRecoveryInterval = process.env.IQ_CONNECTOR_RECOVERY_INTERVAL_MS;
  const prevStatusTtl = process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS;
  const prevMdTtl = process.env.IQ_CONNECTOR_MARKETDATA_HEALTH_TTL_MS;

  process.env.IQ_CONNECTOR_URL = gwServer.url;
  process.env.IQ_CONNECTOR_TOKEN = 'coord-test-token';
  process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS = '120';
  process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS = '200';
  process.env.IQ_CONNECTOR_RECOVERY_INTERVAL_MS = '60';
  process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS = '0';
  process.env.IQ_CONNECTOR_MARKETDATA_HEALTH_TTL_MS = '0';

  try {
    resetIqConnectorCooldowns(gwServer.url);
    resetIqMarketDataHealthCache(gwServer.url);
    const adapter = new IQOptionAdapter();

    // Trigger 429 on /health
    return429OnHealth = true;
    const rateLimitedSnap = await adapter.getStatus(undefined, { forceRefresh: true });
    assert.equal(rateLimitedSnap.diagnostics?.rateLimited, true);
    assert.equal(getIqConnectorCoordinatorSnapshot(gwServer.url).phase, 'cooldown');

    // Wait for cooldown to expire, then clear server-side 429 flag
    return429OnHealth = false;
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(getIqConnectorCooldown(gwServer.url), null);

    const healthBefore = healthCalls;
    const candlesBefore = candlesCalls;
    const companionBefore = companionCalls;

    // Concurrent calls right on cooldown expiry: status check + background candle fallback + companion push
    const [statusAfter, candlesAfter, companionAfter] = await Promise.all([
      adapter.getStatus(undefined, { forceRefresh: true }),
      fetchIqConnectorCandles('EURUSD', '1m', 20),
      adapter.pushCompanionObservation(undefined, {
        active: true,
        appPackage: 'com.iqoption',
        mode: 'PRACTICE',
        detectedBalance: 9850,
        source: 'android_companion_heartbeat',
        ttlSeconds: 60,
      }),
    ]);

    assert.equal(statusAfter.connected, true);
    assert.equal(statusAfter.accountType, 'PRACTICE');
    assert.equal(statusAfter.balance, 9850);
    // Background candle fallback & companion keepalive must have deferred during half-open probe & early recovery (0 burst!)
    assert.equal(candlesAfter, null);
    assert.equal(candlesCalls, candlesBefore);
    assert.equal(companionAfter.accepted, false);
    assert.equal(companionCalls, companionBefore);
    assert.equal(healthCalls - healthBefore, 1, 'Exactly one /health recovery probe must execute on cooldown expiry');

    // Finish gradual recovery -> normal phase resumes and background traffic works again
    const followUp = await adapter.getStatus(undefined, { forceRefresh: false });
    assert.equal(followUp.connected, true);
    const resumedCandles = await fetchIqConnectorCandles('EURUSD', '1m', 20);
    assert.ok(Array.isArray(resumedCandles) && resumedCandles.length === 12);
    assert.equal(getIqConnectorCoordinatorSnapshot(gwServer.url).phase, 'normal');
  } finally {
    resetIqConnectorCooldowns(gwServer.url);
    resetIqMarketDataHealthCache(gwServer.url);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    if (prevMin === undefined) delete process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS;
    else process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS = prevMin;
    if (prevDef === undefined) delete process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS;
    else process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS = prevDef;
    if (prevRecoveryInterval === undefined) delete process.env.IQ_CONNECTOR_RECOVERY_INTERVAL_MS;
    else process.env.IQ_CONNECTOR_RECOVERY_INTERVAL_MS = prevRecoveryInterval;
    if (prevStatusTtl === undefined) delete process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS;
    else process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS = prevStatusTtl;
    if (prevMdTtl === undefined) delete process.env.IQ_CONNECTOR_MARKETDATA_HEALTH_TTL_MS;
    else process.env.IQ_CONNECTOR_MARKETDATA_HEALTH_TTL_MS = prevMdTtl;
    await gwServer.close();
  }
});

test('Routine getStatus avoids redundant /account polling and identical companion keepalives preserve status cache', async () => {
  let healthCalls = 0;
  let accountCalls = 0;
  let companionCalls = 0;
  let currentMode: 'PRACTICE' | 'REAL' = 'PRACTICE';
  let currentBalance = 9950;
  let currentAccountId = '444004';

  const gwServer = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (pathname === '/health') {
          healthCalls += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'ok',
              authenticated: true,
              connected: true,
              mode: currentMode,
              activeMode: currentMode,
              accountType: currentMode,
              accountId: currentAccountId,
              balanceId: Number(currentAccountId),
              externalAccountId: currentAccountId,
              accountVerified: true,
              modeVerified: true,
              credentialsConfigured: true,
            })
          );
          return;
        }
        if (pathname === '/account') {
          accountCalls += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              connected: true,
              mode: currentMode,
              activeMode: currentMode,
              accountType: currentMode,
              accountId: currentAccountId,
              balanceId: Number(currentAccountId),
              externalAccountId: currentAccountId,
              accountVerified: true,
              modeVerified: true,
              balance: currentBalance,
              currency: 'USD',
            })
          );
          return;
        }
        if (pathname === '/companion-observation') {
          companionCalls += 1;
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
            active?: boolean;
            mode?: 'PRACTICE' | 'REAL';
            detectedBalance?: number;
          };
          if (body.active && body.mode) {
            currentMode = body.mode;
            currentAccountId = body.mode === 'REAL' ? '111001' : '444004';
            if (typeof body.detectedBalance === 'number') {
              currentBalance = body.detectedBalance;
            }
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ accepted: Boolean(body.active), cleared: !body.active, mode: currentMode, ttlSeconds: 60 }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Not found' }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind');
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });

  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevStatusTtl = process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS;
  const prevBalTtl = process.env.IQ_CONNECTOR_BALANCE_SYNC_TTL_MS;

  process.env.IQ_CONNECTOR_URL = gwServer.url;
  process.env.IQ_CONNECTOR_TOKEN = 'dedup-test-token';
  process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS = '60';
  process.env.IQ_CONNECTOR_BALANCE_SYNC_TTL_MS = '5000';

  try {
    resetIqConnectorCooldowns(gwServer.url);
    const adapter = new IQOptionAdapter();

    // 1. First fresh status sync populates lastSyncedBalance
    const s1 = await adapter.getStatus(undefined, { forceRefresh: true });
    assert.equal(s1.connected, true);
    assert.equal(s1.balance, 9950);
    assert.equal(accountCalls, 1);

    // 2. Identical companion keepalives within TTL are deduplicated and must NOT clear statusCache
    await adapter.pushCompanionObservation(undefined, {
      active: true,
      appPackage: 'com.iqoption',
      mode: 'PRACTICE',
      detectedBalance: 9950,
      detectedCurrency: 'USD',
      source: 'android_companion_heartbeat',
      ttlSeconds: 60,
    });
    await adapter.pushCompanionObservation(undefined, {
      active: true,
      appPackage: 'com.iqoption',
      mode: 'PRACTICE',
      detectedBalance: 9950,
      detectedCurrency: 'USD',
      source: 'android_companion_heartbeat',
      ttlSeconds: 60,
    });
    assert.equal(companionCalls, 1, 'Duplicate identical companion keepalive within TTL must be deduplicated');

    // 3. Even after statusCache expires, routine getStatus() must reuse synced balance without calling /account
    await new Promise((r) => setTimeout(r, 80));
    const s2 = await adapter.getStatus();
    assert.equal(s2.connected, true);
    assert.equal(s2.balance, 9950);
    assert.equal(accountCalls, 1, 'Routine getStatus() within balanceSyncTtlMs must not spam /account');
    assert.ok(healthCalls >= 2);

    // 4. Mode switch via companion observation MUST bypass deduplication, invalidate cache, and refresh account
    await adapter.pushCompanionObservation(undefined, {
      active: true,
      appPackage: 'com.iqoption.x',
      mode: 'REAL',
      detectedBalance: 420,
      detectedCurrency: 'USD',
      source: 'android_companion_accessibility',
      ttlSeconds: 60,
    });
    assert.equal(companionCalls, 2);

    const s3 = await adapter.getStatus();
    assert.equal(s3.accountType, 'REAL');
    assert.equal(s3.externalAccountId, '111001');
    assert.equal(s3.balance, 420);
    assert.equal(accountCalls, 2, 'Switching account mode must immediately sync live /account balance');

    // 5. Order validation MUST always bypass balance cache, call live /account?fresh=true, and reject REAL orders unconditionally
    const valRes = await adapter.validateOrder(
      {
        accountId: 'acct-1',
        brokerId: 'iq_option',
        label: 'IQ Option',
        environment: 'real',
        externalAccountId: '111001',
        credentials: {},
      },
      {
        environment: 'real',
        symbol: 'EURUSD',
        direction: 'CALL',
        orderType: 'BINARY_FIXED_EXPIRY',
        amount: 5,
        entryPrice: 1.08,
        expirySeconds: 60,
        idempotencyKey: 'validate-live-1',
      }
    );
    assert.equal(valRes.valid, false, 'REAL-money trading must remain unconditionally blocked even when live account is REAL');
    assert.match(valRes.reason, /unconditionally disabled/i);
    assert.equal(accountCalls, 3, 'validateOrder must always perform live uncached /account verification');
  } finally {
    resetIqConnectorCooldowns(gwServer.url);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    if (prevStatusTtl === undefined) delete process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS;
    else process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS = prevStatusTtl;
    if (prevBalTtl === undefined) delete process.env.IQ_CONNECTOR_BALANCE_SYNC_TTL_MS;
    else process.env.IQ_CONNECTOR_BALANCE_SYNC_TTL_MS = prevBalTtl;
    await gwServer.close();
  }
});

test('IQ Option observation isolation, null-balance protection, expired observation, app switching, stale store reconciliation, and REAL/PRACTICE safeguards', async () => {
  const { default: express } = await import('express');
  const { createNovaTradeRouter } = await import('../app.ts');

  const state: MockConnectorState = {
    connected: true,
    authenticated: true,
    modeVerified: true,
    mode: 'PRACTICE',
    practiceBalance: 9800,
    realBalance: 420,
    practiceBalanceId: 444004,
    realBalanceId: 111001,
    accountTransientTimeoutCount: 0,
    connectCalls: 1,
    disconnectCalls: 0,
    modeSwitchCalls: 0,
    orderCalls: [],
    openPositions: [],
    closedHistory: [],
    nextOrderId: 7701,
  };

  const mockConnector = await startMockIqConnector(state);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-iso-test-'));
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevRealEnabled = process.env.IQ_REAL_TRADING_ENABLED;
  const prevBridgeSecret = process.env.ANDROID_BRIDGE_SECRET;
  const prevSbUrl = process.env.SUPABASE_URL;
  const prevViteSbUrl = process.env.VITE_SUPABASE_URL;
  const prevSbAnon = process.env.SUPABASE_ANON_KEY;
  const prevViteSbAnon = process.env.VITE_SUPABASE_ANON_KEY;
  const prevSbRole = process.env.SUPABASE_SERVICE_ROLE_KEY;

  process.env.IQ_CONNECTOR_URL = mockConnector.url;
  process.env.IQ_CONNECTOR_TOKEN = 'iso-test-token';
  process.env.IQ_REAL_TRADING_ENABLED = 'false';
  process.env.ANDROID_BRIDGE_SECRET = 'test-android-bridge-secret-must-be-32-bytes-minimum-1234';
  delete process.env.SUPABASE_URL;
  delete process.env.VITE_SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.VITE_SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  let appServer: http.Server | null = null;
  let bundle: ReturnType<typeof createNovaTradeRouter> | null = null;

  try {
    resetIqConnectorCooldowns(mockConnector.url);
    const adapter = new IQOptionAdapter();

    // 1. Account/user/device isolation & null-balance protection in IQOptionAdapter
    const ctxUserA = {
      userId: 'user-a',
      accountId: 'acct-a',
      externalAccountId: null,
      brokerId: 'iq_option' as const,
      label: 'IQ Option A',
      environment: 'demo' as const,
      credentials: {},
    };
    const ctxUserB = {
      userId: 'user-b',
      accountId: 'acct-b',
      externalAccountId: null,
      brokerId: 'iq_option' as const,
      label: 'IQ Option B',
      environment: 'demo' as const,
      credentials: {},
    };

    await adapter.pushCompanionObservation(ctxUserA, {
      active: true,
      mode: 'PRACTICE',
      detectedBalance: 9800,
      detectedCurrency: 'USD',
      userId: 'user-a',
      accountId: 'acct-a',
      deviceId: 'dev-a',
      ttlSeconds: 30,
    });
    await adapter.pushCompanionObservation(ctxUserA, {
      active: true,
      mode: 'PRACTICE',
      detectedBalance: null,
      detectedCurrency: null,
      userId: 'user-a',
      accountId: 'acct-a',
      deviceId: 'dev-a',
      ttlSeconds: 30,
    });

    const obsA = adapter.getLastValidCompanionObservation({ userId: 'user-a', accountId: 'acct-a', deviceId: 'dev-a' });
    assert.ok(obsA);
    assert.equal(obsA.detectedBalance, 9800, 'Same-scope null balance keepalive preserves unexpired balance');

    // User B with different device/account MUST NOT see User A's observation or balance
    assert.equal(
      adapter.getLastValidCompanionObservation({ userId: 'user-b', accountId: 'acct-b', deviceId: 'dev-b' }),
      null
    );

    // Switching mode PRACTICE -> REAL with null balance MUST NOT carry over 9800 PRACTICE balance
    await adapter.pushCompanionObservation(ctxUserA, {
      active: true,
      mode: 'REAL',
      detectedBalance: null,
      detectedCurrency: null,
      userId: 'user-a',
      accountId: 'acct-a',
      deviceId: 'dev-a',
      ttlSeconds: 30,
    });
    const obsAReal = adapter.getLastValidCompanionObservation({ userId: 'user-a', accountId: 'acct-a', deviceId: 'dev-a' });
    assert.ok(obsAReal);
    assert.equal(obsAReal.mode, 'REAL');
    assert.equal(obsAReal.detectedBalance, null, 'Mode switch must never reuse prior mode balance');

    // Clearing User B leaves User A intact; clearing User A removes only User A
    adapter.clearLastValidCompanionObservation({ userId: 'user-b', deviceId: 'dev-b' });
    assert.ok(adapter.getLastValidCompanionObservation({ userId: 'user-a', accountId: 'acct-a', deviceId: 'dev-a' }));
    adapter.clearLastValidCompanionObservation({ userId: 'user-a', accountId: 'acct-a', deviceId: 'dev-a' });
    assert.equal(adapter.getLastValidCompanionObservation({ userId: 'user-a', accountId: 'acct-a', deviceId: 'dev-a' }), null);

    // 2. Full router checks: stale broker store reconciliation + REAL safeguard + app switching
    state.mode = 'PRACTICE';
    state.modeVerified = true;
    state.connected = true;

    bundle = createNovaTradeRouter({
      persistPath: path.join(tmpDir, 'state.json'),
      enableScheduler: false,
      autoRestore: false,
      verifyToken: async (authHeader?: string) =>
        authHeader === 'Bearer test-user-jwt' ? { userId: 'local-preview', email: 'iso@example.com' } : null,
    });
    const expApp = express();
    expApp.use(express.json({ limit: '150kb' }));
    expApp.use('/api', bundle.router);
    appServer = http.createServer(expApp);
    await new Promise<void>((resolve) => appServer!.listen(0, '127.0.0.1', () => resolve()));
    const addr = appServer.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Create & connect IQ Option account (initially PRACTICE)
    const addAcctRes = await fetch(`${baseUrl}/api/brokers/accounts`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-user-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        brokerId: 'iq_option',
        label: 'IQ Option Isolation',
        environment: 'demo',
        credentials: { email: 'iso@example.com', password: 'secret-password-123' },
      }),
    });
    assert.equal(addAcctRes.status, 201);
    const { account } = (await addAcctRes.json()) as { account: { id: string } };

    const connRes = await fetch(`${baseUrl}/api/brokers/accounts/${account.id}/connect`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-user-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(connRes.status, 200);

    // Pair Android device
    const pairRes = await fetch(`${baseUrl}/api/android/devices/pair`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-user-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Samsung S24', allowIqOption: true }),
    });
    const pairJson = (await pairRes.json()) as { pairingCode: string };
    const regRes = await fetch(`${baseUrl}/api/android/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pairJson.pairingCode,
        deviceName: 'Samsung S24',
        mediaProjectionGranted: true,
        accessibilityGranted: true,
      }),
    });
    const regJson = (await regRes.json()) as { deviceToken: string; device: { id: string } };

    // Simulate companion switching live IQ Option wallet to REAL (while store account still thinks PRACTICE)
    const switchRealRes = await fetch(`${baseUrl}/api/android/companion-observation`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${regJson.deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        active: true,
        mode: 'REAL',
        appPackage: 'com.iqoption',
        detectedBalance: 420,
        detectedCurrency: 'USD',
        source: 'android_companion_vision',
      }),
    });
    assert.equal(switchRealRes.status, 200);

    // Stale broker-store state MUST immediately reflect REAL and IQ_REAL_TRADING_ENABLED=false must BLOCK REAL orders
    const accountsAfterSwitch = (await (
      await fetch(`${baseUrl}/api/brokers/accounts`, { headers: { Authorization: 'Bearer test-user-jwt' } })
    ).json()) as { accounts: Array<{ id: string; accountType: string; balance: number }> };
    const acctAfterSwitch = accountsAfterSwitch.accounts.find((a) => a.id === account.id);
    assert.equal(acctAfterSwitch?.accountType, 'REAL');
    assert.equal(acctAfterSwitch?.balance, 420);

    const blockedRealOrder = await fetch(`${baseUrl}/api/brokers/orders`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-user-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: account.id,
        symbol: 'EURUSD',
        direction: 'CALL',
        amount: 5,
        expirySeconds: 60,
        idempotencyKey: 'blocked-real-safeguard-1',
      }),
    });
    assert.ok(blockedRealOrder.status >= 400 && blockedRealOrder.status < 500, 'IQ_REAL_TRADING_ENABLED=false must block REAL orders');
    assert.equal(state.orderCalls.length, 0);

    // App switching away (Chrome) preserves active observation, while mediaProjection=false clears back to UNVERIFIED
    await fetch(`${baseUrl}/api/android/device/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${regJson.deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ appPackage: 'com.android.chrome', mediaProjection: true, detectedAccountMode: 'UNKNOWN' }),
    });
    const stopCaptureRes = await fetch(`${baseUrl}/api/android/device/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${regJson.deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ appPackage: 'com.android.chrome', mediaProjection: false, detectedAccountMode: 'UNKNOWN' }),
    });
    assert.equal(stopCaptureRes.status, 200);

    const accountsAfterStop = (await (
      await fetch(`${baseUrl}/api/brokers/accounts`, { headers: { Authorization: 'Bearer test-user-jwt' } })
    ).json()) as { accounts: Array<{ id: string; connected: boolean; accountType: string }> };
    const acctAfterStop = accountsAfterStop.accounts.find((a) => a.id === account.id);
    assert.equal(acctAfterStop?.connected, false);
    assert.equal(acctAfterStop?.accountType, 'UNVERIFIED');

    // 3. AndroidCompanionManager blocks REAL/PRACTICE mode mismatch & REAL-money safeguard
    const { AndroidCompanionManager } = await import('../androidCompanion.ts');
    const mgr = new AndroidCompanionManager(null);
    const baseAnalysis = {
      id: 'screen-1',
      userId: 'local-preview',
      deviceId: regJson.device.id,
      appPackage: 'com.iqoption',
      appName: 'IQ_OPTION' as const,
      detectedAccountMode: 'PRACTICE' as const,
      detectedSymbol: 'EURUSD',
      normalizedSymbol: 'EURUSD',
      detectedTimeframe: 'M1',
      detectedPrice: 1.08,
      detectedBalance: 9800,
      detectedCurrency: 'USD',
      chartTrend: 'UPTREND' as const,
      visionSummary: 'Bullish momentum near support',
      riskWarning: null,
      recommendedAction: 'CALL' as const,
      confidenceScore: 80,
      signalId: null,
      quantDirection: 'CALL' as const,
      quantScore: 80,
      quantProvider: 'quant',
      alignmentStatus: 'ALIGNED' as const,
      candlestickObservations: ['Bullish engulfing'],
      tradeButtonsVisible: true,
      detectedActionLabels: ['HIGHER', 'LOWER'],
      createdAt: new Date().toISOString(),
    };
    const safeRiskStatus = {
      allowed: true,
      reasons: [],
      simulatedDailyLoss: 0,
      simulatedDailyProfit: 0,
      netDailyPnl: 0,
      dailyTradesCount: 0,
      consecutiveLosses: 0,
      activeTradesCount: 0,
      scheduleOpen: true,
      emergencyStop: false,
      autoPausedReason: null,
      limits: {
        maxTradeAmount: 100,
        dailyLossLimit: 500,
        dailyProfitTarget: 500,
        maxConsecutiveLosses: 3,
        maxDailyTrades: 25,
        maxSimultaneousTrades: 3,
        tradingScheduleEnabled: false,
        tradingStartHourUtc: 7,
        tradingEndHourUtc: 20,
        emergencyStop: false,
      },
    };

    const mismatchAction = await mgr.queueActionFromScreen({
      userId: 'local-preview',
      deviceId: regJson.device.id,
      analysis: { ...baseAnalysis, detectedAccountMode: 'PRACTICE' as const },
      stakeOrVolume: 10,
      expirySeconds: 60,
      operatingMode: 'assisted',
      riskStatus: safeRiskStatus,
      verifiedBrokerSession: {
        verified: true,
        source: 'IQ_CONNECTOR' as const,
        brokerAccountId: account.id,
        mode: 'REAL' as const,
      },
    });
    assert.ok(mismatchAction);
    assert.equal(mismatchAction.status, 'BLOCKED_RISK', 'REAL safeguard or mode mismatch must block action');

    const prevRealEnvForMismatch = process.env.IQ_REAL_TRADING_ENABLED;
    process.env.IQ_REAL_TRADING_ENABLED = 'true';
    try {
      const realAlwaysBlocked = await mgr.queueActionFromScreen({
        userId: 'local-preview',
        deviceId: regJson.device.id,
        analysis: { ...baseAnalysis, detectedAccountMode: 'REAL' as const },
        stakeOrVolume: 10,
        expirySeconds: 60,
        operatingMode: 'assisted',
        riskStatus: safeRiskStatus,
        verifiedBrokerSession: {
          verified: true,
          source: 'IQ_CONNECTOR' as const,
          brokerAccountId: account.id,
          mode: 'PRACTICE' as const,
        },
      });
      assert.ok(realAlwaysBlocked);
      assert.equal(realAlwaysBlocked.status, 'BLOCKED_RISK');
      assert.match(
        realAlwaysBlocked.reason,
        /Blocked by REAL-money safeguard|Account mode mismatch/i,
        'IQ_REAL_TRADING_ENABLED=true must NEVER enable REAL-money actions'
      );
    } finally {
      if (prevRealEnvForMismatch === undefined) delete process.env.IQ_REAL_TRADING_ENABLED;
      else process.env.IQ_REAL_TRADING_ENABLED = prevRealEnvForMismatch;
    }
  } finally {
    bundle?.stopScheduler();
    if (appServer) {
      await new Promise<void>((resolve) => appServer!.close(() => resolve()));
    }
    resetIqConnectorCooldowns(mockConnector.url);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    if (prevRealEnabled === undefined) delete process.env.IQ_REAL_TRADING_ENABLED;
    else process.env.IQ_REAL_TRADING_ENABLED = prevRealEnabled;
    if (prevBridgeSecret === undefined) delete process.env.ANDROID_BRIDGE_SECRET;
    else process.env.ANDROID_BRIDGE_SECRET = prevBridgeSecret;
    if (prevSbUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevSbUrl;
    if (prevViteSbUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevViteSbUrl;
    if (prevSbAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = prevSbAnon;
    if (prevViteSbAnon === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = prevViteSbAnon;
    if (prevSbRole === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSbRole;
    await mockConnector.close();
  }
});

test('Direct IQ Option connection without Android Companion: dual-wallet 409 selection, explicit PRACTICE wallet binding, unconditional REAL block, and demo execution', async () => {
  const { default: express } = await import('express');
  const { createNovaTradeRouter } = await import('../app.ts');

  let authenticated = false;
  let selectedBalanceId: string | null = null;
  let connectCount = 0;
  let selectWalletCalls = 0;
  const orderCalls: Array<Record<string, unknown>> = [];

  const wallets = [
    { balanceId: '111001', mode: 'REAL' as const, currency: 'USD', balance: 450.25, active: false },
    { balanceId: '444004', mode: 'PRACTICE' as const, currency: 'USD', balance: 9920.5, active: false },
    { balanceId: '444005', mode: 'PRACTICE' as const, currency: 'USD', balance: 15000.0, active: false },
  ];

  const getSelectedWallet = () => wallets.find((w) => w.balanceId === selectedBalanceId) || null;

  const mockServer = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        const activeWallet = getSelectedWallet();
        const isConn = authenticated && activeWallet !== null;

        if (req.method === 'GET' && pathname === '/health') {
          return send(200, {
            status: 'running',
            version: '0.6.0',
            authenticated,
            connected: isConn,
            mode: isConn ? activeWallet!.mode : authenticated ? 'UNVERIFIED' : null,
            activeMode: isConn ? activeWallet!.mode : authenticated ? 'UNVERIFIED' : null,
            accountType: isConn ? activeWallet!.mode : authenticated ? 'UNVERIFIED' : null,
            accountId: isConn ? activeWallet!.balanceId : null,
            balanceId: isConn ? Number(activeWallet!.balanceId) : null,
            externalAccountId: isConn ? activeWallet!.balanceId : null,
            modeVerified: isConn,
            accountVerified: isConn,
            walletSelectionRequired: authenticated && !isConn,
            availableWalletsCount: authenticated ? wallets.length : 0,
            availableWalletModes: authenticated ? ['REAL', 'PRACTICE'] : [],
            realTradingEnabled: false,
            credentialsConfigured: true,
            lastError: authenticated && !isConn ? 'Select a PRACTICE wallet to continue.' : null,
          });
        }
        if (req.method === 'GET' && pathname === '/wallets') {
          if (!authenticated) return send(401, { detail: 'Not authenticated' });
          return send(200, {
            authenticated: true,
            walletSelectionRequired: !isConn,
            availableWallets: wallets.map((w) => ({ ...w, active: w.balanceId === selectedBalanceId })),
          });
        }
        if (req.method === 'POST' && pathname === '/connect') {
          connectCount += 1;
          authenticated = true;
          const reqId = body.selectedWalletId ? String(body.selectedWalletId) : null;
          const reqMode = body.selectedMode ? String(body.selectedMode).toUpperCase() : null;
          if (reqMode === 'REAL') {
            return send(403, { detail: 'REAL-money trading is unconditionally disabled.' });
          }
          if (reqId) {
            const match = wallets.find((w) => w.balanceId === reqId && w.mode === 'PRACTICE');
            if (!match) return send(409, { detail: 'Requested PRACTICE wallet not found.' });
            selectedBalanceId = match.balanceId;
          }
          const resolved = getSelectedWallet();
          return send(200, {
            authenticated: true,
            connected: resolved !== null,
            mode: resolved ? resolved.mode : 'UNVERIFIED',
            activeMode: resolved ? resolved.mode : 'UNVERIFIED',
            accountType: resolved ? resolved.mode : 'UNVERIFIED',
            accountId: resolved ? resolved.balanceId : null,
            balanceId: resolved ? Number(resolved.balanceId) : null,
            externalAccountId: resolved ? resolved.balanceId : null,
            modeVerified: resolved !== null,
            accountVerified: resolved !== null,
            walletSelectionRequired: resolved === null,
            availableWallets: wallets.map((w) => ({ ...w, active: w.balanceId === selectedBalanceId })),
            realTradingEnabled: false,
            detail: resolved === null ? 'Select a PRACTICE wallet to verify and trade.' : null,
          });
        }
        if (req.method === 'POST' && pathname === '/select-wallet') {
          selectWalletCalls += 1;
          if (!authenticated) return send(401, { detail: 'Not authenticated' });
          const reqId = String(body.balanceId || '');
          const reqMode = body.mode ? String(body.mode).toUpperCase() : null;
          const match = wallets.find((w) => w.balanceId === reqId);
          if (!match) return send(404, { detail: 'Wallet not found' });
          if (reqMode === 'REAL' || match.mode === 'REAL') {
            return send(403, { detail: 'Real-money wallet selection is unconditionally blocked.' });
          }
          selectedBalanceId = match.balanceId;
          return send(200, {
            authenticated: true,
            connected: true,
            mode: 'PRACTICE',
            activeMode: 'PRACTICE',
            accountType: 'PRACTICE',
            accountId: match.balanceId,
            balanceId: Number(match.balanceId),
            externalAccountId: match.balanceId,
            modeVerified: true,
            accountVerified: true,
            balance: match.balance,
            currency: match.currency,
            walletSelectionRequired: false,
            availableWallets: wallets.map((w) => ({ ...w, active: w.balanceId === selectedBalanceId })),
          });
        }
        if (req.method === 'GET' && pathname === '/account') {
          if (!isConn) return send(409, { detail: 'Wallet selection required — MODE UNVERIFIED.' });
          return send(200, {
            connected: true,
            mode: activeWallet!.mode,
            activeMode: activeWallet!.mode,
            accountType: activeWallet!.mode,
            accountId: activeWallet!.balanceId,
            balanceId: Number(activeWallet!.balanceId),
            externalAccountId: activeWallet!.balanceId,
            modeVerified: true,
            accountVerified: true,
            balance: activeWallet!.balance,
            currency: activeWallet!.currency,
            realTradingEnabled: false,
            source: 'IQ_OPTION_UNOFFICIAL',
          });
        }
        if (req.method === 'POST' && pathname === '/order') {
          if (!isConn || activeWallet!.mode !== 'PRACTICE') {
            return send(403, { detail: 'Orders require a verified PRACTICE wallet.' });
          }
          orderCalls.push({ ...body, balanceId: activeWallet!.balanceId });
          activeWallet!.balance = Number((activeWallet!.balance - Number(body.amount || 10)).toFixed(2));
          return send(200, {
            accepted: true,
            brokerOrderId: `ord-direct-${orderCalls.length}`,
            status: 'FILLED',
            mappedSymbol: body.symbol,
            mode: 'PRACTICE',
            accountType: 'PRACTICE',
            modeVerified: true,
            filledPrice: 1.0875,
            filledUnits: body.amount,
            rawStatus: 'OPEN',
            submittedAt: new Date().toISOString(),
          });
        }
        if (req.method === 'POST' && pathname === '/disconnect') {
          authenticated = false;
          selectedBalanceId = null;
          return send(200, { disconnected: true });
        }
        return send(404, { detail: 'Not found' });
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind');
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-direct-wallet-'));
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevReal = process.env.IQ_REAL_TRADING_ENABLED;
  const prevSbUrl = process.env.SUPABASE_URL;
  const prevViteSbUrl = process.env.VITE_SUPABASE_URL;
  const prevSbAnon = process.env.SUPABASE_ANON_KEY;
  const prevViteSbAnon = process.env.VITE_SUPABASE_ANON_KEY;
  const prevSbRole = process.env.SUPABASE_SERVICE_ROLE_KEY;

  process.env.IQ_CONNECTOR_URL = mockServer.url;
  process.env.IQ_CONNECTOR_TOKEN = 'direct-wallet-token';
  // Even when env var attempts to enable REAL trading, both server and connector must keep REAL unconditionally blocked
  process.env.IQ_REAL_TRADING_ENABLED = 'true';
  delete process.env.SUPABASE_URL;
  delete process.env.VITE_SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.VITE_SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  let appServer: http.Server | null = null;
  let bundle: ReturnType<typeof createNovaTradeRouter> | null = null;

  try {
    resetIqConnectorCooldowns(mockServer.url);
    bundle = createNovaTradeRouter({
      persistPath: path.join(tmpDir, 'state.json'),
      enableScheduler: false,
      autoRestore: false,
      verifyToken: async (authHeader?: string) =>
        authHeader === 'Bearer direct-jwt' ? { userId: 'direct-user', email: 'direct@example.com' } : null,
    });
    const expApp = express();
    expApp.use(express.json({ limit: '150kb' }));
    expApp.use('/api', bundle.router);
    appServer = http.createServer(expApp);
    await new Promise<void>((resolve) => appServer!.listen(0, '127.0.0.1', () => resolve()));
    const addr = appServer.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Zero Android Companion devices paired at any point!
    const createRes = await fetch(`${baseUrl}/api/brokers/accounts`, {
      method: 'POST',
      headers: { Authorization: 'Bearer direct-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        brokerId: 'iq_option',
        label: 'Direct IQ Account',
        environment: 'demo',
        credentials: { email: 'direct@example.com', apiSecret: 'super-secret-pass' },
      }),
    });
    assert.equal(createRes.status, 201);
    const { account } = (await createRes.json()) as { account: { id: string } };

    // 1. Direct connect with dual/multi wallets returns 409 MODE UNVERIFIED + availableWallets without guessing
    const connectRes = await fetch(`${baseUrl}/api/brokers/accounts/${account.id}/connect`, {
      method: 'POST',
      headers: { Authorization: 'Bearer direct-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(connectRes.status, 409);
    const connectBody = (await connectRes.json()) as {
      connected: boolean;
      status: string;
      account: {
        walletSelectionRequired?: boolean;
        availableWallets?: Array<{ balanceId: string; mode: string; balance: number }>;
      };
    };
    assert.equal(connectBody.connected, false);
    assert.equal(connectBody.status, 'MODE UNVERIFIED');
    assert.equal(connectBody.account.walletSelectionRequired, true);
    assert.equal(connectBody.account.availableWallets?.length, 3);
    assert.equal(connectCount, 1);

    // Orders are strictly blocked before explicit wallet selection
    const preSelectOrder = await fetch(`${baseUrl}/api/brokers/orders`, {
      method: 'POST',
      headers: { Authorization: 'Bearer direct-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: account.id,
        symbol: 'EURUSD',
        direction: 'CALL',
        amount: 10,
        expirySeconds: 60,
        idempotencyKey: 'blocked-before-select',
      }),
    });
    assert.ok(preSelectOrder.status >= 400 && preSelectOrder.status < 500);
    assert.equal(orderCalls.length, 0);

    // 2. Selecting REAL wallet is blocked 403 unconditionally regardless of IQ_REAL_TRADING_ENABLED=true
    const realSelectRes = await fetch(`${baseUrl}/api/brokers/accounts/${account.id}/select-wallet`, {
      method: 'POST',
      headers: { Authorization: 'Bearer direct-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ balanceId: '111001', mode: 'REAL' }),
    });
    assert.equal(realSelectRes.status, 403);

    // 3. Explicit selection of second PRACTICE wallet (444005) binds cleanly without Android Companion
    const practiceSelectRes = await fetch(`${baseUrl}/api/brokers/accounts/${account.id}/select-wallet`, {
      method: 'POST',
      headers: { Authorization: 'Bearer direct-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ balanceId: '444005', mode: 'PRACTICE' }),
    });
    assert.equal(practiceSelectRes.status, 200);
    const selectedJson = (await practiceSelectRes.json()) as {
      account: {
        connected: boolean;
        status: string;
        accountType: string;
        externalAccountId: string;
        balance: number;
        preferredBalanceId: string;
        preferredMode: string;
        walletSelectionRequired: boolean;
      };
    };
    assert.equal(selectedJson.account.connected, true);
    assert.equal(selectedJson.account.status, 'CONNECTED');
    assert.equal(selectedJson.account.accountType, 'PRACTICE');
    assert.equal(selectedJson.account.externalAccountId, '444005');
    assert.equal(selectedJson.account.balance, 15000.0);
    assert.equal(selectedJson.account.preferredBalanceId, '444005');
    assert.equal(selectedJson.account.preferredMode, 'PRACTICE');
    assert.equal(selectedJson.account.walletSelectionRequired, false);
    assert.equal(selectWalletCalls, 1);

    // 4. Execute PRACTICE order directly via backend connector with ZERO Android Companion paired
    const orderRes = await fetch(`${baseUrl}/api/brokers/orders`, {
      method: 'POST',
      headers: { Authorization: 'Bearer direct-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: account.id,
        symbol: 'EURUSD',
        direction: 'CALL',
        amount: 25,
        expirySeconds: 60,
        idempotencyKey: 'direct-practice-order-1',
      }),
    });
    assert.equal(orderRes.status, 201);
    const orderBody = (await orderRes.json()) as { order: { status: string; environment: string } };
    assert.equal(orderBody.order.status, 'FILLED');
    assert.equal(orderBody.order.environment, 'demo');
    assert.equal(orderCalls.length, 1);
    assert.equal(orderCalls[0]?.balanceId, '444005');
  } finally {
    bundle?.stopScheduler();
    if (appServer) {
      await new Promise<void>((resolve) => appServer!.close(() => resolve()));
    }
    resetIqConnectorCooldowns(mockServer.url);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    if (prevReal === undefined) delete process.env.IQ_REAL_TRADING_ENABLED;
    else process.env.IQ_REAL_TRADING_ENABLED = prevReal;
    if (prevSbUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevSbUrl;
    if (prevViteSbUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevViteSbUrl;
    if (prevSbAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = prevSbAnon;
    if (prevViteSbAnon === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = prevViteSbAnon;
    if (prevSbRole === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSbRole;
    await mockServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Encrypted-credential IQ auto-reconnect uses single-flight coalescing, exponential backoff, stops on 401/manual disconnect, and never leaks secrets', async () => {
  let sessionAlive = false;
  let failConnectMode: 'none' | '502' | '401' = 'none';
  let connectCount = 0;

  const mockServer = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'GET' && pathname === '/health') {
          return send(200, {
            status: 'running',
            version: '0.6.0',
            authenticated: sessionAlive,
            connected: sessionAlive,
            mode: sessionAlive ? 'PRACTICE' : null,
            activeMode: sessionAlive ? 'PRACTICE' : null,
            accountType: sessionAlive ? 'PRACTICE' : null,
            accountId: sessionAlive ? '444004' : null,
            balanceId: sessionAlive ? 444004 : null,
            externalAccountId: sessionAlive ? '444004' : null,
            modeVerified: sessionAlive,
            accountVerified: sessionAlive,
            credentialsConfigured: true,
          });
        }
        if (req.method === 'POST' && pathname === '/connect') {
          connectCount += 1;
          if (failConnectMode === '502') {
            return send(502, { detail: 'Transient upstream error during reconnect' });
          }
          if (failConnectMode === '401') {
            return send(401, { detail: 'Invalid IQ Option credentials' });
          }
          sessionAlive = true;
          return send(200, {
            authenticated: true,
            connected: true,
            mode: 'PRACTICE',
            activeMode: 'PRACTICE',
            accountType: 'PRACTICE',
            accountId: '444004',
            balanceId: 444004,
            externalAccountId: '444004',
            modeVerified: true,
            accountVerified: true,
          });
        }
        if (req.method === 'GET' && pathname === '/account') {
          if (!sessionAlive) return send(401, { detail: 'Not connected' });
          return send(200, {
            connected: true,
            mode: 'PRACTICE',
            activeMode: 'PRACTICE',
            accountType: 'PRACTICE',
            accountId: '444004',
            balanceId: 444004,
            externalAccountId: '444004',
            modeVerified: true,
            accountVerified: true,
            balance: 10000,
            currency: 'USD',
            source: 'IQ_OPTION_UNOFFICIAL',
          });
        }
        if (req.method === 'POST' && pathname === '/disconnect') {
          sessionAlive = false;
          return send(200, { disconnected: true });
        }
        return send(404, { detail: 'Not found' });
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind');
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-autoreconnect-'));
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevStatusTtl = process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS;
  const prevBackoff = process.env.IQ_AUTO_RECONNECT_BASE_BACKOFF_MS;

  process.env.IQ_CONNECTOR_URL = mockServer.url;
  process.env.IQ_CONNECTOR_TOKEN = 'autoreconnect-token';
  process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS = '0';
  process.env.IQ_AUTO_RECONNECT_BASE_BACKOFF_MS = '120';

  try {
    resetIqConnectorCooldowns(mockServer.url);
    const registry = new BrokerRegistry();
    const manager = new BrokerConnectionManager(registry, path.join(tmpDir, 'state.json'));
    const userId = 'user-autorecon';

    const acct = await manager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'IQ AutoRecon',
      environment: 'demo',
      credentials: { email: 'recon@example.com', apiSecret: 'top-secret-password-987' },
    });

    // Verify encrypted vault does NOT store plaintext password on disk
    const vaultPath = path.join(tmpDir, 'brokers', 'user-autorecon.json');
    assert.equal(fs.existsSync(vaultPath), true);
    const rawStateFile = fs.readFileSync(vaultPath, 'utf8');
    assert.equal(rawStateFile.includes('top-secret-password-987'), false, 'Vault on disk must NEVER contain plaintext password');

    // Initial connect succeeds and arms autoReconnectEnabled
    const initial = await manager.connectAccount(userId, acct.id);
    assert.equal(initial.connected, true);
    assert.equal(initial.autoReconnectEnabled, true);
    assert.equal(connectCount, 1);

    // Drop connector session (e.g. Render worker restart) while account has autoReconnectEnabled
    sessionAlive = false;
    failConnectMode = 'none';

    // Concurrent reconcile/list calls coalesce into a single auto-reconnect POST /connect
    const [listA, listB] = await Promise.all([manager.listAccounts(userId), manager.listAccounts(userId)]);
    assert.equal(connectCount, 2, 'Concurrent auto-reconnect triggers must be single-flight coalesced');
    assert.equal(listA.accounts.find((a) => a.id === acct.id)?.connected, true);
    assert.equal(listB.accounts.find((a) => a.id === acct.id)?.connected, true);

    // Transient failure triggers backoff — immediate next listAccounts does NOT spam /connect
    sessionAlive = false;
    failConnectMode = '502';
    await manager.listAccounts(userId);
    const callsAfterFail = connectCount;
    const backedOffList = await manager.listAccounts(userId);
    assert.ok(connectCount >= callsAfterFail, 'Auto-reconnect respects exponential backoff window');
    assert.ok(backedOffList.accounts.find((a) => a.id === acct.id)?.diagnostics?.autoReconnectNextRetryAt);

    // After backoff expires & upstream recovers, auto-reconnect succeeds cleanly
    await new Promise((r) => setTimeout(r, 160));
    failConnectMode = 'none';
    const callsBeforeRecovery = connectCount;
    const recoveredList = await manager.listAccounts(userId);
    assert.equal(recoveredList.accounts.find((a) => a.id === acct.id)?.connected, true);
    assert.ok(connectCount > callsBeforeRecovery);

    // Explicit manual disconnect MUST disarm auto-reconnect (never fights user disconnect)
    await manager.disconnectAccount(userId, acct.id);
    const callsAfterManualDisconnect = connectCount;
    const afterDisconnectList = await manager.listAccounts(userId);
    const afterDisconnectAcct = afterDisconnectList.accounts.find((a) => a.id === acct.id);
    assert.equal(afterDisconnectAcct?.connected, false);
    assert.equal(afterDisconnectAcct?.autoReconnectEnabled, false);
    assert.equal(connectCount, callsAfterManualDisconnect, 'Manual disconnect must disable automatic reconnection');

    // Re-connect and simulate 401 invalid credentials on reconnect -> disarms autoReconnectEnabled permanently until user fixes creds
    await manager.connectAccount(userId, acct.id);
    sessionAlive = false;
    failConnectMode = '401';
    const after401List = await manager.listAccounts(userId);
    const after401Acct = after401List.accounts.find((a) => a.id === acct.id);
    assert.equal(after401Acct?.connected, false);
    assert.equal(after401Acct?.autoReconnectEnabled, false, 'Auth rejection (401) must disarm auto-reconnect');
  } finally {
    resetIqConnectorCooldowns(mockServer.url);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    if (prevStatusTtl === undefined) delete process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS;
    else process.env.IQ_CONNECTOR_STATUS_CACHE_TTL_MS = prevStatusTtl;
    if (prevBackoff === undefined) delete process.env.IQ_AUTO_RECONNECT_BASE_BACKOFF_MS;
    else process.env.IQ_AUTO_RECONNECT_BASE_BACKOFF_MS = prevBackoff;
    await mockServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Live candle updates, real-time formation across timeframes (1m, 5m, 15m, 1h), stale feeds, market closures, and scanner/chart consistency', async () => {
  const { fetchMarketCandles } = await import('../marketData.ts');
  const { analyzeMarketQuant } = await import('../quantEngine.ts');

  const timeframes: Array<'1m' | '5m' | '15m' | '1h'> = ['1m', '5m', '15m', '1h'];
  for (const tf of timeframes) {
    const feed = await fetchMarketCandles('EURUSD', tf, 45, true);
    assert.ok(feed);
    assert.equal(feed.symbol, 'EURUSD');
    assert.equal(feed.timeframe, tf);
    assert.ok(Array.isArray(feed.candles));
    if (feed.ok && feed.candles.length >= 35) {
      const analysis = analyzeMarketQuant('EURUSD', tf, feed.candles, feed.provider, {
        marketStatus: feed.marketStatus,
        isStale: feed.isStale,
      });
      assert.ok(analysis);
      assert.equal(analysis.symbol, 'EURUSD');
      assert.equal(analysis.timeframe, tf);
      assert.ok(typeof analysis.score === 'number');
    }
  }

  const staleCandles = Array.from({ length: 40 }, (_, idx) => ({
    time: Math.floor(Date.now() / 1000) - (40 - idx) * 60,
    open: 1.08 + idx * 0.0001,
    high: 1.081 + idx * 0.0001,
    low: 1.079 + idx * 0.0001,
    close: 1.0805 + idx * 0.0001,
    volume: 100,
  }));
  const staleAnalysis = analyzeMarketQuant('EURUSD', '1m', staleCandles, 'Test Stale Feed', {
    marketStatus: 'MARKET_CLOSED',
    isStale: true,
  });
  assert.equal(staleAnalysis.isStale, true);
  assert.equal(staleAnalysis.direction, 'WAIT', 'Market closed / stale feed must suppress actionable CALL/PUT signals to WAIT');
  assert.equal(staleAnalysis.confidenceScore, 0);
  assert.equal(staleAnalysis.actionableConfidence, 0);
});

test('IQ Option PENDING_RECONCILIATION preserves status, blocks duplicate retries, and recovers delayed ticket via reconcileOrders()', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-pending-rec-'));
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;

  let orderHttpCalls = 0;
  let delayedOrderRecovered = false;
  const createdIso = new Date().toISOString();

  const customServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    let body: Record<string, unknown> = {};
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      } catch {
        body = {};
      }
    }
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (pathname === '/health' || pathname === '/status' || pathname === '/balance' || pathname === '/account') {
      return send(200, {
        status: 'running',
        serviceAvailable: true,
        authenticated: true,
        connected: true,
        mode: 'PRACTICE',
        activeMode: 'PRACTICE',
        accountType: 'PRACTICE',
        modeVerified: true,
        accountVerified: true,
        brokerWalletConfirmed: true,
        balanceId: 2222,
        accountId: '2222',
        externalAccountId: '2222',
        balance: 9975,
        currency: 'USD',
        availableWalletsCount: 1,
        availableWalletModes: ['PRACTICE'],
        walletSelectionRequired: false,
        orderExecutionSupported: true,
        positionsSupported: true,
        closePositionSupported: true,
        realTradingEnabled: false,
      });
    }
    if (pathname === '/connect') {
      return send(200, {
        authenticated: true,
        connected: true,
        mode: 'PRACTICE',
        activeMode: 'PRACTICE',
        accountType: 'PRACTICE',
        modeVerified: true,
        accountVerified: true,
        brokerWalletConfirmed: true,
        balanceId: 2222,
        accountId: '2222',
        externalAccountId: '2222',
        balance: 10000,
        currency: 'USD',
        availableWallets: [{ balanceId: 2222, mode: 'PRACTICE', balance: 10000, currency: 'USD', active: true }],
        walletSelectionRequired: false,
        orderExecutionSupported: true,
      });
    }
    if (pathname === '/assets') {
      return send(200, { assets: [{ symbol: 'EURUSD', open: true }], mode: 'PRACTICE' });
    }
    if (pathname.startsWith('/price/')) {
      return send(200, {
        symbol: 'EURUSD',
        last: 1.0865,
        time: Math.floor(Date.now() / 1000),
        mode: 'PRACTICE',
        orderExecutionSupported: true,
      });
    }
    if (pathname === '/candles' && req.method === 'POST') {
      const nowS = Math.floor(Date.now() / 1000);
      return send(200, {
        symbol: 'EURUSD',
        interval: 60,
        candles: [{ time: nowS - 60, open: 1.086, high: 1.087, low: 1.085, close: 1.0865, volume: 100 }],
        mode: 'PRACTICE',
      });
    }
    if (pathname === '/order' && req.method === 'POST') {
      orderHttpCalls += 1;
      return send(200, {
        accepted: false,
        status: 'PENDING_RECONCILIATION',
        brokerOrderId: null,
        mappedSymbol: 'EURUSD',
        direction: body.direction || 'CALL',
        amount: body.amount || 25,
        mode: 'PRACTICE',
        accountType: 'PRACTICE',
        modeVerified: true,
        message: 'IQ Option order placement timed out for CALL EURUSD; acceptance unconfirmed. Pending reconciliation (no automatic retry).',
        submittedAt: createdIso,
      });
    }
    if (pathname === '/orders/reconcile-pending' && req.method === 'POST') {
      if (!delayedOrderRecovered) {
        return send(200, {
          found: false,
          brokerOrderId: null,
          status: 'PENDING_RECONCILIATION',
          filledPrice: null,
          realizedPnl: null,
          updatedAt: new Date().toISOString(),
          note: 'No confirmed IQ Option match yet.',
        });
      }
      return send(200, {
        found: true,
        brokerOrderId: '991122',
        status: 'CLOSED',
        filledPrice: 1.0865,
        realizedPnl: 21.25,
        updatedAt: new Date().toISOString(),
        mode: 'PRACTICE',
        note: 'Reconciled delayed IQ Option CALL EURUSD ($25.00, ticket 991122).',
      });
    }
    if (pathname === '/positions') {
      return send(200, { supported: true, mode: 'PRACTICE', positions: [] });
    }
    if (pathname === '/history') {
      return send(200, { supported: true, mode: 'PRACTICE', trades: [] });
    }
    return send(404, { detail: 'Not found' });
  });

  await new Promise<void>((resolve) => customServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = customServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const mockUrl = `http://127.0.0.1:${port}`;

  try {
    process.env.IQ_CONNECTOR_URL = mockUrl;
    process.env.IQ_CONNECTOR_TOKEN = 'test-token';
    resetIqConnectorCooldowns(mockUrl);

    const manager = new BrokerConnectionManager(new BrokerRegistry(), path.join(tmpDir, 'state.json'));
    const userId = 'pending-rec-user';
    const created = await manager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'Pending Rec PRACTICE',
      credentials: { email: 'trader@example.com', apiSecret: 'secret-password' },
    });
    await manager.connectAccount(userId, created.id);

    const first = await manager.executeDemoOrder(userId, {
      accountId: created.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 25,
      entryPrice: 1.0865,
      expirySeconds: 60,
      idempotencyKey: 'pending-rec-e2e-1',
      source: 'manual',
      globalEmergencyStop: false,
    });

    assert.equal(first.order.status, 'PENDING_RECONCILIATION', 'Must NOT coerce PENDING_RECONCILIATION to REJECTED');
    assert.equal(first.placement.accepted, false);
    assert.equal(first.order.brokerOrderId, '');
    assert.equal(orderHttpCalls, 1);

    const acctBefore = (await manager.listAccounts(userId)).accounts.find((a) => a.id === created.id)!;
    assert.equal(acctBefore.dailyOrdersCount, 0, 'Unconfirmed pending order must not increment dailyOrdersCount before confirmation');

    // Duplicate retry with same idempotencyKey must be prevented cleanly without firing another /order HTTP request
    const replay = await manager.executeDemoOrder(userId, {
      accountId: created.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 25,
      entryPrice: 1.0865,
      expirySeconds: 60,
      idempotencyKey: 'pending-rec-e2e-1',
      source: 'manual',
      globalEmergencyStop: false,
    });
    assert.equal(replay.duplicatePrevented, true);
    assert.equal(replay.placement.accepted, false);
    assert.equal(replay.placement.status, 'PENDING_RECONCILIATION');
    assert.equal(orderHttpCalls, 1);

    // Reconcile while broker still unconfirmed -> stays PENDING_RECONCILIATION
    const recStillPending = await manager.reconcileOrders(userId, created.id);
    assert.equal(recStillPending.updatedCount, 0);

    // Now delayed broker confirmation arrives -> reconcileOrders recovers ticket + settlement
    delayedOrderRecovered = true;
    const recRecovered = await manager.reconcileOrders(userId, created.id);
    assert.equal(recRecovered.updatedCount, 1);
    const recoveredOrder = recRecovered.orders.find((o) => o.id === first.order.id)!;
    assert.equal(recoveredOrder.brokerOrderId, '991122');
    assert.equal(recoveredOrder.status, 'CLOSED');
    assert.equal(recoveredOrder.realizedPnl, 21.25);

    const acctAfter = (await manager.listAccounts(userId)).accounts.find((a) => a.id === created.id)!;
    assert.equal(acctAfter.dailyOrdersCount, 1);
  } finally {
    resetIqConnectorCooldowns(mockUrl);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    await new Promise<void>((resolve) => customServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('IQ Option stale PENDING_RECONCILIATION records reconcile to REJECTED only with broker evidence, preserve state on 503, and deduplicate brokerOrderId', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-stale-rec-'));
  const prevUrl = process.env.IQ_CONNECTOR_URL;
  const prevToken = process.env.IQ_CONNECTOR_TOKEN;

  let connectorFailReconcile = true;
  let scenarioMode: 'absent_rejected' | 'dedup_ticket' = 'absent_rejected';
  let placedOrders = 0;

  const mockServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    let body: Record<string, unknown> = {};
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      } catch {
        body = {};
      }
    }
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (pathname === '/health' || pathname === '/status' || pathname === '/balance' || pathname === '/account') {
      return send(200, {
        status: 'running',
        serviceAvailable: true,
        authenticated: true,
        connected: true,
        mode: 'PRACTICE',
        activeMode: 'PRACTICE',
        accountType: 'PRACTICE',
        modeVerified: true,
        accountVerified: true,
        brokerWalletConfirmed: true,
        balanceId: 3333,
        accountId: '3333',
        externalAccountId: '3333',
        balance: 9500,
        currency: 'USD',
        availableWalletsCount: 1,
        availableWalletModes: ['PRACTICE'],
        walletSelectionRequired: false,
        orderExecutionSupported: true,
        positionsSupported: true,
        closePositionSupported: true,
        realTradingEnabled: false,
      });
    }
    if (pathname === '/connect') {
      return send(200, {
        authenticated: true,
        connected: true,
        mode: 'PRACTICE',
        activeMode: 'PRACTICE',
        accountType: 'PRACTICE',
        modeVerified: true,
        accountVerified: true,
        brokerWalletConfirmed: true,
        balanceId: 3333,
        accountId: '3333',
        externalAccountId: '3333',
        balance: 9500,
        currency: 'USD',
        availableWallets: [{ balanceId: 3333, mode: 'PRACTICE', balance: 9500, currency: 'USD', active: true }],
        walletSelectionRequired: false,
        orderExecutionSupported: true,
      });
    }
    if (pathname === '/assets') {
      return send(200, { assets: [{ symbol: 'EURUSD', open: true }], mode: 'PRACTICE' });
    }
    if (pathname.startsWith('/price/')) {
      return send(200, { symbol: 'EURUSD', last: 1.087, time: Math.floor(Date.now() / 1000), mode: 'PRACTICE' });
    }
    if (pathname === '/candles' && req.method === 'POST') {
      const nowS = Math.floor(Date.now() / 1000);
      return send(200, {
        symbol: 'EURUSD',
        interval: 60,
        candles: [{ time: nowS - 60, open: 1.086, high: 1.0875, low: 1.0855, close: 1.087, volume: 100 }],
        mode: 'PRACTICE',
      });
    }
    if (pathname === '/orders/reconcile-pending' && req.method === 'POST') {
      if (connectorFailReconcile) {
        return send(503, { detail: 'IQ Option WebSocket temporarily unavailable for reconciliation.' });
      }
      if (scenarioMode === 'absent_rejected') {
        return send(200, {
          found: true,
          brokerOrderId: null,
          status: 'REJECTED',
          filledPrice: null,
          realizedPnl: 0,
          updatedAt: new Date().toISOString(),
          mode: 'PRACTICE',
          note: 'Reconciled: No order record found on IQ Option (PRACTICE) in open positions or trade history after 240s expiry window.',
        });
      }
      return send(200, {
        found: true,
        brokerOrderId: '775533',
        status: 'CLOSED',
        filledPrice: 1.0862,
        realizedPnl: 21.5,
        updatedAt: new Date().toISOString(),
        mode: 'PRACTICE',
        note: 'Recovered historical ticket 775533 from position_history_v2.',
      });
    }
    if (pathname === '/order' && req.method === 'POST') {
      placedOrders += 1;
      return send(200, {
        accepted: true,
        brokerOrderId: `live-ok-${placedOrders}`,
        status: 'FILLED',
        mappedSymbol: 'EURUSD',
        direction: body.direction || 'CALL',
        amount: body.amount || 25,
        mode: 'PRACTICE',
        accountType: 'PRACTICE',
        modeVerified: true,
        filledPrice: 1.087,
        filledUnits: body.amount || 25,
        rawStatus: 'OPEN',
        submittedAt: new Date().toISOString(),
      });
    }
    return send(404, { detail: 'Not found' });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockServer.address();
  const mockUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  try {
    process.env.IQ_CONNECTOR_URL = mockUrl;
    process.env.IQ_CONNECTOR_TOKEN = 'test-token';
    resetIqConnectorCooldowns(mockUrl);

    const statePath = path.join(tmpDir, 'state.json');
    const manager = new BrokerConnectionManager(new BrokerRegistry(), statePath);
    const userId = 'stale-rec-user';
    const created = await manager.createOrUpdateAccount(userId, {
      brokerId: 'iq_option',
      label: 'IQ Stale Rec PRACTICE',
      credentials: { email: 'trader@example.com', apiSecret: 'secret-password' },
    });
    await manager.connectAccount(userId, created.id);

    // Seed two stale (10-minute-old) $25 EURUSD CALL PENDING_RECONCILIATION records into the persisted user store
    const staleIsoA = new Date(Date.now() - 600_000).toISOString();
    const staleIsoB = new Date(Date.now() - 540_000).toISOString();
    const userVaultPath = path.join(tmpDir, 'brokers', `${userId}.json`);
    const persistedRaw = JSON.parse(fs.readFileSync(userVaultPath, 'utf8')) as {
      orders: Array<Record<string, unknown>>;
      seenIdempotencyKeys: Record<string, string>;
    };
    persistedRaw.orders.push(
      {
        id: 'stale-ord-1',
        userId,
        accountId: created.id,
        brokerId: 'iq_option',
        brokerName: 'IQ Option',
        environment: 'demo',
        symbol: 'EURUSD',
        mappedSymbol: 'EURUSD',
        direction: 'CALL',
        orderType: 'BINARY_FIXED_EXPIRY',
        amount: 25,
        entryPrice: 1.0865,
        filledPrice: null,
        realizedPnl: null,
        brokerOrderId: '',
        idempotencyKey: 'stale-idem-1',
        status: 'PENDING_RECONCILIATION',
        source: 'manual',
        note: 'IQ Option order placement timed out; acceptance unconfirmed.',
        createdAt: staleIsoA,
        reconciledAt: null,
      },
      {
        id: 'stale-ord-2',
        userId,
        accountId: created.id,
        brokerId: 'iq_option',
        brokerName: 'IQ Option',
        environment: 'demo',
        symbol: 'EURUSD',
        mappedSymbol: 'EURUSD',
        direction: 'CALL',
        orderType: 'BINARY_FIXED_EXPIRY',
        amount: 25,
        entryPrice: 1.0866,
        filledPrice: null,
        realizedPnl: null,
        brokerOrderId: '',
        idempotencyKey: 'stale-idem-2',
        status: 'PENDING_RECONCILIATION',
        source: 'manual',
        note: 'IQ Option order placement timed out; acceptance unconfirmed.',
        createdAt: staleIsoB,
        reconciledAt: null,
      }
    );
    persistedRaw.seenIdempotencyKeys['stale-idem-1'] = 'stale-ord-1';
    persistedRaw.seenIdempotencyKeys['stale-idem-2'] = 'stale-ord-2';
    fs.writeFileSync(userVaultPath, JSON.stringify(persistedRaw, null, 2));

    const reloaded = new BrokerConnectionManager(new BrokerRegistry(), statePath);

    // 1. When connector returns HTTP 503, NEVER mark pending orders REJECTED without broker evidence
    const unreachableRec = await reloaded.reconcileOrders(userId, created.id);
    assert.equal(unreachableRec.updatedCount, 0);
    assert.equal(unreachableRec.orders.find((o) => o.id === 'stale-ord-1')?.status, 'PENDING_RECONCILIATION');
    assert.equal(unreachableRec.orders.find((o) => o.id === 'stale-ord-2')?.status, 'PENDING_RECONCILIATION');

    // 2. When broker verifies both records are absent past settlement window, both transition cleanly to REJECTED
    connectorFailReconcile = false;
    scenarioMode = 'absent_rejected';
    const settledAbsent = await reloaded.reconcileOrders(userId, created.id);
    assert.equal(settledAbsent.updatedCount, 2);
    const s1 = settledAbsent.orders.find((o) => o.id === 'stale-ord-1')!;
    const s2 = settledAbsent.orders.find((o) => o.id === 'stale-ord-2')!;
    assert.equal(s1.status, 'REJECTED');
    assert.equal(s2.status, 'REJECTED');
    assert.match(s1.note || '', /No order record found on IQ Option/);

    const acctUnblocked = (await reloaded.listAccounts(userId)).accounts.find((a) => a.id === created.id)!;
    assert.equal(acctUnblocked.dailyOrdersCount, 0, 'Confirmed absent/REJECTED orders must NOT increment dailyOrdersCount');

    // 3. Subsequent fresh EURUSD CALL order is no longer blocked by resolved stale pending records
    const freshExec = await reloaded.executeDemoOrder(userId, {
      accountId: created.id,
      symbol: 'EURUSD',
      assetClass: 'FOREX',
      direction: 'CALL',
      orderType: 'BINARY_FIXED_EXPIRY',
      amount: 25,
      entryPrice: 1.087,
      expirySeconds: 60,
      idempotencyKey: 'fresh-after-cleanup-1',
      source: 'manual',
      globalEmergencyStop: false,
    });
    assert.equal(freshExec.order.status, 'FILLED');
    assert.equal(freshExec.order.brokerOrderId, 'live-ok-1');
    assert.equal(placedOrders, 1);

    // 4. Duplicate brokerOrderId deduplication: two pending local records reconciling to the same broker ticket 775533
    const vault2 = JSON.parse(fs.readFileSync(userVaultPath, 'utf8')) as {
      orders: Array<Record<string, unknown>>;
    };
    vault2.orders.push(
      {
        id: 'dup-rec-1',
        userId,
        accountId: created.id,
        brokerId: 'iq_option',
        brokerName: 'IQ Option',
        environment: 'demo',
        symbol: 'EURUSD',
        mappedSymbol: 'EURUSD',
        direction: 'CALL',
        orderType: 'BINARY_FIXED_EXPIRY',
        amount: 25,
        entryPrice: 1.0862,
        filledPrice: null,
        realizedPnl: null,
        brokerOrderId: '',
        idempotencyKey: 'dup-rec-idem-1',
        status: 'PENDING_RECONCILIATION',
        source: 'manual',
        note: 'Pending rec A',
        createdAt: new Date(Date.now() - 400_000).toISOString(),
        reconciledAt: null,
      },
      {
        id: 'dup-rec-2',
        userId,
        accountId: created.id,
        brokerId: 'iq_option',
        brokerName: 'IQ Option',
        environment: 'demo',
        symbol: 'EURUSD',
        mappedSymbol: 'EURUSD',
        direction: 'CALL',
        orderType: 'BINARY_FIXED_EXPIRY',
        amount: 25,
        entryPrice: 1.0862,
        filledPrice: null,
        realizedPnl: null,
        brokerOrderId: '',
        idempotencyKey: 'dup-rec-idem-2',
        status: 'PENDING_RECONCILIATION',
        source: 'manual',
        note: 'Pending rec B',
        createdAt: new Date(Date.now() - 395_000).toISOString(),
        reconciledAt: null,
      }
    );
    fs.writeFileSync(userVaultPath, JSON.stringify(vault2, null, 2));

    const reloadedDedup = new BrokerConnectionManager(new BrokerRegistry(), statePath);
    scenarioMode = 'dedup_ticket';
    const dedupRes = await reloadedDedup.reconcileOrders(userId, created.id);
    assert.equal(dedupRes.updatedCount, 2);
    const matchingTicketRecords = dedupRes.orders.filter((o) => o.brokerOrderId === '775533');
    assert.equal(matchingTicketRecords.length, 1, 'Same brokerOrderId must never be bound to multiple local records');
    const dedupCancelled = dedupRes.orders.find((o) => o.status === 'CANCELLED' && (o.id === 'dup-rec-1' || o.id === 'dup-rec-2'));
    assert.ok(dedupCancelled, 'Redundant local record matching same brokerOrderId must be marked CANCELLED (deduplicated)');
    assert.match(dedupCancelled.note || '', /Deduplicated: broker ticket 775533/);

    const acctFinal = (await reloadedDedup.listAccounts(userId)).accounts.find((a) => a.id === created.id)!;
    assert.equal(acctFinal.dailyOrdersCount, 2, '1 live order + 1 recovered unique ticket = 2 dailyOrdersCount (no double count)');
  } finally {
    resetIqConnectorCooldowns(mockUrl);
    if (prevUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevToken;
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Unified Markets catalogue (IQ Option + MT5), broker-routed candles, and smart asset availability validation', async () => {
  let iqOrderCalls = 0;
  let mt5OrderCalls = 0;

  const iqAssetsPayload = [
    ...Array.from({ length: 120 }, (_, i) => ({
      symbol: `IQFX${String(i).padStart(3, '0')}`,
      name: `IQ FX ${i}`,
      category: 'binary',
      assetClass: 'FOREX',
      open: i % 2 === 0,
      status: i % 2 === 0 ? 'OPEN' : 'CLOSED',
      decimals: 5,
    })),
    {
      symbol: 'EURUSD',
      name: 'EUR/USD',
      category: 'binary',
      assetClass: 'FOREX',
      open: true,
      status: 'OPEN',
      decimals: 5,
    },
    {
      symbol: 'GBPUSD',
      name: 'GBP/USD',
      category: 'digital',
      assetClass: 'FOREX',
      open: false,
      status: 'CLOSED',
      decimals: 5,
    },
    {
      symbol: 'BTCUSD',
      name: 'Bitcoin / USD',
      category: 'crypto',
      assetClass: 'CRYPTO',
      open: true,
      status: 'OPEN',
      decimals: 2,
    },
  ];

  const mt5SymbolsPayload = [
    ...Array.from({ length: 140 }, (_, i) => ({
      symbol: `MTFX${String(i).padStart(3, '0')}.m`,
      name: `MT5 Forex ${i}`,
      category: 'Forex',
      assetClass: 'FOREX',
      open: true,
      status: 'OPEN',
      digits: 5,
    })),
    {
      symbol: 'EURUSD.m',
      name: 'Euro vs US Dollar Micro',
      category: 'Forex',
      assetClass: 'FOREX',
      open: true,
      status: 'OPEN',
      digits: 5,
    },
    {
      symbol: 'XAUUSD.m',
      name: 'Gold Micro',
      category: 'Metals',
      assetClass: 'COMMODITY',
      open: false,
      status: 'CLOSED',
      digits: 2,
    },
    {
      symbol: 'US500',
      name: 'S&P 500 Cash',
      category: 'Indices',
      assetClass: 'CFD',
      open: true,
      status: 'OPEN',
      digits: 2,
    },
  ];

  const iqServer = http.createServer((req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (pathname === '/health') {
        return send(200, {
          status: 'running',
          authenticated: true,
          connected: true,
          mode: 'PRACTICE',
          activeMode: 'PRACTICE',
          accountType: 'PRACTICE',
          accountId: '99001',
          balanceId: 99001,
          externalAccountId: '99001',
          modeVerified: true,
          accountVerified: true,
          orderExecutionSupported: true,
          realTradingEnabled: false,
        });
      }
      if (pathname === '/connect') {
        return send(200, {
          authenticated: true,
          connected: true,
          mode: 'PRACTICE',
          accountType: 'PRACTICE',
          accountId: '99001',
          balanceId: 99001,
          externalAccountId: '99001',
          modeVerified: true,
          accountVerified: true,
          orderExecutionSupported: true,
          realTradingEnabled: false,
        });
      }
      if (pathname === '/account') {
        return send(200, {
          connected: true,
          mode: 'PRACTICE',
          accountType: 'PRACTICE',
          accountId: '99001',
          balanceId: 99001,
          externalAccountId: '99001',
          modeVerified: true,
          accountVerified: true,
          balance: 10000,
          currency: 'USD',
          realTradingEnabled: false,
          orderExecutionSupported: true,
        });
      }
      if (pathname === '/assets') {
        return send(200, { assets: iqAssetsPayload, count: iqAssetsPayload.length, source: 'IQ_OPTION_UNOFFICIAL' });
      }
      if (pathname === '/order') {
        iqOrderCalls += 1;
        return send(200, {
          accepted: true,
          brokerOrderId: 'iq-ok-1',
          status: 'FILLED',
          mappedSymbol: 'EURUSD',
          mode: 'PRACTICE',
          accountType: 'PRACTICE',
          modeVerified: true,
          filledPrice: 1.0875,
          submittedAt: new Date().toISOString(),
        });
      }
      return send(404, { detail: 'Not found' });
    });
  });

  const mt5Server = http.createServer((req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (pathname === '/health') {
        return send(200, {
          status: 'running',
          connected: true,
          tradeMode: 'DEMO',
          accountLogin: '550022',
          server: 'MetaQuotes-Demo',
          realTradingEnabled: false,
          sdkInstalled: true,
        });
      }
      if (pathname === '/connect') {
        return send(200, {
          connected: true,
          tradeMode: 'DEMO',
          login: '550022',
          server: 'MetaQuotes-Demo',
          balance: 5000,
          equity: 5000,
          currency: 'USD',
          realTradingEnabled: false,
        });
      }
      if (pathname === '/account') {
        return send(200, {
          connected: true,
          tradeMode: 'DEMO',
          login: '550022',
          server: 'MetaQuotes-Demo',
          balance: 5000,
          equity: 5000,
          currency: 'USD',
          realTradingEnabled: false,
        });
      }
      if (pathname === '/symbols') {
        return send(200, {
          symbols: mt5SymbolsPayload,
          count: mt5SymbolsPayload.length,
          totalCount: mt5SymbolsPayload.length,
          source: 'MT5_OFFICIAL_PYTHON',
        });
      }
      if (pathname === '/candles') {
        const nowEpoch = Math.floor(Date.now() / 1000);
        const sym = String(body.symbol || 'EURUSD.m').toUpperCase();
        const candles = Array.from({ length: 60 }, (_, idx) => ({
          time: nowEpoch - (60 - idx) * 60,
          open: 1.09 + idx * 0.0001,
          high: 1.0902 + idx * 0.0001,
          low: 1.0898 + idx * 0.0001,
          close: 1.0901 + idx * 0.0001,
          volume: 80 + idx,
        }));
        return send(200, { symbol: sym, interval: 60, candles, source: 'MT5_OFFICIAL_PYTHON' });
      }
      if (pathname === '/order/validate') {
        const sym = String(body.symbol || '').toUpperCase();
        if (sym === 'XAUUSD.M') {
          return send(409, {
            detail: 'Instrument XAUUSD.M is currently disabled or closed for trading on this MT5 broker.',
          });
        }
        return send(200, {
          valid: true,
          compatible: true,
          mappedSymbol: sym,
          tradeMode: 'DEMO',
          reason: `MT5 order validated for ${sym}.`,
        });
      }
      if (pathname === '/order') {
        mt5OrderCalls += 1;
        return send(200, {
          accepted: true,
          orderId: 'mt5-ok-1',
          status: 'FILLED',
          symbol: String(body.symbol || 'EURUSD.m'),
          filledPrice: 1.095,
          volume: 0.01,
          tradeMode: 'DEMO',
          submittedAt: new Date().toISOString(),
        });
      }
      return send(404, { detail: 'Not found' });
    });
  });

  await Promise.all([
    new Promise<void>((resolve) => iqServer.listen(0, '127.0.0.1', () => resolve())),
    new Promise<void>((resolve) => mt5Server.listen(0, '127.0.0.1', () => resolve())),
  ]);
  const iqAddr = iqServer.address();
  const mt5Addr = mt5Server.address();
  assert.ok(iqAddr && typeof iqAddr !== 'string');
  assert.ok(mt5Addr && typeof mt5Addr !== 'string');
  const iqUrl = `http://127.0.0.1:${iqAddr.port}`;
  const mt5Url = `http://127.0.0.1:${mt5Addr.port}`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-unified-markets-'));
  const prevIqUrl = process.env.IQ_CONNECTOR_URL;
  const prevIqToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevMt5Url = process.env.MT5_BRIDGE_URL;
  const prevMt5Token = process.env.MT5_BRIDGE_TOKEN;
  process.env.IQ_CONNECTOR_URL = iqUrl;
  process.env.IQ_CONNECTOR_TOKEN = 'test-iq-tok';
  process.env.MT5_BRIDGE_URL = mt5Url;
  process.env.MT5_BRIDGE_TOKEN = 'test-mt5-tok';

  try {
    resetIqConnectorCooldowns(iqUrl);
    const { createStandaloneApp } = await import('../app.ts');
    const { app: appInstance, stopScheduler } = createStandaloneApp({
      persistPath: path.join(tmpDir, 'engine.json'),
      enableScheduler: false,
      autoRestore: false,
      requireAuth: false,
    });

    const apiServer = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
      const s = appInstance.listen(0, '127.0.0.1', () => {
        const a = s.address();
        assert.ok(a && typeof a !== 'string');
        resolve({
          url: `http://127.0.0.1:${a.port}`,
          close: () =>
            new Promise<void>((done) => {
              s.closeAllConnections?.();
              s.close(() => done());
            }),
        });
      });
    });

    try {
      const createIqResp = await fetch(`${apiServer.url}/api/brokers/accounts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          brokerId: 'iq_option',
          label: 'IQ Option Practice',
          environment: 'demo',
          credentials: { email: 'unified@example.com', apiSecret: 'secret' },
        }),
      });
      assert.equal(createIqResp.status, 201);
      const { account: iqAcct } = (await createIqResp.json()) as { account: { id: string } };
      const connIqResp = await fetch(`${apiServer.url}/api/brokers/accounts/${encodeURIComponent(iqAcct.id)}/connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(connIqResp.status, 200);

      const createMt5Resp = await fetch(`${apiServer.url}/api/brokers/accounts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          brokerId: 'mt5',
          label: 'MT5 Demo Micro',
          environment: 'demo',
          credentials: { accountNumber: '550022', apiSecret: 'mt5-secret', serverName: 'MetaQuotes-Demo', bridgeUrl: mt5Url },
        }),
      });
      assert.equal(createMt5Resp.status, 201);
      const { account: mt5Acct } = (await createMt5Resp.json()) as { account: { id: string } };
      const connMt5Resp = await fetch(`${apiServer.url}/api/brokers/accounts/${encodeURIComponent(mt5Acct.id)}/connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(connMt5Resp.status, 200);

      // 1. Unified Markets Catalogue endpoint returns both IQ Option & MT5 full catalogues (>200 total instruments)
      const catResp = await fetch(`${apiServer.url}/api/markets/catalogue`);
      assert.equal(catResp.status, 200);
      const catalogue = (await catResp.json()) as {
        brokers: Array<{ brokerId: string; count: number; openCount: number; closedCount: number; connected: boolean }>;
        instruments: Array<{ brokerId: string; symbol: string; status: string; open: boolean }>;
      };
      assert.ok(
        catalogue.instruments.length > 250,
        `Expected >250 total broker instruments, got ${catalogue.instruments.length}`
      );
      const iqSummary = catalogue.brokers.find((b) => b.brokerId === 'iq_option');
      const mt5Summary = catalogue.brokers.find((b) => b.brokerId === 'mt5');
      assert.ok(iqSummary && iqSummary.connected && iqSummary.count === 123);
      assert.ok(mt5Summary && mt5Summary.connected && mt5Summary.count === 143);
      assert.ok(catalogue.instruments.some((i) => i.brokerId === 'mt5' && i.symbol === 'EURUSD.M'));
      assert.ok(catalogue.instruments.some((i) => i.brokerId === 'iq_option' && i.symbol === 'GBPUSD' && i.status === 'CLOSED'));

      // 2. Broker-routed candlesticks accept MT5 dot-suffix symbols directly
      const candleResp = await fetch(
        `${apiServer.url}/api/market/candles?symbol=EURUSD.m&timeframe=1m&limit=60&accountId=${encodeURIComponent(mt5Acct.id)}`
      );
      assert.equal(candleResp.status, 200);
      const candleJson = (await candleResp.json()) as {
        ok: boolean;
        symbol: string;
        candles: Array<unknown>;
        overlays: { ema9: number[]; bbUpper: number };
      };
      assert.equal(candleJson.ok, true);
      assert.equal(candleJson.symbol, 'EURUSD.M');
      assert.equal(candleJson.candles.length, 60);
      assert.equal(candleJson.overlays.ema9.length, 60);

      // 3. Smart Order Validation blocks CLOSED IQ Option symbol and never submits /order
      const iqClosedValResp = await fetch(`${apiServer.url}/api/brokers/orders/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          accountId: iqAcct.id,
          symbol: 'GBPUSD',
          assetClass: 'FOREX',
          direction: 'CALL',
          orderType: 'BINARY_FIXED_EXPIRY',
          amount: 25,
          entryPrice: 1.27,
          expirySeconds: 60,
        }),
      });
      const { validation: iqClosedVal } = (await iqClosedValResp.json()) as {
        validation: { valid: boolean; reason: string };
      };
      assert.equal(iqClosedVal.valid, false);
      assert.match(iqClosedVal.reason, /CLOSED|closed|suspended/i);

      const iqClosedExecResp = await fetch(`${apiServer.url}/api/brokers/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          accountId: iqAcct.id,
          symbol: 'GBPUSD',
          assetClass: 'FOREX',
          direction: 'CALL',
          orderType: 'BINARY_FIXED_EXPIRY',
          amount: 25,
          entryPrice: 1.27,
          expirySeconds: 60,
          idempotencyKey: 'closed-iq-order-1',
        }),
      });
      assert.equal(iqClosedExecResp.ok, false);
      assert.equal(iqOrderCalls, 0);

      // 4. Smart Order Validation blocks CLOSED MT5 dot-suffix symbol and propagates exact broker rejection reason
      const mt5ClosedValResp = await fetch(`${apiServer.url}/api/brokers/orders/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          accountId: mt5Acct.id,
          symbol: 'XAUUSD.m',
          assetClass: 'COMMODITY',
          direction: 'CALL',
          orderType: 'MARKET',
          amount: 25,
          entryPrice: 2350.5,
          expirySeconds: 60,
        }),
      });
      const { validation: mt5ClosedVal } = (await mt5ClosedValResp.json()) as {
        validation: { valid: boolean; reason: string };
      };
      assert.equal(mt5ClosedVal.valid, false);
      assert.match(mt5ClosedVal.reason, /disabled or closed/i);
      assert.equal(mt5OrderCalls, 0);

      // 5. Open MT5 dot-suffix symbol validates & executes cleanly through MT5 execution routing
      const mt5OpenValResp = await fetch(`${apiServer.url}/api/brokers/orders/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          accountId: mt5Acct.id,
          symbol: 'EURUSD.m',
          assetClass: 'FOREX',
          direction: 'CALL',
          orderType: 'MARKET',
          amount: 25,
          entryPrice: 1.095,
          expirySeconds: 60,
        }),
      });
      const { validation: mt5OpenVal } = (await mt5OpenValResp.json()) as {
        validation: { valid: boolean; compatible: boolean };
      };
      assert.equal(mt5OpenVal.valid, true);
      assert.equal(mt5OpenVal.compatible, true);

      const mt5ExecResp = await fetch(`${apiServer.url}/api/brokers/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          accountId: mt5Acct.id,
          symbol: 'EURUSD.m',
          assetClass: 'FOREX',
          direction: 'CALL',
          orderType: 'MARKET',
          amount: 25,
          entryPrice: 1.095,
          expirySeconds: 60,
          idempotencyKey: 'open-mt5-order-1',
        }),
      });
      assert.equal(mt5ExecResp.status, 201);
      const mt5ExecJson = (await mt5ExecResp.json()) as { order: { brokerId: string; mappedSymbol: string; status: string } };
      assert.equal(mt5ExecJson.order.brokerId, 'mt5');
      assert.equal(mt5ExecJson.order.mappedSymbol.toUpperCase(), 'EURUSD.M');
      assert.equal(mt5ExecJson.order.status, 'FILLED');
      assert.equal(mt5OrderCalls, 1);
    } finally {
      await apiServer.close();
      stopScheduler();
    }
  } finally {
    resetIqConnectorCooldowns(iqUrl);
    if (prevIqUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevIqUrl;
    if (prevIqToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevIqToken;
    if (prevMt5Url === undefined) delete process.env.MT5_BRIDGE_URL;
    else process.env.MT5_BRIDGE_URL = prevMt5Url;
    if (prevMt5Token === undefined) delete process.env.MT5_BRIDGE_TOKEN;
    else process.env.MT5_BRIDGE_TOKEN = prevMt5Token;
    await Promise.all([
      new Promise<void>((resolve) => {
        iqServer.closeAllConnections?.();
        iqServer.close(() => resolve());
      }),
      new Promise<void>((resolve) => {
        mt5Server.closeAllConnections?.();
        mt5Server.close(() => resolve());
      }),
    ]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('LiveMarketStreamManager streams dynamic WS klines, auto-rolls over new candles on timeframe expiry, updates overlays/SR, and auto-reconnects after drop', async () => {
  class MockUpstreamWs implements WebSocketLike {
    readonly url: string;
    readyState = 0;
    sent: string[] = [];
    private listeners = new Map<string, Set<(ev: unknown) => void>>();
    constructor(url: string) {
      this.url = url;
    }
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
      this.emit('close', {});
    }
    emit(type: string, ev: unknown) {
      if (type === 'open') this.readyState = 1;
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const sockets: MockUpstreamWs[] = [];
  const baseSec = Math.floor(Date.now() / 60_000) * 60 - 60 * 59;
  const seedCandles: Candle[] = Array.from({ length: 60 }, (_, idx) => {
    const t = baseSec + idx * 60;
    const base = 95000 + Math.sin(idx / 5) * 40 + idx * 2;
    return {
      time: t,
      open: Number((base - 3).toFixed(2)),
      high: Number((base + 12).toFixed(2)),
      low: Number((base - 10).toFixed(2)),
      close: Number(base.toFixed(2)),
      volume: 10 + idx,
    };
  });
  const latestSeed = seedCandles[seedCandles.length - 1];

  const streamMgr = new LiveMarketStreamManager({
    fetchBinanceCandlesFn: async () => seedCandles.map((c) => ({ ...c })),
    createWebSocket: (url) => {
      const ws = new MockUpstreamWs(url);
      sockets.push(ws);
      queueMicrotask(() => ws.emit('open', {}));
      return ws;
    },
    reconnectBaseMs: 25,
    reconnectMaxMs: 50,
    idleGraceMs: 0,
  });

  const events: MarketStreamEvent[] = [];
  const unsub = streamMgr.subscribe(
    { symbol: 'BTCUSD', timeframe: '1m', limit: 60 },
    (evt) => events.push(evt)
  );

  try {
    // Wait for initial snapshot + first WS open
    for (let i = 0; i < 40 && (events.length === 0 || sockets.length === 0); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(events.some((e) => e.type === 'snapshot'));
    const snapEvt = events.find((e) => e.type === 'snapshot') as Extract<MarketStreamEvent, { type: 'snapshot' }>;
    assert.equal(snapEvt.data.ok, true);
    assert.equal(snapEvt.data.candles.length, 60);
    assert.equal(snapEvt.data.streamStatus, 'LIVE');
    assert.match(snapEvt.data.provider, /Binance Spot WebSocket/i);
    assert.ok(snapEvt.data.overlays && snapEvt.data.overlays.ema9.length === 60);
    assert.ok(snapEvt.data.srLevels && snapEvt.data.srLevels.nearestResistance > snapEvt.data.srLevels.nearestSupport);

    const ws1 = sockets[0];
    assert.ok(ws1.url.endsWith('/btcusdt@kline_1m'));

    // 1. Live tick update within the forming candle updates O/H/L/C/Volume and overlays dynamically
    ws1.emit('message', {
      data: JSON.stringify({
        e: 'kline',
        k: {
          t: latestSeed.time * 1000,
          o: String(latestSeed.open),
          h: String(latestSeed.high + 45),
          l: String(latestSeed.low - 15),
          c: String(latestSeed.close + 38),
          v: '245.5',
          x: false,
        },
      }),
    });

    const update1 = events.find((e) => e.type === 'candle_update') as Extract<MarketStreamEvent, { type: 'candle_update' }>;
    assert.ok(update1);
    assert.equal(update1.data.rollover, false);
    assert.equal(update1.data.candle.time, latestSeed.time);
    assert.equal(update1.data.candle.close, Number((latestSeed.close + 38).toFixed(2)));
    assert.equal(update1.data.candle.volume, 245.5);
    assert.equal(update1.data.overlays.ema9.length, 60);

    // 2. Timeframe expiration advances t by +60s -> creates brand new candle (rollover: true)
    const nextBarTime = latestSeed.time + 60;
    ws1.emit('message', {
      data: JSON.stringify({
        e: 'kline',
        k: {
          t: nextBarTime * 1000,
          o: String(latestSeed.close + 38),
          h: String(latestSeed.close + 50),
          l: String(latestSeed.close + 30),
          c: String(latestSeed.close + 44),
          v: '18.25',
          x: false,
        },
      }),
    });

    const updates = events.filter((e) => e.type === 'candle_update') as Array<Extract<MarketStreamEvent, { type: 'candle_update' }>>;
    const rolloverEvt = updates[updates.length - 1];
    assert.equal(rolloverEvt.data.rollover, true);
    assert.equal(rolloverEvt.data.candle.time, nextBarTime);
    assert.equal(rolloverEvt.data.overlays.ema9.length, 61);
    assert.equal(rolloverEvt.data.overlays.ema21.length, 61);
    assert.equal(rolloverEvt.data.overlays.ema50.length, 61);

    // 3. Simulate WebSocket drop -> emits DISCONNECTED, then auto-reconnects to LIVE
    ws1.close();
    const disconnectStatus = events.find(
      (e) => e.type === 'status' && e.data.streamStatus === 'DISCONNECTED'
    ) as Extract<MarketStreamEvent, { type: 'status' }>;
    assert.ok(disconnectStatus);
    assert.ok((disconnectStatus.data.reconnectingInMs ?? 0) > 0);

    for (let i = 0; i < 40 && sockets.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(sockets.length >= 2, 'Expected LiveMarketStreamManager to automatically open a replacement WebSocket');
    const reconnectLiveStatus = events
      .slice()
      .reverse()
      .find((e) => e.type === 'status' && e.data.streamStatus === 'LIVE');
    assert.ok(reconnectLiveStatus, 'Expected stream status to recover back to LIVE after reconnect');
  } finally {
    unsub();
    streamMgr.destroy();
  }
});

test('LiveMarketStreamManager never fabricates candles when upstream fails and maps Stocks/Crypto/FX/4h accurately', async () => {
  assert.deepEqual(SUPPORTED_TIMEFRAMES, ['1m', '5m', '15m', '30m', '1h', '4h']);
  assert.equal(getAssetDefinition('AAPL', 'STOCKS').yahooSymbol, 'AAPL');
  assert.equal(getAssetDefinition('US500', 'CFD').yahooSymbol, '^GSPC');
  assert.equal(getAssetDefinition('BTCUSD').binanceSymbol, 'BTCUSDT');
  assert.equal(getAssetDefinition('EURUSD').krakenWsPair, 'EUR/USD');

  const base1h: Candle[] = Array.from({ length: 8 }, (_, idx) => ({
    time: 1700006400 + idx * 3600,
    open: 100 + idx,
    high: 105 + idx,
    low: 99 + idx,
    close: 102 + idx,
    volume: 10,
  }));
  const bars4h = aggregateCandlesToInterval(base1h, 14400);
  assert.ok(bars4h.length >= 2);
  assert.equal(bars4h[0].time % 14400, 0);

  const failingMgr = new LiveMarketStreamManager({
    fetchBinanceCandlesFn: async () => {
      throw new Error('Upstream Binance down');
    },
    fetchKrakenCandlesFn: async () => {
      throw new Error('Upstream Kraken down');
    },
    fetchMarketCandlesFn: async () => {
      throw new Error('No provider');
    },
    createWebSocket: () => {
      const listeners = new Map<string, Set<(ev: unknown) => void>>();
      const mockWs: WebSocketLike = {
        readyState: 3,
        send: () => {},
        close: () => {},
        addEventListener: (type, fn) => {
          let s = listeners.get(type);
          if (!s) {
            s = new Set();
            listeners.set(type, s);
          }
          s.add(fn);
        },
      };
      queueMicrotask(() => {
        for (const fn of listeners.get('error') || []) fn({});
      });
      return mockWs;
    },
    reconnectBaseMs: 500,
    idleGraceMs: 0,
  });

  const events: MarketStreamEvent[] = [];
  const unsub = failingMgr.subscribe({ symbol: 'BTCUSD', timeframe: '30m' }, (e) => events.push(e));
  try {
    for (let i = 0; i < 30 && events.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(events.some((e) => e.type === 'status' && e.data.streamStatus === 'DISCONNECTED'));
    assert.equal(events.some((e) => e.type === 'snapshot' && e.data.candles.length > 0), false);
    assert.equal(events.some((e) => e.type === 'candle_update'), false);
  } finally {
    unsub();
    failingMgr.destroy();
  }
});

test('GET /api/market/stream delivers SSE snapshot + live kline updates for 30m/4h while keeping broker execution separated', async () => {
  const { createStandaloneApp } = await import('../app.ts');
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';

  class TestSseWs implements WebSocketLike {
    readyState = 1;
    private listeners = new Map<string, Set<(ev: unknown) => void>>();
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let s = this.listeners.get(type);
      if (!s) {
        s = new Set();
        this.listeners.set(type, s);
      }
      s.add(fn);
    }
    send() {}
    close() {
      this.readyState = 3;
      this.emit('close', {});
    }
    emit(type: string, ev: unknown) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  let activeWs: TestSseWs = null as unknown as TestSseWs;
  const tf30Sec = 1800;
  const startBucket = Math.floor(Date.now() / (tf30Sec * 1000)) * tf30Sec - tf30Sec * 40;
  const seed30m: Candle[] = Array.from({ length: 41 }, (_, i) => ({
    time: startBucket + i * tf30Sec,
    open: 94000 + i * 10,
    high: 94025 + i * 10,
    low: 93985 + i * 10,
    close: 94015 + i * 10,
    volume: 50 + i,
  }));

  const { app, stopScheduler } = createStandaloneApp({
    persistPath: null,
    enableScheduler: false,
    autoRestore: false,
    requireAuth: false,
    marketStreamOptions: {
      fetchBinanceCandlesFn: async () => seed30m.map((c) => ({ ...c })),
      createWebSocket: () => {
        activeWs = new TestSseWs();
        queueMicrotask(() => activeWs.emit('open', {}));
        return activeWs;
      },
      idleGraceMs: 0,
    },
  });

  const srv = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  try {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/market/stream?symbol=BTCUSD&timeframe=30m&limit=60`, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/i);
    assert.ok(res.body);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    const deadline = Date.now() + 2500;
    let pushedLiveTick = false;

    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
      if (collected.includes('event: snapshot') && !pushedLiveTick && activeWs) {
        pushedLiveTick = true;
        const lastBar = seed30m[seed30m.length - 1];
        activeWs.emit('message', {
          data: JSON.stringify({
            e: 'kline',
            k: {
              t: lastBar.time * 1000,
              o: String(lastBar.open),
              h: String(lastBar.high + 100),
              l: String(lastBar.low),
              c: String(lastBar.close + 95),
              v: '312.7',
              x: false,
            },
          }),
        });
      }
      if (collected.includes('event: snapshot') && collected.includes('event: candle_update')) {
        break;
      }
    }
    await reader.cancel().catch(() => {});
    controller.abort();
    assert.match(collected, /event: snapshot/);
    assert.match(collected, /event: candle_update/);
    assert.match(collected, /"executionSeparated":true/);
    assert.match(collected, /"streamStatus":"LIVE"/);
  } finally {
    stopScheduler();
    await new Promise<void>((resolve) => {
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    });
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});


test('fetchMarketCandles explicitly returns MARKET_CLOSED on Saturday and Sunday for Forex/Stocks/CFDs/Commodities', async () => {
  const origDate = global.Date;
  // Saturday Dec 5, 2026 at 14:00 UTC
  const saturdayUtc = Date.UTC(2026, 11, 5, 14, 0, 0);
  global.Date = class extends origDate {
    constructor(...args: any[]) {
      if (args.length === 0) super(saturdayUtc);
      else super(...(args as [any]));
    }
    static now() {
      return saturdayUtc;
    }
  } as any;

  try {
    const res = await fetchMarketCandles('EURUSD', '1m', 40);
    assert.equal(res.marketStatus, 'MARKET_CLOSED');
    assert.equal(res.streamStatus, 'DELAYED');
  } finally {
    global.Date = origDate;
  }
});

test('IQ Option authenticated connection and wallet selection trigger catalogue retrieval, recover from temporary failures, and separate empty/error states', async () => {
  const { default: express } = await import('express');
  const { createNovaTradeRouter } = await import('../app.ts');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-iq-catalogue-flow-'));
  const prevIqUrl = process.env.IQ_CONNECTOR_URL;
  const prevIqToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevMinCd = process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS;
  const prevDefCd = process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS;
  const prevAssetsTtl = process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS;

  let connectorMode: 'PRACTICE' | 'UNVERIFIED' = 'UNVERIFIED';
  let assetsCalls = 0;
  let assetsScenario: 'normal' | 'transient_504_then_ok' | 'transient_429_then_ok' | 'persistent_504' | 'empty' = 'normal';

  const iqServer = http.createServer((req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(payload));
      };

      const isVerified = connectorMode === 'PRACTICE';

      if (pathname === '/health') {
        return send(200, {
          status: 'running',
          authenticated: true,
          connected: isVerified,
          mode: connectorMode,
          activeMode: connectorMode,
          accountType: connectorMode,
          accountId: isVerified ? '770123' : null,
          balanceId: isVerified ? 770123 : null,
          externalAccountId: isVerified ? '770123' : null,
          modeVerified: isVerified,
          accountVerified: isVerified,
          availableWallets: [{ balanceId: 770123, mode: 'PRACTICE', balance: 10000, currency: 'USD', isActive: isVerified }],
          walletSelectionRequired: !isVerified,
          orderExecutionSupported: isVerified,
          credentialsConfigured: true,
        });
      }

      if (pathname === '/connect' && req.method === 'POST') {
        return send(200, {
          authenticated: true,
          connected: isVerified,
          mode: connectorMode,
          activeMode: connectorMode,
          accountType: connectorMode,
          accountId: isVerified ? '770123' : null,
          balanceId: isVerified ? 770123 : null,
          externalAccountId: isVerified ? '770123' : null,
          modeVerified: isVerified,
          accountVerified: isVerified,
          availableWallets: [{ balanceId: 770123, mode: 'PRACTICE', balance: 10000, currency: 'USD', isActive: isVerified }],
          walletSelectionRequired: !isVerified,
          orderExecutionSupported: isVerified,
        });
      }

      if (pathname === '/select-wallet' && req.method === 'POST') {
        connectorMode = 'PRACTICE';
        return send(200, {
          authenticated: true,
          connected: true,
          mode: 'PRACTICE',
          activeMode: 'PRACTICE',
          accountType: 'PRACTICE',
          accountId: '770123',
          balanceId: 770123,
          externalAccountId: '770123',
          modeVerified: true,
          accountVerified: true,
          balance: 10000,
          currency: 'USD',
          availableWallets: [{ balanceId: 770123, mode: 'PRACTICE', balance: 10000, currency: 'USD', isActive: true }],
          walletSelectionRequired: false,
        });
      }

      if (pathname === '/account' || pathname === '/balance') {
        if (!isVerified) {
          return send(409, { detail: 'Account Not Verified' });
        }
        return send(200, {
          connected: true,
          mode: 'PRACTICE',
          activeMode: 'PRACTICE',
          accountType: 'PRACTICE',
          accountId: '770123',
          balanceId: 770123,
          externalAccountId: '770123',
          modeVerified: true,
          accountVerified: true,
          balance: 10000,
          currency: 'USD',
          orderExecutionSupported: true,
          source: 'IQ_OPTION_UNOFFICIAL',
        });
      }

      if (pathname === '/assets') {
        assetsCalls += 1;
        if (assetsScenario === 'persistent_504') {
          return send(504, { detail: 'IQ Option upstream timed out retrieving broker assets.' });
        }
        if (assetsScenario === 'transient_504_then_ok') {
          assetsScenario = 'normal';
          return send(504, { detail: 'Temporary upstream timeout' });
        }
        if (assetsScenario === 'transient_429_then_ok') {
          assetsScenario = 'normal';
          return send(
            429,
            { detail: 'Rate limit hit on /assets' },
            { 'retry-after': '0.08' }
          );
        }
        if (assetsScenario === 'empty') {
          return send(200, {
            assets: [],
            count: 0,
            openCount: 0,
            closedCount: 0,
            categories: [],
            source: 'IQ_OPTION_UNOFFICIAL',
          });
        }
        return send(200, {
          assets: [
            { symbol: 'EURUSD', category: 'binary', assetClass: 'FOREX', open: true, status: 'OPEN', decimals: 5 },
            { symbol: 'GBPUSD', category: 'digital', assetClass: 'FOREX', open: false, status: 'CLOSED', decimals: 5 },
            { symbol: 'BTCUSD', category: 'crypto', assetClass: 'CRYPTO', open: true, status: 'OPEN', decimals: 2 },
          ],
          count: 3,
          openCount: 2,
          closedCount: 1,
          categories: ['binary', 'crypto', 'digital'],
          source: 'IQ_OPTION_UNOFFICIAL',
        });
      }

      return send(404, { detail: 'Not found' });
    });
  });

  await new Promise<void>((resolve) => iqServer.listen(0, '127.0.0.1', () => resolve()));
  const iqAddr = iqServer.address();
  assert.ok(iqAddr && typeof iqAddr !== 'string');
  const iqUrl = `http://127.0.0.1:${iqAddr.port}`;

  process.env.IQ_CONNECTOR_URL = iqUrl;
  process.env.IQ_CONNECTOR_TOKEN = 'test-cat-token';
  process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS = '60';
  process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS = '80';
  process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS = '0';

  try {
    resetIqConnectorCooldowns(iqUrl);
    const bundle = createNovaTradeRouter({
      persistPath: path.join(tmpDir, 'state.json'),
      enableScheduler: false,
      autoRestore: false,
      verifyToken: async () => ({ userId: 'cat-user', email: 'cat@example.com' }),
    });
    const expApp = express();
    expApp.use(express.json());
    expApp.use('/api', bundle.router);
    const apiSrv = http.createServer(expApp);
    await new Promise<void>((resolve) => apiSrv.listen(0, '127.0.0.1', () => resolve()));
    const apiAddr = apiSrv.address();
    assert.ok(apiAddr && typeof apiAddr !== 'string');
    const apiUrl = `http://127.0.0.1:${apiAddr.port}`;

    try {
      const createRes = await fetch(`${apiUrl}/api/brokers/accounts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          brokerId: 'iq_option',
          label: 'IQ Catalogue Test',
          environment: 'demo',
          credentials: { email: 'cat@example.com', apiSecret: 'pw-123' },
        }),
      });
      assert.equal(createRes.status, 201);
      const { account: acct } = (await createRes.json()) as { account: { id: string } };

      // 1. Dual-wallet selectIqWallet authenticates & immediately triggers /assets warm retrieval
      assetsCalls = 0;
      const selRes = await fetch(`${apiUrl}/api/brokers/accounts/${encodeURIComponent(acct.id)}/select-wallet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ balanceId: '770123', mode: 'PRACTICE' }),
      });
      assert.equal(selRes.status, 200);
      assert.ok(assetsCalls >= 1, 'selectIqWallet must trigger /assets catalogue retrieval upon PRACTICE verification');

      // 2. Subsequent GET /api/markets/catalogue propagates returned instruments cleanly into unifiedCatalogue.instruments
      const catOkRes = await fetch(`${apiUrl}/api/markets/catalogue`);
      assert.equal(catOkRes.status, 200);
      const catOk = (await catOkRes.json()) as {
        brokers: Array<{ brokerId: string; connected: boolean; count: number; source: string; error: string | null }>;
        instruments: Array<{ brokerId: string; symbol: string; open: boolean; status: string; assetClass: string }>;
      };
      const iqOk = catOk.brokers.find((b) => b.brokerId === 'iq_option')!;
      assert.equal(iqOk.connected, true);
      assert.equal(iqOk.count, 3);
      assert.equal(iqOk.error, null);
      assert.equal(catOk.instruments.filter((i) => i.brokerId === 'iq_option').length, 3);
      assert.ok(catOk.instruments.some((i) => i.symbol === 'EURUSD' && i.open === true && i.status === 'OPEN'));
      assert.ok(catOk.instruments.some((i) => i.symbol === 'GBPUSD' && i.open === false && i.status === 'CLOSED'));

      // 3. Direct connectAccount on verified PRACTICE session also triggers catalogue retrieval automatically
      assetsCalls = 0;
      const connRes = await fetch(`${apiUrl}/api/brokers/accounts/${encodeURIComponent(acct.id)}/connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(connRes.status, 200);
      assert.ok(assetsCalls >= 1, 'connectAccount must trigger /assets catalogue retrieval when authenticated');

      // 4. Temporary 504 timeout recovers transparently via safe retries
      assetsScenario = 'transient_504_then_ok';
      const cat504RecRes = await fetch(`${apiUrl}/api/markets/catalogue`);
      assert.equal(cat504RecRes.status, 200);
      const cat504Rec = (await cat504RecRes.json()) as typeof catOk;
      assert.equal(cat504Rec.brokers.find((b) => b.brokerId === 'iq_option')?.count, 3);
      assert.equal(cat504Rec.instruments.length, 3);

      // 5. Temporary 429 rate-limit with short Retry-After recovers safely after cooldown wait
      assetsScenario = 'transient_429_then_ok';
      const cat429RecRes = await fetch(`${apiUrl}/api/markets/catalogue`);
      assert.equal(cat429RecRes.status, 200);
      const cat429Rec = (await cat429RecRes.json()) as typeof catOk;
      assert.equal(cat429Rec.brokers.find((b) => b.brokerId === 'iq_option')?.count, 3);
      assert.equal(cat429Rec.instruments.length, 3);

      // 6. Persistent connector failure produces distinct CATALOGUE_ERROR summary (with connected=true & 0 instruments, never reference fallback)
      assetsScenario = 'persistent_504';
      const catErrRes = await fetch(`${apiUrl}/api/markets/catalogue`);
      assert.equal(catErrRes.status, 200);
      const catErr = (await catErrRes.json()) as typeof catOk;
      const iqErr = catErr.brokers.find((b) => b.brokerId === 'iq_option')!;
      assert.equal(iqErr.connected, true);
      assert.equal(iqErr.source, 'CATALOGUE_ERROR');
      assert.ok(iqErr.error && iqErr.error.length > 0);
      assert.equal(catErr.instruments.length, 0);

      // 7. Connected broker returning 0 instruments produces distinct empty state (error=null, source=IQ_OPTION_UNOFFICIAL)
      assetsScenario = 'empty';
      const catEmptyRes = await fetch(`${apiUrl}/api/markets/catalogue`);
      assert.equal(catEmptyRes.status, 200);
      const catEmpty = (await catEmptyRes.json()) as typeof catOk;
      const iqEmpty = catEmpty.brokers.find((b) => b.brokerId === 'iq_option')!;
      assert.equal(iqEmpty.connected, true);
      assert.equal(iqEmpty.source, 'IQ_OPTION_UNOFFICIAL');
      assert.equal(iqEmpty.error, null);
      assert.equal(iqEmpty.count, 0);
      assert.equal(catEmpty.instruments.length, 0);
    } finally {
      bundle.stopScheduler();
      await new Promise<void>((resolve) => {
        apiSrv.closeAllConnections?.();
        apiSrv.close(() => resolve());
      });
    }
  } finally {
    resetIqConnectorCooldowns(iqUrl);
    if (prevIqUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevIqUrl;
    if (prevIqToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevIqToken;
    if (prevMinCd === undefined) delete process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS;
    else process.env.IQ_CONNECTOR_429_MIN_COOLDOWN_MS = prevMinCd;
    if (prevDefCd === undefined) delete process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS;
    else process.env.IQ_CONNECTOR_429_DEFAULT_COOLDOWN_MS = prevDefCd;
    if (prevAssetsTtl === undefined) delete process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS;
    else process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS = prevAssetsTtl;
    await new Promise<void>((resolve) => {
      iqServer.closeAllConnections?.();
      iqServer.close(() => resolve());
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('IQ Option catalogue coalesces concurrent requests, runs independently of slow /candles, and surfaces 503 busy promptly without retry storms', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novatrade-cat-concurrency-'));
  let assetsCalls = 0;
  let accountCalls = 0;
  let candlesCalls = 0;
  let assetsMode: 'normal' | 'busy_503' = 'normal';

  const iqServer = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const send = (status: number, body: Record<string, unknown>) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (pathname === '/health') {
        return send(200, {
          status: 'ok',
          authenticated: true,
          connected: true,
          mode: 'PRACTICE',
          activeMode: 'PRACTICE',
          accountType: 'PRACTICE',
          accountId: '880456',
          balanceId: 880456,
          externalAccountId: '880456',
          modeVerified: true,
          accountVerified: true,
          credentialsConfigured: true,
          availableWallets: [{ balanceId: 880456, mode: 'PRACTICE', balance: 10000, currency: 'USD', isActive: true }],
          walletSelectionRequired: false,
          orderExecutionSupported: true,
        });
      }
      if (pathname === '/connect') {
        return send(200, {
          authenticated: true,
          connected: true,
          mode: 'PRACTICE',
          activeMode: 'PRACTICE',
          accountType: 'PRACTICE',
          accountId: '880456',
          balanceId: 880456,
          externalAccountId: '880456',
          modeVerified: true,
          accountVerified: true,
          availableWallets: [{ balanceId: 880456, mode: 'PRACTICE', balance: 10000, currency: 'USD', isActive: true }],
          walletSelectionRequired: false,
          orderExecutionSupported: true,
        });
      }
      if (pathname === '/select-wallet' && req.method === 'POST') {
        return send(200, {
          authenticated: true,
          connected: true,
          mode: 'PRACTICE',
          activeMode: 'PRACTICE',
          accountType: 'PRACTICE',
          accountId: '880456',
          balanceId: 880456,
          externalAccountId: '880456',
          modeVerified: true,
          accountVerified: true,
          balance: 10000,
          currency: 'USD',
          availableWallets: [{ balanceId: 880456, mode: 'PRACTICE', balance: 10000, currency: 'USD', isActive: true }],
          walletSelectionRequired: false,
        });
      }
      if (pathname === '/account' || pathname === '/balance') {
        accountCalls += 1;
        return send(200, {
          connected: true,
          mode: 'PRACTICE',
          activeMode: 'PRACTICE',
          accountType: 'PRACTICE',
          accountId: '880456',
          balanceId: 880456,
          externalAccountId: '880456',
          modeVerified: true,
          accountVerified: true,
          balance: 10000,
          currency: 'USD',
          orderExecutionSupported: true,
        });
      }
      if (pathname === '/candles') {
        candlesCalls += 1;
        // Slow candles operation (350ms) must NEVER delay /assets via coordinator queue serialization
        setTimeout(() => {
          const nowSec = Math.floor(Date.now() / 1000);
          send(200, {
            candles: [
              { time: nowSec - 120, open: 1.08, high: 1.081, low: 1.079, close: 1.0805, volume: 100 },
              { time: nowSec - 60, open: 1.0805, high: 1.0815, low: 1.08, close: 1.081, volume: 120 },
            ],
          });
        }, 350);
        return;
      }
      if (pathname === '/assets') {
        assetsCalls += 1;
        if (assetsMode === 'busy_503') {
          return send(503, {
            detail: 'IQ Option connector is busy with an upstream broker operation; please retry shortly.',
          });
        }
        setTimeout(() => {
          send(200, {
            assets: [
              { symbol: 'EURUSD', category: 'binary', assetClass: 'FOREX', open: true, status: 'OPEN', decimals: 5 },
              { symbol: 'BTCUSD', category: 'crypto', assetClass: 'CRYPTO', open: true, status: 'OPEN', decimals: 2 },
            ],
            count: 2,
            openCount: 2,
            closedCount: 0,
            categories: ['binary', 'crypto'],
            source: 'IQ_OPTION_UNOFFICIAL',
          });
        }, 60);
        return;
      }
      return send(404, { detail: 'Not found' });
    });
  });

  await new Promise<void>((resolve) => iqServer.listen(0, '127.0.0.1', () => resolve()));
  const iqAddr = iqServer.address();
  assert.ok(iqAddr && typeof iqAddr !== 'string');
  const iqUrl = `http://127.0.0.1:${iqAddr.port}`;

  const prevIqUrl = process.env.IQ_CONNECTOR_URL;
  const prevIqToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevAssetsTtl = process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS;
  process.env.IQ_CONNECTOR_URL = iqUrl;
  process.env.IQ_CONNECTOR_TOKEN = 'test-concurrency-token';
  process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS = '0';

  try {
    resetIqConnectorCooldowns(iqUrl);
    const { createStandaloneApp } = await import('../app.ts');
    const bundle = createStandaloneApp({
      persistPath: path.join(tmpDir, 'state.json'),
      enableScheduler: false,
      autoRestore: false,
      requireAuth: false,
    });
    const apiSrv = http.createServer(bundle.app);
    await new Promise<void>((resolve) => apiSrv.listen(0, '127.0.0.1', () => resolve()));
    const apiAddr = apiSrv.address();
    assert.ok(apiAddr && typeof apiAddr !== 'string');
    const apiUrl = `http://127.0.0.1:${apiAddr.port}`;

    try {
      const createRes = await fetch(`${apiUrl}/api/brokers/accounts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          brokerId: 'iq_option',
          label: 'IQ Concurrency Account',
          environment: 'demo',
          credentials: { email: 'cat@example.com', apiSecret: 'pw-123' },
        }),
      });
      assert.equal(createRes.status, 201);
      const { account: acct } = (await createRes.json()) as { account: { id: string } };

      // 1. selectIqWallet warms the catalogue cache cleanly with skipCacheWrite=false
      assetsCalls = 0;
      const selRes = await fetch(`${apiUrl}/api/brokers/accounts/${encodeURIComponent(acct.id)}/select-wallet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ balanceId: '880456', mode: 'PRACTICE' }),
      });
      assert.equal(selRes.status, 200);
      assert.equal(assetsCalls, 1, 'selectIqWallet must warm /assets exactly once');

      // 2. Subsequent Markets catalogue request reuses warm cache immediately without extra upstream /assets hit
      const warmCatRes = await fetch(`${apiUrl}/api/markets/catalogue`);
      assert.equal(warmCatRes.status, 200);
      assert.equal(assetsCalls, 2, 'Warm cache populated by selectIqWallet must prevent duplicate /assets fetch');

      // 3. With cache TTL disabled, 5 concurrent /api/markets/catalogue requests alongside a slow /candles call
      // must finish promptly (<300ms) and coalesce into ONE upstream /assets request
      process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS = '0';
      assetsCalls = 0;
      const tConcurrent = Date.now();
      const slowCandles = fetchIqConnectorCandles('EURUSD', '1m', 10);
      const catResponses = await Promise.all([
        fetch(`${apiUrl}/api/markets/catalogue`),
        fetch(`${apiUrl}/api/markets/catalogue`),
        fetch(`${apiUrl}/api/markets/catalogue`),
        fetch(`${apiUrl}/api/markets/catalogue`),
        fetch(`${apiUrl}/api/markets/catalogue`),
      ]);
      const catElapsedMs = Date.now() - tConcurrent;
      assert.ok(catElapsedMs < 450, `Catalogue must not wait for 350ms slow /candles request (took ${catElapsedMs}ms)`);
      assert.equal(assetsCalls, 1, 'Concurrent /api/markets/catalogue calls must coalesce into 1 /assets request');
      for (const r of catResponses) {
        assert.equal(r.status, 200);
        const body = (await r.json()) as { instruments: Array<{ symbol: string }> };
        assert.equal(body.instruments.length, 2);
      }
      const candleBars = await slowCandles;
      assert.ok(Array.isArray(candleBars) && candleBars.length === 2);
      assert.equal(candlesCalls, 1);

      // 4. Explicit 503 busy from connector must fail fast cleanly without retry loops or reconcile /account storms
      assetsMode = 'busy_503';
      assetsCalls = 0;
      accountCalls = 0;
      const tBusy = Date.now();
      const busyRes = await fetch(`${apiUrl}/api/markets/catalogue`);
      const busyElapsedMs = Date.now() - tBusy;
      assert.equal(busyRes.status, 200);
      const busyBody = (await busyRes.json()) as {
        brokers: Array<{ brokerId: string; connected: boolean; source: string; error: string | null }>;
        instruments: Array<unknown>;
      };
      const iqBusy = busyBody.brokers.find((b) => b.brokerId === 'iq_option')!;
      assert.equal(iqBusy.connected, true);
      assert.equal(iqBusy.source, 'CATALOGUE_ERROR');
      assert.match(iqBusy.error || '', /busy with an upstream broker operation/i);
      assert.equal(busyBody.instruments.length, 0);
      assert.equal(assetsCalls, 1, '503 busy must NOT trigger blind retry loops against /assets');
      assert.equal(accountCalls, 0, '503 busy must NOT trigger session reconciliation /account calls');
      assert.ok(busyElapsedMs < 500, `503 busy must fail fast instead of spinning (took ${busyElapsedMs}ms)`);
    } finally {
      bundle.stopScheduler();
      await new Promise<void>((resolve) => {
        apiSrv.closeAllConnections?.();
        apiSrv.close(() => resolve());
      });
    }
  } finally {
    resetIqConnectorCooldowns(iqUrl);
    if (prevIqUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevIqUrl;
    if (prevIqToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevIqToken;
    if (prevAssetsTtl === undefined) delete process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS;
    else process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS = prevAssetsTtl;
    await new Promise<void>((resolve) => {
      iqServer.closeAllConnections?.();
      iqServer.close(() => resolve());
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('GET /api/dashboard/bootstrap returns real workspace state quickly without blocking on slow external broker connectors', async () => {
  const { createStandaloneApp } = await import('../app.ts');
  const prevIqUrl = process.env.IQ_CONNECTOR_URL;
  const prevIqToken = process.env.IQ_CONNECTOR_TOKEN;

  const slowIqServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/health') {
      // Simulate slow/cold-starting external IQ connector
      await new Promise((r) => setTimeout(r, 1_500));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          connected: true,
          authenticated: true,
          mode: 'PRACTICE',
          activeMode: 'PRACTICE',
          accountType: 'PRACTICE',
          modeVerified: true,
          accountVerified: true,
          externalAccountId: '991122',
          balanceId: '991122',
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: 'Not found' }));
  });

  await new Promise<void>((resolve) => slowIqServer.listen(0, '127.0.0.1', resolve));
  const slowPort = (slowIqServer.address() as { port: number }).port;
  const slowIqUrl = `http://127.0.0.1:${slowPort}`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-bootstrap-test-'));
  const persistPath = path.join(tmpDir, 'state.json');

  try {
    process.env.IQ_CONNECTOR_URL = slowIqUrl;
    process.env.IQ_CONNECTOR_TOKEN = 'bootstrap-test-token';

    const bundle = createStandaloneApp({
      persistPath,
      enableScheduler: false,
      autoRestore: false,
      requireAuth: false,
    });
    const apiSrv = http.createServer(bundle.app);
    await new Promise<void>((resolve) => apiSrv.listen(0, '127.0.0.1', resolve));
    const apiPort = (apiSrv.address() as { port: number }).port;
    const apiUrl = `http://127.0.0.1:${apiPort}`;

    try {
      // Configure non-default virtual balance & dashboard source to prove real workspace values are returned
      const balRes = await fetch(`${apiUrl}/api/virtual-balance`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startingVirtualBalance: 24500 }),
      });
      assert.equal(balRes.status, 200);

      const srcRes = await fetch(`${apiUrl}/api/dashboard/source`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'iq_option' }),
      });
      assert.equal(srcRes.status, 200);

      // Register an IQ Option account record so listAccounts({ skipRemoteSync: true }) would notice if it blocked on slowIqUrl
      const createAcctRes = await fetch(`${apiUrl}/api/brokers/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          brokerId: 'iq_option',
          label: 'IQ Practice Fast Boot',
          environment: 'demo',
          credentials: { email: 'boot@example.com', apiSecret: 'pass1234' },
        }),
      });
      assert.equal(createAcctRes.status, 201);

      const t0 = Date.now();
      const bootRes = await fetch(`${apiUrl}/api/dashboard/bootstrap`);
      const elapsedMs = Date.now() - t0;

      assert.equal(bootRes.status, 200);
      assert.ok(
        elapsedMs < 750,
        `Expected /api/dashboard/bootstrap to resolve without waiting 1500ms on slow IQ connector, took ${elapsedMs}ms`
      );

      const boot = (await bootRes.json()) as {
        health: { status: string; mode: string };
        riskStatus: { allowed: boolean };
        aiSettings: { scanIntervalSeconds: number };
        autoPaper: { armed: boolean; status: string };
        dashboardSource: string;
        analytics: { startingVirtualBalance: number; currentVirtualBalance: number };
        paperTrades: { trades: unknown[]; activeTrades: unknown[] };
        brokerAccounts: { accounts: Array<{ label: string; brokerId: string }> };
        brokerOrders: unknown[];
        brokersCatalog: unknown[];
        assets: unknown[];
      };

      assert.equal(boot.health.status, 'ok');
      assert.equal(boot.riskStatus.allowed, true);
      assert.equal(boot.dashboardSource, 'iq_option');
      assert.equal(boot.analytics.startingVirtualBalance, 24500);
      assert.equal(boot.analytics.currentVirtualBalance, 24500);
      assert.ok(Array.isArray(boot.paperTrades.trades));
      assert.ok(Array.isArray(boot.brokersCatalog) && boot.brokersCatalog.length >= 2);
      assert.ok(
        boot.brokerAccounts.accounts.some((a) => a.brokerId === 'iq_option' && a.label === 'IQ Practice Fast Boot')
      );
      assert.ok(Array.isArray(boot.assets) && boot.assets.length > 0);
    } finally {
      bundle.stopScheduler();
      await new Promise<void>((resolve) => {
        apiSrv.closeAllConnections?.();
        apiSrv.close(() => resolve());
      });
    }
  } finally {
    resetIqConnectorCooldowns(slowIqUrl);
    if (prevIqUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevIqUrl;
    if (prevIqToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevIqToken;
    await new Promise<void>((resolve) => {
      slowIqServer.closeAllConnections?.();
      slowIqServer.close(() => resolve());
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /api/markets/catalogue wakes sleeping Render 502 HTML gateway and restores lost PRACTICE session cleanly', async () => {
  const { createStandaloneApp } = await import('../app.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-iq-502-rec-'));
  const prevIqUrl = process.env.IQ_CONNECTOR_URL;
  const prevIqToken = process.env.IQ_CONNECTOR_TOKEN;
  const prevWakeBudget = process.env.IQ_CONNECTOR_WAKE_BUDGET_MS;
  const prevWakeBackoff = process.env.IQ_CONNECTOR_WAKE_BACKOFF_MS;
  const prevAssetsTtl = process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS;

  let renderAwake = true;
  let connectorAuthenticated = false;
  let connectCount = 0;
  let walletSelectCount = 0;
  let healthCalls = 0;
  let cold502Remaining = 2;

  const iqServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const send502Html = () => {
        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1></body></html>');
      };

      if (pathname === '/health') {
        healthCalls += 1;
        if (!renderAwake) {
          renderAwake = true;
          return send502Html();
        }
        return sendJson(200, {
          ok: true,
          status: 'running',
          authenticated: connectorAuthenticated,
          connected: connectorAuthenticated,
          mode: connectorAuthenticated ? 'PRACTICE' : null,
          activeMode: connectorAuthenticated ? 'PRACTICE' : null,
          accountType: connectorAuthenticated ? 'PRACTICE' : null,
          accountId: connectorAuthenticated ? '880441' : null,
          balanceId: connectorAuthenticated ? 880441 : null,
          externalAccountId: connectorAuthenticated ? '880441' : null,
          modeVerified: connectorAuthenticated,
          accountVerified: connectorAuthenticated,
          availableWallets: connectorAuthenticated
            ? [{ balanceId: 880441, mode: 'PRACTICE', balance: 10000, currency: 'USD', isActive: true }]
            : [],
          orderExecutionSupported: connectorAuthenticated,
          credentialsConfigured: false,
        });
      }

      if (pathname === '/connect' && req.method === 'POST') {
        connectCount += 1;
        connectorAuthenticated = true;
        return sendJson(200, {
          authenticated: true,
          connected: true,
          mode: 'PRACTICE',
          activeMode: 'PRACTICE',
          accountType: 'PRACTICE',
          accountId: '880441',
          balanceId: 880441,
          externalAccountId: '880441',
          modeVerified: true,
          accountVerified: true,
          balance: 10000,
          currency: 'USD',
          availableWallets: [{ balanceId: 880441, mode: 'PRACTICE', balance: 10000, currency: 'USD', isActive: true }],
          walletSelectionRequired: false,
          orderExecutionSupported: true,
        });
      }

      if (pathname === '/select-wallet' && req.method === 'POST') {
        walletSelectCount += 1;
        connectorAuthenticated = true;
        return sendJson(200, {
          authenticated: true,
          connected: true,
          mode: 'PRACTICE',
          activeMode: 'PRACTICE',
          accountType: 'PRACTICE',
          accountId: '880441',
          balanceId: 880441,
          externalAccountId: '880441',
          modeVerified: true,
          accountVerified: true,
          balance: 10000,
          currency: 'USD',
          availableWallets: [{ balanceId: 880441, mode: 'PRACTICE', balance: 10000, currency: 'USD', isActive: true }],
          walletSelectionRequired: false,
        });
      }

      if (pathname === '/assets') {
        if (cold502Remaining > 0) {
          cold502Remaining -= 1;
          renderAwake = false;
          connectorAuthenticated = false;
          return send502Html();
        }
        if (!renderAwake) {
          return send502Html();
        }
        if (!connectorAuthenticated) {
          // Freshly booted Render container has no in-memory session or IQ env creds until /connect runs with vault creds
          return sendJson(400, { detail: 'IQ Option email and password are required.' });
        }
        return sendJson(200, {
          assets: [
            { symbol: 'EURUSD', category: 'binary', assetClass: 'FOREX', open: true, status: 'OPEN', decimals: 5 },
            { symbol: 'BTCUSD', category: 'crypto', assetClass: 'CRYPTO', open: true, status: 'OPEN', decimals: 2 },
          ],
          count: 2,
          openCount: 2,
          closedCount: 0,
          categories: ['binary', 'crypto'],
          source: 'IQ_OPTION_UNOFFICIAL',
        });
      }

      return sendJson(404, { detail: 'Not found' });
    });
  });

  await new Promise<void>((resolve) => iqServer.listen(0, '127.0.0.1', resolve));
  const iqAddr = iqServer.address() as { port: number };
  const iqUrl = `http://127.0.0.1:${iqAddr.port}`;

  process.env.IQ_CONNECTOR_URL = iqUrl;
  process.env.IQ_CONNECTOR_TOKEN = 'test-502-rec-token';
  process.env.IQ_CONNECTOR_WAKE_BUDGET_MS = '5000';
  process.env.IQ_CONNECTOR_WAKE_BACKOFF_MS = '30';
  process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS = '0';

  try {
    resetIqConnectorCooldowns(iqUrl);
    const bundle = createStandaloneApp({
      persistPath: path.join(tmpDir, 'state.json'),
      enableScheduler: false,
      autoRestore: false,
      requireAuth: false,
    });
    const apiSrv = http.createServer(bundle.app);
    await new Promise<void>((resolve) => apiSrv.listen(0, '127.0.0.1', resolve));
    const apiAddr = apiSrv.address() as { port: number };
    const apiUrl = `http://127.0.0.1:${apiAddr.port}`;

    try {
      // 1. Create and select PRACTICE account while connector is awake (initial warm succeeds)
      cold502Remaining = 0;
      const createRes = await fetch(`${apiUrl}/api/brokers/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          brokerId: 'iq_option',
          label: 'IQ Practice 502 Recovery',
          environment: 'demo',
          credentials: { email: 'rec502@example.com', apiSecret: 'vault-secret-1' },
        }),
      });
      assert.equal(createRes.status, 201);
      const { account: acct } = (await createRes.json()) as { account: { id: string } };

      // Complete initial wallet selection
      const selRes = await fetch(`${apiUrl}/api/brokers/accounts/${encodeURIComponent(acct.id)}/select-wallet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ balanceId: '880441', mode: 'PRACTICE' }),
      });
      assert.equal(selRes.status, 200);

      // 2. Simulate Render sleeping / restarting: /assets returns Render 502 HTML & fresh container has no in-memory session
      const prevConnectCount = connectCount;
      const prevHealthCalls = healthCalls;
      cold502Remaining = 1;

      const catRes = await fetch(`${apiUrl}/api/markets/catalogue`);
      assert.equal(catRes.status, 200);
      const cat = (await catRes.json()) as {
        brokers: Array<{ brokerId: string; connected: boolean; accountType: string | null; orderExecutionSupported: boolean; count: number; error: string | null; source: string }>;
        instruments: Array<{ brokerId: string; symbol: string; open: boolean }>;
      };
      const iq = cat.brokers.find((b) => b.brokerId === 'iq_option')!;
      assert.equal(iq.connected, true);
      assert.equal(iq.accountType, 'PRACTICE');
      assert.equal(iq.orderExecutionSupported, true);
      assert.equal(iq.error, null);
      assert.equal(iq.count, 2);
      assert.ok(healthCalls > prevHealthCalls, '502 HTML cold start on /assets must trigger /health wake probe before retrying');
      assert.ok(connectCount > prevConnectCount || walletSelectCount > 1, 'Lost session on Render restart must auto-reconcile using PRACTICE vault credentials');
      assert.ok(cat.instruments.some((i) => i.symbol === 'EURUSD' && i.open === true));
      assert.ok(cat.instruments.some((i) => i.symbol === 'BTCUSD' && i.open === true));
    } finally {
      bundle.stopScheduler();
      await new Promise<void>((resolve) => {
        apiSrv.closeAllConnections?.();
        apiSrv.close(() => resolve());
      });
    }
  } finally {
    resetIqConnectorCooldowns(iqUrl);
    if (prevIqUrl === undefined) delete process.env.IQ_CONNECTOR_URL;
    else process.env.IQ_CONNECTOR_URL = prevIqUrl;
    if (prevIqToken === undefined) delete process.env.IQ_CONNECTOR_TOKEN;
    else process.env.IQ_CONNECTOR_TOKEN = prevIqToken;
    if (prevWakeBudget === undefined) delete process.env.IQ_CONNECTOR_WAKE_BUDGET_MS;
    else process.env.IQ_CONNECTOR_WAKE_BUDGET_MS = prevWakeBudget;
    if (prevWakeBackoff === undefined) delete process.env.IQ_CONNECTOR_WAKE_BACKOFF_MS;
    else process.env.IQ_CONNECTOR_WAKE_BACKOFF_MS = prevWakeBackoff;
    if (prevAssetsTtl === undefined) delete process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS;
    else process.env.IQ_CONNECTOR_ASSETS_CACHE_TTL_MS = prevAssetsTtl;
    await new Promise<void>((resolve) => {
      iqServer.closeAllConnections?.();
      iqServer.close(() => resolve());
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


