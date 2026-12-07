import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BrokerAccountContext,
  BrokerAccountRiskLimits,
  BrokerAssetClass,
  BrokerAssetInfo,
  BrokerCandle,
  BrokerCapabilities,
  BrokerConnectionState,
  BrokerConnectorDiagnostics,
  BrokerCredentialsInput,
  BrokerEnvironment,
  BrokerId,
  BrokerInstrumentStatus,
  BrokerOrderPlacementResult,
  BrokerOrderReconciliationResult,
  BrokerOrderRecord,
  BrokerOrderRequest,
  BrokerOrderType,
  BrokerOrderValidationResult,
  BrokerPosition,
  BrokerQuote,
  BrokerStatusSnapshot,
  BrokerTradeHistoryResult,
  InstrumentCompatibilityResult,
  IqAvailableWallet,
  IqConnectFlowAttempt,
  ManagedBrokerAccountPublic,
  UnifiedBrokerCatalogueSummary,
  UnifiedMarketInstrument,
  UnifiedMarketsCatalogueResponse,
} from './types.ts';
import { BrokerRegistry } from './registry.ts';
import { IQOptionAdapter, IqConnectorRateLimitError, normalizeAvailableWallets, sanitizeIqDiagnosticMessage, getIqConnectorCooldown } from './iqOption.ts';
import { getSupabaseAdmin } from '../supabaseAdmin.ts';
import {
  resolveAccountBucket,
  type AccountPerformanceBucket,
  type LearnableTradeRecord,
} from '../performanceLearner.ts';
import type { VerifiedBrokerAccountSession } from '../androidCompanion.ts';

export class BrokerConnectionError extends Error {
  readonly statusCode: number;
  readonly connectionStatus: BrokerConnectionState;
  readonly account?: ManagedBrokerAccountPublic;

  constructor(
    message: string,
    options: {
      statusCode: number;
      connectionStatus: BrokerConnectionState;
      account?: ManagedBrokerAccountPublic;
    }
  ) {
    super(message);
    this.name = 'BrokerConnectionError';
    this.statusCode = options.statusCode;
    this.connectionStatus = options.connectionStatus;
    this.account = options.account;
  }
}

interface StoredAccountInternal {
  id: string;
  userId: string;
  brokerId: BrokerId;
  label: string;
  environment: BrokerEnvironment;
  externalAccountId: string | null;
  status: BrokerConnectionState;
  connected: boolean;
  accountType: string | null;
  balance: number | null;
  equity: number | null;
  currency: string | null;
  encryptedCredentials: string | null;
  maskedCredentialHint: string | null;
  credentialSource: 'user_vault' | 'server_env' | 'none';
  riskLimits: BrokerAccountRiskLimits;
  dailyKey: string;
  dailyOrdersCount: number;
  dailySimulatedLoss: number;
  lastCheckedAt: string | null;
  lastSyncedAt: string | null;
  lastError: string | null;
  autoReconnectEnabled?: boolean;
  preferredBalanceId?: string | null;
  preferredMode?: 'PRACTICE' | null;
  createdAt: string;
  updatedAt: string;
}

interface UserBrokerStore {
  activeAccountId: string | null;
  autoExecuteBrokerDemo?: boolean;
  accounts: StoredAccountInternal[];
  orders: BrokerOrderRecord[];
  seenIdempotencyKeys: Record<string, string>;
}

const DEFAULT_ACCOUNT_RISK_LIMITS: BrokerAccountRiskLimits = {
  maxOrderAmount: 100,
  maxDailyLoss: 500,
  maxDailyOrders: 20,
  maxOpenPositions: 5,
  allowCall: true,
  allowPut: true,
};

function toFiniteBalance(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function maskSecret(val: string | undefined): string | null {
  const clean = (val || '').trim();
  if (!clean) return null;
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

function buildCredentialHint(creds: BrokerCredentialsInput): string | null {
  return (
    maskSecret(creds.accessToken) ||
    maskSecret(creds.apiKey) ||
    maskSecret(creds.bridgeToken) ||
    (creds.bridgeUrl ? creds.bridgeUrl.replace(/^https?:\/\//, '').slice(0, 24) : null) ||
    (creds.accountNumber ? maskSecret(creds.accountNumber) : null) ||
    (creds.apiSecret ? 'Password Encrypted' : null)
  );
}

function hasAnyCredentialValue(creds: BrokerCredentialsInput): boolean {
  return Boolean(
    creds.email?.trim() ||
      creds.apiKey?.trim() ||
      creds.apiSecret?.trim() ||
      creds.accessToken?.trim() ||
      creds.accountNumber?.trim() ||
      creds.bridgeUrl?.trim() ||
      creds.bridgeToken?.trim() ||
      creds.serverName?.trim()
  );
}

export class BrokerConnectionManager {
  private readonly registry: BrokerRegistry;
  private readonly baseDir: string | null;
  private readonly stores = new Map<string, UserBrokerStore>();
  private readonly hydratedUsers = new Set<string>();
  private readonly pendingHydrations = new Map<string, Promise<UserBrokerStore>>();
  private readonly inflightAccountOps = new Map<string, Promise<ManagedBrokerAccountPublic>>();
  private readonly inflightUnifiedCatalogue = new Map<string, Promise<UnifiedMarketsCatalogueResponse>>();
  private readonly inflightAutoReconnects = new Map<string, Promise<void>>();
  private readonly autoReconnectState = new Map<
    string,
    { consecutiveFailures: number; nextRetryAtMs: number; lastAttemptAtMs: number }
  >();
  private readonly latestIqWallets = new Map<
    string,
    { availableWallets: IqAvailableWallet[]; walletSelectionRequired: boolean }
  >();
  private readonly vaultKey: Buffer;
  private lastPersistenceError: string | null = null;
  private vaultTableUnavailable = false;

  constructor(
    registry: BrokerRegistry,
    persistPath: string | null = process.env.NODE_ENV === 'production'
      ? null
      : path.resolve(process.cwd(), '.novatrade-data/state.json')
  ) {
    this.registry = registry;
    const effectivePath = process.env.NODE_ENV === 'production' ? null : persistPath;
    this.baseDir = effectivePath ? path.join(path.dirname(effectivePath), 'brokers') : null;
    this.vaultKey = this.loadOrCreateMasterKey();
  }

  private loadOrCreateMasterKey(): Buffer {
    const isProduction = process.env.NODE_ENV === 'production';
    const vaultSecret = (process.env.BROKER_VAULT_SECRET || '').trim();
    if (isProduction) {
      if (!vaultSecret || Buffer.byteLength(vaultSecret, 'utf8') < 32) {
        throw new Error('BROKER_VAULT_SECRET (minimum 32 bytes) is required in production.');
      }
      return crypto.createHash('sha256').update(vaultSecret).digest();
    }
    const envSecret = vaultSecret || (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    if (envSecret) {
      return crypto.createHash('sha256').update(envSecret).digest();
    }
    if (this.baseDir) {
      try {
        fs.mkdirSync(this.baseDir, { recursive: true });
        const keyPath = path.join(this.baseDir, '.broker-vault.key');
        if (fs.existsSync(keyPath)) {
          const hex = fs.readFileSync(keyPath, 'utf8').trim();
          if (hex.length === 64) return Buffer.from(hex, 'hex');
        }
        const generated = crypto.randomBytes(32);
        fs.writeFileSync(keyPath, generated.toString('hex'), { mode: 0o600 });
        return generated;
      } catch {
        // Fallback to process-local ephemeral key
      }
    }
    return crypto.randomBytes(32);
  }

  private encryptCredentials(creds: BrokerCredentialsInput): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.vaultKey, iv);
    const plaintext = JSON.stringify(creds);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
  }

  private decryptCredentialsWithMeta(payload: string | null): {
    credentials: BrokerCredentialsInput;
    decryptFailed: boolean;
  } {
    if (!payload) return { credentials: {}, decryptFailed: false };
    try {
      const [ivB64, tagB64, dataB64] = payload.split('.');
      if (!ivB64 || !tagB64 || !dataB64) return { credentials: {}, decryptFailed: true };
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.vaultKey, Buffer.from(ivB64, 'base64'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      const plain = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
      return { credentials: JSON.parse(plain) as BrokerCredentialsInput, decryptFailed: false };
    } catch {
      return { credentials: {}, decryptFailed: true };
    }
  }

  private decryptCredentials(payload: string | null): BrokerCredentialsInput {
    return this.decryptCredentialsWithMeta(payload).credentials;
  }

  private normalizeUserId(userId?: string): string {
    const clean = (userId || '').trim();
    return clean || 'local-preview';
  }

  private getStorePath(userId?: string): string | null {
    if (!this.baseDir) return null;
    const safe = this.normalizeUserId(userId).replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.baseDir, `${safe}.json`);
  }

  private getStore(userId?: string): UserBrokerStore {
    const uid = this.normalizeUserId(userId);
    const existing = this.stores.get(uid);
    if (existing) return existing;

    let loaded: UserBrokerStore | null = null;
    const filePath = this.getStorePath(uid);
    if (filePath && fs.existsSync(filePath)) {
      try {
        loaded = JSON.parse(fs.readFileSync(filePath, 'utf8')) as UserBrokerStore;
      } catch {
        loaded = null;
      }
    }

    const store: UserBrokerStore = loaded || {
      activeAccountId: null,
      autoExecuteBrokerDemo: false,
      accounts: [],
      orders: [],
      seenIdempotencyKeys: {},
    };
    if (!Array.isArray(store.accounts)) store.accounts = [];
    if (!Array.isArray(store.orders)) store.orders = [];
    if (!store.seenIdempotencyKeys) store.seenIdempotencyKeys = {};

    // Remove any out-of-scope legacy brokers persisted prior to the MT5 + IQ Option scope lock
    store.accounts = store.accounts.filter((a) => a.brokerId === 'mt5' || a.brokerId === 'iq_option');
    store.orders = store.orders.filter((o) => o.brokerId === 'mt5' || o.brokerId === 'iq_option');

    // Deduplicate IQ Option accounts: keep only the single authoritative/active account record
    const iqAccounts = store.accounts.filter((a) => a.brokerId === 'iq_option');
    if (iqAccounts.length > 1) {
      const authId = this.findAuthoritativeIqAccountId(store);
      const authoritative = store.accounts.find((a) => a.id === authId) || iqAccounts[0];
      store.accounts = store.accounts.filter((a) => a.brokerId !== 'iq_option' || a.id === authoritative.id);
    }

    if (store.activeAccountId && !store.accounts.some((a) => a.id === store.activeAccountId)) {
      store.activeAccountId = null;
      store.autoExecuteBrokerDemo = false;
    }

    // Seed default MetaTrader 5 (MetaQuotes-Demo) and IQ Option entries if missing on initial workspace
    const now = new Date().toISOString();
    const shouldSeedMt5 =
      !store.accounts.some((a) => a.brokerId === 'mt5') &&
      (store.accounts.length === 0 || (store.accounts.length === 1 && store.accounts[0].id.startsWith('iq-default-')));
    if (shouldSeedMt5) {
      const hasEnvMt5 = Boolean((process.env.MT5_BRIDGE_URL || '').trim());
      const mt5Server = (process.env.MT5_DEMO_SERVER || 'MetaQuotes-Demo').trim() || 'MetaQuotes-Demo';
      const mt5Login = (process.env.MT5_DEMO_LOGIN || '').trim() || null;
      store.accounts.unshift({
        id: `mt5-default-${uid.slice(0, 8)}`,
        userId: uid,
        brokerId: 'mt5',
        label: `MT5 ${mt5Server}`,
        environment: 'demo',
        externalAccountId: mt5Login,
        status: hasEnvMt5 ? 'GATEWAY OFFLINE' : 'NOT CONFIGURED',
        connected: false,
        accountType: `DEMO (${mt5Server})`,
        balance: null,
        equity: null,
        currency: 'USD',
        encryptedCredentials: null,
        maskedCredentialHint: null,
        credentialSource: hasEnvMt5 ? 'server_env' : 'none',
        riskLimits: { ...DEFAULT_ACCOUNT_RISK_LIMITS },
        dailyKey: now.slice(0, 10),
        dailyOrdersCount: 0,
        dailySimulatedLoss: 0,
        lastCheckedAt: null,
        lastSyncedAt: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      });
    }

    if (store.accounts.length === 0 || !store.accounts.some((a) => a.brokerId === 'iq_option')) {
      const hasEnvIq = Boolean((process.env.IQ_CONNECTOR_URL || '').trim());
      if (store.accounts.length <= 1 && !store.accounts.some((a) => a.id.startsWith('iq-default-'))) {
        store.accounts.push({
          id: `iq-default-${uid.slice(0, 8)}`,
          userId: uid,
          brokerId: 'iq_option',
          label: 'IQ Option (PRACTICE Env)',
          environment: 'demo',
          externalAccountId: null,
          status: hasEnvIq ? 'GATEWAY OFFLINE' : 'NOT CONFIGURED',
          connected: false,
          accountType: null,
          balance: null,
          equity: null,
          currency: 'USD',
          encryptedCredentials: null,
          maskedCredentialHint: null,
          credentialSource: hasEnvIq ? 'server_env' : 'none',
          riskLimits: { ...DEFAULT_ACCOUNT_RISK_LIMITS },
          dailyKey: now.slice(0, 10),
          dailyOrdersCount: 0,
          dailySimulatedLoss: 0,
          lastCheckedAt: null,
          lastSyncedAt: null,
          lastError: null,
          createdAt: now,
          updatedAt: now,
        });
      }
    }

    this.stores.set(uid, store);
    return store;
  }

  private sanitizeAccountForVault(acct: StoredAccountInternal): StoredAccountInternal {
    // Strictly persist only encryptedCredentials (AES-256-GCM ciphertext) — never plaintext passwords/secrets.
    return {
      id: acct.id,
      userId: acct.userId,
      brokerId: acct.brokerId,
      label: acct.label,
      environment: acct.environment === 'real' ? 'real' : 'demo',
      externalAccountId: acct.externalAccountId,
      status: acct.status,
      connected: Boolean(acct.connected),
      accountType: acct.accountType,
      balance: acct.balance,
      equity: acct.equity,
      currency: acct.currency,
      encryptedCredentials: acct.encryptedCredentials,
      maskedCredentialHint: acct.maskedCredentialHint,
      credentialSource: acct.credentialSource,
      riskLimits: { ...DEFAULT_ACCOUNT_RISK_LIMITS, ...(acct.riskLimits || {}) },
      dailyKey: acct.dailyKey,
      dailyOrdersCount: acct.dailyOrdersCount,
      dailySimulatedLoss: acct.dailySimulatedLoss,
      lastCheckedAt: acct.lastCheckedAt,
      lastSyncedAt: acct.lastSyncedAt,
      lastError: acct.lastError,
      autoReconnectEnabled: Boolean(acct.autoReconnectEnabled),
      preferredBalanceId:
        typeof acct.preferredBalanceId === 'string' && acct.preferredBalanceId.trim()
          ? acct.preferredBalanceId.trim()
          : null,
      preferredMode: acct.preferredMode === 'PRACTICE' ? 'PRACTICE' : null,
      createdAt: acct.createdAt,
      updatedAt: acct.updatedAt,
    };
  }

  private isValidEncryptedPayload(payload: unknown): payload is string {
    if (typeof payload !== 'string' || !payload.trim()) return false;
    const parts = payload.split('.');
    return parts.length === 3 && parts.every((p) => p.length > 0);
  }

  getLastPersistenceError(): string | null {
    return this.lastPersistenceError;
  }

  private isMissingTableError(error: { code?: string; message?: string } | null | undefined): boolean {
    if (!error) return false;
    const msg = (error.message || '').toLowerCase();
    return (
      error.code === 'PGRST205' ||
      error.code === '42P01' ||
      msg.includes('schema cache') ||
      msg.includes('could not find the table') ||
      msg.includes('does not exist')
    );
  }

  private async readVaultRowFromSupabase(uid: string): Promise<{
    row: {
      active_account_id?: string | null;
      auto_execute_broker_demo?: boolean;
      accounts_json?: unknown;
      orders_json?: unknown;
      idempotency_keys_json?: unknown;
    } | null;
    error: string | null;
  }> {
    const admin = getSupabaseAdmin();
    if (!admin) return { row: null, error: null };

    if (!this.vaultTableUnavailable) {
      const { data, error } = await admin
        .from('broker_vault_state')
        .select('active_account_id,auto_execute_broker_demo,accounts_json,orders_json,idempotency_keys_json')
        .eq('user_id', uid)
        .maybeSingle();

      if (!error) {
        if (data && typeof data === 'object') {
          return { row: data as Record<string, unknown>, error: null };
        }
        // If broker_vault_state exists but has no row yet, also check fallback row in broker_connections
      } else if (this.isMissingTableError(error)) {
        this.vaultTableUnavailable = true;
      } else {
        return { row: null, error: error.message };
      }
    }

    // Fallback to existing public.broker_connections table (available since 001_complete_platform.sql)
    const fallback = await admin
      .from('broker_connections')
      .select('capabilities')
      .eq('user_id', uid)
      .eq('broker_name', '__vault_state__')
      .maybeSingle();

    if (fallback.error) {
      if (this.isMissingTableError(fallback.error)) {
        return { row: null, error: null };
      }
      return { row: null, error: fallback.error.message };
    }

    const caps = (fallback.data as { capabilities?: Record<string, unknown> } | null)?.capabilities;
    if (caps && typeof caps === 'object' && !Array.isArray(caps)) {
      return {
        row: {
          active_account_id: typeof caps.active_account_id === 'string' ? caps.active_account_id : null,
          auto_execute_broker_demo: Boolean(caps.auto_execute_broker_demo),
          accounts_json: caps.accounts_json,
          orders_json: caps.orders_json,
          idempotency_keys_json: caps.idempotency_keys_json,
        },
        error: null,
      };
    }
    return { row: null, error: null };
  }

  async ensureHydrated(userId?: string): Promise<UserBrokerStore> {
    const uid = this.normalizeUserId(userId);
    const localStore = this.getStore(uid);
    if (uid === 'local-preview' || this.hydratedUsers.has(uid)) {
      return localStore;
    }

    const inflight = this.pendingHydrations.get(uid);
    if (inflight) return inflight;

    const hydrationPromise = (async (): Promise<UserBrokerStore> => {
      const admin = getSupabaseAdmin();
      if (!admin) {
        this.hydratedUsers.add(uid);
        return localStore;
      }

      try {
        const { row, error } = await this.readVaultRowFromSupabase(uid);

        if (error) {
          this.lastPersistenceError = `Supabase broker vault read failed: ${error}`;
          console.warn(`[BrokerConnectionManager] ${this.lastPersistenceError}`);
          return localStore;
        }

        if (row) {
          const rawAccounts = Array.isArray(row.accounts_json) ? (row.accounts_json as StoredAccountInternal[]) : [];
          const restoredAccounts: StoredAccountInternal[] = [];
          for (const item of rawAccounts) {
            if (!item || typeof item !== 'object') continue;
            if (item.brokerId !== 'mt5' && item.brokerId !== 'iq_option') continue;
            if (typeof item.id !== 'string' || !item.id.trim()) continue;
            const safeEnv: BrokerEnvironment = item.environment === 'real' ? 'real' : 'demo';
            const enc = this.isValidEncryptedPayload(item.encryptedCredentials) ? item.encryptedCredentials : null;
            restoredAccounts.push(
              this.sanitizeAccountForVault({
                ...item,
                userId: uid,
                environment: safeEnv,
                encryptedCredentials: enc,
              })
            );
          }

          // Merge restored accounts with any in-memory accounts so existing connections are never lost
          if (restoredAccounts.length > 0) {
            const byId = new Map<string, StoredAccountInternal>();
            for (const acct of restoredAccounts) {
              byId.set(acct.id, acct);
            }
            for (const memAcct of localStore.accounts) {
              const isDefaultSeed = memAcct.id.startsWith('mt5-default-') || memAcct.id.startsWith('iq-default-');
              if (byId.has(memAcct.id)) {
                const prev = byId.get(memAcct.id)!;
                if (memAcct.updatedAt > prev.updatedAt) {
                  byId.set(memAcct.id, memAcct);
                }
              } else if (!isDefaultSeed || !restoredAccounts.some((a) => a.brokerId === memAcct.brokerId)) {
                byId.set(memAcct.id, memAcct);
              }
            }
            localStore.accounts = Array.from(byId.values());
          }

          if (Array.isArray(row.orders_json)) {
            const existingOrderIds = new Set(localStore.orders.map((o) => o.id));
            const restoredOrders = (row.orders_json as BrokerOrderRecord[]).filter(
              (o) => o && typeof o === 'object' && typeof o.id === 'string' && (o.brokerId === 'mt5' || o.brokerId === 'iq_option')
            );
            for (const ord of restoredOrders) {
              if (!existingOrderIds.has(ord.id)) {
                localStore.orders.push(ord);
                existingOrderIds.add(ord.id);
              }
            }
            localStore.orders.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
            if (localStore.orders.length > 250) localStore.orders.length = 250;
          }

          if (row.idempotency_keys_json && typeof row.idempotency_keys_json === 'object' && !Array.isArray(row.idempotency_keys_json)) {
            const restoredKeys = row.idempotency_keys_json as Record<string, string>;
            localStore.seenIdempotencyKeys = { ...restoredKeys, ...localStore.seenIdempotencyKeys };
          }

          if (
            !localStore.activeAccountId &&
            typeof row.active_account_id === 'string' &&
            localStore.accounts.some((a) => a.id === row.active_account_id)
          ) {
            localStore.activeAccountId = row.active_account_id;
          }

          if (typeof row.auto_execute_broker_demo === 'boolean' && localStore.activeAccountId) {
            localStore.autoExecuteBrokerDemo = row.auto_execute_broker_demo;
          }
        }

        this.hydratedUsers.add(uid);
        this.lastPersistenceError = null;
        return localStore;
      } catch (err) {
        this.lastPersistenceError = `Supabase broker vault hydration error: ${err instanceof Error ? err.message : 'unknown error'}`;
        console.warn(`[BrokerConnectionManager] ${this.lastPersistenceError}`);
        return localStore;
      } finally {
        this.pendingHydrations.delete(uid);
      }
    })();

    this.pendingHydrations.set(uid, hydrationPromise);
    return hydrationPromise;
  }

  private async persistStoreToSupabase(userId: string | undefined, store: UserBrokerStore): Promise<{ ok: boolean; error?: string }> {
    const uid = this.normalizeUserId(userId);
    if (uid === 'local-preview') return { ok: true };
    const admin = getSupabaseAdmin();
    if (!admin) return { ok: true };

    try {
      const sanitizedAccounts = store.accounts.map((a) => this.sanitizeAccountForVault(a));
      const trimmedOrders = store.orders.slice(0, 250);
      const keyEntries = Object.entries(store.seenIdempotencyKeys);
      const trimmedKeys =
        keyEntries.length > 500
          ? Object.fromEntries(keyEntries.slice(keyEntries.length - 500))
          : { ...store.seenIdempotencyKeys };
      const nowIso = new Date().toISOString();

      const vaultPayload = {
        active_account_id: store.activeAccountId,
        auto_execute_broker_demo: Boolean(store.autoExecuteBrokerDemo),
        accounts_json: sanitizedAccounts,
        orders_json: trimmedOrders,
        idempotency_keys_json: trimmedKeys,
      };

      if (!this.vaultTableUnavailable) {
        const { error } = await admin.from('broker_vault_state').upsert(
          {
            user_id: uid,
            ...vaultPayload,
            updated_at: nowIso,
          },
          { onConflict: 'user_id' }
        );
        if (!error) {
          this.lastPersistenceError = null;
          return { ok: true };
        }
        if (this.isMissingTableError(error)) {
          this.vaultTableUnavailable = true;
        } else {
          this.lastPersistenceError = `Supabase broker vault write failed: ${error.message}`;
          console.warn(`[BrokerConnectionManager] ${this.lastPersistenceError}`);
          return { ok: false, error: error.message };
        }
      }

      // Fallback write into existing public.broker_connections table (encrypted AES-256-GCM credentials only)
      const fallbackWrite = await admin.from('broker_connections').upsert(
        {
          user_id: uid,
          broker_name: '__vault_state__',
          environment: 'PRACTICE',
          status: 'DISCONNECTED',
          account_type: 'ENCRYPTED_VAULT',
          capabilities: vaultPayload,
          execution_enabled: false,
          last_checked_at: nowIso,
          updated_at: nowIso,
        },
        { onConflict: 'user_id,broker_name' }
      );
      if (fallbackWrite.error) {
        this.lastPersistenceError = `Supabase broker vault write failed: ${fallbackWrite.error.message}`;
        console.warn(`[BrokerConnectionManager] ${this.lastPersistenceError}`);
        return { ok: false, error: fallbackWrite.error.message };
      }
      this.lastPersistenceError = null;
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown error';
      this.lastPersistenceError = `Supabase broker vault write exception: ${msg}`;
      console.warn(`[BrokerConnectionManager] ${this.lastPersistenceError}`);
      return { ok: false, error: msg };
    }
  }

  private saveStore(userId: string | undefined, store: UserBrokerStore, persistRemote = true) {
    const filePath = this.getStorePath(userId);
    if (filePath) {
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify(store, null, 2), { mode: 0o600 });
      } catch {
        // Non-fatal local persistence fallback
      }
    }
    if (persistRemote) {
      void this.persistStoreToSupabase(userId, store);
    }
  }

  private rollAccountDay(acct: StoredAccountInternal) {
    const today = new Date().toISOString().slice(0, 10);
    if (acct.dailyKey !== today) {
      acct.dailyKey = today;
      acct.dailyOrdersCount = 0;
      acct.dailySimulatedLoss = 0;
    }
  }

  private toContext(acct: StoredAccountInternal): BrokerAccountContext {
    return {
      userId: acct.userId,
      accountId: acct.id,
      brokerId: acct.brokerId,
      label: acct.label,
      environment: acct.environment,
      externalAccountId: acct.externalAccountId,
      credentials: this.decryptCredentials(acct.encryptedCredentials),
    };
  }

  private hasEnvFallback(brokerId: BrokerId): boolean {
    switch (brokerId) {
      case 'iq_option':
        return Boolean((process.env.IQ_CONNECTOR_URL || '').trim());
      case 'mt5':
        return Boolean((process.env.MT5_BRIDGE_URL || '').trim());
    }
  }

  private async toPublicAccount(
    acct: StoredAccountInternal,
    diagnostics?: BrokerConnectorDiagnostics,
    capabilitiesOverride?: BrokerCapabilities
  ): Promise<ManagedBrokerAccountPublic> {
    this.rollAccountDay(acct);
    const adapter = this.registry.get(acct.brokerId);
    const ctx = this.toContext(acct);
    const capabilities =
      capabilitiesOverride ||
      (adapter
        ? await adapter.getCapabilities(ctx)
        : ({
            brokerId: acct.brokerId,
            broker: acct.brokerId,
            apiType: 'unofficial_connector',
            isOfficialApi: false,
            isPreparedAdapterOnly: true,
            adapterInstalled: false,
            authorisedApiVerified: false,
            connectorConfigured: false,
            demoSupported: false,
            realAccountSupported: false,
            orderExecutionSupported: false,
            marketDataSupported: false,
            accountSyncSupported: false,
            positionsSyncSupported: false,
            historySupported: false,
            demoOrderPlacementSupported: false,
            liveOrderPlacementSupported: false,
            supportedAssetClasses: [],
            supportedOrderTypes: [],
            environment: null,
            message: 'Adapter missing',
            credentialFields: [],
          } satisfies BrokerCapabilities));

    const decrypted = ctx.credentials;
    const hasVault = hasAnyCredentialValue(decrypted);
    const hasEnv = this.hasEnvFallback(acct.brokerId);

    const walletKey = `${acct.userId}:${acct.id}`;
    const walletCache = this.latestIqWallets.get(walletKey);
    const reconState = this.autoReconnectState.get(walletKey);
    const availableWallets =
      diagnostics?.availableWallets ?? walletCache?.availableWallets;
    const walletSelectionRequired =
      diagnostics?.walletSelectionRequired ?? walletCache?.walletSelectionRequired;
    const enrichedDiagnostics = diagnostics
      ? {
          ...diagnostics,
          ...(availableWallets !== undefined ? { availableWallets } : {}),
          ...(walletSelectionRequired !== undefined ? { walletSelectionRequired } : {}),
          ...(acct.brokerId === 'iq_option'
            ? {
                autoReconnectEnabled: Boolean(acct.autoReconnectEnabled),
                autoReconnectNextRetryAt:
                  reconState && reconState.nextRetryAtMs > Date.now()
                    ? new Date(reconState.nextRetryAtMs).toISOString()
                    : null,
                autoReconnectConsecutiveFailures: reconState?.consecutiveFailures ?? 0,
              }
            : {}),
        }
      : undefined;

    return {
      id: acct.id,
      userId: acct.userId,
      brokerId: acct.brokerId,
      brokerName: adapter?.brokerName || acct.brokerId,
      label: acct.label,
      environment: acct.environment,
      externalAccountId: acct.externalAccountId,
      status: acct.status,
      connected: acct.connected,
      accountType: acct.accountType,
      balance: acct.balance,
      equity: acct.equity,
      currency: acct.currency,
      hasCredentials: hasVault || hasEnv,
      maskedCredentialHint: acct.maskedCredentialHint || (hasEnv ? 'Server Environment' : null),
      credentialSource: hasVault ? 'user_vault' : hasEnv ? 'server_env' : 'none',
      capabilities,
      limitations: enrichedDiagnostics?.warnings || [],
      diagnostics: enrichedDiagnostics,
      riskLimits: { ...acct.riskLimits },
      dailyOrdersCount: acct.dailyOrdersCount,
      dailySimulatedLoss: Number(acct.dailySimulatedLoss.toFixed(2)),
      lastCheckedAt: acct.lastCheckedAt,
      lastSyncedAt: acct.lastSyncedAt,
      lastError: acct.lastError,
      ...(acct.brokerId === 'iq_option'
        ? {
            availableWallets: availableWallets ?? [],
            walletSelectionRequired: Boolean(walletSelectionRequired),
            autoReconnectEnabled: Boolean(acct.autoReconnectEnabled),
            preferredBalanceId: acct.preferredBalanceId ?? null,
            preferredMode: acct.preferredMode ?? null,
          }
        : {}),
      createdAt: acct.createdAt,
      updatedAt: acct.updatedAt,
    };
  }

  private async syncBrokerSummaryToSupabase(acct: StoredAccountInternal, capabilities: BrokerCapabilities) {
    const admin = getSupabaseAdmin();
    if (!admin || !acct.userId || acct.userId === 'local-preview') return;
    try {
      await admin.from('broker_connections').upsert(
        {
          user_id: acct.userId,
          broker_name: acct.brokerId,
          environment: acct.environment === 'real' ? 'REAL' : 'PRACTICE',
          status: acct.status,
          account_type: acct.accountType,
          last_balance: acct.balance,
          currency: acct.currency || 'USD',
          capabilities,
          execution_enabled: false,
          last_error: acct.lastError,
          last_checked_at: acct.lastCheckedAt || new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id,broker_name' }
      );
    } catch {
      // Non-fatal archive sync
    }
  }

  findAuthoritativeIqAccountId(store: UserBrokerStore): string | null {
    const iqAccounts = store.accounts.filter((a) => a.brokerId === 'iq_option');
    if (iqAccounts.length === 0) return null;
    const score = (a: StoredAccountInternal): number => {
      let s = 0;
      if (a.connected) s += 1000;
      if (a.credentialSource === 'user_vault') s += 200;
      else if (a.credentialSource === 'server_env') s += 50;
      if (typeof a.balance === 'number' && Number.isFinite(a.balance)) s += 100;
      if (a.status === 'CONNECTED') s += 100;
      return s;
    };
    const sorted = [...iqAccounts].sort((a, b) => {
      const diff = score(b) - score(a);
      if (diff !== 0) return diff;
      const ta = new Date(a.lastSyncedAt || a.updatedAt || a.createdAt).getTime() || 0;
      const tb = new Date(b.lastSyncedAt || b.updatedAt || b.createdAt).getTime() || 0;
      return tb - ta;
    });
    return sorted[0]?.id ?? null;
  }

  private applyIqStatusSnapshotToAccount(
    store: UserBrokerStore,
    acct: StoredAccountInternal,
    snap: BrokerStatusSnapshot,
    now: string
  ): boolean {
    const prevSnapshot = {
      connected: acct.connected,
      status: acct.status,
      accountType: acct.accountType,
      environment: acct.environment,
      externalAccountId: acct.externalAccountId,
      balance: acct.balance,
      equity: acct.equity,
      currency: acct.currency,
      lastError: acct.lastError,
    };

    const errLower = (snap.diagnostics?.lastConnectorError || snap.message || '').toLowerCase();
    const recentSyncAgeMs = acct.lastSyncedAt ? Date.now() - new Date(acct.lastSyncedAt).getTime() : Infinity;
    const isRateLimited =
      Boolean(snap.diagnostics?.rateLimited) ||
      errLower.includes('http 429') ||
      errLower.includes('rate-limited') ||
      errLower.includes('rate limited');

    // A temporary timeout must NOT overwrite a healthy authenticated IQ Option session.
    // Rate-limited (HTTP 429) responses are NEVER shown as verified/connected — they move to GATEWAY RATE LIMITED.
    const isTransientUnreachableOnHealthy =
      acct.connected &&
      !snap.connected &&
      !snap.diagnostics?.reachable &&
      !isRateLimited &&
      recentSyncAgeMs < 90_000 &&
      (errLower.includes('timeout') ||
        errLower.includes('timed out') ||
        errLower.includes('aborted') ||
        errLower.includes('busy') ||
        errLower.includes('http 50'));

    if (isTransientUnreachableOnHealthy) {
      acct.lastCheckedAt = now;
      acct.lastError = `Temporary connector timeout (${snap.diagnostics?.lastConnectorError || 'delayed response'}); healthy session preserved.`;
      acct.updatedAt = now;
    } else if (isRateLimited) {
      acct.connected = false;
      acct.status = 'GATEWAY RATE LIMITED';
      acct.accountType = null;
      acct.externalAccountId = null;
      acct.balance = null;
      acct.equity = null;
      acct.lastCheckedAt = now;
      acct.lastError =
        snap.diagnostics?.lastConnectorError ||
        snap.message ||
        'IQ Option connector gateway temporarily rate-limited (HTTP 429). Session unverified until gateway recovers.';
      acct.updatedAt = now;
      if (store.activeAccountId === acct.id) {
        store.autoExecuteBrokerDemo = false;
      }
    } else {
      const prevType = (acct.accountType || '').trim().toUpperCase() || null;
      const prevExternalId = acct.externalAccountId || null;
      const snapType = (snap.accountType || '').trim().toUpperCase();
      const snapExternalId =
        typeof snap.externalAccountId === 'string' && snap.externalAccountId.trim()
          ? snap.externalAccountId.trim()
          : null;
      const verifiedIq = Boolean(
        snap.connected &&
          (snapType === 'REAL' || snapType === 'PRACTICE') &&
          snapExternalId !== null &&
          snap.accountVerified !== false
      );
      const nextType = verifiedIq ? snapType : snapType === 'UNVERIFIED' ? 'UNVERIFIED' : null;
      const nextExternalId = verifiedIq ? snapExternalId : null;
      const accountSwitched =
        prevType !== nextType || prevExternalId !== nextExternalId;

      acct.connected = verifiedIq;
      acct.status = verifiedIq
        ? 'CONNECTED'
        : !snap.connectorConfigured
          ? 'NOT CONFIGURED'
          : !snap.diagnostics?.reachable
            ? 'GATEWAY OFFLINE'
            : nextType === 'UNVERIFIED'
              ? 'MODE UNVERIFIED'
              : snap.diagnostics?.lastConnectorError
                ? 'AUTHENTICATION FAILED'
                : 'GATEWAY ONLINE';
      acct.accountType = nextType;
      acct.environment = verifiedIq && snapType === 'REAL' ? 'real' : 'demo';
      acct.externalAccountId = nextExternalId;

      const nextBalance = toFiniteBalance(snap.balance);
      const nextEquity = toFiniteBalance(snap.equity) ?? nextBalance;
      if (!verifiedIq) {
        // Never keep a previous account's balance when unverified or disconnected
        acct.balance = null;
        acct.equity = null;
      } else if (accountSwitched) {
        // Account changed (e.g., Practice -> Real): strictly invalidate previous account's balance!
        // Zero balance (0) is preserved accurately; missing balance stays null (never old account's balance).
        acct.balance = nextBalance;
        acct.equity = nextEquity;
      } else {
        // Same verified account ID + type: preserve last valid balance only on temporary balance-read timeout
        acct.balance = nextBalance ?? acct.balance;
        acct.equity = nextEquity ?? acct.equity ?? acct.balance;
      }
      acct.currency = verifiedIq ? (snap.currency ?? (accountSwitched ? 'USD' : acct.currency)) : acct.currency;
      acct.lastCheckedAt = now;
      if (verifiedIq) acct.lastSyncedAt = now;
      acct.lastError = verifiedIq
        ? snap.diagnostics?.lastConnectorError || null
        : nextType === 'UNVERIFIED'
          ? snap.diagnostics?.lastConnectorError ||
            snap.message ||
            'Account Not Verified — IQ Option active account identity or account type could not be verified.'
          : snap.diagnostics?.lastConnectorError || snap.message;
      acct.updatedAt = now;

      if (!verifiedIq && store.activeAccountId === acct.id) {
        store.autoExecuteBrokerDemo = false;
      }
    }

    const walletKey = `${acct.userId}:${acct.id}`;
    if (snap.diagnostics?.authenticated === false && !snap.connected) {
      this.latestIqWallets.delete(walletKey);
    } else if (snap.availableWallets !== undefined || snap.walletSelectionRequired !== undefined) {
      this.latestIqWallets.set(walletKey, {
        availableWallets: normalizeAvailableWallets(snap.availableWallets),
        walletSelectionRequired: Boolean(snap.walletSelectionRequired),
      });
    }

    return (
      prevSnapshot.connected !== acct.connected ||
      prevSnapshot.status !== acct.status ||
      prevSnapshot.accountType !== acct.accountType ||
      prevSnapshot.environment !== acct.environment ||
      prevSnapshot.externalAccountId !== acct.externalAccountId ||
      prevSnapshot.balance !== acct.balance ||
      prevSnapshot.equity !== acct.equity ||
      prevSnapshot.currency !== acct.currency ||
      prevSnapshot.lastError !== acct.lastError
    );
  }

  private getAutoReconnectBaseBackoffMs(): number {
    const raw = Number(process.env.IQ_AUTO_RECONNECT_BASE_BACKOFF_MS || 15000);
    return Number.isFinite(raw) && raw >= 50 ? raw : 15000;
  }

  private shouldAutoReconnectIqAccount(acct: StoredAccountInternal): boolean {
    if (acct.brokerId !== 'iq_option') return false;
    if (!acct.autoReconnectEnabled) return false;
    const decryptedMeta = this.decryptCredentialsWithMeta(acct.encryptedCredentials);
    if (decryptedMeta.decryptFailed) return false;
    const creds = decryptedMeta.credentials;
    const hasVaultCreds = Boolean(creds.email?.trim() && creds.apiSecret?.trim());
    const hasEnvFallback = this.hasEnvFallback('iq_option');
    if (!hasVaultCreds && !hasEnvFallback) return false;
    const key = `${acct.userId}:${acct.id}`;
    const recon = this.autoReconnectState.get(key);
    if (recon && Date.now() < recon.nextRetryAtMs) {
      return false;
    }
    const iqAdapter = this.getIqAdapterInstance();
    if (iqAdapter) {
      const cfg = (iqAdapter as any).getConfig ? (iqAdapter as any).getConfig(this.toContext(acct)) : null;
      if (cfg?.url && getIqConnectorCooldown(cfg.url)) {
        return false;
      }
    }
    return true;
  }

  async tryAutoReconnectIqAccount(
    userId: string,
    store: UserBrokerStore,
    acct: StoredAccountInternal
  ): Promise<void> {
    if (!this.shouldAutoReconnectIqAccount(acct)) return;
    const iqAdapter = this.getIqAdapterInstance();
    if (!iqAdapter) return;

    const key = `${acct.userId}:${acct.id}`;
    const existing = this.inflightAutoReconnects.get(key);
    if (existing) return existing;

    const promise = (async () => {
      const ctx = this.toContext(acct);
      const now = new Date().toISOString();
      try {
        const res = await iqAdapter.connect(ctx, {
          route: 'direct_adapter',
          selectedWalletId: acct.preferredMode === 'PRACTICE' ? (acct.preferredBalanceId ?? null) : null,
          selectedMode: acct.preferredMode === 'PRACTICE' && acct.preferredBalanceId ? 'PRACTICE' : null,
        });
        const normType = (res.accountType || '').trim().toUpperCase();
        const dynId = typeof res.externalAccountId === 'string' && res.externalAccountId.trim() ? res.externalAccountId.trim() : null;
        const verified = Boolean(res.connected && (normType === 'PRACTICE' || normType === 'REAL') && dynId);
        const unverified = !verified && normType === 'UNVERIFIED';

        this.latestIqWallets.set(key, {
          availableWallets: 'availableWallets' in res ? normalizeAvailableWallets(res.availableWallets) : [],
          walletSelectionRequired: 'walletSelectionRequired' in res ? Boolean(res.walletSelectionRequired) : false,
        });

        if (verified && dynId) {
          this.autoReconnectState.delete(key);
          acct.connected = true;
          acct.status = 'CONNECTED';
          acct.accountType = normType;
          acct.environment = normType === 'REAL' ? 'real' : 'demo';
          acct.externalAccountId = dynId;
          acct.balance = toFiniteBalance(res.balance) ?? acct.balance;
          acct.equity = toFiniteBalance(res.equity) ?? acct.balance;
          acct.currency = res.currency || acct.currency;
          acct.lastError = null;
          acct.lastCheckedAt = now;
          acct.lastSyncedAt = now;
          acct.updatedAt = now;
        } else if (unverified) {
          this.autoReconnectState.delete(key);
          acct.connected = false;
          acct.status = 'MODE UNVERIFIED';
          acct.accountType = 'UNVERIFIED';
          acct.externalAccountId = null;
          acct.balance = null;
          acct.equity = null;
          acct.lastError = res.message;
          acct.lastCheckedAt = now;
          acct.updatedAt = now;
          if (store.activeAccountId === acct.id) {
            store.autoExecuteBrokerDemo = false;
          }
        }
        this.saveStore(userId, store, false);
        await this.persistStoreToSupabase(userId, store);
      } catch (err) {
        const tagged = err as Error & { status?: number; isRateLimited?: boolean; retryAfterMs?: number };
        const msg = err instanceof Error ? err.message : 'Auto-reconnect failed.';
        const lower = msg.toLowerCase();
        const isAuthRejected =
          tagged?.status === 401 ||
          lower.includes('invalid password') ||
          lower.includes('invalid credentials') ||
          lower.includes('2fa') ||
          lower.includes('authentication failed');

        if (isAuthRejected) {
          acct.autoReconnectEnabled = false;
          this.autoReconnectState.delete(key);
          acct.connected = false;
          acct.status = 'AUTHENTICATION FAILED';
          acct.accountType = null;
          acct.externalAccountId = null;
          acct.balance = null;
          acct.equity = null;
          acct.lastError = sanitizeIqDiagnosticMessage(msg);
          acct.lastCheckedAt = now;
          acct.updatedAt = now;
          if (store.activeAccountId === acct.id) {
            store.autoExecuteBrokerDemo = false;
          }
        } else {
          const prev = this.autoReconnectState.get(key);
          const failures = (prev?.consecutiveFailures || 0) + 1;
          const baseMs = this.getAutoReconnectBaseBackoffMs();
          const expDelayMs = Math.min(180_000, baseMs * Math.pow(2, Math.min(failures - 1, 5)));
          const rateDelayMs =
            err instanceof IqConnectorRateLimitError || tagged?.isRateLimited || tagged?.status === 429
              ? Math.max(expDelayMs, Number(tagged?.retryAfterMs || baseMs))
              : expDelayMs;
          this.autoReconnectState.set(key, {
            consecutiveFailures: failures,
            nextRetryAtMs: Date.now() + rateDelayMs,
            lastAttemptAtMs: Date.now(),
          });
          const isRateLimited =
            err instanceof IqConnectorRateLimitError || Boolean(tagged?.isRateLimited) || tagged?.status === 429;
          acct.connected = false;
          acct.status = isRateLimited ? 'GATEWAY RATE LIMITED' : 'GATEWAY OFFLINE';
          acct.balance = null;
          acct.equity = null;
          acct.lastError = sanitizeIqDiagnosticMessage(msg);
          acct.lastCheckedAt = now;
          acct.updatedAt = now;
          if (store.activeAccountId === acct.id) {
            store.autoExecuteBrokerDemo = false;
          }
        }
        this.saveStore(userId, store, false);
        await this.persistStoreToSupabase(userId, store);
      }
    })().finally(() => {
      if (this.inflightAutoReconnects.get(key) === promise) {
        this.inflightAutoReconnects.delete(key);
      }
    });
    this.inflightAutoReconnects.set(key, promise);
    return promise;
  }

  async listAccounts(
    userId: string,
    options?: { skipRemoteSync?: boolean }
  ): Promise<{ activeAccountId: string | null; autoExecuteBrokerDemo: boolean; accounts: ManagedBrokerAccountPublic[] }> {
    const store = await this.ensureHydrated(userId);
    const authIqId = this.findAuthoritativeIqAccountId(store);
    let reconciledIqSnap: BrokerStatusSnapshot | undefined;

    // Keep the authoritative IQ Option account synchronized with the live connector status
    // using IQOptionAdapter's TTL-cached status check (zero extra upstream polling bursts)
    // so dashboard account cards and connector status always agree on account switches & zero balances.
    if (authIqId && !options?.skipRemoteSync) {
      const authIqAcct = store.accounts.find((a) => a.id === authIqId && a.brokerId === 'iq_option');
      const iqAdapter = this.registry.get('iq_option');
      if (authIqAcct && iqAdapter) {
        const cfg = (iqAdapter as any).getConfig ? (iqAdapter as any).getConfig(this.toContext(authIqAcct)) : null;
        const activeCooldown = cfg?.url ? getIqConnectorCooldown(cfg.url) : null;
        if (!activeCooldown) {
          try {
            const ctx = this.toContext(authIqAcct);
            let snap = await iqAdapter.getStatus(ctx, { forceRefresh: false });
            if (
              !snap.diagnostics?.authenticated &&
              !snap.diagnostics?.rateLimited &&
              this.shouldAutoReconnectIqAccount(authIqAcct)
            ) {
              await this.tryAutoReconnectIqAccount(userId, store, authIqAcct);
              snap = await iqAdapter.getStatus(this.toContext(authIqAcct), { forceRefresh: false });
            }
            reconciledIqSnap = snap;
            // Only mutate/persist when the connector has live state to reconcile or the account was previously connected/unverified/rate-limited
            const shouldReconcile =
              snap.connected ||
              snap.accountType === 'UNVERIFIED' ||
              Boolean(snap.diagnostics?.rateLimited) ||
              authIqAcct.connected ||
              authIqAcct.status === 'MODE UNVERIFIED' ||
              authIqAcct.status === 'GATEWAY RATE LIMITED';
            if (shouldReconcile) {
              const changed = this.applyIqStatusSnapshotToAccount(
                store,
                authIqAcct,
                snap,
                new Date().toISOString()
              );
              if (changed) {
                this.saveStore(userId, store, false);
                void this.persistStoreToSupabase(userId, store);
                void this.syncBrokerSummaryToSupabase(authIqAcct, snap);
              }
            }
          } catch {
            // Non-fatal: fall back to stored account snapshot if connector query throws unexpectedly
          }
        }
      }
    }

    const list = await Promise.all(
      store.accounts.map(async (a) => {
        const snapForAcct = a.id === authIqId ? reconciledIqSnap : undefined;
        const pub = await this.toPublicAccount(a, snapForAcct?.diagnostics, snapForAcct);
        if (a.brokerId === 'iq_option') {
          pub.isAuthoritative = a.id === authIqId;
          pub.isStaleDuplicate = a.id !== authIqId && !a.connected;
        }
        return pub;
      })
    );
    return {
      activeAccountId: store.activeAccountId,
      autoExecuteBrokerDemo: Boolean(store.autoExecuteBrokerDemo),
      accounts: list,
    };
  }

  async reconcileIqAccountFromConnector(
    userId: string,
    options?: { forceRefresh?: boolean }
  ): Promise<void> {
    const store = await this.ensureHydrated(userId);
    const authIqId = this.findAuthoritativeIqAccountId(store);
    if (!authIqId) return;
    const authIqAcct = store.accounts.find((a) => a.id === authIqId && a.brokerId === 'iq_option');
    const iqAdapter = this.registry.get('iq_option');
    if (!authIqAcct || !iqAdapter) return;
    try {
      let snap = await iqAdapter.getStatus(this.toContext(authIqAcct), {
        forceRefresh: Boolean(options?.forceRefresh),
      });
      if (
        !snap.diagnostics?.authenticated &&
        !snap.diagnostics?.rateLimited &&
        this.shouldAutoReconnectIqAccount(authIqAcct)
      ) {
        await this.tryAutoReconnectIqAccount(userId, store, authIqAcct);
        snap = await iqAdapter.getStatus(this.toContext(authIqAcct), {
          forceRefresh: Boolean(options?.forceRefresh),
        });
      }
      const shouldReconcile =
        snap.connected ||
        snap.accountType === 'UNVERIFIED' ||
        Boolean(snap.diagnostics?.rateLimited) ||
        authIqAcct.connected ||
        authIqAcct.status === 'MODE UNVERIFIED' ||
        authIqAcct.status === 'GATEWAY RATE LIMITED';
      if (!shouldReconcile) return;
      const changed = this.applyIqStatusSnapshotToAccount(
        store,
        authIqAcct,
        snap,
        new Date().toISOString()
      );
      if (changed) {
        this.saveStore(userId, store, false);
        await this.persistStoreToSupabase(userId, store);
        void this.syncBrokerSummaryToSupabase(authIqAcct, snap);
      }
    } catch {
      // Non-fatal: keep existing store snapshot if connector status check throws
    }
  }

  private findMatchingIqAccountForUpsert(
    store: UserBrokerStore,
    email?: string,
    label?: string,
    environment?: BrokerEnvironment
  ): StoredAccountInternal | undefined {
    const normalizedEmail = (email || '').trim().toLowerCase();
    const iqAccounts = store.accounts.filter((a) => a.brokerId === 'iq_option');
    if (iqAccounts.length === 0) return undefined;

    if (normalizedEmail) {
      const matches = iqAccounts.filter((a) => {
        const decrypted = this.decryptCredentials(a.encryptedCredentials);
        const storedEmail = (decrypted.email || '').trim().toLowerCase();
        if (storedEmail && storedEmail === normalizedEmail) return true;
        const lbl = (a.label || '').trim().toLowerCase();
        return lbl === `iq option (${normalizedEmail})` || lbl === normalizedEmail;
      });
      if (matches.length > 0) {
        if (environment) {
          const envMatch = matches.find((a) => a.environment === environment);
          if (envMatch) return envMatch;
          const cleanLbl = (label || '').trim().toLowerCase();
          const hasDifferentiatingLabel = cleanLbl && matches.every(
            (a) => (a.label || '').trim().toLowerCase() !== cleanLbl
          );
          if (hasDifferentiatingLabel) {
            return undefined;
          }
        }
        // Prefer the currently connected / most recently synced record so login updates the authoritative account in place
        matches.sort((a, b) => {
          if (a.connected !== b.connected) return a.connected ? -1 : 1;
          const ta = new Date(a.lastSyncedAt || a.updatedAt || a.createdAt).getTime() || 0;
          const tb = new Date(b.lastSyncedAt || b.updatedAt || b.createdAt).getTime() || 0;
          return tb - ta;
        });
        return matches[0];
      }
    }

    // Prevent spawning duplicate empty/unconfigured "IQ Option Demo" shells
    const cleanLabel = (label || '').trim().toLowerCase();
    if (!normalizedEmail && cleanLabel) {
      const shell = iqAccounts.find(
        (a) => a.credentialSource === 'none' && (a.label || '').trim().toLowerCase() === cleanLabel
      );
      if (shell) return shell;
    }

    return undefined;
  }

  async createOrUpdateAccount(
    userId: string,
    input: {
      accountId?: string;
      brokerId: BrokerId;
      label: string;
      environment?: BrokerEnvironment;
      externalAccountId?: string | null;
      credentials?: BrokerCredentialsInput;
      riskLimits?: Partial<BrokerAccountRiskLimits>;
    }
  ): Promise<ManagedBrokerAccountPublic> {
    const adapter = this.registry.get(input.brokerId);
    if (!adapter) {
      throw new Error(`Unsupported broker: ${input.brokerId}`);
    }

    const store = await this.ensureHydrated(userId);
    const now = new Date().toISOString();
    let target = input.accountId ? store.accounts.find((a) => a.id === input.accountId) : undefined;
    if (!target && input.brokerId === 'iq_option') {
      target = this.findMatchingIqAccountForUpsert(store, input.credentials?.email, input.label, input.environment);
    }
    const resolvedEnv: BrokerEnvironment = input.environment === 'real' ? 'real' : 'demo';

    if (!target) {
      const creds = input.credentials || {};
      const hasCreds = hasAnyCredentialValue(creds);
      const hasEnv = this.hasEnvFallback(input.brokerId);
      const hasBridge = hasEnv || Boolean(creds.bridgeUrl?.trim());
      target = {
        id: crypto.randomUUID(),
        userId,
        brokerId: input.brokerId,
        label: input.label.trim() || `${adapter.brokerName} ${resolvedEnv === 'real' ? 'Real' : 'Demo'}`,
        environment: resolvedEnv,
        externalAccountId: input.externalAccountId?.trim() || creds.accountNumber?.trim() || null,
        status: hasBridge ? 'GATEWAY OFFLINE' : 'NOT CONFIGURED',
        connected: false,
        accountType: null,
        balance: null,
        equity: null,
        currency: 'USD',
        encryptedCredentials: hasCreds ? this.encryptCredentials(creds) : null,
        maskedCredentialHint: buildCredentialHint(creds),
        credentialSource: hasCreds ? 'user_vault' : hasEnv ? 'server_env' : 'none',
        riskLimits: { ...DEFAULT_ACCOUNT_RISK_LIMITS, ...(input.riskLimits || {}) },
        dailyKey: now.slice(0, 10),
        dailyOrdersCount: 0,
        dailySimulatedLoss: 0,
        lastCheckedAt: null,
        lastSyncedAt: null,
        lastError: null,
        autoReconnectEnabled: false,
        preferredBalanceId: null,
        preferredMode: null,
        createdAt: now,
        updatedAt: now,
      };
      store.accounts.push(target);
    } else {
      target.label = input.label.trim() || target.label;
      if (input.environment) {
        target.environment = input.environment === 'real' ? 'real' : 'demo';
      }
      if (input.externalAccountId !== undefined) {
        target.externalAccountId = input.externalAccountId?.trim() || null;
      }
      if (input.credentials && hasAnyCredentialValue(input.credentials)) {
        const prevDecrypted = this.decryptCredentials(target.encryptedCredentials);
        const merged = { ...prevDecrypted, ...input.credentials };
        const emailChanged =
          input.credentials.email?.trim() &&
          prevDecrypted.email?.trim() &&
          input.credentials.email.trim().toLowerCase() !== prevDecrypted.email.trim().toLowerCase();
        if (emailChanged) {
          target.preferredBalanceId = null;
          target.preferredMode = null;
        }
        target.encryptedCredentials = this.encryptCredentials(merged);
        target.maskedCredentialHint = buildCredentialHint(merged);
        target.credentialSource = 'user_vault';
        if (input.credentials.accountNumber) {
          target.externalAccountId = input.credentials.accountNumber.trim();
        }
        const hasBridge = this.hasEnvFallback(target.brokerId) || Boolean(merged.bridgeUrl?.trim());
        if (target.status === 'NOT CONFIGURED' && hasBridge) target.status = 'GATEWAY OFFLINE';
        if (!hasBridge) target.status = 'NOT CONFIGURED';
      }
      if (input.riskLimits) {
        target.riskLimits = { ...target.riskLimits, ...input.riskLimits };
      }
      target.updatedAt = now;
    }

    this.saveStore(userId, store, false);
    await this.persistStoreToSupabase(userId, store);
    const pub = await this.toPublicAccount(target);
    if (target.brokerId === 'iq_option') {
      const authIqId = this.findAuthoritativeIqAccountId(store);
      pub.isAuthoritative = target.id === authIqId;
      pub.isStaleDuplicate = target.id !== authIqId && !target.connected;
    }
    return pub;
  }

  /** Explicitly invoked (opt-in) cleanup of stale disconnected IQ Option duplicate records.
   * Preserves the authoritative / connected IQ Option record untouched and never calls adapter.disconnect().
   */
  async cleanupStaleIqDuplicates(
    userId: string
  ): Promise<{ keptAccountId: string | null; removedIds: string[]; removedCount: number }> {
    const store = await this.ensureHydrated(userId);
    const authIqId = this.findAuthoritativeIqAccountId(store);
    if (!authIqId) {
      return { keptAccountId: null, removedIds: [], removedCount: 0 };
    }

    const removedIds: string[] = [];
    store.accounts = store.accounts.filter((acct) => {
      if (acct.brokerId !== 'iq_option') return true;
      if (acct.id === authIqId) return true;
      if (acct.connected) return true;
      removedIds.push(acct.id);
      return false;
    });

    if (removedIds.length > 0) {
      if (store.activeAccountId && removedIds.includes(store.activeAccountId)) {
        store.activeAccountId = authIqId;
      }
      this.saveStore(userId, store, false);
      await this.persistStoreToSupabase(userId, store);
    }

    return {
      keptAccountId: authIqId,
      removedIds,
      removedCount: removedIds.length,
    };
  }

  async deleteAccount(userId: string, accountId: string): Promise<boolean> {
    const store = await this.ensureHydrated(userId);
    const idx = store.accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) return false;
    store.accounts.splice(idx, 1);
    if (store.activeAccountId === accountId) {
      store.activeAccountId = null;
      store.autoExecuteBrokerDemo = false;
    }
    this.saveStore(userId, store, false);
    await this.persistStoreToSupabase(userId, store);
    return true;
  }

  async selectActiveAccount(
    userId: string,
    accountId: string | null
  ): Promise<{ activeAccountId: string | null; autoExecuteBrokerDemo: boolean }> {
    const store = await this.ensureHydrated(userId);
    if (accountId === null) {
      store.activeAccountId = null;
      store.autoExecuteBrokerDemo = false;
      this.saveStore(userId, store, false);
      await this.persistStoreToSupabase(userId, store);
      return { activeAccountId: null, autoExecuteBrokerDemo: false };
    }
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) {
      throw new Error('Broker account not found for user.');
    }
    store.activeAccountId = acct.id;
    if (!acct.connected) {
      store.autoExecuteBrokerDemo = false;
    }
    this.saveStore(userId, store, false);
    await this.persistStoreToSupabase(userId, store);
    return { activeAccountId: acct.id, autoExecuteBrokerDemo: Boolean(store.autoExecuteBrokerDemo) };
  }

  isAutoBrokerExecutionEnabled(userId: string): boolean {
    const store = this.getStore(userId);
    return Boolean(store.autoExecuteBrokerDemo && store.activeAccountId);
  }

  getActiveExecutionAccountId(userId: string): string | null {
    return this.getStore(userId).activeAccountId;
  }

  getActiveAccountBucket(userId: string): AccountPerformanceBucket {
    const store = this.getStore(userId);
    if (!store.activeAccountId) return 'PAPER_SIMULATOR';
    const acct = store.accounts.find((a) => a.id === store.activeAccountId);
    if (!acct) return 'PAPER_SIMULATOR';
    return resolveAccountBucket(acct.brokerId, acct.environment);
  }

  getAccountBucket(userId: string, accountId?: string | null): AccountPerformanceBucket {
    const store = this.getStore(userId);
    const targetId = accountId ?? store.activeAccountId;
    if (!targetId) return 'PAPER_SIMULATOR';
    const acct = store.accounts.find((a) => a.id === targetId);
    if (!acct) return 'PAPER_SIMULATOR';
    return resolveAccountBucket(acct.brokerId, acct.environment);
  }

  resolveVerifiedBrokerSession(
    userId: string,
    appName: 'MT5' | 'IQ_OPTION' | 'UNKNOWN'
  ): VerifiedBrokerAccountSession {
    if (appName === 'UNKNOWN') {
      return {
        verified: false,
        mode: 'UNKNOWN',
        source: 'UNVERIFIED',
        brokerAccountId: null,
        reason: 'Target trading app could not be verified as MT5 or IQ Option.',
      };
    }

    const expectedBrokerId: BrokerId = appName === 'MT5' ? 'mt5' : 'iq_option';
    const store = this.getStore(userId);
    const activeAcct = store.activeAccountId ? store.accounts.find((a) => a.id === store.activeAccountId) : undefined;
    const acct =
      activeAcct && activeAcct.brokerId === expectedBrokerId && activeAcct.connected
        ? activeAcct
        : store.accounts.find((a) => a.brokerId === expectedBrokerId && a.connected);

    if (!acct || !acct.connected) {
      return {
        verified: false,
        mode: 'UNKNOWN',
        source: 'UNVERIFIED',
        brokerAccountId: null,
        reason: `No connected ${appName === 'MT5' ? 'MetaTrader 5 (MT5)' : 'IQ Option'} broker session is active to verify account mode.`,
      };
    }

    const rawAccountType = (acct.accountType || '').trim().toUpperCase();
    if (acct.brokerId === 'mt5') {
      if (rawAccountType && acct.environment === 'demo' && rawAccountType !== 'DEMO') {
        return {
          verified: false,
          mode: 'UNKNOWN',
          source: 'UNVERIFIED',
          brokerAccountId: null,
          reason: `MT5 session mode conflict: configured environment is DEMO but bridge reported ${rawAccountType}.`,
        };
      }
      if (rawAccountType && acct.environment === 'real' && rawAccountType !== 'REAL') {
        return {
          verified: false,
          mode: 'UNKNOWN',
          source: 'UNVERIFIED',
          brokerAccountId: null,
          reason: `MT5 session mode conflict: configured environment is REAL but bridge reported ${rawAccountType}.`,
        };
      }
      return {
        verified: true,
        mode: acct.environment === 'real' ? 'REAL' : 'DEMO',
        source: 'MT5_BRIDGE',
        brokerAccountId: acct.id,
      };
    }

    if (rawAccountType !== 'PRACTICE' && rawAccountType !== 'REAL') {
      return {
        verified: false,
        mode: 'UNKNOWN',
        source: 'UNVERIFIED',
        brokerAccountId: null,
        reason: `IQ Option active account mode is ${rawAccountType || 'UNVERIFIED'}; live orders are blocked until mode is verified directly from IQ Option.`,
      };
    }
    if (acct.environment === 'demo' && rawAccountType !== 'PRACTICE') {
      return {
        verified: false,
        mode: 'UNKNOWN',
        source: 'UNVERIFIED',
        brokerAccountId: null,
        reason: `IQ Option session mode conflict: configured environment is DEMO but connector reported ${rawAccountType}.`,
      };
    }
    if (acct.environment === 'real' && rawAccountType !== 'REAL') {
      return {
        verified: false,
        mode: 'UNKNOWN',
        source: 'UNVERIFIED',
        brokerAccountId: null,
        reason: `IQ Option session mode conflict: configured environment is REAL but connector reported ${rawAccountType}.`,
      };
    }
    return {
      verified: true,
      mode: rawAccountType === 'REAL' ? 'REAL' : 'PRACTICE',
      source: 'IQ_CONNECTOR',
      brokerAccountId: acct.id,
    };
  }

  getBrokerHealthSummary(userId: string) {
    const store = this.getStore(userId);
    const active = store.activeAccountId ? store.accounts.find((a) => a.id === store.activeAccountId) ?? null : null;
    const mt5DemoConnected = store.accounts.some((a) => a.brokerId === 'mt5' && a.environment === 'demo' && a.connected);
    const mt5RealConnected = store.accounts.some((a) => a.brokerId === 'mt5' && a.environment === 'real' && a.connected);
    const iqDemoConnected = store.accounts.some((a) => a.brokerId === 'iq_option' && a.environment === 'demo' && a.connected);
    const iqRealConnected = store.accounts.some((a) => a.brokerId === 'iq_option' && a.environment === 'real' && a.connected);
    return {
      activeTarget: this.getActiveAccountBucket(userId),
      activeAccount: active
        ? {
            id: active.id,
            brokerId: active.brokerId,
            environment: active.environment,
            connected: active.connected,
            accountType: active.accountType,
          }
        : null,
      autoBrokerRoutingEnabled: Boolean(store.autoExecuteBrokerDemo && active && active.connected),
      mt5DemoConnected,
      mt5RealConnected,
      iqDemoConnected,
      iqRealConnected,
    };
  }

  getAuthorizedDeviceBrokerSummary(userId: string): {
    connected: boolean;
    brokerName: string;
    accountType: string | null;
    externalAccountId: string | null;
    balance: number | null;
    currency: string | null;
    realTradingEnabled: boolean;
    status: string;
  } | null {
    const store = this.getStore(userId);
    const active = store.activeAccountId ? store.accounts.find((a) => a.id === store.activeAccountId) ?? null : null;
    const authIqId = this.findAuthoritativeIqAccountId(store);
    const authIq = authIqId ? store.accounts.find((a) => a.id === authIqId) ?? null : null;
    const candidate =
      (active && active.connected ? active : null) ||
      (authIq && authIq.connected ? authIq : null) ||
      store.accounts.find((a) => a.connected) ||
      active ||
      authIq ||
      null;
    if (!candidate) return null;
    const adapter = this.registry.get(candidate.brokerId);
    return {
      connected: Boolean(candidate.connected),
      brokerName: adapter?.brokerName || candidate.brokerId,
      accountType: candidate.connected
        ? candidate.accountType ?? (candidate.environment === 'real' ? 'REAL' : 'PRACTICE')
        : candidate.accountType === 'UNVERIFIED'
          ? 'UNVERIFIED'
          : null,
      externalAccountId: candidate.externalAccountId ?? null,
      balance: typeof candidate.balance === 'number' && Number.isFinite(candidate.balance) ? candidate.balance : null,
      currency: candidate.currency ?? null,
      realTradingEnabled: false,
      status: candidate.status,
    };
  }

  async setAutoBrokerExecutionEnabled(
    userId: string,
    enabled: boolean,
    globalEmergencyStop: boolean
  ): Promise<{ enabled: boolean; activeAccountId: string | null; reason: string }> {
    const store = await this.ensureHydrated(userId);
    if (!enabled || globalEmergencyStop) {
      store.autoExecuteBrokerDemo = false;
      this.saveStore(userId, store, false);
      await this.persistStoreToSupabase(userId, store);
      return {
        enabled: false,
        activeAccountId: store.activeAccountId,
        reason: globalEmergencyStop
          ? 'Emergency Stop engaged; automatic broker routing disarmed.'
          : 'Automatic broker execution paused.',
      };
    }
    if (!store.activeAccountId) {
      throw new Error('Select a connected broker account (IQ Option or MT5) as your Active Execution Target first.');
    }
    const acct = store.accounts.find((a) => a.id === store.activeAccountId);
    if (!acct || !acct.connected) {
      throw new Error('Active execution account must be a connected broker account.');
    }
    if (acct.brokerId === 'iq_option') {
      const iqType = (acct.accountType || '').trim().toUpperCase();
      if (iqType !== 'PRACTICE' && iqType !== 'REAL') {
        throw new Error('IQ Option active account mode is UNVERIFIED; automatic execution is blocked until a PRACTICE wallet is selected.');
      }
      if (iqType === 'REAL' || acct.environment === 'real') {
        throw new Error('IQ Option REAL-money execution is unconditionally disabled. Select a PRACTICE wallet.');
      }
    }
    const adapter = this.registry.get(acct.brokerId);
    const caps = adapter ? await adapter.getCapabilities(this.toContext(acct)) : null;
    const supportsExecution = acct.environment === 'real' ? caps?.liveOrderPlacementSupported : caps?.demoOrderPlacementSupported;
    if (!supportsExecution) {
      throw new Error(`${acct.label} is not configured to receive automatic broker orders.`);
    }
    store.autoExecuteBrokerDemo = true;
    this.saveStore(userId, store, false);
    await this.persistStoreToSupabase(userId, store);
    const modeLabel = acct.accountType || acct.environment.toUpperCase();
    return {
      enabled: true,
      activeAccountId: acct.id,
      reason: `Validated AI signals will route guarded ${modeLabel} orders to ${acct.label} while Emergency Stop and risk limits stay clear.`,
    };
  }

  async updateAccountRiskLimits(
    userId: string,
    accountId: string,
    limits: Partial<BrokerAccountRiskLimits>
  ): Promise<BrokerAccountRiskLimits> {
    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error('Broker account not found.');
    acct.riskLimits = { ...acct.riskLimits, ...limits };
    acct.updatedAt = new Date().toISOString();
    this.saveStore(userId, store, false);
    await this.persistStoreToSupabase(userId, store);
    return { ...acct.riskLimits };
  }

  async getAuthoritativeIqAccountContext(userId: string): Promise<BrokerAccountContext | undefined> {
    const store = await this.ensureHydrated(userId);
    const authIqId = this.findAuthoritativeIqAccountId(store);
    if (!authIqId) return undefined;
    const acct = store.accounts.find((a) => a.id === authIqId && a.brokerId === 'iq_option');
    if (!acct) return undefined;
    const decryptedMeta = this.decryptCredentialsWithMeta(acct.encryptedCredentials);
    const creds = decryptedMeta.credentials;
    const hasEnv = Boolean((process.env.IQ_CONNECTOR_URL || '').trim());
    if (!hasEnv && !creds.email?.trim() && !creds.apiSecret?.trim() && !creds.bridgeUrl?.trim() && !creds.bridgeToken?.trim()) {
      return undefined;
    }
    return {
      userId: acct.userId,
      accountId: acct.id,
      brokerId: acct.brokerId,
      label: acct.label,
      environment: acct.environment,
      externalAccountId: acct.externalAccountId,
      credentials: creds,
    };
  }

  private getIqAdapterInstance(): IQOptionAdapter | null {
    const adapter = this.registry.get('iq_option');
    return adapter instanceof IQOptionAdapter ? adapter : null;
  }

  async connectAccount(
    userId: string,
    accountId: string,
    options?: { route?: IqConnectFlowAttempt['route'] }
  ): Promise<ManagedBrokerAccountPublic> {
    const route: IqConnectFlowAttempt['route'] =
      options?.route ?? 'POST /api/brokers/accounts/:accountId/connect';
    const opKey = `${userId}:${accountId}:connect`;
    const existing = this.inflightAccountOps.get(opKey);
    if (existing) {
      console.info('[BrokerConnectionManager] connect_inflight_coalesced', { route });
      return existing;
    }

    const promise = this.connectAccountInternal(userId, accountId, route).finally(() => {
      if (this.inflightAccountOps.get(opKey) === promise) {
        this.inflightAccountOps.delete(opKey);
      }
    });
    this.inflightAccountOps.set(opKey, promise);
    return promise;
  }

  private async connectAccountInternal(
    userId: string,
    accountId: string,
    route: IqConnectFlowAttempt['route']
  ): Promise<ManagedBrokerAccountPublic> {
    const iqAdapter = this.getIqAdapterInstance();
    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) {
      console.warn('[BrokerConnectionManager] connect_early_return', {
        route,
        earlyReturnReason: 'account_not_found',
        knownAccountCount: store.accounts.length,
      });
      iqAdapter?.recordConnectEarlyReturn(
        route,
        'account_not_found',
        404,
        'Broker account not found.',
        'account_lookup'
      );
      throw new BrokerConnectionError('Broker account not found.', {
        statusCode: 404,
        connectionStatus: 'NOT CONFIGURED',
      });
    }
    const adapter = this.registry.get(acct.brokerId);
    if (!adapter) {
      console.warn('[BrokerConnectionManager] connect_early_return', {
        route,
        brokerId: acct.brokerId,
        earlyReturnReason: 'adapter_missing',
      });
      if (acct.brokerId === 'iq_option') {
        iqAdapter?.recordConnectEarlyReturn(
          route,
          'adapter_missing',
          400,
          `Broker adapter missing: ${acct.brokerId}`,
          'adapter_selected'
        );
      }
      throw new BrokerConnectionError(`Broker adapter missing: ${acct.brokerId}`, {
        statusCode: 400,
        connectionStatus: 'NOT CONFIGURED',
      });
    }

    let iqFlowAttemptId: number | undefined;
    const decryptedMeta = this.decryptCredentialsWithMeta(acct.encryptedCredentials);
    const ctx: BrokerAccountContext = {
      userId: acct.userId,
      accountId: acct.id,
      brokerId: acct.brokerId,
      label: acct.label,
      environment: acct.environment,
      externalAccountId: acct.externalAccountId,
      credentials: decryptedMeta.credentials,
    };
    const now = new Date().toISOString();
    if (acct.brokerId === 'iq_option') {
      if (iqAdapter) {
        iqFlowAttemptId = iqAdapter.beginConnectFlowAttempt(route);
        iqAdapter.updateConnectFlowAttempt(iqFlowAttemptId, {
          stage: 'adapter_selected',
          adapterSelected: 'iq_option',
        });
      }
      console.info('[BrokerConnectionManager] connect_adapter_selected', {
        attemptId: iqFlowAttemptId ?? null,
        route,
        brokerId: acct.brokerId,
        credentialSource: acct.credentialSource,
        hasVaultPayload: Boolean(acct.encryptedCredentials),
        vaultDecryptFailed: decryptedMeta.decryptFailed,
        hasEmail: Boolean((decryptedMeta.credentials.email || '').trim()),
        hasPassword: Boolean((decryptedMeta.credentials.apiSecret || '').trim()),
        hasVaultBridgeUrl: Boolean((decryptedMeta.credentials.bridgeUrl || '').trim()),
        hasEnvConnectorUrl: this.hasEnvFallback('iq_option'),
      });
      if (decryptedMeta.decryptFailed) {
        console.warn('[BrokerConnectionManager] vault_decrypt_failed', {
          attemptId: iqFlowAttemptId ?? null,
          brokerId: acct.brokerId,
          note: 'Stored encrypted broker credentials could not be decrypted with the active vault key; falling back to connector env credentials if configured.',
        });
      }
    }
    try {
      const res =
        adapter instanceof IQOptionAdapter
          ? await adapter.connect(ctx, {
              flowAttemptId: iqFlowAttemptId,
              route,
              selectedWalletId: acct.preferredMode === 'PRACTICE' ? (acct.preferredBalanceId ?? null) : null,
              selectedMode: acct.preferredMode === 'PRACTICE' && acct.preferredBalanceId ? 'PRACTICE' : null,
            })
          : await adapter.connect(ctx);
      const prevType = (acct.accountType || '').trim().toUpperCase() || null;
      const prevExternalId = acct.externalAccountId || null;
      const validBalance = toFiniteBalance(res.balance);
      const validEquity = toFiniteBalance(res.equity) ?? validBalance;
      const iqNormalizedType = (res.accountType || '').trim().toUpperCase();
      const iqDynamicId =
        typeof res.externalAccountId === 'string' && res.externalAccountId.trim()
          ? res.externalAccountId.trim()
          : null;
      const iqVerified =
        acct.brokerId !== 'iq_option' ||
        (res.connected &&
          (iqNormalizedType === 'REAL' || iqNormalizedType === 'PRACTICE') &&
          iqDynamicId !== null);
      const effectiveConnected = Boolean(res.connected && iqVerified);

      const iqUnverifiedSession =
        acct.brokerId === 'iq_option' &&
        !effectiveConnected &&
        (iqNormalizedType === 'UNVERIFIED' || (res.connected && iqDynamicId === null));

      const nextAccountType =
        acct.brokerId === 'iq_option'
          ? effectiveConnected
            ? iqNormalizedType
            : iqUnverifiedSession
              ? 'UNVERIFIED'
              : null
          : res.accountType;
      const nextExternalId =
        acct.brokerId === 'iq_option'
          ? effectiveConnected
            ? iqDynamicId
            : null
          : (res.externalAccountId ?? acct.externalAccountId);
      const accountSwitched =
        acct.brokerId === 'iq_option' &&
        (prevType !== nextAccountType || prevExternalId !== nextExternalId);

      acct.connected = effectiveConnected;
      acct.status = effectiveConnected
        ? 'CONNECTED'
        : iqUnverifiedSession
          ? 'MODE UNVERIFIED'
          : 'AUTHENTICATION FAILED';
      acct.accountType = nextAccountType;
      if (acct.brokerId === 'iq_option') {
        acct.environment = effectiveConnected && iqNormalizedType === 'REAL' ? 'real' : 'demo';
        if (effectiveConnected || iqUnverifiedSession) {
          acct.autoReconnectEnabled = true;
          this.autoReconnectState.delete(`${userId}:${acct.id}`);
        } else {
          acct.autoReconnectEnabled = false;
        }
        const resWallets = 'availableWallets' in res ? res.availableWallets : undefined;
        const resWalletSelectionRequired =
          'walletSelectionRequired' in res ? Boolean(res.walletSelectionRequired) : false;
        if (resWallets !== undefined || 'walletSelectionRequired' in res) {
          this.latestIqWallets.set(`${userId}:${acct.id}`, {
            availableWallets: normalizeAvailableWallets(resWallets),
            walletSelectionRequired: resWalletSelectionRequired,
          });
        }
      }
      acct.externalAccountId = nextExternalId;
      if (!effectiveConnected) {
        acct.balance = null;
        acct.equity = null;
      } else if (accountSwitched) {
        // Strictly invalidate previous account's balance when switching accounts on reconnect
        acct.balance = validBalance;
        acct.equity = validEquity;
      } else {
        acct.balance = validBalance ?? acct.balance;
        acct.equity = validEquity ?? acct.equity ?? acct.balance;
      }
      acct.currency = res.currency || acct.currency;
      acct.lastError = effectiveConnected
        ? null
        : res.message ||
          'Wallet selection required — IQ Option session authenticated; select your PRACTICE wallet to continue.';
      acct.lastCheckedAt = now;
      acct.lastSyncedAt = effectiveConnected ? now : acct.lastSyncedAt;
      acct.updatedAt = now;
      if (!effectiveConnected && store.activeAccountId === acct.id) {
        store.autoExecuteBrokerDemo = false;
      }
      this.saveStore(userId, store, false);
      await this.persistStoreToSupabase(userId, store);

      let statusSnap: BrokerStatusSnapshot;
      const iqConnectWallets =
        'availableWallets' in res ? normalizeAvailableWallets(res.availableWallets) : [];
      const iqConnectWalletSelectionRequired =
        'walletSelectionRequired' in res ? Boolean(res.walletSelectionRequired) : false;
      if (acct.brokerId === 'iq_option' && (effectiveConnected || iqUnverifiedSession)) {
        const caps = await adapter.getCapabilities(this.toContext(acct));
        statusSnap = {
          ...caps,
          connected: effectiveConnected,
          executionEnabled: effectiveConnected && iqNormalizedType === 'PRACTICE',
          accountType: nextAccountType,
          externalAccountId: nextExternalId,
          accountVerified: effectiveConnected,
          balance: acct.balance,
          equity: acct.equity,
          currency: res.currency || acct.currency,
          availableWallets: iqConnectWallets,
          walletSelectionRequired: iqConnectWalletSelectionRequired,
          connectorUrlConfigured: true,
          lastCheckedAt: now,
          message: res.message,
          limitations: [],
          diagnostics: {
            configured: true,
            urlValid: true,
            hadVarNamePrefix: false,
            isLocalhost: false,
            reachable: true,
            authenticated: true,
            credentialsConfigured: true,
            tokenConfigured: Boolean((ctx.credentials.bridgeToken || process.env.IQ_CONNECTOR_TOKEN || '').trim()),
            latencyMs: null,
            targetHost: null,
            warnings: [],
            lastConnectorError: effectiveConnected ? null : res.message,
            availableWallets: iqConnectWallets,
            walletSelectionRequired: iqConnectWalletSelectionRequired,
            connectionFlow: iqAdapter?.getConnectionFlowSummary(),
          },
        };
      } else {
        statusSnap = await adapter.getStatus(this.toContext(acct), { forceRefresh: true });
      }
      void this.syncBrokerSummaryToSupabase(acct, statusSnap);
      const publicAccount = await this.toPublicAccount(acct, statusSnap.diagnostics, statusSnap);
      if (acct.brokerId === 'iq_option') {
        const authIqId = this.findAuthoritativeIqAccountId(store);
        publicAccount.isAuthoritative = acct.id === authIqId;
        publicAccount.isStaleDuplicate = acct.id !== authIqId && !acct.connected;
      }
      if (acct.brokerId === 'iq_option') {
        console.info('[BrokerConnectionManager] connect_result', {
          attemptId: iqFlowAttemptId ?? null,
          brokerId: acct.brokerId,
          connected: effectiveConnected,
          status: acct.status,
          accountType: acct.accountType,
          unverified: iqUnverifiedSession,
          walletSelectionRequired: iqConnectWalletSelectionRequired,
        });
      }
      if (!effectiveConnected) {
        throw new BrokerConnectionError(
          res.message ||
            (iqUnverifiedSession
              ? 'Wallet selection required — IQ Option session authenticated; select your PRACTICE wallet to continue.'
              : 'Broker authentication failed.'),
          {
            statusCode: iqUnverifiedSession ? 409 : 401,
            connectionStatus: iqUnverifiedSession ? 'MODE UNVERIFIED' : 'AUTHENTICATION FAILED',
            account: publicAccount,
          }
        );
      }
      if (acct.brokerId === 'iq_option' && effectiveConnected) {
        await this.warmIqAccountCatalogue(acct);
      }
      return publicAccount;
    } catch (err) {
      if (err instanceof BrokerConnectionError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : 'Connection failed.';
      if (acct.brokerId === 'iq_option') {
        console.warn('[BrokerConnectionManager] connect_error', {
          attemptId: iqFlowAttemptId ?? null,
          brokerId: acct.brokerId,
          error: sanitizeIqDiagnosticMessage(msg),
        });
      }
      const lower = msg.toLowerCase();
      const hasBridge = this.hasEnvFallback(acct.brokerId) || Boolean((ctx.credentials.bridgeUrl || '').trim());
      const isNotConfigured =
        !hasBridge ||
        lower.includes('is not configured') ||
        lower.includes('bridge url') ||
        lower.includes('connector_url') ||
        lower.includes('mt5_bridge_url') ||
        lower.includes('iq_connector_url');
      const tagged = err as Error & { status?: number; isRateLimited?: boolean };
      const isRateLimited =
        !isNotConfigured &&
        (Boolean(tagged?.isRateLimited) ||
          tagged?.status === 429 ||
          lower.includes('http 429') ||
          lower.includes('rate-limited') ||
          lower.includes('rate limited'));
      const isGatewayOffline =
        !isNotConfigured &&
        !isRateLimited &&
        (lower.includes('unreachable') ||
          lower.includes('offline') ||
          lower.includes('econnrefused') ||
          lower.includes('etimedout') ||
          lower.includes('enotfound') ||
          lower.includes('fetch failed') ||
          lower.includes('timeout') ||
          lower.includes('timed out') ||
          lower.includes('aborted') ||
          lower.includes('busy with an upstream broker operation') ||
          lower.includes('unexpected html response') ||
          lower.includes('non-json response') ||
          lower.includes('http 5'));

      const connectionStatus: BrokerConnectionState = isNotConfigured
        ? 'NOT CONFIGURED'
        : isRateLimited
          ? 'GATEWAY RATE LIMITED'
          : isGatewayOffline
            ? 'GATEWAY OFFLINE'
            : 'AUTHENTICATION FAILED';
      const statusCode = isNotConfigured ? 422 : isRateLimited ? 429 : isGatewayOffline ? 424 : 401;

      const isTransientTimeout =
        acct.brokerId === 'iq_option' &&
        acct.connected &&
        !isRateLimited &&
        isGatewayOffline &&
        (lower.includes('timeout') || lower.includes('timed out') || lower.includes('busy') || lower.includes('aborted'));

      if (isTransientTimeout) {
        acct.lastError = `Temporary connector delay (${msg}); active session preserved.`;
        acct.lastCheckedAt = now;
        acct.updatedAt = now;
      } else {
        acct.connected = false;
        acct.status = connectionStatus;
        if (isRateLimited && acct.brokerId === 'iq_option') {
          acct.accountType = null;
        }
        if (acct.brokerId === 'iq_option' && connectionStatus === 'AUTHENTICATION FAILED') {
          acct.autoReconnectEnabled = false;
        }
        acct.balance = null;
        acct.equity = null;
        acct.lastError = msg;
        acct.lastCheckedAt = now;
        acct.updatedAt = now;
        if (store.activeAccountId === acct.id) {
          store.autoExecuteBrokerDemo = false;
        }
      }
      this.saveStore(userId, store, false);
      await this.persistStoreToSupabase(userId, store);
      const publicAccount = await this.toPublicAccount(acct);
      throw new BrokerConnectionError(msg, {
        statusCode,
        connectionStatus: isTransientTimeout ? 'CONNECTED' : connectionStatus,
        account: publicAccount,
      });
    }
  }

  async selectIqWallet(
    userId: string,
    accountId: string,
    input: { balanceId: string; mode?: 'PRACTICE' | 'REAL' }
  ): Promise<ManagedBrokerAccountPublic> {
    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) {
      throw new BrokerConnectionError('Broker account not found.', {
        statusCode: 404,
        connectionStatus: 'NOT CONFIGURED',
      });
    }
    if (acct.brokerId !== 'iq_option') {
      throw new BrokerConnectionError('Explicit wallet selection is only supported for IQ Option accounts.', {
        statusCode: 400,
        connectionStatus: acct.status,
      });
    }
    if (input.mode === 'REAL') {
      throw new BrokerConnectionError(
        'Real-money wallet selection and trading are disabled unconditionally. Select a PRACTICE wallet.',
        {
          statusCode: 403,
          connectionStatus: acct.status,
          account: await this.toPublicAccount(acct),
        }
      );
    }
    const iqAdapter = this.getIqAdapterInstance();
    if (!iqAdapter) {
      throw new BrokerConnectionError('IQ Option adapter missing.', {
        statusCode: 400,
        connectionStatus: 'NOT CONFIGURED',
      });
    }
    try {
      const ctx = this.toContext(acct);
      const res = await iqAdapter.selectWallet(ctx, { balanceId: input.balanceId, mode: 'PRACTICE' });
      const now = new Date().toISOString();
      const walletKey = `${userId}:${acct.id}`;
      this.autoReconnectState.delete(walletKey);
      this.latestIqWallets.set(walletKey, {
        availableWallets: res.availableWallets,
        walletSelectionRequired: false,
      });

      acct.connected = true;
      acct.status = 'CONNECTED';
      acct.accountType = 'PRACTICE';
      acct.environment = 'demo';
      acct.externalAccountId = res.externalAccountId;
      acct.preferredBalanceId = res.externalAccountId;
      acct.preferredMode = 'PRACTICE';
      acct.autoReconnectEnabled = true;
      acct.balance = toFiniteBalance(res.balance);
      acct.equity = toFiniteBalance(res.equity) ?? acct.balance;
      acct.currency = res.currency || acct.currency;
      acct.lastError = null;
      acct.lastCheckedAt = now;
      acct.lastSyncedAt = now;
      acct.updatedAt = now;

      this.saveStore(userId, store, false);
      await this.persistStoreToSupabase(userId, store);
      const statusSnap = await iqAdapter.getStatus(this.toContext(acct), { forceRefresh: false });
      void this.syncBrokerSummaryToSupabase(acct, statusSnap);
      await this.warmIqAccountCatalogue(acct);
      const pub = await this.toPublicAccount(acct, statusSnap.diagnostics, statusSnap);
      const authIqId = this.findAuthoritativeIqAccountId(store);
      pub.isAuthoritative = acct.id === authIqId;
      pub.isStaleDuplicate = acct.id !== authIqId && !acct.connected;
      return pub;
    } catch (err) {
      if (err instanceof BrokerConnectionError) throw err;
      const tagged = err as Error & { status?: number };
      const msg = err instanceof Error ? err.message : 'Unable to select IQ Option PRACTICE wallet.';
      throw new BrokerConnectionError(msg, {
        statusCode: tagged?.status || 409,
        connectionStatus: acct.status,
        account: await this.toPublicAccount(acct),
      });
    }
  }

  async disconnectAccount(userId: string, accountId: string): Promise<ManagedBrokerAccountPublic> {
    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error('Broker account not found.');
    const adapter = this.registry.get(acct.brokerId);

    // Protect the active IQ Option session: stale/disconnected duplicate cards must NEVER disconnect the live connector
    const otherConnectedIq =
      acct.brokerId === 'iq_option' &&
      store.accounts.some((a) => a.brokerId === 'iq_option' && a.id !== acct.id && a.connected);
    const shouldCallRemoteDisconnect =
      Boolean(adapter) &&
      (acct.brokerId !== 'iq_option' || (acct.connected && !otherConnectedIq));

    if (adapter && shouldCallRemoteDisconnect) {
      await adapter.disconnect(this.toContext(acct)).catch(() => undefined);
    }
    acct.connected = false;
    acct.balance = null;
    acct.equity = null;
    if (acct.brokerId === 'iq_option') {
      acct.accountType = null;
      acct.externalAccountId = null;
      acct.environment = 'demo';
      acct.autoReconnectEnabled = false;
      acct.preferredBalanceId = null;
      acct.preferredMode = null;
      const walletKey = `${userId}:${acct.id}`;
      this.autoReconnectState.delete(walletKey);
      this.latestIqWallets.delete(walletKey);
    }
    const hasBridge = this.hasEnvFallback(acct.brokerId) || Boolean((this.decryptCredentials(acct.encryptedCredentials).bridgeUrl || '').trim());
    acct.status = !hasBridge ? 'NOT CONFIGURED' : 'GATEWAY OFFLINE';
    acct.lastCheckedAt = new Date().toISOString();
    acct.updatedAt = acct.lastCheckedAt;
    if (store.activeAccountId === accountId) {
      store.activeAccountId = null;
      store.autoExecuteBrokerDemo = false;
    }
    this.saveStore(userId, store, false);
    await this.persistStoreToSupabase(userId, store);
    return this.toPublicAccount(acct);
  }

  async checkHealthAndSyncBalance(userId: string, accountId: string): Promise<ManagedBrokerAccountPublic> {
    const opKey = `${userId}:${accountId}:sync`;
    const existing = this.inflightAccountOps.get(opKey);
    if (existing) return existing;

    const promise = this.checkHealthAndSyncBalanceInternal(userId, accountId).finally(() => {
      if (this.inflightAccountOps.get(opKey) === promise) {
        this.inflightAccountOps.delete(opKey);
      }
    });
    this.inflightAccountOps.set(opKey, promise);
    return promise;
  }

  private async checkHealthAndSyncBalanceInternal(userId: string, accountId: string): Promise<ManagedBrokerAccountPublic> {
    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error('Broker account not found.');
    const adapter = this.registry.get(acct.brokerId);
    if (!adapter) throw new Error('Broker adapter not installed.');

    const snap = await adapter.getStatus(this.toContext(acct), { forceRefresh: true });
    const now = new Date().toISOString();

    if (acct.brokerId === 'iq_option') {
      this.applyIqStatusSnapshotToAccount(store, acct, snap, now);
    } else {
      acct.connected = snap.connected;
      acct.status = snap.connected
        ? 'CONNECTED'
        : !snap.connectorConfigured
          ? 'NOT CONFIGURED'
          : !snap.diagnostics?.reachable
            ? 'GATEWAY OFFLINE'
            : snap.diagnostics?.lastConnectorError
              ? 'AUTHENTICATION FAILED'
              : 'GATEWAY ONLINE';
      acct.accountType = snap.connected ? (snap.accountType ?? acct.accountType) : null;
      const nextBalance = toFiniteBalance(snap.balance);
      const nextEquity = toFiniteBalance(snap.equity) ?? nextBalance;
      acct.balance = acct.connected ? (nextBalance ?? acct.balance) : null;
      acct.equity = acct.connected ? (nextEquity ?? acct.equity ?? acct.balance) : null;
      acct.currency = snap.currency ?? acct.currency;
      acct.lastCheckedAt = now;
      if (acct.connected) acct.lastSyncedAt = now;
      acct.lastError = snap.diagnostics?.lastConnectorError || (acct.connected ? null : snap.message);
      acct.updatedAt = now;
      if (!acct.connected && store.activeAccountId === acct.id) {
        store.autoExecuteBrokerDemo = false;
      }
    }
    this.saveStore(userId, store, false);
    await this.persistStoreToSupabase(userId, store);
    void this.syncBrokerSummaryToSupabase(acct, snap);
    const pub = await this.toPublicAccount(acct, snap.diagnostics, snap);
    if (acct.brokerId === 'iq_option') {
      const authIqId = this.findAuthoritativeIqAccountId(store);
      pub.isAuthoritative = acct.id === authIqId;
      pub.isStaleDuplicate = acct.id !== authIqId && !acct.connected;
    }
    return pub;
  }

  checkInstrumentCompatibilityForAccount(
    userId: string,
    accountId: string,
    symbol: string,
    assetClass: BrokerAssetClass,
    orderType: BrokerOrderType
  ): InstrumentCompatibilityResult {
    const store = this.getStore(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error('Broker account not found.');
    const adapter = this.registry.get(acct.brokerId);
    if (!adapter) throw new Error('Broker adapter missing.');
    return adapter.checkInstrumentCompatibility(symbol, assetClass, orderType, this.toContext(acct));
  }

  async getAccountQuote(userId: string, accountId: string, symbol: string): Promise<BrokerQuote> {
    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error('Broker account not found.');
    const adapter = this.registry.get(acct.brokerId);
    if (!adapter?.getQuote) {
      throw new Error(`${adapter?.brokerName || acct.brokerId} does not support quote lookup.`);
    }
    return adapter.getQuote(symbol, this.toContext(acct));
  }

  async getAccountCandles(
    userId: string,
    accountId: string,
    symbol: string,
    intervalSeconds: number,
    count: number
  ): Promise<{ candles: BrokerCandle[]; source: string; note?: string }> {
    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error('Broker account not found.');
    const adapter = this.registry.get(acct.brokerId);
    if (!adapter?.getCandles) {
      throw new Error(`${adapter?.brokerName || acct.brokerId} does not support candlestick retrieval.`);
    }
    return adapter.getCandles(symbol, intervalSeconds, count, this.toContext(acct));
  }

  async getAccountPositions(
    userId: string,
    accountId: string
  ): Promise<{ supported: boolean; positions: BrokerPosition[]; source: string; note?: string }> {
    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error('Broker account not found.');
    const adapter = this.registry.get(acct.brokerId);
    if (!adapter?.getPositions) {
      return {
        supported: false,
        positions: [],
        source: acct.brokerId.toUpperCase(),
        note: `${adapter?.brokerName || acct.brokerId} is read-only / does not expose open MT5-style positions.`,
      };
    }
    return adapter.getPositions(this.toContext(acct));
  }

  private isRecoverableIqAssetsSessionError(err: unknown): boolean {
    const tagged = err as {
      status?: number;
      isRateLimited?: boolean;
      isGatewayColdStart?: boolean;
      isConnectorBusy?: boolean;
    };
    if (
      err instanceof IqConnectorRateLimitError ||
      tagged?.isRateLimited ||
      tagged?.status === 429 ||
      tagged?.isConnectorBusy ||
      tagged?.status === 504
    ) {
      return false;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/busy with an upstream broker operation|busy retrieving the market catalogue|connector is busy|timed out|timeout/i.test(msg)) {
      return false;
    }
    const status = typeof tagged?.status === 'number' ? tagged.status : null;
    if (status === 400 || status === 401 || status === 409 || status === 502) {
      return true;
    }
    if (tagged?.isGatewayColdStart) {
      return true;
    }
    if (status === 503) {
      // Only treat WS-disconnected 503 as recoverable session loss, NEVER busy-lock 503.
      return /websocket disconnected|not authenticated|not verified/i.test(msg);
    }
    return /400|401|409|email and password|not authenticated|not verified|disconnected|cold start|websocket/i.test(
      msg
    );
  }

  async getAccountAssets(userId: string, accountId: string) {
    let store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error('Broker account not found.');
    const adapter = this.registry.get(acct.brokerId);
    if (!adapter) throw new Error('Broker adapter not installed.');
    try {
      return await adapter.getAssets(this.toContext(acct));
    } catch (err) {
      if (acct.brokerId === 'iq_option' && this.isRecoverableIqAssetsSessionError(err)) {
        await this.reconcileIqAccountFromConnector(userId, { forceRefresh: true }).catch(() => undefined);
        store = await this.ensureHydrated(userId);
        const refreshed = store.accounts.find((a) => a.id === accountId);
        if (refreshed?.connected) {
          return adapter.getAssets(this.toContext(refreshed));
        }
      }
      throw err;
    }
  }

  private async warmIqAccountCatalogue(acct: StoredAccountInternal): Promise<void> {
    if (acct.brokerId !== 'iq_option' || !acct.connected) return;
    const iqAdapter = this.getIqAdapterInstance();
    if (!iqAdapter) return;
    try {
      await iqAdapter.getAssets(this.toContext(acct), {
        forceRefresh: true,
        skipCacheWrite: false,
        purpose: 'interactive',
      });
    } catch {
      // Non-fatal: authentication and wallet selection must remain intact even if /assets has a temporary hiccup;
      // getUnifiedMarketCatalogue will surface or recover cleanly when Markets loads or refreshes.
    }
  }

  async getUnifiedMarketCatalogue(userId: string): Promise<UnifiedMarketsCatalogueResponse> {
    const uid = this.normalizeUserId(userId);
    const existing = this.inflightUnifiedCatalogue.get(uid);
    if (existing) {
      return existing;
    }
    const promise = this.runUnifiedMarketCatalogue(uid).finally(() => {
      if (this.inflightUnifiedCatalogue.get(uid) === promise) {
        this.inflightUnifiedCatalogue.delete(uid);
      }
    });
    this.inflightUnifiedCatalogue.set(uid, promise);
    return promise;
  }

  private async runUnifiedMarketCatalogue(userId: string): Promise<UnifiedMarketsCatalogueResponse> {
    let store = await this.ensureHydrated(userId);
    const hasDisconnectedIqAccount =
      store.accounts.some((a) => a.brokerId === 'iq_option') &&
      !store.accounts.some((a) => a.brokerId === 'iq_option' && a.connected);
    if (hasDisconnectedIqAccount) {
      await this.reconcileIqAccountFromConnector(userId, { forceRefresh: false }).catch(() => undefined);
      store = await this.ensureHydrated(userId);
    }
    const authIqId = this.findAuthoritativeIqAccountId(store);

    // Pick the primary/connected account per brokerId (prefer authoritative / connected account)
    const primaryByBroker = new Map<BrokerId, StoredAccountInternal>();
    for (const brokerId of ['iq_option', 'mt5'] as BrokerId[]) {
      const candidates = store.accounts.filter((a) => a.brokerId === brokerId);
      if (candidates.length === 0) continue;
      const connectedMatch =
        brokerId === 'iq_option'
          ? candidates.find((a) => a.id === authIqId && a.connected) ||
            candidates.find((a) => a.connected) ||
            candidates.find((a) => a.id === authIqId) ||
            candidates[0]
          : candidates.find((a) => a.connected) || candidates[0];
      primaryByBroker.set(brokerId, connectedMatch);
    }

    const brokers: UnifiedBrokerCatalogueSummary[] = [];
    const instruments: UnifiedMarketInstrument[] = [];

    const tasks = (['iq_option', 'mt5'] as BrokerId[]).map(async (brokerId) => {
      const adapter = this.registry.get(brokerId);
      const acct = primaryByBroker.get(brokerId) || null;
      const supportedOrderTypes: BrokerOrderType[] =
        brokerId === 'iq_option' ? ['BINARY_FIXED_EXPIRY'] : ['MARKET', 'LIMIT'];
      const brokerName = adapter?.brokerName || (brokerId === 'iq_option' ? 'IQ Option' : 'MetaTrader 5');

      if (!adapter || !acct) {
        return {
          summary: {
            brokerId,
            brokerName,
            accountId: null,
            accountLabel: null,
            connected: false,
            environment: null,
            accountType: null,
            orderExecutionSupported: false,
            supportedOrderTypes,
            count: 0,
            openCount: 0,
            closedCount: 0,
            categories: [],
            source: 'NO_ACCOUNT_CONFIGURED',
            error: null,
          } satisfies UnifiedBrokerCatalogueSummary,
          items: [] as UnifiedMarketInstrument[],
        };
      }

      const ctx = this.toContext(acct);
      const caps = await adapter.getCapabilities(ctx);
      if (!acct.connected) {
        return {
          summary: {
            brokerId,
            brokerName: adapter.brokerName,
            accountId: acct.id,
            accountLabel: acct.label,
            connected: false,
            environment: acct.environment,
            accountType: acct.accountType,
            orderExecutionSupported: false,
            supportedOrderTypes,
            count: 0,
            openCount: 0,
            closedCount: 0,
            categories: [],
            source: 'DISCONNECTED',
            error: acct.lastError || `${adapter.brokerName} account is disconnected.`,
          } satisfies UnifiedBrokerCatalogueSummary,
          items: [] as UnifiedMarketInstrument[],
        };
      }

      let activeAcct = acct;
      let activeCtx = ctx;
      try {
        const fetchAssetsWithSafeRetry = async (): Promise<{ assets: BrokerAssetInfo[]; count: number; source: string }> => {
          if (adapter instanceof IQOptionAdapter) {
            return await adapter.getAssets(activeCtx, { purpose: 'interactive' });
          }
          let lastErr: unknown = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              return await adapter.getAssets(activeCtx);
            } catch (err) {
              lastErr = err;
              const msg = err instanceof Error ? err.message : String(err);
              const tagged = err as { nonRetryable?: boolean; status?: number; isConnectorBusy?: boolean };
              const isRateLimit = err instanceof IqConnectorRateLimitError || tagged?.status === 429;
              const isBusy =
                Boolean(tagged?.isConnectorBusy) ||
                /busy with an upstream broker operation|busy retrieving the market catalogue|connector is busy/i.test(msg);
              const isTransient =
                /timeout|timed out|502|504|temporarily|econnreset|fetch failed/i.test(msg);
              if (attempt === 0 && !isRateLimit && !isBusy && isTransient && !tagged?.nonRetryable) {
                await new Promise((r) => setTimeout(r, 300));
                continue;
              }
              throw err;
            }
          }
          throw lastErr;
        };

        let res: { assets: BrokerAssetInfo[]; count: number; source: string };
        try {
          res = await fetchAssetsWithSafeRetry();
        } catch (firstErr) {
          if (brokerId === 'iq_option' && this.isRecoverableIqAssetsSessionError(firstErr)) {
            await this.reconcileIqAccountFromConnector(userId, { forceRefresh: true }).catch(() => undefined);
            const refreshedStore = await this.ensureHydrated(userId);
            const refreshedAcct = refreshedStore.accounts.find((a) => a.id === activeAcct.id) || activeAcct;
            activeAcct = refreshedAcct;
            activeCtx = this.toContext(refreshedAcct);
            if (!refreshedAcct.connected) {
              return {
                summary: {
                  brokerId,
                  brokerName: adapter.brokerName,
                  accountId: refreshedAcct.id,
                  accountLabel: refreshedAcct.label,
                  connected: false,
                  environment: refreshedAcct.environment,
                  accountType: refreshedAcct.accountType,
                  orderExecutionSupported: false,
                  supportedOrderTypes,
                  count: 0,
                  openCount: 0,
                  closedCount: 0,
                  categories: [],
                  source: 'DISCONNECTED',
                  error: refreshedAcct.lastError || `${adapter.brokerName} account is disconnected.`,
                } satisfies UnifiedBrokerCatalogueSummary,
                items: [] as UnifiedMarketInstrument[],
              };
            }
            if (adapter instanceof IQOptionAdapter) {
              res = await adapter.getAssets(activeCtx, { forceRefresh: true, purpose: 'interactive' });
            } else {
              res = await adapter.getAssets(activeCtx);
            }
          } else {
            throw firstErr;
          }
        }
        const merged = new Map<string, UnifiedMarketInstrument>();
        const categorySet = new Set<string>();

        for (const raw of res.assets || []) {
          const symbol = String(raw.symbol || '').trim().toUpperCase().replace(/\//g, '');
          if (!symbol) continue;
          const cat = String(raw.category || (brokerId === 'iq_option' ? 'binary' : 'MT5')).trim();
          const catNorm = brokerId === 'iq_option' ? cat.toLowerCase() : cat;
          categorySet.add(catNorm);

          const rawStatus = String(raw.status || (raw.open ? 'OPEN' : 'CLOSED')).toUpperCase();
          const status: BrokerInstrumentStatus =
            rawStatus === 'CLOSE_ONLY' || rawStatus === 'SUSPENDED' || rawStatus === 'CLOSED' || rawStatus === 'OPEN' || rawStatus === 'UNAVAILABLE'
              ? (rawStatus as BrokerInstrumentStatus)
              : raw.open
                ? 'OPEN'
                : 'CLOSED';
          const isOpen = typeof raw.open === 'boolean' ? raw.open : status === 'OPEN';

          const assetClass: BrokerAssetClass = raw.assetClass || 'FOREX';
          const digits =
            typeof raw.digits === 'number' && Number.isFinite(raw.digits)
              ? raw.digits
              : typeof raw.decimals === 'number' && Number.isFinite(raw.decimals)
                ? raw.decimals
                : symbol.includes('JPY')
                  ? 3
                  : assetClass === 'CRYPTO' || assetClass === 'COMMODITY' || assetClass === 'CFD' || assetClass === 'STOCKS'
                    ? 2
                    : 5;

          const existing = merged.get(symbol);
          if (!existing) {
            merged.set(symbol, {
              id: `${brokerId}:${symbol}`,
              symbol,
              brokerSymbol: raw.brokerSymbol || symbol,
              name: raw.name || symbol,
              category: catNorm,
              categories: [catNorm],
              assetClass,
              open: isOpen,
              status,
              digits,
              brokerId,
              brokerName: adapter.brokerName,
              accountId: activeAcct.id,
              accountLabel: activeAcct.label,
              environment: activeAcct.environment,
              supportedOrderTypes: raw.supportedOrderTypes || supportedOrderTypes,
              source: res.source,
            });
          } else {
            if (!existing.categories.includes(catNorm)) {
              existing.categories.push(catNorm);
            }
            if (isOpen && !existing.open) {
              existing.open = true;
              existing.status = 'OPEN';
              existing.category = catNorm;
            }
          }
        }

        const deduped = Array.from(merged.values()).sort((a, b) => {
          if (a.open !== b.open) return a.open ? -1 : 1;
          return a.symbol.localeCompare(b.symbol);
        });
        const openCount = deduped.filter((i) => i.open).length;

        return {
          summary: {
            brokerId,
            brokerName: adapter.brokerName,
            accountId: activeAcct.id,
            accountLabel: activeAcct.label,
            connected: true,
            environment: activeAcct.environment,
            accountType: activeAcct.accountType,
            orderExecutionSupported:
              brokerId === 'iq_option'
                ? caps.demoOrderPlacementSupported && activeAcct.accountType === 'PRACTICE'
                : caps.demoOrderPlacementSupported || caps.liveOrderPlacementSupported,
            supportedOrderTypes,
            count: deduped.length,
            openCount,
            closedCount: deduped.length - openCount,
            categories: Array.from(categorySet).sort(),
            source: res.source,
            error: null,
          } satisfies UnifiedBrokerCatalogueSummary,
          items: deduped,
        };
      } catch (err) {
        return {
          summary: {
            brokerId,
            brokerName: adapter.brokerName,
            accountId: activeAcct.id,
            accountLabel: activeAcct.label,
            connected: activeAcct.connected,
            environment: activeAcct.environment,
            accountType: activeAcct.accountType,
            orderExecutionSupported: false,
            supportedOrderTypes,
            count: 0,
            openCount: 0,
            closedCount: 0,
            categories: [],
            source: 'CATALOGUE_ERROR',
            error: err instanceof Error ? err.message : `Failed to load ${adapter.brokerName} instruments.`,
          } satisfies UnifiedBrokerCatalogueSummary,
          items: [] as UnifiedMarketInstrument[],
        };
      }
    });

    const settled = await Promise.all(tasks);
    for (const part of settled) {
      brokers.push(part.summary);
      instruments.push(...part.items);
    }

    return {
      brokers,
      instruments,
      fetchedAt: new Date().toISOString(),
    };
  }

  async validateDemoOrder(
    userId: string,
    input: {
      accountId: string;
      symbol: string;
      assetClass: BrokerAssetClass;
      direction: 'CALL' | 'PUT';
      orderType: BrokerOrderType;
      amount: number;
      entryPrice: number | null;
      expirySeconds: number;
      globalEmergencyStop: boolean;
    }
  ): Promise<BrokerOrderValidationResult> {
    const cleanSymbol = input.symbol.toUpperCase();
    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === input.accountId);
    const fail = (reason: string, compatible = false): BrokerOrderValidationResult => ({
      valid: false,
      compatible,
      environment: acct?.environment ?? 'demo',
      symbol: cleanSymbol,
      mappedSymbol: compatible ? cleanSymbol : null,
      direction: input.direction,
      orderType: input.orderType,
      amount: input.amount,
      normalizedVolume: null,
      estimatedMargin: null,
      freeMargin: null,
      reason,
      source: 'NOVATRADE_RISK_VALIDATOR',
    });

    if (input.globalEmergencyStop) {
      return fail('Emergency Stop is active. Order validation & execution halted.');
    }
    if (!acct) {
      return fail('Selected broker account not found.');
    }
    this.rollAccountDay(acct);
    const adapter = this.registry.get(acct.brokerId);
    if (!adapter) {
      return fail('Broker adapter not installed.');
    }
    const ctx = this.toContext(acct);
    const caps = await adapter.getCapabilities(ctx);
    const supportsExecution =
      acct.environment === 'real' ? caps.liveOrderPlacementSupported : caps.demoOrderPlacementSupported;
    if (!supportsExecution) {
      return fail(`${adapter.brokerName} is read-only or unconfigured for ${acct.environment.toUpperCase()} order placement.`);
    }
    const compat = adapter.checkInstrumentCompatibility(cleanSymbol, input.assetClass, input.orderType, ctx);
    if (!compat.compatible || !compat.mappedSymbol) {
      return fail(compat.reason, false);
    }

    const limits = acct.riskLimits;
    if (input.direction === 'CALL' && !limits.allowCall) {
      return fail(`Per-account risk guard: CALL/BUY direction is disabled on ${acct.label}.`, true);
    }
    if (input.direction === 'PUT' && !limits.allowPut) {
      return fail(`Per-account risk guard: PUT/SELL direction is disabled on ${acct.label}.`, true);
    }
    const effectiveMaxStake = Math.min(100, limits.maxOrderAmount);
    if (input.amount > effectiveMaxStake) {
      return fail(`Stake ($${input.amount}) exceeds the maximum allowed stake of $${effectiveMaxStake} per individual trade.`, true);
    }
    if (acct.dailyOrdersCount >= limits.maxDailyOrders) {
      return fail(`Daily order cap (${limits.maxDailyOrders}) reached on ${acct.label}.`, true);
    }
    if (acct.dailySimulatedLoss >= limits.maxDailyLoss) {
      return fail(`Daily loss limit ($${limits.maxDailyLoss}) reached on ${acct.label}.`, true);
    }
    if (acct.brokerId === 'iq_option') {
      const iqTypeBefore = (acct.accountType || '').trim().toUpperCase();
      if (!acct.connected || iqTypeBefore === 'UNVERIFIED' || (iqTypeBefore !== 'PRACTICE' && iqTypeBefore !== 'REAL')) {
        await this.reconcileIqAccountFromConnector(userId, { forceRefresh: true });
      }
    }
    if (!acct.connected) {
      return fail(`${acct.label} is not connected. Connect the ${acct.environment.toUpperCase()} session to run terminal validation.`, true);
    }
    if (acct.brokerId === 'iq_option') {
      const iqType = (acct.accountType || '').trim().toUpperCase();
      if (iqType !== 'PRACTICE' && iqType !== 'REAL') {
        return fail('Account Not Verified — Select your PRACTICE wallet from IQ Option to verify and place orders.', true);
      }
      if (iqType === 'REAL' || acct.environment === 'real') {
        return fail('IQ Option REAL-money execution is unconditionally disabled. Select a verified PRACTICE wallet.', true);
      }
    }

    if (adapter.validateOrder) {
      const orderReq: BrokerOrderRequest = {
        environment: acct.environment,
        symbol: cleanSymbol,
        mappedSymbol: compat.mappedSymbol,
        assetClass: input.assetClass,
        direction: input.direction,
        orderType: input.orderType,
        amount: input.amount,
        entryPrice: input.entryPrice,
        expirySeconds: input.expirySeconds,
        idempotencyKey: `val-${acct.id}-${cleanSymbol}`,
      };
      return adapter.validateOrder(ctx, orderReq);
    }

    return {
      valid: true,
      compatible: true,
      environment: acct.environment,
      symbol: cleanSymbol,
      mappedSymbol: compat.mappedSymbol,
      direction: input.direction,
      orderType: input.orderType,
      amount: input.amount,
      normalizedVolume: null,
      estimatedMargin: null,
      freeMargin: null,
      reason: compat.reason,
      source: 'NOVATRADE_RISK_VALIDATOR',
    };
  }

  async executeDemoOrder(
    userId: string,
    input: {
      accountId: string;
      symbol: string;
      assetClass: BrokerAssetClass;
      direction: 'CALL' | 'PUT';
      orderType: BrokerOrderType;
      amount: number;
      entryPrice: number | null;
      expirySeconds: number;
      idempotencyKey?: string;
      source: 'assisted' | 'automatic' | 'manual';
      globalEmergencyStop: boolean;
    }
  ): Promise<{ order: BrokerOrderRecord; placement: BrokerOrderPlacementResult; duplicatePrevented?: boolean }> {
    if (input.globalEmergencyStop) {
      throw new Error('Emergency Stop is active. All broker and paper order execution is halted.');
    }

    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === input.accountId);
    if (!acct) {
      throw new Error('Selected broker account not found.');
    }
    this.rollAccountDay(acct);

    // 1. Validate account connection (execution destination strictly follows the user's selected account & environment)
    if (acct.brokerId === 'iq_option') {
      const iqTypeBefore = (acct.accountType || '').trim().toUpperCase();
      if (!acct.connected || iqTypeBefore === 'UNVERIFIED' || (iqTypeBefore !== 'PRACTICE' && iqTypeBefore !== 'REAL')) {
        await this.reconcileIqAccountFromConnector(userId, { forceRefresh: true });
      }
    }
    if (!acct.connected) {
      throw new Error(`${acct.label} is not connected. Connect the ${acct.environment.toUpperCase()} session first.`);
    }
    if (acct.brokerId === 'iq_option') {
      const iqType = (acct.accountType || '').trim().toUpperCase();
      if (iqType !== 'PRACTICE' && iqType !== 'REAL') {
        throw new Error('Account Not Verified — Select your PRACTICE wallet from IQ Option to verify and place orders.');
      }
      if (iqType === 'REAL' || acct.environment === 'real') {
        throw new Error('IQ Option REAL-money execution is unconditionally disabled. Select a verified PRACTICE wallet.');
      }
    }

    // 2. Duplicate-order protection via explicit idempotencyKey + short 8s (account, symbol, direction) window
    const idempotencyKey = (input.idempotencyKey || `${acct.id}-${input.symbol}-${input.direction}-${Date.now()}`).trim();
    const existingOrderId = store.seenIdempotencyKeys[idempotencyKey];
    if (existingOrderId) {
      const existing = store.orders.find((o) => o.id === existingOrderId);
      if (existing) {
        const isPendingRec = existing.status === 'PENDING_RECONCILIATION';
        const isAccepted =
          !isPendingRec &&
          existing.status !== 'REJECTED' &&
          existing.status !== 'CANCELLED';
        return {
          order: existing,
          duplicatePrevented: true,
          placement: {
            accepted: isAccepted,
            brokerOrderId: existing.brokerOrderId,
            status: existing.status === 'UNKNOWN' ? 'SUBMITTED' : existing.status,
            mappedSymbol: existing.mappedSymbol,
            filledPrice: existing.filledPrice,
            filledUnits: null,
            rawStatus: existing.status,
            message: isPendingRec
              ? 'Duplicate order prevented while prior submission is pending reconciliation (no automatic retry).'
              : 'Duplicate order prevented via idempotency key; returning existing order record.',
            submittedAt: existing.createdAt,
          },
        };
      }
    }

    const limits = acct.riskLimits;
    const effectiveMaxStake = Math.min(100, limits.maxOrderAmount);
    if (input.amount > effectiveMaxStake) {
      throw new Error(
        `Per-account risk limit: Stake ($${input.amount}) exceeds the maximum allowed stake of $${effectiveMaxStake} per individual trade.`
      );
    }

    const adapter = this.registry.get(acct.brokerId);
    if (!adapter) throw new Error('Broker adapter not installed.');
    const ctx = this.toContext(acct);

    const pendingOrders = store.orders.filter(
      (o) =>
        o.accountId === acct.id &&
        o.symbol === input.symbol.toUpperCase() &&
        o.direction === input.direction &&
        o.status === 'PENDING_RECONCILIATION'
    );
    if (pendingOrders.length > 0) {
      let storeDirty = false;
      for (const pendingOrd of pendingOrders) {
        const pendingAgeMs = Date.now() - new Date(pendingOrd.createdAt).getTime();
        if (pendingAgeMs < 120_000) {
          if (storeDirty) {
            this.saveStore(userId, store, false);
            await this.persistStoreToSupabase(userId, store);
          }
          throw new Error(
            `Order submission blocked: a previous ${input.direction} order on ${input.symbol} was sent ${Math.round(pendingAgeMs / 1000)}s ago and is currently pending broker confirmation (ID: ${pendingOrd.idempotencyKey}). Acceptance is uncertain; duplicate submission is strictly prohibited.`
          );
        }
        if (!adapter.reconcilePendingOrder) {
          throw new Error(
            `Order submission blocked: prior ${input.direction} order on ${input.symbol} remains pending broker confirmation (ID: ${pendingOrd.idempotencyKey}).`
          );
        }
        const recResult = await adapter.reconcilePendingOrder(ctx, {
          symbol: pendingOrd.symbol,
          mappedSymbol: pendingOrd.mappedSymbol,
          direction: pendingOrd.direction,
          amount: pendingOrd.amount,
          createdAt: pendingOrd.createdAt,
          idempotencyKey: pendingOrd.idempotencyKey,
        }).catch(() => null);

        if (recResult === null) {
          if (storeDirty) {
            this.saveStore(userId, store, false);
            await this.persistStoreToSupabase(userId, store);
          }
          throw new Error(
            `Order submission blocked: unable to verify prior pending ${input.direction} order on ${input.symbol} with broker (ID: ${pendingOrd.idempotencyKey}). Retry reconciliation before submitting new orders.`
          );
        }

        if (recResult.found) {
          const prevPnl = pendingOrd.realizedPnl;
          if (recResult.status !== 'PENDING_RECONCILIATION' && recResult.status !== 'REJECTED' && recResult.status !== 'CANCELLED') {
            this.rollAccountDay(acct);
            acct.dailyOrdersCount += 1;
          }
          const dupExisting = recResult.brokerOrderId
            ? store.orders.find((o) => o.id !== pendingOrd.id && o.accountId === acct.id && o.brokerOrderId === recResult.brokerOrderId)
            : null;
          if (dupExisting) {
            pendingOrd.status = 'CANCELLED';
            pendingOrd.note = `Deduplicated: broker ticket ${recResult.brokerOrderId} already tracked on local record ${dupExisting.id}.`;
            pendingOrd.reconciledAt = recResult.updatedAt;
          } else {
            pendingOrd.status = recResult.status;
            pendingOrd.brokerOrderId = recResult.brokerOrderId || pendingOrd.brokerOrderId;
            pendingOrd.filledPrice = recResult.filledPrice ?? pendingOrd.filledPrice;
            pendingOrd.realizedPnl = recResult.realizedPnl ?? pendingOrd.realizedPnl;
            pendingOrd.note = recResult.note;
            pendingOrd.reconciledAt = recResult.updatedAt;
            if (typeof recResult.realizedPnl === 'number' && recResult.realizedPnl < 0 && prevPnl == null) {
              this.rollAccountDay(acct);
              acct.dailySimulatedLoss = Number((acct.dailySimulatedLoss + Math.abs(recResult.realizedPnl)).toFixed(2));
            }
          }
          storeDirty = true;

          if (pendingOrd.status === 'PENDING_RECONCILIATION') {
            this.saveStore(userId, store, false);
            await this.persistStoreToSupabase(userId, store);
            throw new Error(
              `Order submission blocked: previous ${input.direction} order on ${input.symbol} remains pending broker confirmation (ID: ${pendingOrd.idempotencyKey}).`
            );
          }
        } else if (pendingAgeMs >= 300_000) {
          pendingOrd.status = 'REJECTED';
          pendingOrd.note = recResult.note || `Reconciled: No broker acceptance record found after ${Math.round(pendingAgeMs / 1000)}s expiration window.`;
          pendingOrd.reconciledAt = recResult.updatedAt || new Date().toISOString();
          storeDirty = true;
        } else {
          if (storeDirty) {
            this.saveStore(userId, store, false);
            await this.persistStoreToSupabase(userId, store);
          }
          throw new Error(
            `Order submission blocked: prior ${input.direction} order on ${input.symbol} is still awaiting reconciliation.`
          );
        }
      }
      if (storeDirty) {
        this.saveStore(userId, store, false);
        await this.persistStoreToSupabase(userId, store);
      }
    }

    const recentDup = store.orders.find(
      (o) =>
        o.accountId === acct.id &&
        o.symbol === input.symbol.toUpperCase() &&
        o.direction === input.direction &&
        o.status !== 'CANCELLED' &&
        o.status !== 'REJECTED' &&
        Date.now() - new Date(o.createdAt).getTime() < 30000
    );
    if (recentDup) {
      throw new Error(
        `Duplicate-order protection: ${input.direction} order on ${input.symbol} was already sent to ${acct.label} within the last 30 seconds (status: ${recentDup.status}).`
      );
    }

    // 3. Validate adapter permissions & instrument compatibility
    const caps = await adapter.getCapabilities(ctx);
    const supportsExecution =
      acct.environment === 'real' ? caps.liveOrderPlacementSupported : caps.demoOrderPlacementSupported;
    if (!supportsExecution || !adapter.placeOrder) {
      throw new Error(`${adapter.brokerName} is read-only or does not support ${acct.environment.toUpperCase()} order placement.`);
    }

    const compat = adapter.checkInstrumentCompatibility(input.symbol, input.assetClass, input.orderType, ctx);
    if (!compat.compatible || !compat.mappedSymbol) {
      throw new Error(`Instrument incompatibility: ${compat.reason}`);
    }

    // 4. Per-account risk limit checks
    if (input.direction === 'CALL' && !limits.allowCall) {
      throw new Error(`Per-account risk guard: CALL/BUY direction is disabled on ${acct.label}.`);
    }
    if (input.direction === 'PUT' && !limits.allowPut) {
      throw new Error(`Per-account risk guard: PUT/SELL direction is disabled on ${acct.label}.`);
    }
    if (acct.dailyOrdersCount >= limits.maxDailyOrders) {
      throw new Error(
        `Per-account risk limit: Daily order cap (${limits.maxDailyOrders}) reached on ${acct.label}.`
      );
    }
    if (acct.dailySimulatedLoss >= limits.maxDailyLoss) {
      throw new Error(
        `Per-account risk limit: Daily loss limit ($${limits.maxDailyLoss}) reached on ${acct.label}.`
      );
    }
    const openCount = store.orders.filter(
      (o) =>
        o.accountId === acct.id &&
        (o.status === 'SUBMITTED' || o.status === 'PARTIAL' || o.status === 'PENDING_RECONCILIATION')
    ).length;
    if (openCount >= limits.maxOpenPositions) {
      throw new Error(
        `Per-account risk limit: Max open orders (${limits.maxOpenPositions}) reached on ${acct.label}.`
      );
    }

    const effectiveOrderType: BrokerOrderType =
      acct.brokerId === 'iq_option' ? 'BINARY_FIXED_EXPIRY' : input.orderType;

    const orderPayload: BrokerOrderRequest = {
      environment: acct.environment,
      symbol: input.symbol,
      mappedSymbol: compat.mappedSymbol,
      assetClass: input.assetClass,
      direction: input.direction,
      orderType: effectiveOrderType,
      amount: input.amount,
      entryPrice: input.entryPrice,
      expirySeconds: input.expirySeconds,
      idempotencyKey,
    };

    // 4b. Pre-flight broker order validation & live active mode sync
    if (adapter.validateOrder) {
      const preflight = await adapter.validateOrder(ctx, orderPayload);
      if (!preflight.valid) {
        throw new Error(`Order validation failed: ${preflight.reason}`);
      }
      if (acct.brokerId === 'iq_option') {
        acct.environment = preflight.environment;
        acct.accountType = preflight.environment === 'real' ? 'REAL' : 'PRACTICE';
        orderPayload.environment = preflight.environment;
      }
    }

    // 5. Execute order on broker adapter (MT5 or IQ Option on verified live mode)
    const placement = await adapter.placeOrder(this.toContext(acct), orderPayload);

    if (placement.brokerOrderId) {
      const existingTicketRecord = store.orders.find(
        (o) => o.accountId === acct.id && o.brokerOrderId && o.brokerOrderId === placement.brokerOrderId
      );
      if (existingTicketRecord) {
        if (placement.status !== existingTicketRecord.status) {
          existingTicketRecord.status = placement.status;
        }
        existingTicketRecord.filledPrice = placement.filledPrice ?? existingTicketRecord.filledPrice;
        existingTicketRecord.note = placement.message || existingTicketRecord.note;
        store.seenIdempotencyKeys[idempotencyKey] = existingTicketRecord.id;
        this.saveStore(userId, store, false);
        await this.persistStoreToSupabase(userId, store);
        return { order: existingTicketRecord, placement, duplicatePrevented: true };
      }
    }

    const record: BrokerOrderRecord = {
      id: crypto.randomUUID(),
      userId,
      accountId: acct.id,
      brokerId: acct.brokerId,
      brokerName: adapter.brokerName,
      environment: acct.environment,
      symbol: input.symbol.toUpperCase(),
      mappedSymbol: placement.mappedSymbol,
      direction: input.direction,
      orderType: effectiveOrderType,
      amount: input.amount,
      entryPrice: input.entryPrice,
      filledPrice: placement.filledPrice,
      realizedPnl: null,
      brokerOrderId: placement.brokerOrderId,
      idempotencyKey,
      status: placement.status,
      source: input.source,
      note: placement.message,
      createdAt: placement.submittedAt,
      reconciledAt: placement.status === 'FILLED' ? placement.submittedAt : null,
    };

    if (placement.accepted && record.status !== 'REJECTED' && record.status !== 'CANCELLED') {
      acct.dailyOrdersCount += 1;
      store.seenIdempotencyKeys[idempotencyKey] = record.id;
    } else if (record.status === 'PENDING_RECONCILIATION') {
      store.seenIdempotencyKeys[idempotencyKey] = record.id;
    }
    store.orders.unshift(record);
    if (store.orders.length > 250) store.orders.length = 250;
    this.saveStore(userId, store, false);
    await this.persistStoreToSupabase(userId, store);

    return { order: record, placement };
  }

  async closeAccountPosition(
    userId: string,
    accountId: string,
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
    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error('Broker account not found.');
    const adapter = this.registry.get(acct.brokerId);
    if (!adapter?.closePosition) {
      throw new Error(`${adapter?.brokerName || acct.brokerId} does not support closing open positions via API.`);
    }
    const res = await adapter.closePosition(this.toContext(acct), brokerOrderId);
    if (res.closed) {
      const ord = store.orders.find(
        (o) => o.accountId === accountId && String(o.brokerOrderId) === String(brokerOrderId)
      );
      if (ord) {
        ord.status = 'CLOSED';
        if (typeof res.realizedPnl === 'number' && Number.isFinite(res.realizedPnl)) {
          ord.realizedPnl = res.realizedPnl;
          if (res.realizedPnl < 0) {
            this.rollAccountDay(acct);
            acct.dailySimulatedLoss = Number((acct.dailySimulatedLoss + Math.abs(res.realizedPnl)).toFixed(2));
          }
        }
        ord.note = res.message;
        ord.reconciledAt = res.closedAt || new Date().toISOString();
      }
      this.saveStore(userId, store, false);
      await this.persistStoreToSupabase(userId, store);
    }
    return res;
  }

  async reconcileOrders(userId: string, accountId?: string): Promise<{ updatedCount: number; orders: BrokerOrderRecord[] }> {
    const store = await this.ensureHydrated(userId);
    let updatedCount = 0;

    for (const ord of store.orders) {
      if (accountId && ord.accountId !== accountId) continue;
      if (ord.status === 'CLOSED' || ord.status === 'CANCELLED' || ord.status === 'REJECTED') continue;
      const acct = store.accounts.find((a) => a.id === ord.accountId);
      if (!acct) continue;
      const adapter = this.registry.get(acct.brokerId);
      if (!adapter) continue;

      let res: BrokerOrderReconciliationResult | null = null;
      try {
        if (ord.status === 'PENDING_RECONCILIATION' || !ord.brokerOrderId) {
          if (!adapter.reconcilePendingOrder) continue;
          res = await adapter.reconcilePendingOrder(this.toContext(acct), {
            symbol: ord.symbol,
            mappedSymbol: ord.mappedSymbol,
            direction: ord.direction,
            amount: ord.amount,
            createdAt: ord.createdAt,
            idempotencyKey: ord.idempotencyKey,
          });
        } else {
          if (!adapter.getOrderStatus) continue;
          res = await adapter.getOrderStatus(this.toContext(acct), ord.brokerOrderId);
        }
      } catch {
        // Broker unreachable/transient error for this order: never fabricate a rejection without evidence
        res = null;
      }

      if (res === null) {
        continue;
      }

      if (res.found) {
        const wasPendingRec = ord.status === 'PENDING_RECONCILIATION';
        const prevPnl = ord.realizedPnl;
        const ticketChanged = Boolean(res.brokerOrderId && res.brokerOrderId !== ord.brokerOrderId);
        const dupExisting = res.brokerOrderId
          ? store.orders.find((o) => o.id !== ord.id && o.accountId === ord.accountId && o.brokerOrderId === res.brokerOrderId)
          : null;
        if (dupExisting) {
          ord.status = 'CANCELLED';
          ord.note = `Deduplicated: broker ticket ${res.brokerOrderId} already tracked on local record ${dupExisting.id}.`;
          ord.reconciledAt = res.updatedAt;
          updatedCount += 1;
        } else if (
          ticketChanged ||
          res.status !== ord.status ||
          res.filledPrice !== ord.filledPrice ||
          res.realizedPnl !== ord.realizedPnl
        ) {
          if (wasPendingRec && res.status !== 'PENDING_RECONCILIATION' && res.status !== 'REJECTED' && res.status !== 'CANCELLED') {
            this.rollAccountDay(acct);
            acct.dailyOrdersCount += 1;
          }
          if (ticketChanged) {
            ord.brokerOrderId = res.brokerOrderId;
          }
          ord.status = res.status;
          ord.filledPrice = res.filledPrice ?? ord.filledPrice;
          ord.realizedPnl = res.realizedPnl ?? ord.realizedPnl;
          ord.note = res.note;
          ord.reconciledAt = res.updatedAt;
          if (typeof res.realizedPnl === 'number' && res.realizedPnl < 0 && prevPnl == null) {
            this.rollAccountDay(acct);
            acct.dailySimulatedLoss = Number((acct.dailySimulatedLoss + Math.abs(res.realizedPnl)).toFixed(2));
          }
          updatedCount += 1;
        }
      } else if (ord.status === 'PENDING_RECONCILIATION') {
        const orderAgeMs = Date.now() - new Date(ord.createdAt).getTime();
        if (orderAgeMs >= 300_000) {
          ord.status = 'REJECTED';
          ord.note = res.note || `Reconciled: No broker acceptance record found after ${Math.round(orderAgeMs / 1000)}s settlement window.`;
          ord.reconciledAt = res.updatedAt || new Date().toISOString();
          updatedCount += 1;
        }
      }
    }

    if (updatedCount > 0) {
      this.saveStore(userId, store, false);
      await this.persistStoreToSupabase(userId, store);
    }
    return {
      updatedCount,
      orders: accountId ? store.orders.filter((o) => o.accountId === accountId) : store.orders,
    };
  }

  getSettledOrderLearnables(userId: string, accountId?: string): LearnableTradeRecord[] {
    const store = this.getStore(userId);
    const out: LearnableTradeRecord[] = [];
    for (const ord of store.orders) {
      if (accountId && ord.accountId !== accountId) continue;
      if (ord.status !== 'CLOSED' && ord.status !== 'FILLED') continue;
      if (typeof ord.realizedPnl !== 'number' || !Number.isFinite(ord.realizedPnl) || ord.realizedPnl === 0) continue;
      const acct = store.accounts.find((a) => a.id === ord.accountId);
      const brokerId = acct?.brokerId ?? ord.brokerId;
      const env = acct?.environment ?? ord.environment;
      const signalId = ord.idempotencyKey?.startsWith('auto-') ? ord.idempotencyKey.slice(5) : undefined;
      out.push({
        id: `broker-order:${ord.brokerId}:${ord.environment}:${ord.brokerOrderId || ord.id}`,
        brokerOrderId: `${ord.brokerId}:${ord.brokerOrderId || ord.id}`,
        signalId,
        symbol: ord.symbol,
        timeframe: '5m',
        direction: ord.direction,
        amount: Math.max(1, ord.amount),
        payoutRate: 0.8,
        entryPrice: ord.filledPrice ?? ord.entryPrice,
        exitPrice: null,
        status: ord.realizedPnl > 0 ? 'CLOSED_WIN' : 'CLOSED_LOSS',
        pnl: Number(ord.realizedPnl.toFixed(2)),
        signalScore: null,
        settledBy: 'broker-reconciliation',
        createdAt: ord.createdAt,
        closedAt: ord.reconciledAt || ord.createdAt,
        accountBucket: resolveAccountBucket(brokerId, env),
      });
    }
    return out;
  }

  private extractHistoryLearnables(
    acct: StoredAccountInternal,
    trades: Array<Record<string, unknown>>
  ): LearnableTradeRecord[] {
    const out: LearnableTradeRecord[] = [];
    const bucket = resolveAccountBucket(acct.brokerId, acct.environment);
    for (let i = 0; i < trades.length; i++) {
      const item = trades[i];
      if (!item || typeof item !== 'object') continue;
      const rawPnl = item.pnl ?? item.profit;
      const pnl = typeof rawPnl === 'number' ? rawPnl : Number(rawPnl);
      if (!Number.isFinite(pnl) || pnl === 0) continue;
      const symbol = String(item.symbol || item.active || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      if (!symbol) continue;

      const rawId = item.ticket ?? item.order_id ?? item.orderId ?? item.id ?? `${i}-${item.closed_at || item.time || ''}`;
      const extId = String(rawId).trim();
      if (!extId) continue;

      const rawDir = String(item.direction ?? item.side ?? item.type ?? 'CALL').toUpperCase();
      const direction: 'CALL' | 'PUT' =
        rawDir === 'PUT' || rawDir === 'SELL' || rawDir === '1' ? 'PUT' : 'CALL';
      const rawAmt = Number(item.amount ?? item.stake ?? item.volume ?? item.invest ?? 100);
      const amount = Number.isFinite(rawAmt) && rawAmt > 0 ? rawAmt : 100;
      const entryRaw = item.entryPrice ?? item.entry_price ?? item.open_price ?? item.openPrice;
      const exitRaw = item.exitPrice ?? item.exit_price ?? item.close_price ?? item.closePrice;
      const entryPrice = typeof entryRaw === 'number' && Number.isFinite(entryRaw) ? entryRaw : null;
      const exitPrice = typeof exitRaw === 'number' && Number.isFinite(exitRaw) ? exitRaw : null;
      const closedRaw = item.closedAt ?? item.closed_at ?? item.close_time ?? item.time;
      const closedAt =
        typeof closedRaw === 'number'
          ? new Date(closedRaw > 1e12 ? closedRaw : closedRaw * 1000).toISOString()
          : typeof closedRaw === 'string' && closedRaw
            ? closedRaw
            : new Date().toISOString();

      out.push({
        id: `broker-hist:${acct.brokerId}:${acct.environment}:${extId}`,
        brokerOrderId: `${acct.brokerId}:${extId}`,
        symbol,
        timeframe: '5m',
        direction,
        amount,
        payoutRate: 0.8,
        entryPrice,
        exitPrice,
        status: pnl > 0 ? 'CLOSED_WIN' : 'CLOSED_LOSS',
        pnl: Number(pnl.toFixed(2)),
        signalScore: null,
        settledBy: 'broker-history-sync',
        createdAt: closedAt,
        closedAt,
        accountBucket: bucket,
      });
    }
    return out;
  }

  async syncAccountTradeHistory(
    userId: string,
    accountId: string
  ): Promise<BrokerTradeHistoryResult & { learnedRecords: LearnableTradeRecord[] }> {
    const store = await this.ensureHydrated(userId);
    const acct = store.accounts.find((a) => a.id === accountId);
    if (!acct) throw new Error('Broker account not found.');
    const adapter = this.registry.get(acct.brokerId);
    if (!adapter) throw new Error('Broker adapter missing.');
    const res = await adapter.getTradeHistory(this.toContext(acct));
    acct.lastSyncedAt = new Date().toISOString();
    this.saveStore(userId, store, false);
    await this.persistStoreToSupabase(userId, store);
    const learnedRecords = res.supported ? this.extractHistoryLearnables(acct, res.trades) : [];
    return { ...res, learnedRecords };
  }

  async reconcileActiveUsersOrders(): Promise<Array<{ userId: string; updatedCount: number }>> {
    const results: Array<{ userId: string; updatedCount: number }> = [];
    for (const [userId, store] of this.stores.entries()) {
      if (!store.orders.some((o) => o.status === 'PENDING_RECONCILIATION' || o.status === 'SUBMITTED' || o.status === 'FILLED')) {
        continue;
      }
      try {
        const res = await this.reconcileOrders(userId);
        if (res.updatedCount > 0) {
          results.push({ userId, updatedCount: res.updatedCount });
        }
      } catch {
        // ignore per-user background reconcile errors
      }
    }
    return results;
  }

  listOrders(userId: string, accountId?: string): BrokerOrderRecord[] {
    const store = this.getStore(userId);
    return accountId ? store.orders.filter((o) => o.accountId === accountId) : store.orders;
  }
}
