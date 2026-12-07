"""Experimental, self-hosted IQ Option read-only connector.
Credentials are read from local environment variables, never accepted over HTTP unless explicitly passed by NovaTrade server vault.
Supports read-only account/balance/market/history inspection in PRACTICE or REAL mode without placing orders.
Never silently switches REAL to PRACTICE or returns PRACTICE balances under a REAL label.
"""
import asyncio
import base64
import contextlib
import json
import logging
import math
import os
import re
import socket
import ssl
import sys
import threading
import time
import urllib.parse
from collections import deque
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple, TypeVar
from fastapi import FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator


class _FlushingStreamHandler(logging.StreamHandler):
    def emit(self, record: logging.LogRecord) -> None:
        super().emit(record)
        try:
            self.flush()
        except Exception:
            pass


_diag_logger = logging.getLogger('novatrade.iq_connector')
if not _diag_logger.handlers:
    _diag_handler = _FlushingStreamHandler(sys.stdout)
    _diag_handler.setFormatter(logging.Formatter('%(asctime)s [%(levelname)s] %(name)s: %(message)s'))
    _diag_logger.addHandler(_diag_handler)
_diag_logger.setLevel(logging.INFO)
_diag_logger.propagate = False

_SENSITIVE_DIAG_KEY_RE = re.compile(
    r'(pass|secret|token|ssid|cookie|auth_?header|authorization|email|balance_?id|account_?id|user_?id|client_?id|external_?account|credential|api_?key|available_?wallets|selected_?wallet_?id|preferred_?balance_?id)',
    re.IGNORECASE,
)

_SAFE_DIAG_META_KEYS = frozenset({
    'credentialSource',
    'credentialsConfigured',
    'hasEnvCredentials',
    'hasBodyEmail',
    'hasBodyPassword',
    'tokenConfigured',
    'tokenRequired',
    'hasTokenHeader',
    'ssidAccepted',
    'hasSessionCookie',
})

_VALID_CREDENTIAL_SOURCES = frozenset({'request_body', 'connector_env', 'prior_session', 'missing'})


def _is_sensitive_diag_key(key: str) -> bool:
    return key not in _SAFE_DIAG_META_KEYS and bool(_SENSITIVE_DIAG_KEY_RE.search(key))


def _coerce_safe_meta_value(key: str, val: Any) -> Any:
    if key == 'credentialSource':
        return val if val in _VALID_CREDENTIAL_SOURCES else None
    if key in _SAFE_DIAG_META_KEYS:
        return None if val is None else bool(val)
    return _safe_diag_value(val)


def _safe_diag_value(val: Any, depth: int = 0) -> Any:
    if depth > 4:
        return '...'
    if val is None or isinstance(val, (bool, int, float)):
        return val
    if isinstance(val, str):
        return _sanitize_error(val)[:240]
    if isinstance(val, dict):
        cleaned: Dict[str, Any] = {}
        for k, v in list(val.items())[:30]:
            ks = str(k)
            if _is_sensitive_diag_key(ks):
                continue
            cleaned[ks] = _coerce_safe_meta_value(ks, v) if ks in _SAFE_DIAG_META_KEYS else _safe_diag_value(v, depth + 1)
        return cleaned
    if isinstance(val, (list, tuple, set)):
        return [_safe_diag_value(item, depth + 1) for item in list(val)[:25]]
    return type(val).__name__


def _log_diag(level: int, event: str, **fields: Any) -> None:
    """Emit structured, strictly secret-safe diagnostics for connection stages, WS events, and wallet verification."""
    try:
        payload = {'event': event}
        for k, v in fields.items():
            ks = str(k)
            if _is_sensitive_diag_key(ks):
                continue
            payload[ks] = _coerce_safe_meta_value(ks, v) if ks in _SAFE_DIAG_META_KEYS else _safe_diag_value(v)
        _diag_logger.log(level, json.dumps(payload, sort_keys=True, default=str))
        for handler in _diag_logger.handlers:
            try:
                handler.flush()
            except Exception:
                pass
    except Exception:
        pass


@contextlib.asynccontextmanager
async def _connector_lifespan(_app: FastAPI):
    proxy_configured = False
    proxy_config_error = None
    try:
        proxy_configured = bool(_get_proxy_url())
    except ValueError as exc:
        proxy_config_error = _sanitize_error(str(exc))
    _log_diag(
        logging.INFO,
        'connector_startup',
        version=getattr(_app, 'version', '0.5.5'),
        credentialsConfigured=bool(os.getenv('IQ_EMAIL') and os.getenv('IQ_PASSWORD')),
        tokenConfigured=bool((os.getenv('IQ_CONNECTOR_TOKEN') or '').strip()),
        proxyConfigured=proxy_configured,
        proxyConfigError=proxy_config_error,
        wsProxyMode=_get_ws_proxy_mode(),
        autoConnectOnStartup=False,
    )
    yield


def _get_build_commit_sha() -> Optional[str]:
    for var in ('RENDER_GIT_COMMIT', 'GIT_COMMIT', 'SOURCE_VERSION'):
        val = os.getenv(var)
        if val and val.strip():
            return val.strip()
    return None


app = FastAPI(title='NovaTrade IQ Option connector', version='0.5.7', lifespan=_connector_lifespan)

_WS_PRIMARY_URL = 'wss://iqoption.com/echo/websocket'
_WS_FALLBACK_URL = 'wss://ws.iqoption.com/echo/websocket'
_WS_ORIGIN = 'https://iqoption.com'
_WS_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
_AUTH_LOGIN_URL = 'https://auth.iqoption.com/api/v2/login'

_LOCK_ACQUIRE_TIMEOUT = float(os.environ.get('IQ_LOCK_TIMEOUT_SECONDS', '4.0'))
_WS_CONNECT_TIMEOUT = float(os.environ.get('IQ_WS_CONNECT_TIMEOUT_SECONDS', '6.0'))
_CONNECT_TIMEOUT = float(os.environ.get('IQ_CONNECT_TIMEOUT_SECONDS', '18.0'))
_BALANCE_TIMEOUT = float(os.environ.get('IQ_BALANCE_TIMEOUT_SECONDS', '6.0'))
_CANDLES_TIMEOUT = float(os.environ.get('IQ_CANDLES_TIMEOUT_SECONDS', '7.0'))
_MODE_TIMEOUT = float(os.environ.get('IQ_MODE_TIMEOUT_SECONDS', '5.0'))
_HISTORY_TIMEOUT = float(os.environ.get('IQ_HISTORY_TIMEOUT_SECONDS', '6.0'))
_ASSETS_TIMEOUT = float(os.environ.get('IQ_ASSETS_TIMEOUT_SECONDS', '16.0'))
_ASSETS_CACHE_TTL_SECONDS = float(os.environ.get('IQ_ASSETS_CACHE_TTL_SECONDS', '120.0'))
_ORDER_TIMEOUT = float(os.environ.get('IQ_ORDER_TIMEOUT_SECONDS', '8.0'))
_POSITIONS_TIMEOUT = float(os.environ.get('IQ_POSITIONS_TIMEOUT_SECONDS', '6.0'))
_BALANCE_CACHE_TTL_SECONDS = float(os.environ.get('IQ_BALANCE_CACHE_TTL_SECONDS', '15.0'))
_CLOSE_TIMEOUT = 1.5
_HTTP_CONNECT_TIMEOUT = float(os.environ.get('IQ_HTTP_CONNECT_TIMEOUT_SECONDS', '6.0'))
_HTTP_TIMEOUT = float(os.environ.get('IQ_HTTP_READ_TIMEOUT_SECONDS', '10.0'))
_UPSTREAM_AUTH_COOLDOWN_DEFAULT_SECONDS = float(os.environ.get('IQ_UPSTREAM_AUTH_429_COOLDOWN_SECONDS', '30.0'))
_UPSTREAM_AUTH_COOLDOWN_MAX_SECONDS = float(os.environ.get('IQ_UPSTREAM_AUTH_429_MAX_COOLDOWN_SECONDS', '180.0'))
_EMPTY_MODE_PROBE_COOLDOWN_SECONDS = float(os.environ.get('IQ_EMPTY_MODE_PROBE_COOLDOWN_SECONDS', '20.0'))

_lock = threading.RLock()
_state_lock = threading.Lock()
_ws_send_lock = threading.Lock()
_assets_lock = threading.RLock()
_assets_inflight_lock = threading.Lock()
_worker_ctx = threading.local()
_client: Any = None
_session_generation: int = 0
_inflight_connect: Optional['_InFlightConnect'] = None
_inflight_assets: Optional['_InFlightAssets'] = None
_busy_operation: Optional[str] = None
_last_connect_stage: Optional[str] = None
_last_connect_duration_ms: Optional[float] = None
_last_error: Optional[str] = None
_connected_at: Optional[float] = None
_requested_mode: str = 'AUTO'
_confirmed_mode: str = 'UNVERIFIED'
_mode_verified: bool = False
_broker_wallet_confirmed: bool = False
_active_balance_id: Any = None
_active_currency: str = 'USD'
_user_selected_balance_id: Any = None
_user_selected_mode: Optional[str] = None
_user_selected_at: float = 0.0
_mode_detection_diag: Optional[dict] = None
_active_ws_url: Optional[str] = None
_active_ws_via_proxy: bool = False
_last_ws_diagnostics: Optional[List[dict]] = None
_last_candle_check: Optional[dict] = None
_last_balance_cache: Optional[dict] = None
_last_assets_cache: Optional[dict] = None
_tracked_orders: Dict[str, dict] = {}
_idempotency_index: Dict[str, str] = {}
_pending_reconciliations: Dict[str, dict] = {}
_companion_observation: Optional[dict] = None
_companion_match_diag: Optional[dict] = None
_opcodes_updated: bool = False
_iqoptionapi_patched: bool = False
_connect_request_count: int = 0
_last_connect_attempt_mono: Optional[float] = None
_upstream_auth_cooldown_until: float = 0.0
_upstream_auth_consecutive_429: int = 0
_upstream_auth_last_hit_mono: float = 0.0


class _UpstreamAuthRateLimitError(Exception):
    def __init__(self, retry_after_seconds: int, message: str):
        super().__init__(message)
        self.retry_after_seconds = max(1, int(retry_after_seconds))


def _parse_upstream_retry_after_seconds(headers: Any) -> Optional[float]:
    if not headers:
        return None
    raw = None
    try:
        if hasattr(headers, 'get'):
            raw = headers.get('Retry-After') or headers.get('retry-after')
        elif isinstance(headers, (str, int, float)):
            raw = headers
    except Exception:
        raw = None
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    try:
        secs = float(text)
        if math.isfinite(secs) and secs >= 0:
            return max(1.0, min(_UPSTREAM_AUTH_COOLDOWN_MAX_SECONDS, secs))
    except ValueError:
        pass
    try:
        import email.utils
        parsed_dt = email.utils.parsedate_to_datetime(text)
        delta = parsed_dt.timestamp() - time.time()
        return max(1.0, min(_UPSTREAM_AUTH_COOLDOWN_MAX_SECONDS, delta))
    except Exception:
        return None


def _get_upstream_auth_cooldown_remaining() -> int:
    with _state_lock:
        until = _upstream_auth_cooldown_until
    now = time.monotonic()
    if until <= now:
        return 0
    return max(1, int(math.ceil(until - now)))


def _record_upstream_auth_rate_limit(retry_after_header: Any = None) -> int:
    global _upstream_auth_cooldown_until, _upstream_auth_consecutive_429, _upstream_auth_last_hit_mono
    now = time.monotonic()
    parsed_hdr = _parse_upstream_retry_after_seconds(retry_after_header)
    with _state_lock:
        in_burst = (_upstream_auth_cooldown_until > now) or (
            _upstream_auth_last_hit_mono > 0 and (now - _upstream_auth_last_hit_mono) < 2.0
        )
        if in_burst and _upstream_auth_consecutive_429 > 0:
            hits = _upstream_auth_consecutive_429
        elif _upstream_auth_last_hit_mono > 0 and (now - _upstream_auth_last_hit_mono) < 180.0:
            hits = min(_upstream_auth_consecutive_429 + 1, 4)
        else:
            hits = 1
        delay_s = (
            parsed_hdr
            if parsed_hdr is not None
            else min(_UPSTREAM_AUTH_COOLDOWN_MAX_SECONDS, _UPSTREAM_AUTH_COOLDOWN_DEFAULT_SECONDS * (2 ** min(hits - 1, 2)))
        )
        _upstream_auth_consecutive_429 = hits
        _upstream_auth_last_hit_mono = now
        _upstream_auth_cooldown_until = max(_upstream_auth_cooldown_until, now + delay_s)
        retry_after_seconds = max(1, int(math.ceil(_upstream_auth_cooldown_until - now)))
    _log_diag(
        logging.WARNING,
        'upstream_auth_rate_limited',
        authEndpoint='auth.iqoption.com',
        httpStatus=429,
        retryAfterSeconds=retry_after_seconds,
        consecutiveHits=hits,
        usedRetryAfterHeader=parsed_hdr is not None,
    )
    return retry_after_seconds


def _clear_upstream_auth_rate_limit() -> None:
    global _upstream_auth_cooldown_until, _upstream_auth_consecutive_429, _upstream_auth_last_hit_mono
    with _state_lock:
        _upstream_auth_cooldown_until = 0.0
        _upstream_auth_consecutive_429 = 0
        _upstream_auth_last_hit_mono = 0.0


def _reset_upstream_auth_cooldown() -> None:
    _clear_upstream_auth_rate_limit()


def _make_429_http_exception(detail: str, retry_after_seconds: int) -> HTTPException:
    headers = {'Retry-After': str(max(1, int(retry_after_seconds)))}
    try:
        return HTTPException(429, detail, headers=headers)
    except TypeError:
        exc = HTTPException(429, detail)
        exc.headers = headers
        return exc


def _make_initial_connect_attempt() -> Dict[str, Any]:
    return {
        'attemptId': 0,
        'attemptedAt': None,
        'completedAt': None,
        'outcome': 'never_attempted',
        'stage': None,
        'credentialSource': None,
        'wsOpened': False,
        'wsUrl': None,
        'authHttpStatus': None,
        'authSucceeded': False,
        'ssidAccepted': False,
        'authenticated': False,
        'connected': False,
        'mode': None,
        'modeVerified': False,
        'failureReason': None,
        'durationMs': None,
        'stageHistory': [],
    }


_last_connect_attempt: Dict[str, Any] = _make_initial_connect_attempt()


def _reset_connect_attempt_state() -> None:
    global _connect_request_count, _last_connect_attempt, _last_connect_attempt_mono
    with _state_lock:
        _connect_request_count = 0
        _last_connect_attempt_mono = None
        _last_connect_attempt = _make_initial_connect_attempt()


def _begin_connect_attempt(credential_source: Optional[str] = None, stage: str = 'request_received') -> int:
    global _connect_request_count, _last_connect_attempt, _last_connect_attempt_mono
    now_wall = time.time()
    now_mono = time.monotonic()
    with _state_lock:
        _connect_request_count += 1
        attempt_id = _connect_request_count
        _last_connect_attempt_mono = now_mono
        _last_connect_attempt = {
            'attemptId': attempt_id,
            'attemptedAt': _format_iso_utc(now_wall),
            'completedAt': None,
            'outcome': 'in_progress',
            'stage': stage,
            'credentialSource': credential_source,
            'wsOpened': False,
            'wsUrl': None,
            'authHttpStatus': None,
            'authSucceeded': False,
            'ssidAccepted': False,
            'authenticated': False,
            'connected': False,
            'mode': None,
            'modeVerified': False,
            'failureReason': None,
            'durationMs': None,
            'stageHistory': [{'stage': stage, 'offsetMs': 0.0}],
        }
        return attempt_id


def _update_connect_attempt(stage: Optional[str] = None, **fields: Any) -> None:
    with _state_lock:
        if _last_connect_attempt.get('attemptId', 0) <= 0:
            return
        if stage:
            prev_stage = _last_connect_attempt.get('stage')
            _last_connect_attempt['stage'] = stage
            history = _last_connect_attempt.setdefault('stageHistory', [])
            if prev_stage != stage and len(history) < 20:
                offset_ms = (
                    round((time.monotonic() - _last_connect_attempt_mono) * 1000, 1)
                    if _last_connect_attempt_mono is not None
                    else 0.0
                )
                history.append({'stage': stage, 'offsetMs': offset_ms})
        for k, v in fields.items():
            ks = str(k)
            if _is_sensitive_diag_key(ks):
                continue
            _last_connect_attempt[ks] = _coerce_safe_meta_value(ks, v) if ks in _SAFE_DIAG_META_KEYS else _safe_diag_value(v)


def _finalize_connect_attempt(
    outcome: str,
    stage: Optional[str] = None,
    failure_reason: Optional[str] = None,
    **fields: Any,
) -> None:
    now_wall = time.time()
    now_mono = time.monotonic()
    with _state_lock:
        if _last_connect_attempt.get('attemptId', 0) <= 0:
            return
        if stage:
            prev_stage = _last_connect_attempt.get('stage')
            _last_connect_attempt['stage'] = stage
            history = _last_connect_attempt.setdefault('stageHistory', [])
            if prev_stage != stage and len(history) < 20:
                offset_ms = (
                    round((now_mono - _last_connect_attempt_mono) * 1000, 1)
                    if _last_connect_attempt_mono is not None
                    else 0.0
                )
                history.append({'stage': stage, 'offsetMs': offset_ms})
        _last_connect_attempt['outcome'] = str(outcome)
        _last_connect_attempt['completedAt'] = _format_iso_utc(now_wall)
        if _last_connect_attempt_mono is not None:
            _last_connect_attempt['durationMs'] = round((now_mono - _last_connect_attempt_mono) * 1000, 1)
        _last_connect_attempt['failureReason'] = (
            _sanitize_error(str(failure_reason))[:240] if failure_reason else None
        )
        for k, v in fields.items():
            ks = str(k)
            if _is_sensitive_diag_key(ks):
                continue
            _last_connect_attempt[ks] = _coerce_safe_meta_value(ks, v) if ks in _SAFE_DIAG_META_KEYS else _safe_diag_value(v)


def _get_safe_last_connect_attempt() -> Dict[str, Any]:
    with _state_lock:
        snapshot = dict(_last_connect_attempt)
        snapshot['stageHistory'] = list(_last_connect_attempt.get('stageHistory') or [])
    return _safe_diag_value(snapshot)


class _InFlightConnect:
    """Tracks a single active upstream connection attempt so concurrent callers coalesce safely."""

    def __init__(self, generation: int, target_mode: str):
        self.generation = generation
        self.target_mode = target_mode
        self.done = threading.Event()
        self.cancel_event = threading.Event()
        self.client_ref: Any = None
        self.result_client: Any = None
        self.error: Optional[BaseException] = None
        self.started_at = time.monotonic()


class _InFlightAssets:
    """Tracks a single active market-catalogue build so concurrent /assets callers coalesce cleanly."""

    def __init__(self, generation: int, client_id: int, include_closed: bool, fresh: bool):
        self.generation = generation
        self.client_id = client_id
        self.include_closed = include_closed
        self.fresh = fresh
        self.done = threading.Event()
        self.cancel_event = threading.Event()
        self.result: Optional[dict] = None
        self.error: Optional[BaseException] = None
        self.started_at = time.monotonic()


def _is_worker_cancelled() -> bool:
    """Return True if the current connect worker was cancelled or superseded by a newer session generation."""
    cancel_ev = getattr(_worker_ctx, 'cancel_event', None)
    if cancel_ev is not None and cancel_ev.is_set():
        return True
    worker_gen = getattr(_worker_ctx, 'generation', None)
    if worker_gen is not None and worker_gen != _session_generation:
        return True
    return False


def _remaining_connect_budget(fallback_seconds: float) -> float:
    """Cap an inner stage timeout to the shared connect wall-clock deadline when running inside connect()."""
    deadline = getattr(_worker_ctx, 'deadline', None)
    if deadline is None:
        return float(fallback_seconds)
    remaining = deadline - time.monotonic()
    return max(0.05, min(float(fallback_seconds), remaining))


def _set_connect_stage(stage: str) -> None:
    global _last_connect_stage
    if not _is_worker_cancelled():
        prev = _last_connect_stage
        _last_connect_stage = stage
        _update_connect_attempt(stage=stage)
        if prev != stage:
            _log_diag(logging.INFO, 'connect_stage', stage=stage, sessionGeneration=_session_generation)


T = TypeVar('T')

_URL_USERINFO_RE = re.compile(r'((?:https?|wss?|socks5h?)://)([^@\s/]+)@', re.IGNORECASE)
_AUTH_HEADER_RE = re.compile(r'((?:proxy-)?authorization\s*[:=]\s*(?:basic|bearer)\s+)\S+', re.IGNORECASE)
_EMAIL_RE = re.compile(r'\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b')
_COOKIE_SSID_RE = re.compile(r'(\b(?:ssid|set-cookie|cookie|x-connector-token)\s*[:=]\s*)([^\s;,\'"]+)', re.IGNORECASE)


def _parse_finite_float(val: Any) -> Optional[float]:
    """Return a finite float or None; rejects None, bool, NaN, Inf, and non-numeric values."""
    if val is None or isinstance(val, bool):
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num):
        return None
    return num


def _normalize_candle_bar(raw: Any) -> Optional[dict]:
    """Validate and normalize a broker candle dict; returns None if timestamp or OHLCV is invalid."""
    if not isinstance(raw, dict):
        return None
    ts_raw = raw.get('from') if raw.get('from') is not None else (raw.get('time') if raw.get('time') is not None else raw.get('at'))
    ts_num = _parse_finite_float(ts_raw)
    if ts_num is None or ts_num <= 0:
        return None
    # Normalize millisecond timestamps down to Unix seconds if broker returns ms
    ts_sec = int(ts_num / 1000) if ts_num > 1e11 else int(ts_num)

    o = _parse_finite_float(raw.get('open'))
    h = _parse_finite_float(raw.get('max') if raw.get('max') is not None else raw.get('high'))
    l = _parse_finite_float(raw.get('min') if raw.get('min') is not None else raw.get('low'))
    c = _parse_finite_float(raw.get('close'))
    if o is None or h is None or l is None or c is None:
        return None
    if o <= 0 or h <= 0 or l <= 0 or c <= 0 or h < l:
        return None

    vol_raw = raw.get('volume')
    if vol_raw is None:
        vol = 0.0
    else:
        vol = _parse_finite_float(vol_raw)
        if vol is None or vol < 0:
            return None

    return {
        'time': ts_sec,
        'open': o,
        'high': h,
        'low': l,
        'close': c,
        'volume': vol,
    }


def _get_proxy_url() -> Optional[str]:
    """Return validated opt-in HTTP/HTTPS CONNECT proxy URL from IQ_PROXY_URL, or None when disabled."""
    raw = (os.environ.get('IQ_PROXY_URL') or '').strip()
    if not raw:
        return None
    parsed = urllib.parse.urlparse(raw)
    scheme = (parsed.scheme or '').lower()
    if scheme not in ('http', 'https') or not parsed.hostname:
        raise ValueError('Invalid IQ_PROXY_URL configuration; expected http:// or https:// URL with hostname.')
    return raw


def _get_ws_proxy_mode() -> str:
    """Return WebSocket proxy routing mode: 'direct' (default), 'proxy' (IQ_PROXY_WS=true), or 'auto' (fallback)."""
    try:
        if not _get_proxy_url():
            return 'direct'
    except ValueError:
        return 'direct'
    raw = (os.environ.get('IQ_PROXY_WS') or '').strip().lower()
    if raw in ('1', 'true', 'yes'):
        return 'proxy'
    if raw == 'auto':
        return 'auto'
    return 'direct'


def _is_ws_proxy_enabled() -> bool:
    """Keep WebSocket traffic direct by default unless IQ_PROXY_WS is explicitly enabled."""
    return _get_ws_proxy_mode() in ('proxy', 'auto')


def _redact_proxy_url(raw_url: Optional[str]) -> Optional[str]:
    """Return scheme://host[:port] with all embedded credentials stripped."""
    if not raw_url:
        return None
    try:
        parsed = urllib.parse.urlparse(str(raw_url).strip())
        if not parsed.scheme or not parsed.hostname:
            return None
        port_suffix = f':{parsed.port}' if parsed.port else ''
        return f'{parsed.scheme.lower()}://{parsed.hostname}{port_suffix}'
    except Exception:
        return None


def _get_requests_proxies() -> Optional[Dict[str, str]]:
    """Return requests proxy dict when IQ_PROXY_URL is configured, or None for direct connections."""
    proxy_url = _get_proxy_url()
    if not proxy_url:
        return None
    return {'http': proxy_url, 'https': proxy_url}


def _build_ws_proxy_kwargs_from_url(proxy_url: Optional[str]) -> Dict[str, Any]:
    """Build websocket-client HTTP CONNECT proxy kwargs (compatible with websocket-client 0.56.0 + Webshare)."""
    if not proxy_url:
        return {}
    parsed = urllib.parse.urlparse(proxy_url)
    scheme = (parsed.scheme or '').lower()
    if scheme != 'http' or not parsed.hostname:
        # websocket-client==0.56.0 proxy_type='http' opens plain TCP to the proxy then sends HTTP CONNECT + TLS to target
        return {}
    port = parsed.port or 8080
    kwargs: Dict[str, Any] = {
        'http_proxy_host': parsed.hostname,
        'http_proxy_port': int(port),
        'proxy_type': 'http',
    }
    if parsed.username is not None:
        kwargs['http_proxy_auth'] = (
            urllib.parse.unquote(parsed.username),
            urllib.parse.unquote(parsed.password or ''),
        )
    return kwargs


def _get_ws_proxy_kwargs() -> Dict[str, Any]:
    """Return websocket-client proxy kwargs ONLY when IQ_PROXY_WS=true and IQ_PROXY_URL is an http:// proxy."""
    if _get_ws_proxy_mode() != 'proxy':
        return {}
    return _build_ws_proxy_kwargs_from_url(_get_proxy_url())


def _sanitize_error(msg: str, extra_secrets: Tuple[Optional[str], ...] = ()) -> str:
    cleaned = str(msg or '')
    cleaned = _URL_USERINFO_RE.sub(r'\1***@', cleaned)
    cleaned = _AUTH_HEADER_RE.sub(r'\1***', cleaned)
    cleaned = _EMAIL_RE.sub('***@***', cleaned)
    cleaned = _COOKIE_SSID_RE.sub(r'\1***', cleaned)

    secrets: List[str] = [
        (os.environ.get('IQ_EMAIL') or '').strip(),
        (os.environ.get('IQ_PASSWORD') or '').strip(),
        (os.environ.get('IQ_CONNECTOR_TOKEN') or '').strip(),
    ]
    raw_proxy = (os.environ.get('IQ_PROXY_URL') or '').strip()
    if raw_proxy:
        secrets.append(raw_proxy)
        try:
            parsed = urllib.parse.urlparse(raw_proxy)
            for part in (parsed.username, parsed.password):
                if part:
                    secrets.append(part)
                    unquoted = urllib.parse.unquote(part)
                    if unquoted and unquoted != part:
                        secrets.append(unquoted)
            if parsed.username is not None:
                raw_auth = f'{urllib.parse.unquote(parsed.username)}:{urllib.parse.unquote(parsed.password or "")}'
                secrets.append(base64.b64encode(raw_auth.encode('utf-8')).decode('ascii'))
        except Exception:
            pass

    for s in extra_secrets:
        if s and str(s).strip():
            secrets.append(str(s).strip())

    # Replace longest secrets first to avoid partial remnants
    for secret in sorted(set(s for s in secrets if s), key=len, reverse=True):
        if secret in cleaned:
            cleaned = cleaned.replace(secret, '***')
    return cleaned[:480]


@app.exception_handler(Exception)
async def _unhandled_exception_handler(_request: Request, exc: Exception):
    return JSONResponse(
        status_code=502,
        content={
            'detail': f'IQ Option connector internal error ({type(exc).__name__}).',
            'orderExecutionSupported': False,
            'modeFollowsBroker': True,
        },
    )


@contextlib.contextmanager
def _bounded_lock(timeout: Optional[float] = None, op_name: str = 'operation', is_mutation: bool = True):
    global _busy_operation
    if not is_mutation:
        # Read-only operations do not block on mutation locks and run concurrently
        yield
        return
    wait = _LOCK_ACQUIRE_TIMEOUT if timeout is None else timeout
    acquired = _lock.acquire(timeout=wait)
    if not acquired:
        raise HTTPException(
            503,
            'IQ Option connector is busy with an upstream broker operation; please retry shortly.',
        )
    prev_op = _busy_operation
    _busy_operation = op_name
    try:
        yield
    finally:
        _busy_operation = prev_op
        _lock.release()


@contextlib.contextmanager
def _bounded_assets_lock(timeout: Optional[float] = None):
    wait = min(max(2.0, _ASSETS_TIMEOUT * 0.5), 8.0) if timeout is None else float(timeout)
    acquired = _assets_lock.acquire(timeout=wait)
    if not acquired:
        raise HTTPException(
            503,
            'IQ Option connector is busy retrieving the market catalogue; please retry shortly.',
        )
    try:
        yield
    finally:
        _assets_lock.release()


def _run_with_timeout(
    fn: Callable[[], T],
    timeout_seconds: float,
    op_name: str,
    cancel_event: Optional[threading.Event] = None,
    generation: Optional[int] = None,
    deadline: Optional[float] = None,
) -> T:
    """Execute a potentially blocking broker call on a daemon thread with a strict wall-clock cap and cooperative cancellation."""
    result_box: dict = {}
    error_box: dict = {}

    def _target():
        _worker_ctx.cancel_event = cancel_event
        _worker_ctx.generation = generation
        _worker_ctx.deadline = deadline
        try:
            result_box['value'] = fn()
        except BaseException as exc:
            error_box['error'] = exc
        finally:
            _worker_ctx.cancel_event = None
            _worker_ctx.generation = None
            _worker_ctx.deadline = None

    worker = threading.Thread(target=_target, name=f'iq-op-{op_name}', daemon=True)
    worker.start()
    worker.join(timeout=timeout_seconds)
    if worker.is_alive():
        if cancel_event is not None:
            cancel_event.set()
        raise TimeoutError(f'{op_name} timed out after {timeout_seconds:.1f}s.')
    if 'error' in error_box:
        raise error_box['error']
    return result_box.get('value')


def _reset_iq_global_locks():
    """Clear leaked iqoptionapi global mutex flags if the package is loaded."""
    try:
        import iqoptionapi.global_value as global_value
        global_value.ssl_Mutual_exclusion = False
        if not _ws_send_lock.locked():
            global_value.ssl_Mutual_exclusion_write = False
    except Exception:
        pass


def _safe_close_client(client: Any, timeout_seconds: Optional[float] = None, reset_globals: bool = True):
    """Best-effort, strictly bounded teardown of an IQ Option client and its WebSocket thread.
    Pass reset_globals=False when closing an abandoned/superseded client so a newer session's global flags are untouched.
    """
    if client is None:
        return
    timeout = _CLOSE_TIMEOUT if timeout_seconds is None else timeout_seconds

    def _do_close():
        api = getattr(client, 'api', None)
        if api is not None:
            ws_client = getattr(api, 'websocket_client', None)
            wss = getattr(ws_client, 'wss', None) if ws_client is not None else None
            if wss is not None:
                try:
                    wss.close()
                except Exception:
                    pass
            ws_thread = getattr(api, 'websocket_thread', None)
            if ws_thread is not None and ws_thread is not threading.current_thread():
                try:
                    ws_thread.join(timeout=timeout)
                except Exception:
                    pass
            session = getattr(api, 'session', None)
            if session is not None:
                try:
                    session.close()
                except Exception:
                    pass
        elif hasattr(client, 'close'):
            try:
                client.close()
            except Exception:
                pass

    try:
        _run_with_timeout(_do_close, timeout + 0.5, 'close_client')
    except Exception:
        pass
    finally:
        if reset_globals:
            try:
                import iqoptionapi.global_value as global_value
                global_value.check_websocket_if_connect = 0
                global_value.ssl_Mutual_exclusion = False
                global_value.ssl_Mutual_exclusion_write = False
            except Exception:
                pass


def _invalidate_balance_cache():
    global _last_balance_cache
    with _state_lock:
        _last_balance_cache = None


def _invalidate_assets_cache():
    global _last_assets_cache
    with _state_lock:
        _last_assets_cache = None


def _invalidate_client(reason: Optional[str] = None, cancel_inflight: bool = False):
    global _client, _connected_at, _confirmed_mode, _mode_verified, _broker_wallet_confirmed, _active_balance_id, _mode_detection_diag
    global _active_ws_url, _active_ws_via_proxy, _opcodes_updated, _last_error, _session_generation, _last_balance_cache, _last_assets_cache, _companion_observation
    global _user_selected_balance_id, _user_selected_mode, _user_selected_at, _inflight_assets
    with _state_lock:
        _session_generation += 1
        old_client = _client
        _client = None
        _connected_at = None
        _confirmed_mode = 'UNVERIFIED'
        _mode_verified = False
        _broker_wallet_confirmed = False
        _active_balance_id = None
        _user_selected_balance_id = None
        _user_selected_mode = None
        _user_selected_at = 0.0
        _mode_detection_diag = None
        _active_ws_url = None
        _active_ws_via_proxy = False
        _opcodes_updated = False
        _last_balance_cache = None
        _last_assets_cache = None
        _companion_observation = None
        if reason:
            _last_error = _sanitize_error(reason)
        if cancel_inflight and _inflight_connect is not None:
            _inflight_connect.cancel_event.set()
            inflight_client = _inflight_connect.client_ref
        else:
            inflight_client = None
    with _assets_inflight_lock:
        if _inflight_assets is not None:
            _inflight_assets.cancel_event.set()
            _inflight_assets = None
    if old_client is not None:
        _safe_close_client(old_client, reset_globals=True)
    if inflight_client is not None and inflight_client is not old_client:
        _safe_close_client(inflight_client, reset_globals=False)


def _get_ws_candidates(preferred_url: Optional[str] = None) -> List[str]:
    """Return ordered, deduplicated WebSocket endpoints (env override -> primary -> fallback)."""
    raw_list: List[str] = []
    env_override = (os.environ.get('IQ_WS_URL') or '').strip()
    if env_override:
        raw_list.append(env_override)
    if preferred_url and str(preferred_url).strip():
        raw_list.append(str(preferred_url).strip())
    raw_list.append(_WS_PRIMARY_URL)
    raw_list.append(_WS_FALLBACK_URL)
    deduped: List[str] = []
    for url in raw_list:
        if url and url not in deduped:
            deduped.append(url)
    return deduped


def _probe_ws_endpoint(
    ws_url: str,
    timeout_seconds: Optional[float] = None,
    include_upgrade: bool = False,
    verify_tls: bool = False,
) -> dict:
    """Run bounded DNS -> TCP -> TLS (-> optional HTTP/1.1 WS Upgrade) diagnostics on an endpoint URL."""
    budget = _WS_CONNECT_TIMEOUT if timeout_seconds is None else float(timeout_seconds)
    deadline = time.monotonic() + budget
    parsed = urllib.parse.urlparse(ws_url)
    scheme = (parsed.scheme or 'wss').lower()
    host = parsed.hostname or ''
    port = parsed.port or (443 if scheme in ('wss', 'https') else 80)
    path = parsed.path or '/echo/websocket'
    if parsed.query:
        path = f'{path}?{parsed.query}'

    diag: dict = {
        'url': ws_url,
        'host': host,
        'port': port,
        'ok': False,
        'stage': 'dns',
        'resolvedIps': [],
        'dnsMs': None,
        'tcpMs': None,
        'tlsMs': None,
        'upgradeMs': None,
        'tlsVersion': None,
        'httpStatus': None,
        'error': None,
    }
    if not host:
        diag['error'] = 'Invalid WebSocket URL (missing hostname).'
        return diag

    # Stage 1: DNS resolution
    t_dns = time.monotonic()
    try:
        addr_infos = _run_with_timeout(
            lambda: socket.getaddrinfo(host, port, type=socket.SOCK_STREAM),
            max(0.2, deadline - time.monotonic()),
            f'dns_{host}',
        )
        ipv4 = [info[4][0] for info in addr_infos if info[0] == socket.AF_INET]
        ipv6 = [info[4][0] for info in addr_infos if info[0] == socket.AF_INET6]
        ordered_ips = list(dict.fromkeys(ipv4 + ipv6))
        diag['dnsMs'] = round((time.monotonic() - t_dns) * 1000, 1)
        diag['resolvedIps'] = ordered_ips[:4]
        if not ordered_ips:
            diag['error'] = f'DNS returned no addresses for {host}.'
            return diag
    except TimeoutError:
        diag['dnsMs'] = round((time.monotonic() - t_dns) * 1000, 1)
        diag['error'] = f'DNS lookup timed out for {host} after {budget:.1f}s.'
        return diag
    except Exception as exc:
        diag['dnsMs'] = round((time.monotonic() - t_dns) * 1000, 1)
        diag['error'] = _sanitize_error(f'DNS lookup failed for {host}: {type(exc).__name__}: {exc}')
        return diag

    raw_sock: Optional[socket.socket] = None
    active_sock: Any = None
    try:
        # Stage 2: TCP connect
        diag['stage'] = 'tcp'
        remaining = deadline - time.monotonic()
        if remaining <= 0.05:
            diag['error'] = f'TCP connect budget exhausted ({budget:.1f}s) before connecting to {host}:{port}.'
            return diag
        t_tcp = time.monotonic()
        target_ip = ordered_ips[0]
        try:
            raw_sock = socket.create_connection((target_ip, port), timeout=remaining)
            diag['tcpMs'] = round((time.monotonic() - t_tcp) * 1000, 1)
        except socket.timeout:
            diag['tcpMs'] = round((time.monotonic() - t_tcp) * 1000, 1)
            diag['error'] = f'TCP connect timed out to {host} ({target_ip}:{port}) after {remaining:.1f}s.'
            return diag
        except Exception as exc:
            diag['tcpMs'] = round((time.monotonic() - t_tcp) * 1000, 1)
            diag['error'] = _sanitize_error(f'TCP connect failed to {host} ({target_ip}:{port}): {type(exc).__name__}: {exc}')
            return diag

        active_sock = raw_sock

        # Stage 3: TLS handshake
        if scheme in ('wss', 'https'):
            diag['stage'] = 'tls'
            remaining = deadline - time.monotonic()
            if remaining <= 0.05:
                diag['error'] = f'TLS handshake budget exhausted ({budget:.1f}s) for {host}.'
                return diag
            t_tls = time.monotonic()
            try:
                raw_sock.settimeout(remaining)
                if verify_tls:
                    ctx = ssl.create_default_context()
                else:
                    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                    ctx.check_hostname = False
                    ctx.verify_mode = ssl.CERT_NONE
                tls_sock = ctx.wrap_socket(raw_sock, server_hostname=host)
                diag['tlsMs'] = round((time.monotonic() - t_tls) * 1000, 1)
                diag['tlsVersion'] = tls_sock.version()
                active_sock = tls_sock
            except socket.timeout:
                diag['tlsMs'] = round((time.monotonic() - t_tls) * 1000, 1)
                diag['error'] = f'TLS handshake timed out for {host} after {remaining:.1f}s.'
                return diag
            except Exception as exc:
                diag['tlsMs'] = round((time.monotonic() - t_tls) * 1000, 1)
                diag['error'] = _sanitize_error(f'TLS handshake failed for {host}: {type(exc).__name__}: {exc}')
                return diag

        # Stage 4: Optional HTTP/1.1 WebSocket Upgrade probe
        if include_upgrade and scheme in ('ws', 'wss'):
            diag['stage'] = 'ws_upgrade'
            remaining = deadline - time.monotonic()
            if remaining <= 0.05:
                diag['error'] = f'WebSocket upgrade budget exhausted ({budget:.1f}s) for {host}.'
                return diag
            t_up = time.monotonic()
            try:
                active_sock.settimeout(remaining)
                ws_key = base64.b64encode(os.urandom(16)).decode('ascii')
                req_lines = [
                    f'GET {path} HTTP/1.1',
                    f'Host: {host}',
                    'Upgrade: websocket',
                    'Connection: Upgrade',
                    f'Sec-WebSocket-Key: {ws_key}',
                    'Sec-WebSocket-Version: 13',
                    f'Origin: {_WS_ORIGIN}',
                    f'User-Agent: {_WS_USER_AGENT}',
                    '',
                    '',
                ]
                active_sock.sendall('\r\n'.join(req_lines).encode('ascii'))
                resp_buf = b''
                while b'\r\n\r\n' not in resp_buf and len(resp_buf) < 4096:
                    chunk = active_sock.recv(1024)
                    if not chunk:
                        break
                    resp_buf += chunk
                diag['upgradeMs'] = round((time.monotonic() - t_up) * 1000, 1)
                status_line = resp_buf.split(b'\r\n', 1)[0].decode('latin1', errors='replace').strip()
                parts = status_line.split(' ', 2)
                status_code = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else None
                diag['httpStatus'] = status_code
                if status_code != 101:
                    diag['error'] = f'WebSocket upgrade rejected by {host}: {status_line or "empty response"}'
                    return diag
            except socket.timeout:
                diag['upgradeMs'] = round((time.monotonic() - t_up) * 1000, 1)
                diag['error'] = f'WebSocket upgrade timed out for {host} after {remaining:.1f}s.'
                return diag
            except Exception as exc:
                diag['upgradeMs'] = round((time.monotonic() - t_up) * 1000, 1)
                diag['error'] = _sanitize_error(f'WebSocket upgrade failed for {host}: {type(exc).__name__}: {exc}')
                return diag

        diag['stage'] = 'ok'
        diag['ok'] = True
        return diag
    finally:
        for sock_obj in (active_sock, raw_sock):
            if sock_obj is not None:
                try:
                    sock_obj.close()
                except Exception:
                    pass


def _probe_https_endpoint(url: str, timeout_seconds: Optional[float] = None) -> dict:
    """Read-only DNS -> TCP -> verified TLS probe for HTTPS endpoints such as auth.iqoption.com."""
    return _probe_ws_endpoint(url, timeout_seconds=timeout_seconds, include_upgrade=False, verify_tls=True)


def _probe_https_via_proxy(
    target_url: str,
    proxy_url: str,
    timeout_seconds: Optional[float] = None,
    include_upgrade: bool = False,
    verify_tls: bool = True,
) -> dict:
    """Read-only HTTP CONNECT tunnel + TLS (-> optional WS 101 upgrade) probe via proxy_url (sends zero IQ credentials)."""
    budget = _HTTP_CONNECT_TIMEOUT if timeout_seconds is None else float(timeout_seconds)
    deadline = time.monotonic() + budget
    t_parsed = urllib.parse.urlparse(target_url)
    p_parsed = urllib.parse.urlparse(proxy_url)
    target_host = t_parsed.hostname or ''
    target_port = t_parsed.port or 443
    target_path = t_parsed.path or '/echo/websocket'
    if t_parsed.query:
        target_path = f'{target_path}?{t_parsed.query}'
    proxy_host = p_parsed.hostname or ''
    proxy_port = p_parsed.port or (443 if (p_parsed.scheme or '').lower() == 'https' else 8080)

    diag: dict = {
        'url': target_url,
        'proxy': _redact_proxy_url(proxy_url),
        'target': f'{target_host}:{target_port}',
        'viaProxy': True,
        'ok': False,
        'stage': 'proxy_tcp',
        'proxyMs': None,
        'tlsMs': None,
        'upgradeMs': None,
        'tlsVersion': None,
        'tlsVerified': bool(verify_tls),
        'httpStatus': None,
        'upgradeStatus': None,
        'error': None,
    }
    if not proxy_host or not target_host:
        diag['error'] = 'Invalid proxy or target host.'
        return diag

    raw_sock: Optional[socket.socket] = None
    active_sock: Any = None
    try:
        t_proxy = time.monotonic()
        try:
            raw_sock = socket.create_connection((proxy_host, proxy_port), timeout=max(0.2, deadline - time.monotonic()))
        except socket.timeout:
            diag['proxyMs'] = round((time.monotonic() - t_proxy) * 1000, 1)
            diag['error'] = f'TCP connect to proxy timed out after {budget:.1f}s.'
            return diag
        except Exception as exc:
            diag['proxyMs'] = round((time.monotonic() - t_proxy) * 1000, 1)
            diag['error'] = _sanitize_error(f'TCP connect to proxy failed: {type(exc).__name__}: {exc}')
            return diag

        active_sock = raw_sock
        if (p_parsed.scheme or '').lower() == 'https':
            diag['stage'] = 'proxy_tls'
            remaining = deadline - time.monotonic()
            if remaining <= 0.05:
                diag['error'] = 'Proxy TLS budget exhausted.'
                return diag
            try:
                raw_sock.settimeout(remaining)
                p_ctx = ssl.create_default_context()
                active_sock = p_ctx.wrap_socket(raw_sock, server_hostname=proxy_host)
            except Exception as exc:
                diag['error'] = _sanitize_error(f'Proxy TLS handshake failed: {type(exc).__name__}: {exc}')
                return diag

        diag['stage'] = 'proxy_connect'
        remaining = deadline - time.monotonic()
        if remaining <= 0.05:
            diag['error'] = 'Proxy CONNECT tunnel budget exhausted.'
            return diag
        try:
            active_sock.settimeout(remaining)
            req_lines = [
                f'CONNECT {target_host}:{target_port} HTTP/1.1',
                f'Host: {target_host}:{target_port}',
                'Proxy-Connection: Keep-Alive',
            ]
            if p_parsed.username is not None:
                creds = f'{urllib.parse.unquote(p_parsed.username)}:{urllib.parse.unquote(p_parsed.password or "")}'
                b64 = base64.b64encode(creds.encode('utf-8')).decode('ascii')
                req_lines.append(f'Proxy-Authorization: Basic {b64}')
            req_lines.extend(['', ''])
            active_sock.sendall('\r\n'.join(req_lines).encode('ascii'))
            resp_buf = b''
            while b'\r\n\r\n' not in resp_buf and len(resp_buf) < 4096:
                chunk = active_sock.recv(1024)
                if not chunk:
                    break
                resp_buf += chunk
            diag['proxyMs'] = round((time.monotonic() - t_proxy) * 1000, 1)
            status_line = resp_buf.split(b'\r\n', 1)[0].decode('latin1', errors='replace').strip()
            parts = status_line.split(' ', 2)
            status_code = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else None
            diag['httpStatus'] = status_code
            if status_code != 200:
                diag['error'] = _sanitize_error(f'Proxy CONNECT rejected tunnel: HTTP {status_code or "unknown"}')
                return diag
        except socket.timeout:
            diag['proxyMs'] = round((time.monotonic() - t_proxy) * 1000, 1)
            diag['error'] = 'Proxy CONNECT handshake timed out.'
            return diag
        except Exception as exc:
            diag['proxyMs'] = round((time.monotonic() - t_proxy) * 1000, 1)
            diag['error'] = _sanitize_error(f'Proxy CONNECT failed: {type(exc).__name__}: {exc}')
            return diag

        diag['stage'] = 'tls'
        remaining = deadline - time.monotonic()
        if remaining <= 0.05:
            diag['error'] = 'Target TLS budget exhausted after proxy CONNECT.'
            return diag
        t_tls = time.monotonic()
        try:
            active_sock.settimeout(remaining)
            if verify_tls:
                ctx = ssl.create_default_context()
            else:
                ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                ctx.check_hostname = False
                ctx.verify_mode = ssl.CERT_NONE
            tls_sock = ctx.wrap_socket(active_sock, server_hostname=target_host)
            diag['tlsMs'] = round((time.monotonic() - t_tls) * 1000, 1)
            diag['tlsVersion'] = tls_sock.version()
            active_sock = tls_sock
        except socket.timeout:
            diag['tlsMs'] = round((time.monotonic() - t_tls) * 1000, 1)
            diag['error'] = f'TLS handshake through proxy timed out for {target_host}.'
            return diag
        except Exception as exc:
            diag['tlsMs'] = round((time.monotonic() - t_tls) * 1000, 1)
            diag['error'] = _sanitize_error(f'TLS verification through proxy failed for {target_host}: {type(exc).__name__}: {exc}')
            return diag

        if include_upgrade:
            diag['stage'] = 'ws_upgrade'
            remaining = deadline - time.monotonic()
            if remaining <= 0.05:
                diag['error'] = f'WebSocket upgrade through proxy budget exhausted for {target_host}.'
                return diag
            t_up = time.monotonic()
            try:
                active_sock.settimeout(remaining)
                ws_key = base64.b64encode(os.urandom(16)).decode('ascii')
                up_lines = [
                    f'GET {target_path} HTTP/1.1',
                    f'Host: {target_host}',
                    'Upgrade: websocket',
                    'Connection: Upgrade',
                    f'Sec-WebSocket-Key: {ws_key}',
                    'Sec-WebSocket-Version: 13',
                    f'Origin: {_WS_ORIGIN}',
                    f'User-Agent: {_WS_USER_AGENT}',
                    '',
                    '',
                ]
                active_sock.sendall('\r\n'.join(up_lines).encode('ascii'))
                resp_buf = b''
                while b'\r\n\r\n' not in resp_buf and len(resp_buf) < 4096:
                    chunk = active_sock.recv(1024)
                    if not chunk:
                        break
                    resp_buf += chunk
                diag['upgradeMs'] = round((time.monotonic() - t_up) * 1000, 1)
                status_line = resp_buf.split(b'\r\n', 1)[0].decode('latin1', errors='replace').strip()
                parts = status_line.split(' ', 2)
                up_code = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else None
                diag['upgradeStatus'] = up_code
                if up_code != 101:
                    diag['error'] = _sanitize_error(f'Proxied WebSocket upgrade rejected by {target_host}: {status_line or "empty response"}')
                    return diag
            except socket.timeout:
                diag['upgradeMs'] = round((time.monotonic() - t_up) * 1000, 1)
                diag['error'] = f'Proxied WebSocket upgrade timed out for {target_host}.'
                return diag
            except Exception as exc:
                diag['upgradeMs'] = round((time.monotonic() - t_up) * 1000, 1)
                diag['error'] = _sanitize_error(f'Proxied WebSocket upgrade failed for {target_host}: {type(exc).__name__}: {exc}')
                return diag

        diag['stage'] = 'ok'
        diag['ok'] = True
        return diag
    finally:
        for sock_obj in (active_sock, raw_sock):
            if sock_obj is not None:
                try:
                    sock_obj.close()
                except Exception:
                    pass


def _probe_ws_via_proxy(ws_url: str, proxy_url: str, timeout_seconds: Optional[float] = None) -> dict:
    """Read-only HTTP CONNECT + TLS + WebSocket 101 upgrade probe through proxy_url."""
    return _probe_https_via_proxy(
        ws_url,
        proxy_url,
        timeout_seconds=timeout_seconds,
        include_upgrade=True,
        verify_tls=True,
    )


def _is_client_alive(client: Any) -> bool:
    if client is None:
        return False
    try:
        if hasattr(client, 'check_connect') and not client.check_connect():
            return False
    except Exception:
        return False
    api = getattr(client, 'api', None)
    if api is not None:
        if hasattr(api, 'websocket_alive'):
            try:
                if not api.websocket_alive():
                    return False
            except Exception:
                return False
        else:
            ws_thread = getattr(api, 'websocket_thread', None)
            if ws_thread is not None and hasattr(ws_thread, 'is_alive') and not ws_thread.is_alive():
                return False
    return True


def _patch_iqoptionapi():
    """Harden upstream iqoptionapi against lock leaks, untimed HTTP/WS waits, and untimed close() joins."""
    global _iqoptionapi_patched
    if _iqoptionapi_patched:
        return
    try:
        import requests
        import iqoptionapi.global_value as global_value
        from iqoptionapi.api import IQOptionAPI
        from iqoptionapi.stable_api import IQ_Option
        from iqoptionapi.ws.client import WebsocketClient
    except Exception:
        return

    try:
        import iqoptionapi.constants as OP_code
    except Exception:
        OP_code = None

    # 0a. Patch TimeSync.server_timestamp so reading while unset (None) NEVER raises TypeError: NoneType / int
    try:
        from iqoptionapi.ws.objects.timesync import TimeSync

        def _safe_get_server_timestamp(ts_self):
            raw = getattr(ts_self, '_TimeSync__server_timestamp', None)
            num = _parse_finite_float(raw)
            if num is None:
                return None
            return num / 1000.0

        def _safe_set_server_timestamp(ts_self, timestamp):
            ts_self._TimeSync__server_timestamp = timestamp

        TimeSync.server_timestamp = property(_safe_get_server_timestamp, _safe_set_server_timestamp)
    except Exception:
        pass

    # 0b. Patch websocket-client HTTP CONNECT tunnel to send HTTP/1.1 + Host header (Webshare & strict proxy compatible)
    try:
        import websocket._http as _ws_http

        if hasattr(_ws_http, '_tunnel') and not getattr(_ws_http._tunnel, '_novatrade_patched', False):
            def _safe_ws_tunnel(sock, host, port, auth):
                connect_header = f'CONNECT {host}:{int(port)} HTTP/1.1\r\nHost: {host}:{int(port)}\r\n'
                if auth and auth[0]:
                    auth_str = str(auth[0])
                    if len(auth) > 1 and auth[1] is not None:
                        auth_str += ':' + str(auth[1])
                    encoded_str = base64.b64encode(auth_str.encode('utf-8')).decode('ascii')
                    connect_header += f'Proxy-Authorization: Basic {encoded_str}\r\n'
                connect_header += 'Proxy-Connection: Keep-Alive\r\n\r\n'
                _ws_http.send(sock, connect_header)
                try:
                    status, _resp_headers, _status_msg = _ws_http.read_headers(sock)
                except Exception as exc:
                    raise _ws_http.WebSocketProxyException(_sanitize_error(str(exc)))
                if status != 200:
                    raise _ws_http.WebSocketProxyException(f'failed CONNECT via proxy status: {status!r}')
                return sock

            _safe_ws_tunnel._novatrade_patched = True
            _ws_http._tunnel = _safe_ws_tunnel
    except Exception:
        pass

    # 1. Ensure WebsocketClient.on_message ALWAYS releases ssl_Mutual_exclusion on any exception
    #    and captures live IQ Option user-settings / balance-changed / profile-changed / internal-billing frames.
    orig_on_message = WebsocketClient.on_message

    def _safe_on_message(self, message):
        msg_name_diag = None
        try:
            raw_msg = json.loads(message) if isinstance(message, str) else message
            if isinstance(raw_msg, dict):
                msg_name_diag = str(raw_msg.get('name') or '')[:64]
                api_obj = getattr(self, 'api', None)
                if api_obj is not None:
                    _process_ws_frame(api_obj, raw_msg)
                    req_id_str = str(raw_msg.get('request_id') or 'buy')
                    raw_status = raw_msg.get('status')
                    inner_p = raw_msg.get('msg')
                    if msg_name_diag in ('option', 'socket-option-opened', 'buyComplete', 'order-placed-temp'):
                        if isinstance(inner_p, dict):
                            nested_res = inner_p.get('result') if isinstance(inner_p.get('result'), dict) else {}
                            cand_id = (
                                inner_p.get('id')
                                or inner_p.get('position_id')
                                or inner_p.get('option_id')
                                or inner_p.get('external_id')
                                or nested_res.get('id')
                            )
                            err_text = inner_p.get('message') or inner_p.get('error') or inner_p.get('reason')
                            is_err_status = isinstance(raw_status, int) and raw_status >= 4000
                            is_failed = inner_p.get('isSuccessful') is False or bool(err_text) or is_err_status
                            if not hasattr(api_obj, 'buy_multi_option') or not isinstance(api_obj.buy_multi_option, dict):
                                api_obj.buy_multi_option = {}
                            if cand_id is not None and str(cand_id).strip() not in ('', 'None') and not is_failed:
                                api_obj.result = True
                                api_obj.buy_id = cand_id
                                api_obj.buy_successful = True
                                api_obj.buy_multi_option[req_id_str] = inner_p
                            elif is_failed:
                                api_obj.result = False
                                api_obj.buy_successful = False
                                api_obj.buy_multi_option[req_id_str] = {
                                    'message': str(err_text or f'IQ Option returned error status {raw_status}.')
                                }
                    elif msg_name_diag == 'result' and str(raw_msg.get('request_id') or '') == 'buy':
                        if isinstance(inner_p, dict) and inner_p.get('success') is False:
                            err_text = (
                                inner_p.get('message')
                                or inner_p.get('reason')
                                or inner_p.get('error')
                                or 'Broker rejected order (result.success=false).'
                            )
                            if not hasattr(api_obj, 'buy_multi_option') or not isinstance(api_obj.buy_multi_option, dict):
                                api_obj.buy_multi_option = {}
                            api_obj.buy_multi_option['buy'] = {'message': str(err_text)}
                            api_obj.result = False
                    elif msg_name_diag == 'digital-option-placed' and isinstance(inner_p, dict):
                        if inner_p.get('id') is not None and not (inner_p.get('message') or inner_p.get('error')):
                            api_obj.digital_option_placed_id = inner_p.get('id')
                        elif inner_p.get('message') or inner_p.get('error'):
                            api_obj.digital_option_placed_id = inner_p
                    elif msg_name_diag in ('initialization-data', 'underlying-list', 'instruments'):
                        ws_err_map = getattr(api_obj, '_nt_ws_bucket_status', None)
                        if not isinstance(ws_err_map, dict):
                            ws_err_map = {}
                            api_obj._nt_ws_bucket_status = ws_err_map
                        is_ws_err = (isinstance(raw_status, int) and raw_status >= 4000) or (
                            isinstance(inner_p, dict) and inner_p.get('isSuccessful') is False
                        )
                        ws_err_map[msg_name_diag] = {
                            'status': raw_status,
                            'error': is_ws_err,
                            'ts': time.monotonic(),
                        }
                        if is_ws_err:
                            if msg_name_diag == 'initialization-data' and getattr(api_obj, 'api_option_init_all_result_v2', None) is None:
                                api_obj.api_option_init_all_result_v2 = inner_p if isinstance(inner_p, dict) else {}
                            elif msg_name_diag == 'underlying-list' and getattr(api_obj, 'underlying_list_data', None) is None:
                                api_obj.underlying_list_data = inner_p if isinstance(inner_p, dict) else {}
                            elif msg_name_diag == 'instruments' and getattr(api_obj, 'instruments', None) is None:
                                api_obj.instruments = inner_p if isinstance(inner_p, dict) else {}
        except Exception:
            pass
        try:
            return orig_on_message(self, message)
        except (KeyError, IndexError, TypeError) as exc:
            # Guard against upstream iqoptionapi on_message KeyError/TypeError crashes
            # (e.g. position-changed or option-opened payload variants) killing the WS read loop
            _log_diag(
                logging.WARNING,
                'ws_upstream_on_message_warning',
                eventName=msg_name_diag,
                errorType=type(exc).__name__,
            )
        finally:
            global_value.ssl_Mutual_exclusion = False

    WebsocketClient.on_message = _safe_on_message

    # 2. Harden HTTP session: verified TLS, bounded pool/timeout, zero retry storms, optional opt-in CONNECT proxy
    orig_api_init = IQOptionAPI.__init__

    def _safe_api_init(self, *args, **kwargs):
        orig_api_init(self, *args, **kwargs)
        # Keep proxy strictly opt-in via IQ_PROXY_URL (never implicitly pick up ambient env vars)
        self.session.trust_env = False
        # Always enforce TLS certificate verification on HTTPS requests (including over CONNECT tunnels)
        self.session.verify = True
        proxies = _get_requests_proxies()
        self.proxies = proxies

        try:
            from requests.adapters import HTTPAdapter
            if hasattr(self.session, 'mount'):
                adapter = HTTPAdapter(pool_connections=4, pool_maxsize=4, max_retries=0)
                self.session.mount('https://', adapter)
                self.session.mount('http://', adapter)
        except Exception:
            pass

        orig_request = self.session.request

        def _timed_request(*r_args, **r_kwargs):
            if _is_worker_cancelled():
                raise TimeoutError('Connection attempt cancelled after timeout.')
            conn_t = _remaining_connect_budget(_HTTP_CONNECT_TIMEOUT)
            read_t = _remaining_connect_budget(_HTTP_TIMEOUT)
            r_kwargs.setdefault('timeout', (conn_t, read_t))
            r_kwargs['verify'] = True
            if proxies is not None and r_kwargs.get('proxies') is None:
                r_kwargs['proxies'] = proxies
            return orig_request(*r_args, **r_kwargs)

        self.session.request = _timed_request

    IQOptionAPI.__init__ = _safe_api_init

    # 3. Thread-safe, bounded ssl_Mutual_exclusion wait and guaranteed ssl_Mutual_exclusion_write release
    def _safe_send_ws_request(self, name, msg, request_id='', no_force_send=True):
        logger = logging.getLogger(__name__)
        data = json.dumps(dict(name=name, msg=msg, request_id=request_id))
        deadline = time.monotonic() + 3.0
        acquired = _ws_send_lock.acquire(timeout=3.0)
        try:
            while (global_value.ssl_Mutual_exclusion or global_value.ssl_Mutual_exclusion_write) and no_force_send:
                if time.monotonic() >= deadline:
                    global_value.ssl_Mutual_exclusion = False
                    global_value.ssl_Mutual_exclusion_write = False
                    break
                time.sleep(0.01)
            global_value.ssl_Mutual_exclusion_write = True
            try:
                self.websocket.send(data)
                logger.debug(data)
            finally:
                global_value.ssl_Mutual_exclusion_write = False
        finally:
            if acquired:
                _ws_send_lock.release()

    IQOptionAPI.send_websocket_request = _safe_send_ws_request

    # 4. Bounded close() so websocket_thread.join() can NEVER hang forever, and cancelled workers never wipe newer globals
    def _safe_api_close(self, reset_globals: Optional[bool] = None):
        should_reset = (not _is_worker_cancelled()) if reset_globals is None else bool(reset_globals)
        ws_client = getattr(self, 'websocket_client', None)
        wss = getattr(ws_client, 'wss', None) if ws_client is not None else None
        if wss is not None:
            try:
                wss.close()
            except Exception:
                pass
        ws_thread = getattr(self, 'websocket_thread', None)
        if ws_thread is not None and ws_thread is not threading.current_thread():
            try:
                ws_thread.join(timeout=_CLOSE_TIMEOUT)
            except Exception:
                pass
        session = getattr(self, 'session', None)
        if session is not None and hasattr(session, 'close'):
            try:
                session.close()
            except Exception:
                pass
        if should_reset:
            global_value.check_websocket_if_connect = 0
            global_value.ssl_Mutual_exclusion = False
            global_value.ssl_Mutual_exclusion_write = False

    IQOptionAPI.close = _safe_api_close

    # 5. Hardened start_websocket() with 6s socket timeout, Origin/User-Agent headers, no cacert.pem, primary->fallback, and cooperative cancellation
    def _safe_start_websocket(self):
        global _active_ws_url, _active_ws_via_proxy, _last_ws_diagnostics
        if _is_worker_cancelled():
            return False, 'Connection attempt cancelled after timeout.'
        _set_connect_stage('ws_open')
        ws_timeout = _remaining_connect_budget(_WS_CONNECT_TIMEOUT)
        candidates = _get_ws_candidates(getattr(self, 'wss_url', None))
        attempt_diags: List[dict] = []

        try:
            import websocket as _ws_lib
            if hasattr(_ws_lib, 'setdefaulttimeout'):
                _ws_lib.setdefaulttimeout(ws_timeout)
        except Exception:
            pass

        ws_proxy_mode = _get_ws_proxy_mode()
        proxy_url: Optional[str] = None
        try:
            proxy_url = _get_proxy_url()
        except ValueError:
            proxy_url = None
        proxy_ws_kwargs = _build_ws_proxy_kwargs_from_url(proxy_url)

        # Build ordered (candidate_url, use_proxy) plan:
        # - 'direct' (default): direct only
        # - 'proxy': proxied only (falls back gracefully if proxy URL scheme is incompatible)
        # - 'auto': direct first, then proxied fallback if direct fails
        plan: List[Tuple[str, bool]] = []
        if ws_proxy_mode == 'proxy' and proxy_ws_kwargs:
            plan = [(u, True) for u in candidates]
        elif ws_proxy_mode == 'auto' and proxy_ws_kwargs:
            plan = [(u, False) for u in candidates] + [(u, True) for u in candidates]
        else:
            plan = [(u, False) for u in candidates]

        _log_diag(
            logging.INFO,
            'ws_open_started',
            candidateCount=len(plan),
            wsProxyMode=ws_proxy_mode,
            proxyConfigured=bool(proxy_url),
        )

        for candidate_url, use_proxy in plan:
            if _is_worker_cancelled():
                self.close(reset_globals=False)
                return False, 'Connection attempt cancelled after timeout.'
            step_timeout = _remaining_connect_budget(_WS_CONNECT_TIMEOUT)
            if use_proxy and proxy_url:
                probe = _probe_https_via_proxy(
                    candidate_url,
                    proxy_url,
                    timeout_seconds=step_timeout,
                    include_upgrade=False,
                    verify_tls=False,
                )
                if not probe.get('ok'):
                    attempt_diags.append(probe)
                    continue
            else:
                probe = _probe_ws_endpoint(candidate_url, timeout_seconds=step_timeout, include_upgrade=False)
                probe['viaProxy'] = False
                if not probe.get('ok'):
                    attempt_diags.append(probe)
                    continue

            if _is_worker_cancelled():
                self.close(reset_globals=False)
                return False, 'Connection attempt cancelled after timeout.'

            global_value.check_websocket_if_connect = None
            global_value.check_websocket_if_error = False
            global_value.websocket_error_reason = None

            self.wss_url = candidate_url
            self.websocket_client = WebsocketClient(self)
            wss_obj = getattr(self.websocket_client, 'wss', None)
            if wss_obj is not None:
                wss_obj.header = [f'User-Agent: {_WS_USER_AGENT}']

            run_kwargs: Dict[str, Any] = {
                'sslopt': {'check_hostname': False, 'cert_reqs': ssl.CERT_NONE},
                'origin': _WS_ORIGIN,
            }
            if use_proxy and proxy_ws_kwargs:
                run_kwargs.update(proxy_ws_kwargs)

            self.websocket_thread = threading.Thread(
                target=self.websocket.run_forever,
                kwargs=run_kwargs,
                daemon=True,
            )
            self.websocket_thread.start()

            t_open = time.monotonic()
            open_budget = _remaining_connect_budget(_WS_CONNECT_TIMEOUT)
            deadline = t_open + open_budget
            opened = False
            ws_err: Optional[str] = None

            while time.monotonic() < deadline:
                if _is_worker_cancelled():
                    self.close(reset_globals=False)
                    return False, 'Connection attempt cancelled after timeout.'
                if global_value.check_websocket_if_error:
                    ws_err = str(global_value.websocket_error_reason or 'WebSocket error callback triggered.')
                    break
                if global_value.check_websocket_if_connect == 0:
                    ws_err = 'WebSocket closed during upgrade handshake.'
                    break
                if global_value.check_websocket_if_connect == 1:
                    opened = True
                    break
                time.sleep(0.02)

            if opened:
                if _is_worker_cancelled():
                    self.close(reset_globals=False)
                    return False, 'Connection attempt cancelled after timeout.'
                probe['upgradeMs'] = round((time.monotonic() - t_open) * 1000, 1)
                probe['stage'] = 'ok'
                probe['ok'] = True
                attempt_diags.append(probe)
                _active_ws_url = candidate_url
                _active_ws_via_proxy = bool(use_proxy)
                _last_ws_diagnostics = attempt_diags
                _update_connect_attempt(wsOpened=True, wsUrl=candidate_url)
                _log_diag(
                    logging.INFO,
                    'ws_open_succeeded',
                    wsUrl=candidate_url,
                    viaProxy=bool(use_proxy),
                    upgradeMs=probe['upgradeMs'],
                )
                return True, None

            self.close(reset_globals=not _is_worker_cancelled())
            probe['ok'] = False
            probe['stage'] = 'ws_upgrade'
            probe['upgradeMs'] = round((time.monotonic() - t_open) * 1000, 1)
            probe['error'] = _sanitize_error(
                ws_err or f'WebSocket upgrade timed out for {candidate_url} after {open_budget:.1f}s.'
            )
            attempt_diags.append(probe)

        if not _is_worker_cancelled():
            _active_ws_url = None
            _active_ws_via_proxy = False
            _last_ws_diagnostics = attempt_diags
        summary = '; '.join(
            f"{d.get('url')} [{d.get('stage')}: {d.get('error') or 'failed'}]"
            for d in attempt_diags
        )
        safe_summary = _sanitize_error(summary or f'Timed out opening IQ Option WebSocket after {ws_timeout:.1f}s.')
        _update_connect_attempt(wsOpened=False, failureReason=safe_summary)
        _log_diag(
            logging.WARNING,
            'ws_open_failed',
            attempts=len(attempt_diags),
            reason=safe_summary,
        )
        return False, safe_summary

    IQOptionAPI.start_websocket = _safe_start_websocket

    # 6. Bounded send_ssid() wait with cooperative cancellation
    def _safe_send_ssid(self):
        if _is_worker_cancelled():
            return False
        _set_connect_stage('send_ssid')
        _log_diag(logging.INFO, 'send_ssid_started', wsConnected=global_value.check_websocket_if_connect)
        self.profile.msg = None
        self.ssid(global_value.SSID)
        deadline = time.monotonic() + _remaining_connect_budget(8.0)
        while time.monotonic() < deadline:
            if _is_worker_cancelled():
                return False
            if self.profile.msg is not None:
                accepted = self.profile.msg is not False
                _update_connect_attempt(ssidAccepted=accepted)
                _log_diag(
                    logging.INFO if accepted else logging.WARNING,
                    'send_ssid_result',
                    ok=accepted,
                    profileReceived=bool(isinstance(self.profile.msg, dict)),
                    wsConnected=global_value.check_websocket_if_connect,
                )
                return accepted
            if global_value.check_websocket_if_connect == 0 or global_value.check_websocket_if_error:
                _update_connect_attempt(ssidAccepted=False)
                _log_diag(
                    logging.WARNING,
                    'send_ssid_result',
                    ok=False,
                    reason='ws_closed_or_error',
                    wsConnected=global_value.check_websocket_if_connect,
                )
                return False
            time.sleep(0.02)
        _update_connect_attempt(ssidAccepted=False)
        _log_diag(
            logging.WARNING,
            'send_ssid_result',
            ok=False,
            reason='timeout',
            wsConnected=global_value.check_websocket_if_connect,
        )
        return False

    IQOptionAPI.send_ssid = _safe_send_ssid

    # 6b. Patch get_ssid() so transport exceptions propagate cleanly without raw logger.error() secret leaks
    orig_get_ssid = getattr(IQOptionAPI, 'get_ssid', None)

    def _safe_get_ssid(self):
        if hasattr(self, 'login') and callable(self.login):
            return self.login(self.username, self.password)
        if orig_get_ssid is not None:
            return orig_get_ssid(self)
        raise RuntimeError('IQOptionAPI has neither login() nor get_ssid().')

    IQOptionAPI.get_ssid = _safe_get_ssid

    # 7. Bounded IQOptionAPI.connect() (no infinite timesync spin, safe TimeSync None handling, safe auth classification, cancellation fencing)
    def _classify_auth_exception(exc: BaseException, extra: Tuple[Optional[str], ...]) -> str:
        cls_name = type(exc).__name__
        low = f'{cls_name}: {exc}'.lower()
        if 'ssl' in low or 'certificate' in low:
            return _sanitize_error(f'IQ Option auth TLS verification failed ({cls_name}): {exc}', extra)
        if 'proxy' in low:
            return _sanitize_error(f'IQ Option auth proxy tunnel failed ({cls_name}): {exc}', extra)
        if 'connecttimeout' in low or 'connect timeout' in low:
            return _sanitize_error(f'IQ Option auth TCP connection timed out ({cls_name}): {exc}', extra)
        if 'readtimeout' in low or 'read timeout' in low or isinstance(exc, TimeoutError):
            return _sanitize_error(f'IQ Option auth read timed out ({cls_name}): {exc}', extra)
        return _sanitize_error(f'IQ Option auth request failed ({cls_name}): {exc}', extra)

    def _fetch_ssid_safely(api_self) -> Tuple[Optional[str], Optional[str]]:
        if _is_worker_cancelled():
            return None, 'Connection attempt cancelled after timeout.'
        cooldown_rem = _get_upstream_auth_cooldown_remaining()
        if cooldown_rem > 0:
            err_msg = f'IQ Option auth.iqoption.com is temporarily rate-limited (HTTP 429). Retry after {cooldown_rem}s.'
            _update_connect_attempt(authHttpStatus=429, authSucceeded=False, failureReason=err_msg)
            _log_diag(
                logging.WARNING,
                'auth_blocked_by_cooldown',
                authEndpoint='auth.iqoption.com',
                httpStatus=429,
                retryAfterSeconds=cooldown_rem,
            )
            raise _UpstreamAuthRateLimitError(cooldown_rem, err_msg)
        _set_connect_stage('auth')
        _log_diag(logging.INFO, 'auth_started', authEndpoint='auth.iqoption.com')
        extra = (getattr(api_self, 'username', None), getattr(api_self, 'password', None))
        try:
            response = api_self.get_ssid()
            if isinstance(response, BaseException):
                classified = _classify_auth_exception(response, extra)
                _update_connect_attempt(authSucceeded=False, failureReason=classified)
                _log_diag(
                    logging.WARNING,
                    'auth_response',
                    ok=False,
                    errorType=type(response).__name__,
                    reason=classified,
                )
                return None, classified
        except Exception as exc:
            classified = _classify_auth_exception(exc, extra)
            _update_connect_attempt(authSucceeded=False, failureReason=classified)
            _log_diag(
                logging.WARNING,
                'auth_response',
                ok=False,
                errorType=type(exc).__name__,
                reason=classified,
            )
            return None, classified

        if _is_worker_cancelled():
            return None, 'Connection attempt cancelled after timeout.'

        status_code = getattr(response, 'status_code', None)
        if status_code == 429:
            resp_headers = getattr(response, 'headers', None)
            retry_after_hdr = None
            try:
                if resp_headers and hasattr(resp_headers, 'get'):
                    retry_after_hdr = resp_headers.get('Retry-After') or resp_headers.get('retry-after')
            except Exception:
                retry_after_hdr = None
            retry_secs = _record_upstream_auth_rate_limit(retry_after_hdr)
            err_msg = f'IQ Option auth.iqoption.com returned HTTP 429 Too Many Requests. Retry after {retry_secs}s.'
            _update_connect_attempt(authHttpStatus=429, authSucceeded=False, failureReason=err_msg)
            _log_diag(
                logging.WARNING,
                'auth_response',
                ok=False,
                httpStatus=429,
                hasSessionCookie=False,
                retryAfterSeconds=retry_secs,
                reason=err_msg,
            )
            raise _UpstreamAuthRateLimitError(retry_secs, err_msg)

        try:
            ssid_val = response.cookies['ssid']
            if ssid_val:
                _clear_upstream_auth_rate_limit()
                _update_connect_attempt(authHttpStatus=status_code, authSucceeded=True)
                _log_diag(
                    logging.INFO,
                    'auth_response',
                    ok=True,
                    httpStatus=status_code,
                    hasSessionCookie=True,
                )
                return str(ssid_val), None
        except Exception:
            pass

        body_snippet = ''
        error_code = None
        try:
            payload = response.json()
            if isinstance(payload, dict):
                code = payload.get('code') or payload.get('message')
                if code:
                    error_code = str(code)[:80]
                    body_snippet = f' ({code})'
        except Exception:
            pass
        if status_code is not None:
            err_msg = _sanitize_error(
                f'IQ Option authentication rejected by auth.iqoption.com (HTTP {status_code}){body_snippet}.',
                extra,
            )
            _update_connect_attempt(authHttpStatus=status_code, authSucceeded=False, failureReason=err_msg)
            _log_diag(
                logging.WARNING,
                'auth_response',
                ok=False,
                httpStatus=status_code,
                hasSessionCookie=False,
                errorCode=error_code,
                reason=err_msg,
            )
            return None, err_msg
        err_msg = _sanitize_error(getattr(response, 'text', str(response)), extra)
        _update_connect_attempt(authHttpStatus=None, authSucceeded=False, failureReason=err_msg)
        _log_diag(logging.WARNING, 'auth_response', ok=False, hasSessionCookie=False, reason=err_msg)
        return None, err_msg

    def _safe_api_connect(self):
        if _is_worker_cancelled():
            return False, 'Connection attempt cancelled after timeout.'
        global_value.ssl_Mutual_exclusion = False
        global_value.ssl_Mutual_exclusion_write = False
        try:
            self.close(reset_globals=False)
        except Exception:
            pass
        check_ws, ws_reason = self.start_websocket()
        if not check_ws:
            return check_ws, ws_reason

        if _is_worker_cancelled():
            self.close(reset_globals=False)
            return False, 'Connection attempt cancelled after timeout.'

        if global_value.SSID is not None:
            check_ssid = self.send_ssid()
            if not check_ssid:
                if _is_worker_cancelled():
                    self.close(reset_globals=False)
                    return False, 'Connection attempt cancelled after timeout.'
                ssid_val, auth_err = _fetch_ssid_safely(self)
                if not ssid_val:
                    self.close(reset_globals=not _is_worker_cancelled())
                    return False, auth_err or 'IQ Option authentication failed.'
                if _is_worker_cancelled():
                    self.close(reset_globals=False)
                    return False, 'Connection attempt cancelled after timeout.'
                global_value.SSID = ssid_val
                check_ws2, ws_reason2 = self.start_websocket()
                if not check_ws2:
                    return False, ws_reason2
                if not self.send_ssid():
                    self.close(reset_globals=not _is_worker_cancelled())
                    return False, 'IQ Option SSID authentication timed out.'
        else:
            ssid_val, auth_err = _fetch_ssid_safely(self)
            if not ssid_val:
                self.close(reset_globals=not _is_worker_cancelled())
                return False, auth_err or 'IQ Option authentication failed.'
            if _is_worker_cancelled():
                self.close(reset_globals=False)
                return False, 'Connection attempt cancelled after timeout.'
            global_value.SSID = ssid_val
            if not self.send_ssid():
                self.close(reset_globals=not _is_worker_cancelled())
                return False, 'IQ Option SSID authentication timed out.'

        if _is_worker_cancelled():
            self.close(reset_globals=False)
            return False, 'Connection attempt cancelled after timeout.'

        requests.utils.add_dict_to_cookiejar(self.session.cookies, {'ssid': global_value.SSID})
        _set_connect_stage('time_sync')
        self.timesync.server_timestamp = None
        deadline = time.monotonic() + _remaining_connect_budget(6.0)
        while time.monotonic() < deadline:
            if _is_worker_cancelled():
                self.close(reset_globals=False)
                return False, 'Connection attempt cancelled after timeout.'
            try:
                ts_val = self.timesync.server_timestamp
            except TypeError:
                # Upstream TimeSync.server_timestamp divides __server_timestamp / 1000 while None
                ts_val = None
            if ts_val is not None:
                _log_diag(logging.INFO, 'time_sync_result', ok=True)
                return True, None
            if global_value.check_websocket_if_connect == 0 or global_value.check_websocket_if_error:
                self.close(reset_globals=not _is_worker_cancelled())
                err_msg = global_value.websocket_error_reason or 'WebSocket closed during timeSync.'
                _log_diag(logging.WARNING, 'time_sync_result', ok=False, reason=err_msg)
                return False, err_msg
            time.sleep(0.02)
        self.close(reset_globals=not _is_worker_cancelled())
        _log_diag(logging.WARNING, 'time_sync_result', ok=False, reason='timeout')
        return False, 'Timed out waiting for IQ Option timeSync.'

    IQOptionAPI.connect = _safe_api_connect

    # 8. Bounded IQ_Option.connect() (no infinite balance_id spin, cancellation fenced)
    def _safe_stable_connect(self):
        if _is_worker_cancelled():
            return False, 'Connection attempt cancelled after timeout.'
        try:
            self.api.close(reset_globals=False)
        except Exception:
            pass
        if _is_worker_cancelled():
            return False, 'Connection attempt cancelled after timeout.'
        global_value.balance_id = None
        self.api = IQOptionAPI('iqoption.com', self.email, self.password)
        self.api.set_session(headers=self.SESSION_HEADER, cookies=self.SESSION_COOKIE)
        check, reason = self.api.connect()
        if check is True:
            if _is_worker_cancelled():
                self.api.close(reset_globals=False)
                return False, 'Connection attempt cancelled after timeout.'
            self.re_subscribe_stream()
            _set_connect_stage('balance_profile')
            deadline = time.monotonic() + _remaining_connect_budget(6.0)
            while global_value.balance_id is None and time.monotonic() < deadline:
                if _is_worker_cancelled():
                    self.api.close(reset_globals=False)
                    return False, 'Connection attempt cancelled after timeout.'
                profile_msg = getattr(getattr(self.api, 'profile', None), 'msg', None)
                if isinstance(profile_msg, dict):
                    # NEVER blindly bind global_value.balance_id to legacy profile_msg['balance_id'] (which IQ Option
                    # sends as type==1 REAL even when the user is on PRACTICE in the traderoom!).
                    # Temporarily prefer PRACTICE (type==4) for initial stream subscription; authoritative mode detection
                    # in _detect_balance_mode() will resolve the true active balanceId from IQ Option user-settings.
                    balances_list = profile_msg.get('balances')
                    if isinstance(balances_list, list):
                        for bal in balances_list:
                            if isinstance(bal, dict) and bal.get('type') == 4 and bal.get('id') is not None:
                                global_value.balance_id = bal['id']
                                break
                        if global_value.balance_id is None and len(balances_list) == 1:
                            only_bal = balances_list[0]
                            if isinstance(only_bal, dict) and only_bal.get('id') is not None:
                                global_value.balance_id = only_bal['id']
                    if global_value.balance_id is None and profile_msg.get('balance_type') == 4 and profile_msg.get('balance_id') is not None:
                        global_value.balance_id = profile_msg.get('balance_id')
                if global_value.balance_id is not None:
                    break
                if global_value.check_websocket_if_connect == 0 or global_value.check_websocket_if_error:
                    self.api.close(reset_globals=not _is_worker_cancelled())
                    err_msg = global_value.websocket_error_reason or 'WebSocket closed awaiting balance profile.'
                    _log_diag(logging.WARNING, 'balance_profile_result', ok=False, reason=err_msg)
                    return False, err_msg
                time.sleep(0.02)
            if _is_worker_cancelled():
                self.api.close(reset_globals=False)
                return False, 'Connection attempt cancelled after timeout.'
            if global_value.balance_id is None:
                self.api.close(reset_globals=not _is_worker_cancelled())
                _log_diag(logging.WARNING, 'balance_profile_result', ok=False, reason='timeout')
                return False, 'Timed out waiting for IQ Option balance profile.'
            profile_msg_ok = getattr(getattr(self.api, 'profile', None), 'msg', None)
            bal_count = len(profile_msg_ok.get('balances')) if isinstance(profile_msg_ok, dict) and isinstance(profile_msg_ok.get('balances'), list) else 0
            _log_diag(logging.INFO, 'balance_profile_result', ok=True, balancesCount=bal_count)
            self.position_change_all('subscribeMessage', global_value.balance_id)
            self.order_changed_all('subscribeMessage')
            subscriptions_to_send = [
                ('user-settings-changed', '1.0'),
                ('user-settings-changed', '2.0'),
                ('balance-changed', '1.0'),
                ('internal-billing.balance-changed', '1.0'),
                ('internal-billing.auth-balance-changed', '1.0'),
                ('profile-changed', '1.0'),
            ]
            sent_subs: List[str] = []
            for sub_name, sub_ver in subscriptions_to_send:
                try:
                    self.api.send_websocket_request('subscribeMessage', {'name': sub_name, 'version': sub_ver})
                    sent_subs.append(f'{sub_name}@{sub_ver}')
                except Exception:
                    pass
            self.api._nt_subscriptions_sent = sent_subs
            _log_diag(logging.INFO, 'ws_subscriptions_sent', subscriptions=sent_subs)
            self.api.setOptions(1, True)
            return True, None
        return False, reason

    IQ_Option.connect = _safe_stable_connect

    # 9. Bounded get_profile_ansyc() and get_balances()
    def _safe_get_profile_ansyc(self):
        deadline = time.monotonic() + _MODE_TIMEOUT
        while getattr(getattr(self.api, 'profile', None), 'msg', None) is None:
            if time.monotonic() >= deadline:
                raise TimeoutError('Timed out waiting for IQ Option profile.')
            if global_value.check_websocket_if_connect == 0:
                raise ConnectionError('IQ Option WebSocket disconnected.')
            time.sleep(0.02)
        return self.api.profile.msg

    def _safe_get_balances(self):
        self.api.balances_raw = None
        self.api.get_balances()
        deadline = time.monotonic() + _BALANCE_TIMEOUT
        while self.api.balances_raw is None:
            if time.monotonic() >= deadline:
                raise TimeoutError('Timed out waiting for IQ Option balances.')
            if global_value.check_websocket_if_connect == 0:
                raise ConnectionError('IQ Option WebSocket disconnected.')
            time.sleep(0.02)
        return self.api.balances_raw

    IQ_Option.get_profile_ansyc = _safe_get_profile_ansyc
    IQ_Option.get_balances = _safe_get_balances

    # 10. Bounded and fixed IQ_Option.buy, buy_by_raw_expired, and buy_digital_spot
    # Fixes upstream bug where buy() loops for 5s waiting for self.api.result which is never set on 'option' frames
    def _safe_stable_buy(self, price, ACTIVES, ACTION, expirations):
        self.api.buy_multi_option = {}
        self.api.buy_successful = None
        self.api.buy_id = None
        self.api.result = None
        req_id = "buy"

        clean = str(ACTIVES or '').replace('/', '').upper()
        actives_dict = getattr(OP_code, 'ACTIVES', {}) if OP_code is not None else {}
        active_id = actives_dict.get(ACTIVES) or actives_dict.get(clean)
        if active_id is None:
            active_id = _resolve_active_id(self, clean)
        if active_id is None:
            _log_diag(logging.WARNING, 'buy_unknown_active', symbol=clean)
            return False, f'Unknown IQ Option active symbol: {clean}'

        # Guard Buyv3 against unset TimeSync.server_timestamp (which causes TypeError: int(None))
        ts_obj = getattr(self.api, 'timesync', None)
        if ts_obj is not None:
            try:
                if getattr(ts_obj, 'server_timestamp', None) is None:
                    ts_obj.server_timestamp = int(time.time() * 1000)
            except Exception:
                pass

        _log_diag(logging.INFO, 'buy_attempt_started', symbol=clean, activeId=int(active_id), direction=str(ACTION), durationMin=int(expirations))
        self.api.buyv3(price, int(active_id), ACTION, expirations, req_id)
        start_t = time.monotonic()
        deadline = start_t + 7.0

        while time.monotonic() < deadline:
            if _is_worker_cancelled():
                return False, 'Order placement cancelled after timeout.'

            bmo = getattr(self.api, 'buy_multi_option', None)
            if isinstance(bmo, dict):
                entry = bmo.get(req_id)
                if isinstance(entry, dict):
                    msg = entry.get('message') or entry.get('error') or entry.get('reason')
                    if msg:
                        _log_diag(logging.WARNING, 'buy_ws_broker_rejection', symbol=clean, reason=str(msg)[:200])
                        return False, str(msg)
                    cand_id = entry.get('id') or entry.get('position_id')
                    if cand_id is not None and str(cand_id).strip() not in ('', 'None'):
                        self.api.result = True
                        self.api.buy_id = cand_id
                        _log_diag(logging.INFO, 'buy_ws_confirmed_early', symbol=clean, orderId=str(cand_id), elapsedMs=round((time.monotonic() - start_t) * 1000, 1))
                        return True, cand_id

            cand_buy_id = getattr(self.api, 'buy_id', None)
            if cand_buy_id is not None and str(cand_buy_id).strip() not in ('', 'None'):
                self.api.result = True
                _log_diag(logging.INFO, 'buy_ws_confirmed_via_buy_id', symbol=clean, orderId=str(cand_buy_id), elapsedMs=round((time.monotonic() - start_t) * 1000, 1))
                return True, cand_buy_id

            if getattr(self.api, 'buy_successful', None) is False:
                _log_diag(logging.WARNING, 'buy_ws_buy_successful_false', symbol=clean)
                return False, 'Broker rejected order (buy_successful=False).'

            time.sleep(0.02)

        _log_diag(logging.WARNING, 'buy_ws_timed_out', symbol=clean, elapsedSeconds=round(time.monotonic() - start_t, 2))
        return False, None

    def _safe_stable_buy_by_raw_expired(self, price, active, direction, option, expired):
        req_id = "buy"
        self.api.buy_multi_option = {}
        self.api.buy_successful = None
        self.api.buy_id = None
        self.api.result = None

        actives_dict = getattr(OP_code, 'ACTIVES', {}) if OP_code is not None else {}
        active_id = actives_dict.get(active, 1)

        self.api.buyv3_by_raw_expired(price, active_id, direction, option, expired, request_id=req_id)
        start_t = time.monotonic()
        deadline = start_t + 7.0

        while time.monotonic() < deadline:
            if _is_worker_cancelled():
                return False, 'Order placement cancelled after timeout.'

            bmo = getattr(self.api, 'buy_multi_option', None)
            if isinstance(bmo, dict):
                entry = bmo.get(req_id)
                if isinstance(entry, dict):
                    msg = entry.get('message') or entry.get('error')
                    if msg:
                        return False, str(msg)
                    cand_id = entry.get('id')
                    if cand_id is not None and str(cand_id).strip() not in ('', 'None'):
                        self.api.result = True
                        self.api.buy_id = cand_id
                        return True, cand_id

            cand_buy_id = getattr(self.api, 'buy_id', None)
            if cand_buy_id is not None and str(cand_buy_id).strip() not in ('', 'None'):
                self.api.result = True
                return True, cand_buy_id

            if getattr(self.api, 'buy_successful', None) is False:
                return False, 'Broker rejected order (buy_successful=False).'

            time.sleep(0.02)

        return False, None

    def _safe_stable_buy_digital_spot(self, active, amount, action, duration):
        act_char = 'C' if str(action).lower() in ('call', 'c', 'buy') else 'P'
        ts_val = getattr(getattr(self.api, 'timesync', None), 'server_timestamp', None)
        timestamp = int(ts_val) if ts_val is not None else int(time.time())
        try:
            from iqoptionapi.expiration import get_expiration_time
            if duration == 1:
                exp, _ = get_expiration_time(timestamp, duration)
            else:
                from datetime import timedelta
                now_date = datetime.fromtimestamp(timestamp, timezone.utc) + timedelta(minutes=1, seconds=30)
                while True:
                    if now_date.minute % duration == 0 and time.mktime(now_date.timetuple()) - timestamp > 30:
                        break
                    now_date = now_date + timedelta(minutes=1)
                exp = time.mktime(now_date.timetuple())
        except Exception:
            exp = timestamp + duration * 60

        date_formatted = datetime.fromtimestamp(exp, timezone.utc).strftime("%Y%m%d%H%M")
        instrument_id = f"do{active}{date_formatted}PT{duration}M{act_char}SPT"
        self.api.digital_option_placed_id = None
        self.api.place_digital_option(instrument_id, amount)

        start_t = time.monotonic()
        deadline = start_t + 7.0
        while time.monotonic() < deadline:
            if _is_worker_cancelled():
                return False, 'Digital order placement cancelled.'
            placed = getattr(self.api, 'digital_option_placed_id', None)
            if placed is not None:
                if isinstance(placed, int) and placed > 0:
                    return True, placed
                if isinstance(placed, dict):
                    err = placed.get('message') or placed.get('error')
                    return False, str(err or 'Digital option rejected')
                return False, str(placed)
            time.sleep(0.02)
        return False, None

    IQ_Option.buy = _safe_stable_buy
    IQ_Option.buy_by_raw_expired = _safe_stable_buy_by_raw_expired
    IQ_Option.buy_digital_spot = _safe_stable_buy_digital_spot

    # 11. Bounded, sleep-paced, schema-safe market catalogue methods (prevents KeyError/TypeError/IndexError 502s & 100% CPU busy loops)
    IQ_Option.get_all_init_v2 = _safe_get_all_init_v2_impl
    IQ_Option.get_digital_underlying_list_data = _safe_get_digital_underlying_impl
    IQ_Option.get_instruments = _safe_get_instruments_impl
    IQ_Option.get_all_open_time = _safe_get_all_open_time_impl

    _iqoptionapi_patched = True


class CandlesQuery(BaseModel):
    symbol: str = Field(default='EURUSD', pattern=r'^[A-Z0-9_-]{3,25}$')
    interval: int = Field(default=60, ge=5, le=86400)
    count: int = Field(default=100, ge=1, le=500)

    @field_validator('symbol', mode='before')
    @classmethod
    def _normalize_symbol(cls, v: Any) -> str:
        return str(v or '').strip().upper().replace('/', '')


def _check_auth(x_connector_token: Optional[str]):
    expected = os.environ.get('IQ_CONNECTOR_TOKEN', '').strip()
    if expected and x_connector_token != expected:
        raise HTTPException(401, 'Invalid connector token.')


class ConnectBody(BaseModel):
    email: Optional[str] = None
    password: Optional[str] = Field(default=None, repr=False)
    mode: Optional[str] = None
    selectedWalletId: Optional[str] = None
    selectedMode: Optional[str] = None


class SelectWalletBody(BaseModel):
    balanceId: Optional[str] = None
    mode: str = 'PRACTICE'


class CompanionObservationBody(BaseModel):
    active: bool = True
    appPackage: Optional[str] = None
    mode: Optional[str] = None
    detectedBalance: Optional[float] = None
    detectedCurrency: Optional[str] = None
    source: Optional[str] = None
    deviceId: Optional[str] = None
    userId: Optional[str] = None
    accountId: Optional[str] = None
    ttlSeconds: float = Field(default=60.0, ge=5.0, le=180.0)


def _is_real_trading_enabled() -> bool:
    """Real-money IQ Option execution is blocked unconditionally regardless of environment variables."""
    return False


def _extract_available_wallets(
    client: Any,
    active_balance_id: Any = None,
    mode_verified: bool = False,
    confirmed_mode: str = 'UNVERIFIED',
) -> List[dict]:
    """Return normalized available PRACTICE and REAL wallets from the live authenticated broker session."""
    if client is None:
        return []
    raw_list: List[dict] = []
    api = getattr(client, 'api', None)
    if api is not None:
        raw_list = _get_balances_list(client, refresh=False)
        ib_cached = getattr(api, '_nt_internal_balances_raw', None)
        if isinstance(ib_cached, dict) and isinstance(ib_cached.get('msg'), list) and ib_cached['msg']:
            raw_list = _merge_balance_lists(raw_list, [b for b in ib_cached['msg'] if isinstance(b, dict)])
    elif hasattr(client, 'get_balances') and callable(client.get_balances):
        try:
            mock_bals = client.get_balances()
            if isinstance(mock_bals, list):
                raw_list = [b for b in mock_bals if isinstance(b, dict)]
            elif isinstance(mock_bals, dict) and isinstance(mock_bals.get('msg'), list):
                raw_list = [b for b in mock_bals['msg'] if isinstance(b, dict)]
        except Exception:
            raw_list = []

    wallets: List[dict] = []
    seen_ids: set = set()
    for b in raw_list:
        if not isinstance(b, dict):
            continue
        btype = _coerce_int(
            b.get('type')
            if b.get('type') is not None
            else (b.get('balance_type') if b.get('balance_type') is not None else b.get('balanceType'))
        )
        bid = _coerce_balance_id(
            b.get('id')
            if b.get('id') is not None
            else (b.get('balance_id') if b.get('balance_id') is not None else b.get('balanceId'))
        )
        if btype not in (1, 4) or bid is None:
            continue
        bid_str = str(bid)
        if bid_str in seen_ids:
            continue
        seen_ids.add(bid_str)
        w_mode = 'REAL' if btype == 1 else 'PRACTICE'
        amt = _parse_finite_float(
            b.get('amount')
            if b.get('amount') is not None
            else (b.get('balance') if b.get('balance') is not None else b.get('value'))
        )
        curr = str(b.get('currency') or b.get('curr') or 'USD').upper()
        is_active = bool(
            mode_verified
            and active_balance_id is not None
            and bid_str == str(active_balance_id)
            and confirmed_mode == w_mode
        )
        wallets.append({
            'balanceId': bid_str,
            'mode': w_mode,
            'currency': curr,
            'balance': amt,
            'isActive': is_active,
            'selectable': w_mode == 'PRACTICE',
            'executionAllowed': w_mode == 'PRACTICE',
        })
    wallets.sort(key=lambda w: (0 if w['mode'] == 'PRACTICE' else 1, w['currency'], w['balanceId']))
    return wallets


def _clear_companion_observation_state() -> None:
    global _companion_observation, _companion_match_diag
    with _state_lock:
        _companion_observation = None
        _companion_match_diag = None


def _set_companion_observation_state(body: CompanionObservationBody) -> dict:
    global _companion_observation
    pkg = (body.appPackage or '').strip().lower()
    raw_mode = (body.mode or '').strip().upper()
    if raw_mode == 'DEMO':
        raw_mode = 'PRACTICE'
    if not pkg:
        pkg = 'com.iqoption'
    is_iq_pkg = pkg.startswith('com.iqoption') or 'iqoption' in pkg
    valid_mode = raw_mode in ('PRACTICE', 'REAL')
    user_id = (body.userId or '').strip()[:120] or None
    device_id = (body.deviceId or '').strip()[:120] or None
    account_id = (body.accountId or '').strip()[:120] or None
    if not body.active or not is_iq_pkg or not valid_mode:
        with _state_lock:
            _companion_observation = None
        return {
            'accepted': False,
            'cleared': True,
            'mode': None,
            'reason': 'inactive_or_non_iq_or_unverified_mode',
        }
    now = time.time()
    ttl = max(5.0, min(180.0, float(body.ttlSeconds or 60.0)))
    incoming_bal = _parse_finite_float(body.detectedBalance)
    incoming_curr = str(body.detectedCurrency).strip().upper()[:8] if body.detectedCurrency else None

    with _state_lock:
        prior = dict(_companion_observation) if isinstance(_companion_observation, dict) else None
        effective_bal = incoming_bal
        effective_curr = incoming_curr
        if (
            effective_bal is None
            and prior is not None
            and float(prior.get('expiresAt') or 0.0) > now
            and prior.get('mode') == raw_mode
            and prior.get('sessionGeneration') == _session_generation
            and prior.get('userId') == user_id
            and prior.get('deviceId') == device_id
            and prior.get('accountId') == account_id
        ):
            effective_bal = _parse_finite_float(prior.get('detectedBalance'))
            if effective_curr is None:
                effective_curr = prior.get('detectedCurrency')

        obs = {
            'mode': raw_mode,
            'appPackage': pkg[:80],
            'source': (body.source or 'android_companion').strip()[:60] or 'android_companion',
            'detectedBalance': effective_bal,
            'detectedCurrency': effective_curr,
            'userId': user_id,
            'deviceId': device_id,
            'accountId': account_id,
            'observedAt': now,
            'expiresAt': now + ttl,
            'ttlSeconds': ttl,
            'sessionGeneration': _session_generation,
        }
        _companion_observation = obs
    return {
        'accepted': True,
        'cleared': False,
        'authenticatedSession': True,
        'mode': raw_mode,
        'detectedBalance': effective_bal,
        'detectedCurrency': effective_curr,
        'userId': user_id,
        'deviceId': device_id,
        'accountId': account_id,
        'expiresAt': obs['expiresAt'],
        'ttlSeconds': ttl,
    }


def _match_companion_observation_to_balances(bal_list: list) -> Tuple[Optional[str], Any, Optional[str], Optional[dict]]:
    """Return (mode, balance_id, currency, obs_meta) only when a non-expired companion observation uniquely matches a real broker wallet."""
    global _companion_observation, _companion_match_diag
    now = time.time()
    with _state_lock:
        obs = dict(_companion_observation) if isinstance(_companion_observation, dict) else None

    diag = {
        'hasObservation': obs is not None,
        'observationMode': obs.get('mode') if obs else None,
        'observationExpiresAt': obs.get('expiresAt') if obs else None,
        'userId': obs.get('userId') if obs else None,
        'deviceId': obs.get('deviceId') if obs else None,
        'accountId': obs.get('accountId') if obs else None,
        'balancesCount': len(bal_list) if isinstance(bal_list, list) else 0,
        'expectedBalanceType': None,
        'matchedBalanceType': None,
        'matchingWalletsCount': 0,
        'matchResult': 'REJECTED',
        'rejectionReason': None,
        'matchedBalanceId': None,
        'checkedAt': now,
    }

    if not obs:
        diag['rejectionReason'] = 'no_companion_observation'
        with _state_lock:
            _companion_match_diag = diag
        return (None, None, None, None)

    if obs.get('sessionGeneration') != _session_generation:
        diag['rejectionReason'] = 'stale_session_generation'
        with _state_lock:
            if isinstance(_companion_observation, dict) and _companion_observation.get('observedAt') == obs.get('observedAt'):
                _companion_observation = None
            _companion_match_diag = diag
        _invalidate_balance_cache()
        return (None, None, None, None)

    if float(obs.get('expiresAt') or 0.0) <= now:
        diag['rejectionReason'] = 'companion_observation_expired'
        with _state_lock:
            if isinstance(_companion_observation, dict) and _companion_observation.get('observedAt') == obs.get('observedAt'):
                _companion_observation = None
            _companion_match_diag = diag
        _invalidate_balance_cache()
        return (None, None, None, None)

    obs_mode = str(obs.get('mode') or '').upper()
    if obs_mode not in ('PRACTICE', 'REAL'):
        diag['rejectionReason'] = 'invalid_companion_mode'
        with _state_lock:
            _companion_match_diag = diag
        return (None, None, None, None)

    if not isinstance(bal_list, list) or not bal_list:
        diag['rejectionReason'] = 'no_broker_balances'
        with _state_lock:
            _companion_match_diag = diag
        return (None, None, None, None)

    expected_type = 1 if obs_mode == 'REAL' else 4
    diag['expectedBalanceType'] = expected_type

    matching = []
    for b in bal_list:
        if not isinstance(b, dict):
            continue
        btype = _coerce_int(
            b.get('type')
            if b.get('type') is not None
            else (b.get('balance_type') if b.get('balance_type') is not None else b.get('balanceType'))
        )
        bid = _coerce_balance_id(
            b.get('id')
            if b.get('id') is not None
            else (b.get('balance_id') if b.get('balance_id') is not None else b.get('balanceId'))
        )
        if btype == expected_type and bid is not None:
            matching.append(b)

    diag['matchingWalletsCount'] = len(matching)

    if len(matching) == 0:
        diag['rejectionReason'] = 'balance_type_not_found'
        with _state_lock:
            _companion_match_diag = diag
        return (None, None, None, None)

    if len(matching) == 1:
        chosen = matching[0]
        bid = _coerce_balance_id(
            chosen.get('id')
            if chosen.get('id') is not None
            else (chosen.get('balance_id') if chosen.get('balance_id') is not None else chosen.get('balanceId'))
        )
        curr = str(
            chosen.get('currency')
            if chosen.get('currency') is not None
            else (chosen.get('curr') if chosen.get('curr') is not None else obs.get('detectedCurrency') or 'USD')
        ).upper()
        diag['matchResult'] = 'SUCCESS'
        diag['rejectionReason'] = None
        diag['matchedBalanceType'] = expected_type
        diag['matchedBalanceId'] = bid
        with _state_lock:
            _companion_match_diag = diag
        return (obs_mode, bid, curr, obs)

    # Multiple wallets of same type: only verify if observed balance/currency uniquely disambiguates one
    if len(matching) > 1:
        if obs.get('detectedBalance') is None:
            diag['rejectionReason'] = 'multiple_matching_wallets_without_detected_balance'
            with _state_lock:
                _companion_match_diag = diag
            return (None, None, None, None)

        obs_bal = float(obs['detectedBalance'])
        obs_curr = obs.get('detectedCurrency')
        by_bal = []
        for b in matching:
            amt = _parse_finite_float(
                b.get('amount')
                if b.get('amount') is not None
                else (b.get('balance') if b.get('balance') is not None else b.get('value'))
            )
            curr_b = str(b.get('currency') or b.get('curr') or '').upper()
            if amt is not None and abs(amt - obs_bal) <= max(0.05, obs_bal * 0.001) and (not obs_curr or curr_b == obs_curr):
                by_bal.append(b)

        if len(by_bal) == 1:
            chosen = by_bal[0]
            bid = _coerce_balance_id(
                chosen.get('id')
                if chosen.get('id') is not None
                else (chosen.get('balance_id') if chosen.get('balance_id') is not None else chosen.get('balanceId'))
            )
            curr = str(
                chosen.get('currency')
                if chosen.get('currency') is not None
                else (chosen.get('curr') if chosen.get('curr') is not None else obs_curr or 'USD')
            ).upper()
            diag['matchResult'] = 'SUCCESS'
            diag['rejectionReason'] = None
            diag['matchedBalanceType'] = expected_type
            diag['matchedBalanceId'] = bid
            with _state_lock:
                _companion_match_diag = diag
            return (obs_mode, bid, curr, obs)
        else:
            diag['rejectionReason'] = 'detected_balance_ambiguous_or_mismatch'
            with _state_lock:
                _companion_match_diag = diag
            return (None, None, None, None)

    diag['rejectionReason'] = 'unknown_match_failure'
    with _state_lock:
        _companion_match_diag = diag
    return (None, None, None, None)


def _record_matches_active_wallet(rec: dict, confirmed_mode: str, active_balance_id: Any) -> bool:
    if str(rec.get('mode') or '').upper() != str(confirmed_mode or '').upper():
        return False
    rec_bid = rec.get('balanceId')
    if active_balance_id is not None and rec_bid is not None:
        return str(rec_bid) == str(active_balance_id)
    return True


def _item_matches_active_wallet(item: dict, confirmed_mode: str, active_balance_id: Any) -> bool:
    raw_event = item.get('raw_event') if isinstance(item.get('raw_event'), dict) else {}
    raw_bid = None
    for src in (item, raw_event):
        for key in ('balance_id', 'user_balance_id', 'balanceId'):
            if src.get(key) is not None:
                raw_bid = src.get(key)
                break
        if raw_bid is not None:
            break
    coerced_bid = _coerce_balance_id(raw_bid)
    if coerced_bid is not None and active_balance_id is not None and str(coerced_bid) != str(active_balance_id):
        return False
    raw_btype = _coerce_int(
        item.get('balance_type')
        if item.get('balance_type') is not None
        else (
            item.get('balanceType')
            if item.get('balanceType') is not None
            else (raw_event.get('balance_type') if raw_event.get('balance_type') is not None else raw_event.get('balanceType'))
        )
    )
    if raw_btype in (1, 4):
        expected_type = 1 if confirmed_mode == 'REAL' else 4
        if raw_btype != expected_type:
            return False
    return True


class OrderRequest(BaseModel):
    symbol: str = Field(..., min_length=3, max_length=25)
    direction: str = Field(..., min_length=3, max_length=6)
    amount: float = Field(..., gt=0, le=100000)
    expirySeconds: int = Field(default=60, ge=30, le=86400)
    instrumentType: str = Field(default='auto')
    expectedMode: Optional[str] = None
    idempotencyKey: Optional[str] = None

    @field_validator('symbol', mode='before')
    @classmethod
    def _clean_symbol(cls, v: Any) -> str:
        return str(v or '').strip().upper().replace('/', '')

    @field_validator('direction', mode='before')
    @classmethod
    def _clean_direction(cls, v: Any) -> str:
        raw = str(v or '').strip().upper()
        if raw in ('CALL', 'BUY'):
            return 'CALL'
        if raw in ('PUT', 'SELL'):
            return 'PUT'
        raise ValueError('direction must be CALL/BUY or PUT/SELL.')

    @field_validator('instrumentType', mode='before')
    @classmethod
    def _clean_instrument(cls, v: Any) -> str:
        raw = str(v or 'auto').strip().lower()
        return raw if raw in ('auto', 'binary', 'digital') else 'auto'


class ReconcilePendingOrderRequest(BaseModel):
    symbol: str = Field(..., min_length=3, max_length=25)
    direction: str = Field(..., min_length=3, max_length=6)
    amount: float = Field(..., gt=0, le=100000)
    submittedAt: Optional[str] = None
    idempotencyKey: Optional[str] = None
    expectedMode: Optional[str] = None
    includeClosed: bool = True

    @field_validator('symbol', mode='before')
    @classmethod
    def _clean_symbol(cls, v: Any) -> str:
        return str(v or '').strip().upper().replace('/', '')

    @field_validator('direction', mode='before')
    @classmethod
    def _clean_direction(cls, v: Any) -> str:
        raw = str(v or '').strip().upper()
        if raw in ('CALL', 'BUY'):
            return 'CALL'
        if raw in ('PUT', 'SELL'):
            return 'PUT'
        raise ValueError('direction must be CALL/BUY or PUT/SELL.')


def _normalize_mode(raw: Optional[str]) -> Optional[str]:
    if raw is None:
        return None
    val = str(raw).strip().upper()
    if not val:
        return None
    if val in ('AUTO', 'FOLLOW', 'ACTIVE'):
        return 'AUTO'
    if val in ('REAL', 'LIVE'):
        return 'REAL'
    if val in ('PRACTICE', 'DEMO'):
        return 'PRACTICE'
    raise HTTPException(400, f'Unsupported IQ Option account mode "{raw}". Expected AUTO, PRACTICE, or REAL.')


def _resolve_target_mode(
    explicit_mode: Optional[str] = None,
    x_iq_mode: Optional[str] = None,
    query_mode: Optional[str] = None,
) -> str:
    return (
        _normalize_mode(explicit_mode)
        or _normalize_mode(query_mode)
        or _normalize_mode(x_iq_mode)
        or 'AUTO'
    )


def _coerce_balance_id(raw_val: Any) -> Any:
    if raw_val is None or isinstance(raw_val, bool):
        return None
    if isinstance(raw_val, int):
        return raw_val
    if isinstance(raw_val, float) and math.isfinite(raw_val) and raw_val.is_integer():
        return int(raw_val)
    s = str(raw_val).strip()
    if not s:
        return None
    if s.isdigit():
        return int(s)
    return s


def _coerce_int(raw_val: Any) -> Optional[int]:
    if raw_val is None or isinstance(raw_val, bool):
        return None
    if isinstance(raw_val, int):
        return raw_val
    if isinstance(raw_val, float) and math.isfinite(raw_val) and raw_val.is_integer():
        return int(raw_val)
    s = str(raw_val).strip()
    if s and (s.isdigit() or (s.startswith('-') and s[1:].isdigit())):
        try:
            return int(s)
        except Exception:
            return None
    return None


_USER_SETTINGS_BALANCE_KEYS = (
    'balanceId',
    'balance_id',
    'activeBalanceId',
    'active_balance_id',
    'selectedBalanceId',
    'selected_balance_id',
    'currentBalanceId',
    'current_balance_id',
    'defaultBalanceId',
    'default_balance_id',
    'traderoomBalanceId',
    'traderoom_balance_id',
    'userBalanceId',
    'user_balance_id',
    'lastBalanceId',
    'last_balance_id',
    'walletId',
    'wallet_id',
    'activeWalletId',
    'active_wallet_id',
    'selectedWalletId',
    'selected_wallet_id',
    'activeAccountId',
    'active_account_id',
    'selectedAccountId',
    'selected_account_id',
)
_USER_SETTINGS_NESTED_BALANCE_OBJ_KEYS = (
    'balance',
    'activeBalance',
    'active_balance',
    'selectedBalance',
    'selected_balance',
    'wallet',
    'activeWallet',
    'active_wallet',
    'selectedWallet',
    'selected_wallet',
)
_USER_SETTINGS_MODE_KEYS = (
    'accountType',
    'account_type',
    'balanceType',
    'balance_type',
    'walletType',
    'wallet_type',
    'activeAccountType',
    'active_account_type',
    'selectedAccountType',
    'selected_account_type',
    'balanceMode',
    'balance_mode',
    'accountMode',
    'account_mode',
    'mode',
)
_USER_SETTINGS_ENVELOPE_KEYS = ('msg', 'result', 'data', 'payload', 'settings', 'configs', 'items', 'value', 'values', 'config')
_USER_SETTINGS_EVENT_NAMES = frozenset({
    'user-settings',
    'user-settings-changed',
    'user-settings-list',
    'settings',
    'settings-changed',
    'front.user-settings',
    'front.user-settings-changed',
})
_BALANCE_CHANGED_EVENT_NAMES = frozenset({
    'balance-changed',
    'internal-billing.balance-changed',
    'internal-billing.auth-balance-changed',
})
_NOISY_WS_TELEMETRY_EVENTS = frozenset({
    'heartbeat',
    'timeSync',
    'candle-generated',
    'candles',
    'quote-generated',
    'traders-mood-changed',
})
_ORDER_WS_EVENT_NAMES = frozenset({
    'option',
    'buyComplete',
    'buyV2_result',
    'digital-option-placed',
    'socket-option-opened',
    'position-changed',
    'portfolio.position-changed',
    'digital-options.position-changed',
    'option-opened',
    'option-closed',
    'binary-options.option-changed',
    'order-changed',
    'portfolio.order-changed',
    'order-placed-temp',
    'listInfoData',
})


def _is_truthy_flag(val: Any) -> bool:
    if val is True:
        return True
    if val is False or val is None:
        return False
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return val == 1
    if isinstance(val, str):
        return val.strip().lower() in ('true', '1', 'yes')
    return False


def _extract_balance_changed_signal(inner_msg: Any) -> Tuple[Any, Optional[int]]:
    """Extract (balance_id, wallet_type) from real IQ Option balance-changed / internal-billing balance-changed frames."""
    if not isinstance(inner_msg, dict):
        return (None, None)
    candidates: List[dict] = []
    for key in ('current_balance', 'balance', 'new_balance', 'currentBalance', 'newBalance'):
        obj = inner_msg.get(key)
        if isinstance(obj, dict):
            candidates.append(obj)
    candidates.append(inner_msg)
    for obj in candidates:
        cb_id = _coerce_balance_id(obj.get('id') if obj.get('id') is not None else obj.get('balance_id'))
        cb_type = _coerce_int(obj.get('type') if obj.get('type') is not None else obj.get('balance_type'))
        if cb_id is not None and cb_type in (1, 4):
            return (cb_id, cb_type)
    return (None, None)


def _record_ws_event_telemetry(api_obj: Any, raw_msg: dict) -> None:
    """Record strictly non-sensitive WebSocket event names and top-level key names (never values/secrets/IDs)."""
    msg_name = str(raw_msg.get('name') or 'unnamed')
    counts = getattr(api_obj, '_nt_ws_event_counts', None)
    if not isinstance(counts, dict):
        counts = {}
        api_obj._nt_ws_event_counts = counts
    if msg_name in counts or len(counts) < 60:
        counts[msg_name] = int(counts.get(msg_name, 0)) + 1

    if msg_name in _NOISY_WS_TELEMETRY_EVENTS:
        return
    recent = getattr(api_obj, '_nt_ws_recent_events', None)
    if not isinstance(recent, list):
        recent = []
        api_obj._nt_ws_recent_events = recent
    inner = raw_msg.get('msg')
    entry: Dict[str, Any] = {
        'name': msg_name,
        'status': raw_msg.get('status'),
        'hasRequestId': bool(raw_msg.get('request_id')),
        'msgType': type(inner).__name__,
    }
    if isinstance(inner, dict):
        entry['msgKeys'] = sorted(_sanitize_diag_key_name(k) for k in inner.keys())[:15]
    elif isinstance(inner, list):
        entry['msgLen'] = len(inner)
        if inner and isinstance(inner[0], dict):
            entry['itemKeys'] = sorted(_sanitize_diag_key_name(k) for k in inner[0].keys())[:15]
    recent.append(entry)
    if len(recent) > 25:
        del recent[:-25]


def _collect_ws_telemetry(api_obj: Any) -> dict:
    """Return a non-sensitive snapshot of received WebSocket event types, subscriptions, and frame key shapes."""
    if api_obj is None:
        return {}
    counts = getattr(api_obj, '_nt_ws_event_counts', None)
    recent = getattr(api_obj, '_nt_ws_recent_events', None)
    subs = getattr(api_obj, '_nt_subscriptions_sent', None)
    front_keys = getattr(api_obj, '_nt_front_frame_keys', None)
    return {
        'subscriptionsSent': list(subs) if isinstance(subs, list) else [],
        'eventsReceived': dict(sorted(counts.items())[:35]) if isinstance(counts, dict) else {},
        'recentEvents': list(recent[-15:]) if isinstance(recent, list) else [],
        'hasUserSettingsFrame': getattr(api_obj, '_nt_user_settings_msg', None) is not None,
        'hasBalanceChangedSignal': getattr(api_obj, '_nt_balance_changed_id', None) is not None,
        'hasProfileChangedSignal': getattr(api_obj, '_nt_profile_changed_at', None) is not None,
        'hasFrontFrame': getattr(api_obj, '_nt_front_frame_type', None) is not None,
        'frontMsgType': getattr(api_obj, '_nt_front_frame_type', None),
        'frontKeys': list(front_keys[:30]) if isinstance(front_keys, list) else [],
    }


def _sanitize_diag_key_name(raw_key: Any) -> str:
    s = str(raw_key)[:80]
    if s.isdigit() and len(s) >= 4:
        return '<numeric_id>'
    return s


def _coerce_explicit_wallet_mode(val: Any) -> Optional[str]:
    """Parse ONLY explicit REAL/PRACTICE wallet mode values (never guesses from 0, bools, or UI strings)."""
    if val is None or isinstance(val, (bool, dict, list, set, tuple)):
        return None
    if isinstance(val, (int, float)):
        if int(val) == val:
            iv = int(val)
            if iv == 1:
                return 'REAL'
            if iv == 4:
                return 'PRACTICE'
        return None
    if isinstance(val, str):
        s = val.strip().upper()
        if s in ('REAL', 'LIVE', '1'):
            return 'REAL'
        if s in ('PRACTICE', 'DEMO', '4'):
            return 'PRACTICE'
    return None


def _process_ws_frame(api_obj: Any, raw_msg: dict) -> None:
    """Process an incoming IQ Option WebSocket JSON frame for pending queries, live wallet events, and safe telemetry."""
    if api_obj is None or not isinstance(raw_msg, dict):
        return
    _record_ws_event_telemetry(api_obj, raw_msg)
    msg_name = str(raw_msg.get('name') or '')
    req_id = str(raw_msg.get('request_id') or '')
    inner_msg = raw_msg.get('msg')

    pending_ids = getattr(api_obj, '_nt_pending_req_ids', None)
    if req_id and isinstance(pending_ids, set) and req_id in pending_ids:
        # IQ Option sends {"name": "result", "msg": {"success": true}} as a transport ACK
        # BEFORE the actual async "user-settings" frame arrives. Do NOT let a success:true ACK
        # short-circuit waiting for the real response frame!
        is_success_ack = (
            msg_name == 'result'
            and isinstance(inner_msg, dict)
            and inner_msg.get('success') is True
        )
        if is_success_ack:
            ack_map = getattr(api_obj, '_nt_ws_acks', None)
            if not isinstance(ack_map, dict):
                ack_map = {}
                api_obj._nt_ws_acks = ack_map
            ack_map[req_id] = True
        else:
            resp_map = getattr(api_obj, '_nt_ws_responses', None)
            if not isinstance(resp_map, dict):
                resp_map = {}
                api_obj._nt_ws_responses = resp_map
            resp_map[req_id] = raw_msg

    if msg_name in _USER_SETTINGS_EVENT_NAMES:
        api_obj._nt_user_settings_msg = raw_msg
        api_obj._nt_user_settings_msg_at = time.time()
        ws_known_ids: Optional[set] = None
        raw_bals = getattr(api_obj, 'balances_raw', None)
        bal_entries = raw_bals.get('msg') if isinstance(raw_bals, dict) else None
        if not isinstance(bal_entries, list):
            prof_obj = getattr(api_obj, 'profile', None)
            prof_msg = getattr(prof_obj, 'msg', None) if prof_obj is not None else None
            if isinstance(prof_msg, dict) and isinstance(prof_msg.get('balances'), list):
                bal_entries = prof_msg.get('balances')
        if isinstance(bal_entries, list) and bal_entries:
            parsed_ids = {
                str(_coerce_balance_id(b.get('id')))
                for b in bal_entries
                if isinstance(b, dict) and _coerce_balance_id(b.get('id')) is not None
            }
            if parsed_ids:
                ws_known_ids = parsed_ids
        extracted_id, _sig_src, conflict_reason = _extract_wallet_signal_from_user_settings(
            raw_msg,
            balances=bal_entries if isinstance(bal_entries, list) else None,
            known_balance_ids=ws_known_ids if ws_known_ids is not None else set(),
        )
        if conflict_reason:
            api_obj._nt_user_settings_balance_id = None
            api_obj._nt_user_settings_conflict = conflict_reason
        elif extracted_id is not None:
            api_obj._nt_user_settings_balance_id = extracted_id
            api_obj._nt_user_settings_conflict = None
            api_obj._nt_user_settings_source = msg_name
            api_obj._nt_user_settings_at = time.time()
            # Keep cached balance invalid when user switches mode inside IQ Option
            _invalidate_balance_cache()
        _log_diag(
            logging.INFO,
            'ws_user_settings_frame',
            eventName=msg_name,
            status=raw_msg.get('status'),
            foundBalanceId=extracted_id is not None,
            conflictReason=conflict_reason,
            summary=_summarize_user_settings_response(raw_msg),
        )
    elif msg_name in _BALANCE_CHANGED_EVENT_NAMES:
        # Always invalidate cached balance on live balance-changed push
        _invalidate_balance_cache()
        cb_id, cb_type = _extract_balance_changed_signal(inner_msg)
        if cb_id is not None and cb_type in (1, 4):
            api_obj._nt_balance_changed_id = cb_id
            api_obj._nt_balance_changed_type = cb_type
            api_obj._nt_balance_changed_source = msg_name
            api_obj._nt_balance_changed_at = time.time()
        _log_diag(
            logging.INFO,
            'ws_balance_changed_frame',
            eventName=msg_name,
            walletType=cb_type,
            hasWalletSignal=cb_id is not None and cb_type in (1, 4),
            msgKeys=sorted(str(k) for k in inner_msg.keys())[:15] if isinstance(inner_msg, dict) else [],
        )
    elif msg_name in ('internal-billing.balances', 'balances'):
        if isinstance(inner_msg, list):
            api_obj._nt_internal_balances_raw = raw_msg
    elif msg_name == 'front':
        api_obj._nt_front_frame_type = type(inner_msg).__name__
        front_keys: List[str] = []
        if isinstance(inner_msg, dict):
            front_keys = sorted(_sanitize_diag_key_name(k) for k in inner_msg.keys())[:30]
        elif isinstance(inner_msg, list):
            front_keys = sorted(
                {
                    _sanitize_diag_key_name(k)
                    for item in inner_msg[:10]
                    if isinstance(item, dict)
                    for k in item.keys()
                }
            )[:30]
        api_obj._nt_front_frame_keys = front_keys
        _log_diag(
            logging.INFO,
            'ws_front_frame',
            msgType=api_obj._nt_front_frame_type,
            frontKeys=front_keys,
        )
    elif msg_name in ('profile-changed', 'profile'):
        _invalidate_balance_cache()
        if msg_name == 'profile-changed' and isinstance(inner_msg, dict):
            api_obj._nt_profile_changed_at = time.time()
            api_obj._nt_profile_changed_msg = inner_msg
            # Refresh profile.msg balances if profile-changed carries an updated balances array
            prof_obj = getattr(api_obj, 'profile', None)
            if prof_obj is not None and isinstance(getattr(prof_obj, 'msg', None), dict):
                if isinstance(inner_msg.get('balances'), list) and inner_msg['balances']:
                    prof_obj.msg['balances'] = inner_msg['balances']
            p_mode, p_bid, _p_curr = _extract_mode_from_profile(inner_msg)
            if p_mode in ('PRACTICE', 'REAL') and p_bid is not None:
                api_obj._nt_profile_active_id = p_bid
                api_obj._nt_profile_active_source = 'profile-changed'
                api_obj._nt_profile_active_at = time.time()
            _log_diag(
                logging.INFO,
                'ws_profile_changed_frame',
                msgKeys=sorted(str(k) for k in inner_msg.keys())[:20],
                resolvedMode=p_mode,
            )

    if msg_name in _ORDER_WS_EVENT_NAMES or (
        msg_name == 'result'
        and isinstance(inner_msg, dict)
        and (
            any(k in inner_msg for k in ('id', 'order_ids', 'option_id', 'external_id', 'position_id', 'message', 'reason'))
            or req_id == 'buy'
        )
    ):
        order_buf = getattr(api_obj, '_nt_recent_order_events', None)
        if not isinstance(order_buf, deque):
            order_buf = deque(maxlen=150)
            api_obj._nt_recent_order_events = order_buf
        order_buf.append({
            'name': msg_name,
            'request_id': req_id,
            'received_at': time.time(),
            'raw': raw_msg,
        })
        if isinstance(inner_msg, dict):
            has_id_field = any(
                inner_msg.get(k) is not None
                for k in ('id', 'external_id', 'option_id', 'order_id')
            ) or (
                isinstance(inner_msg.get('result'), dict)
                and inner_msg['result'].get('id') is not None
            ) or (
                isinstance(inner_msg.get('raw_event'), dict)
                and bool(inner_msg['raw_event'].get('order_ids'))
            )
            _log_diag(
                logging.INFO,
                'ws_order_event_captured',
                eventName=msg_name,
                status=raw_msg.get('status'),
                hasId=has_id_field,
                hasErrorMessage=bool(inner_msg.get('message') or inner_msg.get('error')),
                msgKeys=sorted(_sanitize_diag_key_name(k) for k in inner_msg.keys())[:20],
            )


_TRADEROOM_CONFIG_PRIORITY = (
    'traderoom_gl_common',
    'traderoom_common',
    'mobile_common',
    'traderoom_gl',
    'traderoom',
    'web_traderoom',
    'common',
    'account_settings',
)


def _extract_wallet_signal_from_user_settings(
    payload: Any,
    balances: Optional[List[dict]] = None,
    known_balance_ids: Optional[set] = None,
) -> Tuple[Any, Optional[str], Optional[str]]:
    """Conservatively resolve the active wallet balance_id from IQ Option user-settings payloads.
    Returns (balance_id, source_hint, conflict_reason).
    Rules:
      - Rejects broker error frames immediately.
      - Never inspects unrelated config buckets when known traderoom namespaces exist/are expected.
      - Accepts a wallet identifier ONLY if it matches a known balance ID in `known_balance_ids` / `balances`.
      - Accepts explicit REAL/PRACTICE mode fields ONLY when they uniquely identify ONE wallet of that type
        in `balances` AND zero conflicting ID/mode signals exist anywhere in the prioritized scopes.
      - Fails closed (returns None + conflict_reason) on conflicting IDs, conflicting modes, ID/mode mismatch,
        or unknown wallet ID values.
    """
    if payload is None or isinstance(payload, (bool, int, float, set, tuple)):
        return (None, None, None)

    if isinstance(payload, str):
        s = payload.strip()
        if not s or (not s.startswith('{') and not s.startswith('[')):
            return (None, None, None)
        try:
            payload = json.loads(s)
        except Exception:
            return (None, None, None)
        if not isinstance(payload, (dict, list)):
            return (None, None, None)

    # Reject broker error / rejected frames immediately
    if isinstance(payload, dict):
        top_status = _coerce_int(payload.get('status'))
        if top_status is not None and top_status >= 4000:
            return (None, None, None)
        if payload.get('isSuccessful') is False:
            return (None, None, None)
        top_msg = payload.get('msg')
        if payload.get('name') == 'result' and isinstance(top_msg, dict) and top_msg.get('success') is False:
            return (None, None, None)
        if isinstance(top_msg, dict) and top_msg.get('success') is False and 'configs' not in top_msg and 'result' not in top_msg:
            return (None, None, None)
        if payload.get('error') and 'configs' not in payload and 'config' not in payload:
            return (None, None, None)

    effective_known_ids: Optional[set] = None
    if known_balance_ids is not None:
        effective_known_ids = {str(x) for x in known_balance_ids}
    elif isinstance(balances, list):
        effective_known_ids = {
            str(_coerce_balance_id(b.get('id')))
            for b in balances
            if isinstance(b, dict) and _coerce_balance_id(b.get('id')) is not None
        }

    def _collect_scopes(node: Any, depth: int = 0) -> List[Any]:
        if depth > 8 or node is None or isinstance(node, (bool, int, float, set, tuple)):
            return []
        if isinstance(node, str):
            s = node.strip()
            if not s or (not s.startswith('{') and not s.startswith('[')):
                return []
            try:
                node = json.loads(s)
            except Exception:
                return []
            if not isinstance(node, (dict, list)):
                return []

        scopes: List[Any] = []
        if isinstance(node, dict):
            is_ws_or_configs_envelope = 'msg' in node or 'configs' in node or 'result' in node
            entry_name = (
                None
                if is_ws_or_configs_envelope
                else (node.get('name') or node.get('setting_name') or node.get('configName'))
            )
            if entry_name:
                if entry_name in _TRADEROOM_CONFIG_PRIORITY:
                    found_container = False
                    for container_key in ('config', 'data', 'value', 'values', 'settings'):
                        if container_key in node and node.get(container_key) is not None:
                            scopes.append(node.get(container_key))
                            found_container = True
                    if not found_container:
                        scopes.append(node)
                return scopes

            for pref_key in _TRADEROOM_CONFIG_PRIORITY:
                if pref_key in node and node.get(pref_key) is not None:
                    scopes.extend(_collect_scopes(node.get(pref_key), depth + 1))

            if 'configs' in node:
                cfgs = node.get('configs')
                if isinstance(cfgs, str):
                    s_cfgs = cfgs.strip()
                    if s_cfgs.startswith('{') or s_cfgs.startswith('['):
                        try:
                            cfgs = json.loads(s_cfgs)
                        except Exception:
                            cfgs = None
                if isinstance(cfgs, dict) and cfgs:
                    for pref_name in _TRADEROOM_CONFIG_PRIORITY:
                        if pref_name in cfgs:
                            scopes.extend(_collect_scopes(cfgs.get(pref_name), depth + 1))
                    if any(
                        k in cfgs
                        for k in (*_USER_SETTINGS_BALANCE_KEYS, *_USER_SETTINGS_NESTED_BALANCE_OBJ_KEYS, *_USER_SETTINGS_MODE_KEYS, 'config')
                    ):
                        scopes.append(cfgs)
                elif isinstance(cfgs, list) and cfgs:
                    scopes.extend(_collect_scopes(cfgs, depth + 1))
                return scopes

            has_envelope = False
            for env_key in ('msg', 'result', 'settings', 'data', 'payload', 'items', 'value', 'values'):
                if env_key in node and node.get(env_key) is not None:
                    has_envelope = True
                    scopes.extend(_collect_scopes(node.get(env_key), depth + 1))
            if has_envelope:
                return scopes

            if 'config' in node and node.get('config') is not None:
                scopes.append(node.get('config'))
                return scopes

            if any(
                k in node
                for k in (*_USER_SETTINGS_BALANCE_KEYS, *_USER_SETTINGS_NESTED_BALANCE_OBJ_KEYS, *_USER_SETTINGS_MODE_KEYS)
            ):
                scopes.append(node)
            return scopes

        if isinstance(node, list):
            if not node:
                return []
            named_items = [
                entry
                for entry in node
                if isinstance(entry, dict) and (entry.get('name') or entry.get('setting_name') or entry.get('configName'))
            ]
            if named_items:
                for pref_name in _TRADEROOM_CONFIG_PRIORITY:
                    matching = [
                        entry
                        for entry in named_items
                        if (entry.get('name') or entry.get('setting_name') or entry.get('configName')) == pref_name
                    ]
                    matching.sort(key=lambda e: _coerce_int(e.get('version')) or 0, reverse=True)
                    for entry in matching:
                        scopes.extend(_collect_scopes(entry, depth + 1))
                return scopes
            for entry in node:
                if isinstance(entry, (dict, list, str)):
                    scopes.extend(_collect_scopes(entry, depth + 1))
            return scopes

        return scopes

    valid_ids_ordered: List[Any] = []
    valid_id_strs: set = set()
    unknown_id_seen = False
    explicit_modes: set = set()

    def _record_candidate_id(raw_val: Any) -> None:
        nonlocal unknown_id_seen
        if raw_val is None:
            return
        if isinstance(raw_val, str) and not raw_val.strip():
            return
        if isinstance(raw_val, (bool, dict, list, set, tuple)):
            unknown_id_seen = True
            return
        norm = _coerce_balance_id(raw_val)
        if norm is None or (isinstance(norm, int) and norm <= 0):
            unknown_id_seen = True
            return
        if effective_known_ids is None or str(norm) not in effective_known_ids:
            unknown_id_seen = True
            return
        if str(norm) not in valid_id_strs:
            valid_id_strs.add(str(norm))
            valid_ids_ordered.append(norm)

    def _scan_scope(obj: Any, depth: int = 0) -> None:
        nonlocal unknown_id_seen
        if depth > 8 or obj is None or isinstance(obj, (bool, int, float, set, tuple)):
            return
        if isinstance(obj, str):
            s = obj.strip()
            if not s or (not s.startswith('{') and not s.startswith('[')):
                return
            try:
                obj = json.loads(s)
            except Exception:
                return
            if not isinstance(obj, (dict, list)):
                return
        if isinstance(obj, dict):
            entry_name = obj.get('name') or obj.get('setting_name') or obj.get('configName')
            if entry_name and entry_name not in _TRADEROOM_CONFIG_PRIORITY:
                return
            for key in _USER_SETTINGS_BALANCE_KEYS:
                if key in obj:
                    _record_candidate_id(obj.get(key))
            for obj_key in _USER_SETTINGS_NESTED_BALANCE_OBJ_KEYS:
                nested_obj = obj.get(obj_key)
                if isinstance(nested_obj, dict):
                    candidate = (
                        nested_obj.get('id')
                        if nested_obj.get('id') is not None
                        else nested_obj.get('balanceId')
                        if nested_obj.get('balanceId') is not None
                        else nested_obj.get('balance_id')
                        if nested_obj.get('balance_id') is not None
                        else nested_obj.get('walletId')
                        if nested_obj.get('walletId') is not None
                        else nested_obj.get('wallet_id')
                    )
                    if candidate is not None:
                        _record_candidate_id(candidate)
            for mkey in _USER_SETTINGS_MODE_KEYS:
                if mkey in obj:
                    m_val = _coerce_explicit_wallet_mode(obj.get(mkey))
                    if m_val is not None:
                        explicit_modes.add(m_val)
            for sub_key, sub_val in obj.items():
                if sub_key in _USER_SETTINGS_BALANCE_KEYS or sub_key in _USER_SETTINGS_MODE_KEYS:
                    continue
                if isinstance(sub_val, (dict, list, str)):
                    _scan_scope(sub_val, depth + 1)
        elif isinstance(obj, list):
            for item in obj:
                _scan_scope(item, depth + 1)

    scopes = _collect_scopes(payload, 0)
    if not scopes:
        return (None, None, None)

    for sc in scopes:
        _scan_scope(sc, 0)

    if unknown_id_seen:
        return (None, None, 'unknown_wallet_id')
    if len(valid_ids_ordered) > 1:
        return (None, None, 'conflicting_wallet_ids')
    if len(explicit_modes) > 1:
        return (None, None, 'conflicting_account_modes')
    if len(valid_ids_ordered) == 1:
        bid = valid_ids_ordered[0]
        if len(explicit_modes) == 1 and isinstance(balances, list) and balances:
            bid_mode, _, _ = _resolve_mode_from_balances(balances, bid)
            if bid_mode in ('PRACTICE', 'REAL') and bid_mode != next(iter(explicit_modes)):
                return (None, None, 'conflicting_id_and_mode')
        return (bid, 'wallet_id', None)
    if len(explicit_modes) == 1:
        explicit_mode = next(iter(explicit_modes))
        if not isinstance(balances, list) or not balances:
            return (None, None, 'mode_without_balances')
        expected_type = 1 if explicit_mode == 'REAL' else 4
        matching = [
            b
            for b in balances
            if isinstance(b, dict)
            and _coerce_int(b.get('type')) == expected_type
            and _coerce_balance_id(b.get('id')) is not None
            and (effective_known_ids is None or str(_coerce_balance_id(b.get('id'))) in effective_known_ids)
        ]
        if len(matching) == 1:
            return (_coerce_balance_id(matching[0].get('id')), 'explicit_mode', None)
        reason = 'mode_ambiguous_multiple_wallets' if len(matching) > 1 else 'mode_wallet_not_found'
        return (None, None, reason)

    return (None, None, None)


def _extract_balance_id_from_user_settings(
    payload: Any,
    known_balance_ids: Optional[set] = None,
    _depth: int = 0,
    balances: Optional[List[dict]] = None,
) -> Any:
    """Extract the user's verified traderoom balanceId from IQ Option user-settings / user-settings-changed."""
    bid, _src, _conflict = _extract_wallet_signal_from_user_settings(
        payload,
        balances=balances,
        known_balance_ids=known_balance_ids,
    )
    return bid


def _collect_sanitized_nested_keys(obj: Any, max_depth: int = 3, max_keys: int = 40) -> List[str]:
    """Collect sorted unique structural key paths from dicts/lists/JSON-strings. NEVER emits values or IDs."""
    keys_found: set = set()

    def _walk(node: Any, prefix: str, depth: int) -> None:
        if len(keys_found) >= max_keys or depth > max_depth or node is None:
            return
        if isinstance(node, str):
            s = node.strip()
            if len(s) >= 2 and (s.startswith('{') or s.startswith('[')):
                try:
                    node = json.loads(s)
                except Exception:
                    return
            else:
                return
        if isinstance(node, dict):
            for raw_k in sorted(node.keys(), key=lambda x: str(x)):
                if len(keys_found) >= max_keys:
                    break
                k_clean = _sanitize_diag_key_name(raw_k)
                path = f'{prefix}.{k_clean}' if prefix else k_clean
                keys_found.add(path)
                val = node.get(raw_k)
                if isinstance(val, (dict, list, str)):
                    _walk(val, path, depth + 1)
        elif isinstance(node, list):
            for item in node[:10]:
                if len(keys_found) >= max_keys:
                    break
                if isinstance(item, (dict, list, str)):
                    _walk(item, prefix, depth + 1)

    _walk(obj, '', 0)
    return sorted(keys_found)[:max_keys]


def _summarize_config_entry(name_hint: Optional[str], item: Any) -> dict:
    """Summarize a single user-settings config entry strictly by structure (names, versions, key names, types)."""
    if not isinstance(item, dict):
        parsed_type: Optional[str] = None
        if isinstance(item, str):
            s = item.strip()
            if s.startswith('{') or s.startswith('['):
                try:
                    parsed = json.loads(s)
                    parsed_type = type(parsed).__name__
                except Exception:
                    parsed_type = 'invalid_json'
            else:
                parsed_type = 'str'
        entry_out: Dict[str, Any] = {
            'name': str(name_hint)[:80] if name_hint else 'unnamed',
            'version': None,
            'entryKeys': [],
            'configType': type(item).__name__,
            'nestedKeys': _collect_sanitized_nested_keys(item) if isinstance(item, (list, str)) else [],
        }
        if parsed_type is not None:
            entry_out['parsedType'] = parsed_type
        return entry_out

    entry_name = item.get('name') or item.get('setting_name') or item.get('configName') or name_hint or 'unnamed'
    version_val = _coerce_int(item.get('version'))
    entry_keys = sorted(_sanitize_diag_key_name(k) for k in item.keys())[:25]

    cfg_container_key = None
    for candidate_key in ('config', 'data', 'value', 'values', 'settings'):
        if candidate_key in item:
            cfg_container_key = candidate_key
            break

    raw_cfg = item.get(cfg_container_key) if cfg_container_key is not None else None
    config_type = type(raw_cfg).__name__ if cfg_container_key is not None else 'absent'
    parsed_type = None
    if isinstance(raw_cfg, str):
        s_cfg = raw_cfg.strip()
        if s_cfg.startswith('{') or s_cfg.startswith('['):
            try:
                parsed_obj = json.loads(s_cfg)
                parsed_type = type(parsed_obj).__name__
            except Exception:
                parsed_type = 'invalid_json'
        else:
            parsed_type = 'str'

    if raw_cfg is not None:
        nested_keys = _collect_sanitized_nested_keys(raw_cfg)
    else:
        sub_obj = {k: v for k, v in item.items() if k not in ('name', 'setting_name', 'configName', 'version')}
        nested_keys = _collect_sanitized_nested_keys(sub_obj) if sub_obj else []

    out: Dict[str, Any] = {
        'name': str(entry_name)[:80],
        'version': version_val,
        'entryKeys': entry_keys,
        'configType': config_type,
        'nestedKeys': nested_keys,
    }
    if parsed_type is not None:
        out['parsedType'] = parsed_type
    return out


def _summarize_user_settings_response(resp: Any) -> dict:
    """Build a strictly non-sensitive structural summary of an IQ Option user-settings WS frame.
    NEVER includes balance IDs, balances, emails, tokens, or raw setting values — ONLY status & key names.
    """
    if not isinstance(resp, dict):
        return {'type': type(resp).__name__}
    summary: dict = {
        'name': str(resp.get('name') or ''),
        'status': resp.get('status'),
    }
    msg = resp.get('msg')
    summary['msgType'] = type(msg).__name__
    config_entries: List[dict] = []
    if isinstance(msg, dict):
        summary['msgKeys'] = sorted(_sanitize_diag_key_name(k) for k in msg.keys())[:20]
        if summary['name'] == 'result' and isinstance(msg.get('success'), bool):
            summary['resultSuccess'] = msg['success']
        status_int = _coerce_int(resp.get('status'))
        if status_int is not None and status_int >= 4000:
            err_hint = msg.get('code') or msg.get('message') or msg.get('error')
            if isinstance(err_hint, str) and err_hint.strip():
                summary['errorCode'] = _sanitize_error(err_hint.strip())[:100]
        config_names: List[str] = []
        config_keys_set: set = set()
        target_container = msg.get('result') if isinstance(msg.get('result'), (dict, list)) else msg
        if isinstance(target_container, dict):
            if 'configs' in target_container:
                cfgs = target_container.get('configs')
                summary['configsType'] = type(cfgs).__name__
                if isinstance(cfgs, (dict, list, str)):
                    summary['configsLen'] = len(cfgs)
                if isinstance(cfgs, str):
                    s_cfgs = cfgs.strip()
                    if s_cfgs.startswith('{') or s_cfgs.startswith('['):
                        try:
                            cfgs = json.loads(s_cfgs)
                        except Exception:
                            cfgs = None
                if isinstance(cfgs, dict):
                    config_names = sorted(str(k)[:80] for k in cfgs.keys())[:25]
                    for cfg_name, cfg_entry in sorted(cfgs.items(), key=lambda kv: str(kv[0]))[:25]:
                        config_entries.append(_summarize_config_entry(str(cfg_name), cfg_entry))
                    tr = cfgs.get('traderoom_gl_common')
                    if isinstance(tr, str):
                        try:
                            tr = json.loads(tr)
                        except Exception:
                            tr = None
                    if isinstance(tr, dict):
                        tr_cfg = tr.get('config') if 'config' in tr else tr
                        if isinstance(tr_cfg, str):
                            try:
                                tr_cfg = json.loads(tr_cfg)
                            except Exception:
                                tr_cfg = None
                        if isinstance(tr_cfg, dict):
                            config_keys_set.update(_sanitize_diag_key_name(k) for k in tr_cfg.keys())
                elif isinstance(cfgs, list):
                    raw_names: List[str] = []
                    for item in cfgs[:25]:
                        config_entries.append(_summarize_config_entry(None, item))
                        if isinstance(item, dict) and item.get('name'):
                            raw_names.append(str(item.get('name'))[:80])
                            if item.get('name') in _TRADEROOM_CONFIG_PRIORITY:
                                tr_cfg = item.get('config')
                                if isinstance(tr_cfg, str):
                                    try:
                                        tr_cfg = json.loads(tr_cfg)
                                    except Exception:
                                        tr_cfg = None
                                if isinstance(tr_cfg, dict) and tr_cfg:
                                    config_keys_set.update(_sanitize_diag_key_name(k) for k in tr_cfg.keys())
                    config_names = sorted(raw_names)
            elif 'config' in target_container:
                config_entries.append(_summarize_config_entry(target_container.get('name'), target_container))
                tr_cfg = target_container.get('config')
                if isinstance(tr_cfg, str):
                    try:
                        tr_cfg = json.loads(tr_cfg)
                    except Exception:
                        tr_cfg = None
                if isinstance(tr_cfg, dict):
                    config_keys_set.update(_sanitize_diag_key_name(k) for k in tr_cfg.keys())
            if target_container.get('name') and not config_names:
                config_names.append(str(target_container.get('name'))[:80])
        elif isinstance(target_container, list):
            summary['configsType'] = 'list'
            summary['configsLen'] = len(target_container)
            config_names = sorted(
                str(item.get('name'))[:80] for item in target_container[:25] if isinstance(item, dict) and item.get('name')
            )
            for item in target_container[:25]:
                config_entries.append(_summarize_config_entry(None, item))
        if config_names:
            summary['configNames'] = config_names
        if config_keys_set:
            summary['configKeys'] = sorted(config_keys_set)[:30]
    elif isinstance(msg, list):
        summary['msgLen'] = len(msg)
        summary['configsType'] = 'list'
        summary['configsLen'] = len(msg)
        names = sorted(str(item.get('name'))[:80] for item in msg[:25] if isinstance(item, dict) and item.get('name'))
        if names:
            summary['configNames'] = names
        for item in msg[:25]:
            config_entries.append(_summarize_config_entry(None, item))
    if config_entries:
        summary['configEntries'] = config_entries[:25]
    return summary


def _resolve_mode_from_balances(
    balances: Any,
    target_balance_id: Any,
) -> Tuple[Optional[str], Any, Optional[str]]:
    """Map a specific balance_id to ('PRACTICE' | 'REAL', balance_id, currency) using IQ Option's balances list."""
    norm_target = _coerce_balance_id(target_balance_id)
    if norm_target is None or not isinstance(balances, list):
        return (None, None, None)
    for bal in balances:
        if not isinstance(bal, dict):
            continue
        bid = _coerce_balance_id(bal.get('id'))
        if bid is not None and str(bid) == str(norm_target):
            btype = _coerce_int(bal.get('type'))
            curr = str(bal.get('currency') or 'USD').upper()
            if btype == 1:
                return ('REAL', bid, curr)
            if btype == 4:
                return ('PRACTICE', bid, curr)
    return (None, None, None)


def _get_balances_list(client: Any, refresh: bool = False, timeout_seconds: float = 2.5) -> List[dict]:
    """Return list of IQ Option balance dicts from live get-balances (when refreshing) or profile.msg."""
    api = getattr(client, 'api', None)
    if api is None:
        return []
    if refresh and hasattr(api, 'get_balances') and _is_client_alive(client):
        try:
            _reset_iq_global_locks()
            api.balances_raw = None
            _run_with_timeout(api.get_balances, min(timeout_seconds, 2.0), 'mode_get_balances')
            deadline = time.monotonic() + min(timeout_seconds, 2.5)
            while time.monotonic() < deadline:
                raw = getattr(api, 'balances_raw', None)
                if isinstance(raw, dict) and isinstance(raw.get('msg'), list):
                    return [b for b in raw['msg'] if isinstance(b, dict)]
                if not _is_client_alive(client):
                    break
                time.sleep(0.03)
        except Exception:
            pass
    raw_cached = getattr(api, 'balances_raw', None)
    if isinstance(raw_cached, dict) and isinstance(raw_cached.get('msg'), list) and raw_cached['msg']:
        return [b for b in raw_cached['msg'] if isinstance(b, dict)]
    profile_msg = getattr(getattr(api, 'profile', None), 'msg', None)
    if isinstance(profile_msg, dict) and isinstance(profile_msg.get('balances'), list):
        return [b for b in profile_msg['balances'] if isinstance(b, dict)]
    return []


def _query_internal_billing_balances(
    client: Any,
    timeout_seconds: float = 0.85,
) -> Tuple[List[dict], dict]:
    """Read-only WebSocket query for IQ Option internal-billing.get-balances.
    Captures richer balance item fields (such as active/selected flags) without mutating broker state.
    """
    diag: dict = {
        'checked': False,
        'status': None,
        'responseName': None,
        'count': 0,
        'itemKeys': [],
    }
    api = getattr(client, 'api', None)
    if api is None or not hasattr(api, 'send_websocket_request') or not _is_client_alive(client):
        return ([], diag)

    if not isinstance(getattr(api, '_nt_pending_req_ids', None), set):
        api._nt_pending_req_ids = set()
    if not isinstance(getattr(api, '_nt_ws_responses', None), dict):
        api._nt_ws_responses = {}
    if not isinstance(getattr(api, '_nt_ws_acks', None), dict):
        api._nt_ws_acks = {}

    diag['checked'] = True
    req_id = str((int(time.time() * 1000) % 1000000000) + 901)
    api._nt_pending_req_ids.add(req_id)
    api._nt_ws_acks.pop(req_id, None)
    payload = {
        'name': 'internal-billing.get-balances',
        'version': '1.0',
        'body': {'types_ids': [1, 4, 2], 'tournaments_statuses_ids': [3, 2]},
    }
    try:
        _run_with_timeout(
            lambda: api.send_websocket_request('sendMessage', payload, request_id=req_id),
            min(timeout_seconds, 0.85),
            'internal_billing_get_balances',
        )
        deadline = time.monotonic() + max(0.15, min(timeout_seconds, 1.0))
        got_resp = None
        while time.monotonic() < deadline:
            resp = api._nt_ws_responses.pop(req_id, None)
            if resp is not None:
                if (
                    isinstance(resp, dict)
                    and resp.get('name') == 'result'
                    and isinstance(resp.get('msg'), dict)
                    and resp['msg'].get('success') is True
                ):
                    api._nt_ws_acks[req_id] = True
                    time.sleep(0.02)
                    continue
                got_resp = resp
                break
            if not _is_client_alive(client):
                break
            time.sleep(0.025)

        if isinstance(got_resp, dict):
            diag['responseName'] = str(got_resp.get('name') or '')
            diag['status'] = got_resp.get('status')
            msg = got_resp.get('msg')
            items = msg if isinstance(msg, list) else (msg.get('balances') if isinstance(msg, dict) and isinstance(msg.get('balances'), list) else [])
            dict_items = [b for b in items if isinstance(b, dict)]
            diag['count'] = len(dict_items)
            diag['itemKeys'] = sorted({str(k) for b in dict_items[:4] for k in b.keys()})[:20]
            return (dict_items, diag)
    except Exception as exc:
        diag['error'] = type(exc).__name__
    finally:
        api._nt_pending_req_ids.discard(req_id)
        api._nt_ws_acks.pop(req_id, None)
    return ([], diag)


def _merge_balance_lists(primary: List[dict], secondary: List[dict]) -> List[dict]:
    """Merge non-empty balance entries by wallet ID so richer fields (e.g. active flags) are preserved."""
    if not secondary:
        return list(primary)
    if not primary:
        return list(secondary)
    merged_by_id: Dict[str, dict] = {}
    order: List[str] = []
    for entry in primary:
        if not isinstance(entry, dict):
            continue
        bid = _coerce_balance_id(entry.get('id'))
        if bid is None:
            continue
        k = str(bid)
        merged_by_id[k] = dict(entry)
        order.append(k)
    for entry in secondary:
        if not isinstance(entry, dict):
            continue
        bid = _coerce_balance_id(entry.get('id'))
        if bid is None:
            continue
        k = str(bid)
        if k in merged_by_id:
            combined = dict(merged_by_id[k])
            for field_k, field_v in entry.items():
                if field_v is not None:
                    combined[field_k] = field_v
            merged_by_id[k] = combined
        else:
            merged_by_id[k] = dict(entry)
            order.append(k)
    return [merged_by_id[k] for k in order]


def _query_user_settings_balance_id(
    client: Any,
    timeout_seconds: float = 3.0,
    known_balance_ids: Optional[set] = None,
    balances: Optional[List[dict]] = None,
) -> Tuple[Any, Optional[str], dict]:
    """Read-only WebSocket query for IQ Option's traderoom_gl_common / sibling namespaces.
    Tries versioned IQ Option get-user-settings and get-settings payloads, preserves all pending batch
    request_ids until the batch completes (so late async responses are never dropped), fast-fails on
    broker error status codes (>=4000), and records strictly non-sensitive structural diagnostics.
    NEVER calls set-user-settings or change_balance.
    """
    diag: dict = {
        'queried': False,
        'attempts': 0,
        'responseName': None,
        'responseStatus': None,
        'configsType': None,
        'configsLen': None,
        'matchedQuery': None,
        'foundBalanceId': False,
        'conflictDetected': False,
        'conflictReason': None,
        'configEntries': [],
        'attemptsSummary': [],
    }
    api = getattr(client, 'api', None)
    if api is None or not hasattr(api, 'send_websocket_request') or not _is_client_alive(client):
        return (None, None, diag)

    if not isinstance(getattr(api, '_nt_pending_req_ids', None), set):
        api._nt_pending_req_ids = set()
    if not isinstance(getattr(api, '_nt_ws_responses', None), dict):
        api._nt_ws_responses = {}
    if not isinstance(getattr(api, '_nt_ws_acks', None), dict):
        api._nt_ws_acks = {}

    queries: List[Tuple[str, dict]] = [
        ('all_user_settings_v2', {'name': 'get-user-settings', 'version': '2.0', 'body': {}}),
        (
            'traderoom_gl_common_configs_v2',
            {
                'name': 'get-user-settings',
                'version': '2.0',
                'body': {
                    'configs': [
                        {'name': 'traderoom_gl_common', 'version': 3},
                        {'name': 'traderoom_gl_common', 'version': 2},
                        {'name': 'traderoom_gl_common', 'version': 1},
                        {'name': 'traderoom_gl_common', 'version': 4},
                        {'name': 'traderoom_gl_common', 'version': 5},
                        {'name': 'traderoom_common', 'version': 1},
                        {'name': 'mobile_common', 'version': 1},
                    ]
                },
            },
        ),
        (
            'traderoom_gl_common_v6_to_10_configs_v2',
            {
                'name': 'get-user-settings',
                'version': '2.0',
                'body': {
                    'configs': [
                        {'name': 'traderoom_gl_common', 'version': 6},
                        {'name': 'traderoom_gl_common', 'version': 7},
                        {'name': 'traderoom_gl_common', 'version': 8},
                        {'name': 'traderoom_gl_common', 'version': 9},
                        {'name': 'traderoom_gl_common', 'version': 10},
                        {'name': 'traderoom_gl_common'},
                    ]
                },
            },
        ),
        (
            'traderoom_alt_namespaces_configs_v2',
            {
                'name': 'get-user-settings',
                'version': '2.0',
                'body': {
                    'configs': [
                        {'name': 'traderoom_common', 'version': 2},
                        {'name': 'traderoom_common', 'version': 3},
                        {'name': 'mobile_common', 'version': 2},
                        {'name': 'mobile_common', 'version': 3},
                        {'name': 'traderoom_gl', 'version': 1},
                        {'name': 'traderoom_gl', 'version': 2},
                        {'name': 'traderoom_gl', 'version': 3},
                        {'name': 'traderoom', 'version': 1},
                        {'name': 'web_traderoom', 'version': 1},
                        {'name': 'common', 'version': 1},
                        {'name': 'account_settings', 'version': 1},
                    ]
                },
            },
        ),
        ('traderoom_gl_common_v3_api_v2', {'name': 'get-user-settings', 'version': '2.0', 'body': {'name': 'traderoom_gl_common', 'version': 3}}),
        ('traderoom_gl_common_v2_api_v2', {'name': 'get-user-settings', 'version': '2.0', 'body': {'name': 'traderoom_gl_common', 'version': 2}}),
        ('traderoom_gl_common_v1_api_v2', {'name': 'get-user-settings', 'version': '2.0', 'body': {'name': 'traderoom_gl_common', 'version': 1}}),
        ('traderoom_gl_common_v4_api_v2', {'name': 'get-user-settings', 'version': '2.0', 'body': {'name': 'traderoom_gl_common', 'version': 4}}),
        ('traderoom_gl_common_v5_api_v2', {'name': 'get-user-settings', 'version': '2.0', 'body': {'name': 'traderoom_gl_common', 'version': 5}}),
        ('traderoom_gl_common_api_v2', {'name': 'get-user-settings', 'version': '2.0', 'body': {'name': 'traderoom_gl_common'}}),
        ('names_traderoom_api_v2', {'name': 'get-user-settings', 'version': '2.0', 'body': {'names': ['traderoom_gl_common', 'traderoom_common', 'mobile_common']}}),
        ('traderoom_gl_common_v3', {'name': 'get-user-settings', 'version': '1.0', 'body': {'name': 'traderoom_gl_common', 'version': 3}}),
        ('traderoom_gl_common_v2', {'name': 'get-user-settings', 'version': '1.0', 'body': {'name': 'traderoom_gl_common', 'version': 2}}),
        ('traderoom_gl_common_v1', {'name': 'get-user-settings', 'version': '1.0', 'body': {'name': 'traderoom_gl_common', 'version': 1}}),
        ('traderoom_gl_common_v4', {'name': 'get-user-settings', 'version': '1.0', 'body': {'name': 'traderoom_gl_common', 'version': 4}}),
        ('traderoom_gl_common_v5', {'name': 'get-user-settings', 'version': '1.0', 'body': {'name': 'traderoom_gl_common', 'version': 5}}),
        ('traderoom_gl_common', {'name': 'get-user-settings', 'version': '1.0', 'body': {'name': 'traderoom_gl_common'}}),
        ('traderoom_gl_common_configs', {'name': 'get-user-settings', 'version': '1.0', 'body': {'configs': [{'name': 'traderoom_gl_common', 'version': 3}, {'name': 'traderoom_gl_common', 'version': 1}]}}),
        ('all_user_settings_v1', {'name': 'get-user-settings', 'version': '1.0', 'body': {}}),
        ('get_settings_traderoom', {'name': 'get-settings', 'version': '1.0', 'body': {'name': 'traderoom_gl_common'}}),
        ('get_settings_all', {'name': 'get-settings', 'version': '1.0', 'body': {}}),
        ('user_settings_ns', {'name': 'user-settings.get-user-settings', 'version': '1.0', 'body': {'name': 'traderoom_gl_common'}}),
        ('traderoom_common_v1', {'name': 'get-user-settings', 'version': '1.0', 'body': {'name': 'traderoom_common', 'version': 1}}),
        ('mobile_common_v1', {'name': 'get-user-settings', 'version': '1.0', 'body': {'name': 'mobile_common', 'version': 1}}),
        ('names_traderoom', {'name': 'get-user-settings', 'version': '1.0', 'body': {'names': ['traderoom_gl_common', 'traderoom_common', 'mobile_common']}}),
    ]
    total_deadline = time.monotonic() + max(1.0, min(timeout_seconds, 5.5))
    base_step_budget = 0.65
    ack_extended_budget = 1.2
    req_base = int(time.time() * 1000) % 1000000000
    batch_started_at = time.time()
    batch_req_labels: Dict[str, str] = {}
    seen_entry_sigs: Dict[Tuple[str, Optional[int]], dict] = {}

    def _merge_diag_config_entries(summary: dict) -> None:
        entries = summary.get('configEntries')
        if not isinstance(entries, list):
            return
        for ent in entries:
            if not isinstance(ent, dict):
                continue
            sig = (str(ent.get('name') or 'unnamed'), ent.get('version'))
            existing = seen_entry_sigs.get(sig)
            if existing is None or (len(ent.get('nestedKeys') or []) > len(existing.get('nestedKeys') or [])):
                seen_entry_sigs[sig] = ent
        diag['configEntries'] = list(seen_entry_sigs.values())[:25]

    def _evaluate_response(resp_obj: dict, q_label: str) -> Tuple[Any, Optional[str]]:
        bal_id, sig_src, conflict_reason = _extract_wallet_signal_from_user_settings(
            resp_obj,
            balances=balances,
            known_balance_ids=known_balance_ids,
        )
        if conflict_reason in (
            'conflicting_wallet_ids',
            'conflicting_account_modes',
            'conflicting_id_and_mode',
            'unknown_wallet_id',
            'mode_ambiguous_multiple_wallets',
        ):
            diag['conflictDetected'] = True
            diag['conflictReason'] = conflict_reason
            diag['matchedQuery'] = q_label
            api._nt_user_settings_balance_id = None
            api._nt_user_settings_conflict = conflict_reason
            return (None, None)
        if bal_id is not None:
            resolved_src = 'user_settings_mode' if sig_src == 'explicit_mode' else 'user_settings'
            api._nt_user_settings_balance_id = bal_id
            api._nt_user_settings_conflict = None
            api._nt_user_settings_source = resolved_src
            api._nt_user_settings_at = time.time()
            diag['foundBalanceId'] = True
            diag['matchedQuery'] = q_label
            return (bal_id, resolved_src)
        return (None, None)

    def _inspect_late_batch_responses() -> Tuple[Any, Optional[str]]:
        for prev_rid, prev_label in list(batch_req_labels.items()):
            late_resp = api._nt_ws_responses.pop(prev_rid, None)
            if late_resp is None:
                continue
            if (
                isinstance(late_resp, dict)
                and late_resp.get('name') == 'result'
                and isinstance(late_resp.get('msg'), dict)
                and late_resp['msg'].get('success') is True
            ):
                api._nt_ws_acks[prev_rid] = True
                continue
            diag['responseName'] = str(late_resp.get('name') or '')
            diag['responseStatus'] = late_resp.get('status')
            summary = _summarize_user_settings_response(late_resp)
            summary['query'] = prev_label
            summary['lateResponse'] = True
            if 'configsType' in summary:
                diag['configsType'] = summary.get('configsType')
                diag['configsLen'] = summary.get('configsLen')
            _merge_diag_config_entries(summary)
            diag['attemptsSummary'].append(summary)
            late_bal_id, late_src = _evaluate_response(late_resp, prev_label)
            if late_bal_id is not None or diag.get('conflictDetected'):
                return (late_bal_id, late_src)
        return (None, None)

    try:
        for idx, (label, msg_payload) in enumerate(queries):
            # Check whether an earlier query in this batch received a late async response
            late_id, late_src = _inspect_late_batch_responses()
            if late_id is not None or diag.get('conflictDetected'):
                return (late_id, late_src, diag)
            if not _is_client_alive(client) or time.monotonic() >= total_deadline:
                break
            diag['queried'] = True
            diag['attempts'] = idx + 1
            req_id = str(req_base + idx + 1)
            batch_req_labels[req_id] = label
            api._nt_pending_req_ids.add(req_id)
            api._nt_ws_acks.pop(req_id, None)
            before_unsolicited_at = float(getattr(api, '_nt_user_settings_msg_at', 0.0) or 0.0)
            try:
                _run_with_timeout(
                    lambda p=msg_payload, rid=req_id: api.send_websocket_request('sendMessage', p, request_id=rid),
                    min(base_step_budget, 1.0),
                    'get_user_settings',
                )
                step_started = time.monotonic()
                step_deadline = min(total_deadline, step_started + base_step_budget)
                got_resp = None
                matched_label = label
                while time.monotonic() < step_deadline:
                    resp = api._nt_ws_responses.pop(req_id, None)
                    if resp is not None:
                        # Guard in case a mock or direct writer inserted a result: {success: true} ACK
                        if (
                            isinstance(resp, dict)
                            and resp.get('name') == 'result'
                            and isinstance(resp.get('msg'), dict)
                            and resp['msg'].get('success') is True
                        ):
                            api._nt_ws_acks[req_id] = True
                            step_deadline = min(total_deadline, max(step_deadline, step_started + ack_extended_budget))
                            time.sleep(0.02)
                            continue
                        got_resp = resp
                        break
                    # If ACK arrived via _process_ws_frame, extend wait window for the async user-settings frame
                    if api._nt_ws_acks.get(req_id):
                        step_deadline = min(total_deadline, max(step_deadline, step_started + ack_extended_budget))
                    # Check if a prior query in this batch delivered its response while waiting
                    late_id, late_src = _inspect_late_batch_responses()
                    if late_id is not None or diag.get('conflictDetected'):
                        return (late_id, late_src, diag)
                    # Fallback if broker replied with a user-settings frame (with or without echoing request_id)
                    latest_at = float(getattr(api, '_nt_user_settings_msg_at', 0.0) or 0.0)
                    if latest_at > before_unsolicited_at:
                        latest_frame = getattr(api, '_nt_user_settings_msg', None)
                        if isinstance(latest_frame, dict):
                            frame_rid = str(latest_frame.get('request_id') or '')
                            if not frame_rid or frame_rid == req_id or frame_rid in batch_req_labels:
                                got_resp = latest_frame
                                if frame_rid in batch_req_labels:
                                    matched_label = batch_req_labels[frame_rid]
                                break
                    if not _is_client_alive(client):
                        break
                    time.sleep(0.025)

                ack_seen = bool(api._nt_ws_acks.pop(req_id, False))
                if got_resp is not None:
                    diag['responseName'] = str(got_resp.get('name') or '')
                    diag['responseStatus'] = got_resp.get('status')
                    summary = _summarize_user_settings_response(got_resp)
                    summary['query'] = matched_label
                    if ack_seen:
                        summary['ackReceived'] = True
                    if 'configsType' in summary:
                        diag['configsType'] = summary.get('configsType')
                        diag['configsLen'] = summary.get('configsLen')
                    _merge_diag_config_entries(summary)
                    diag['attemptsSummary'].append(summary)
                    bal_id, resolved_src = _evaluate_response(got_resp, matched_label)
                    if diag.get('conflictDetected'):
                        return (None, None, diag)
                    if bal_id is not None:
                        return (bal_id, resolved_src, diag)
                else:
                    entry = {'query': label, 'timedOut': True}
                    if ack_seen:
                        entry['ackReceived'] = True
                    diag['attemptsSummary'].append(entry)
            except Exception as exc:
                diag['attemptsSummary'].append({'query': label, 'error': type(exc).__name__})

        # Final drain for any late async response from earlier queries in this batch
        late_id, late_src = _inspect_late_batch_responses()
        if late_id is not None or diag.get('conflictDetected'):
            return (late_id, late_src, diag)
        # Also check if a live user-settings push updated api._nt_user_settings_balance_id during this batch
        if float(getattr(api, '_nt_user_settings_at', 0.0) or 0.0) > batch_started_at:
            pushed_id = _coerce_balance_id(getattr(api, '_nt_user_settings_balance_id', None))
            if pushed_id is not None and (known_balance_ids is not None and str(pushed_id) in known_balance_ids):
                diag['foundBalanceId'] = True
                diag['matchedQuery'] = str(getattr(api, '_nt_user_settings_source', None) or 'user_settings_async')
                return (pushed_id, str(getattr(api, '_nt_user_settings_source', None) or 'user_settings'), diag)
    finally:
        for rid in batch_req_labels:
            api._nt_pending_req_ids.discard(rid)
            api._nt_ws_acks.pop(rid, None)

    return (None, None, diag)


def _query_http_getprofile(client: Any, timeout_seconds: float = 1.5) -> Optional[dict]:
    """Read-only HTTP /api/getprofile cross-check using the already-authenticated session.
    NEVER alters broker state and NEVER assumes REAL on dual-wallet accounts.
    """
    api = getattr(client, 'api', None)
    if api is None or not hasattr(api, 'getprofile') or not callable(api.getprofile):
        return None
    try:
        resp = _run_with_timeout(api.getprofile, min(timeout_seconds, 2.0), 'http_getprofile')
        if resp is None:
            return None
        data = resp.json() if hasattr(resp, 'json') and callable(resp.json) else resp
        if isinstance(data, dict):
            result = data.get('result')
            if isinstance(result, dict):
                return result
            if 'balance_type' in data or 'balance_id' in data or 'balances' in data:
                return data
    except Exception:
        return None
    return None


def _sync_local_balance_id(client: Any, verified_balance_id: Any) -> None:
    """Align local iqoptionapi global_value.balance_id with the verified active balance_id from IQ Option.
    NEVER calls client.change_balance() or set_user_settings() on IQ Option.
    """
    norm_id = _coerce_balance_id(verified_balance_id)
    if norm_id is None:
        return
    try:
        import iqoptionapi.global_value as global_value
        prev_id = getattr(global_value, 'balance_id', None)
        global_value.balance_id = norm_id
        api_obj = getattr(client, 'api', None)
        last_sub_id = getattr(api_obj, '_nt_pos_sub_balance_id', None) if api_obj is not None else prev_id
        if (prev_id != norm_id or str(last_sub_id) != str(norm_id)) and client is not None:
            if hasattr(client, 'position_change_all'):
                try:
                    if prev_id is not None and str(prev_id) != str(norm_id):
                        client.position_change_all('unsubscribeMessage', prev_id)
                    client.position_change_all('subscribeMessage', norm_id)
                    if api_obj is not None:
                        api_obj._nt_pos_sub_balance_id = norm_id
                except Exception:
                    pass
            if hasattr(client, 'order_changed_all'):
                try:
                    client.order_changed_all('subscribeMessage')
                except Exception:
                    pass
    except Exception:
        pass


def _extract_mode_from_profile(profile_msg: Any) -> Tuple[Optional[str], Any, Optional[str]]:
    """Inspect IQ Option profile payload conservatively.
    IMPORTANT: IQ Option's WebSocket `profile` message often returns legacy `balance_type: 1` (REAL) or `0` and
    the primary REAL `balance_id` EVEN WHEN the user has switched to PRACTICE inside IQ Option's traderoom.
    Therefore, on a dual-wallet account (both REAL type=1 and PRACTICE type=4 present), this function
    NEVER assumes REAL from legacy profile fields alone — it only returns a mode when unambiguous:
      1. Exactly one balance entry has an explicit `is_active` / `active` / `is_selected` / `selected` / `is_current` / `current` truthy flag.
      2. Profile explicitly carries a dedicated active wallet key (`active_balance_id`, `selected_balance_id`, `current_balance_id`).
      3. The account has ONLY a single wallet type (only PRACTICE or only REAL).
      4. Profile explicitly indicates PRACTICE (balance_type == 4, balance_id -> type 4, or is_demo == True).
    Otherwise returns (None, None, None) so _detect_balance_mode() requires live user-settings verification.
    """
    if not isinstance(profile_msg, dict):
        return (None, None, None)

    balances = profile_msg.get('balances')
    bal_list = [b for b in balances if isinstance(b, dict)] if isinstance(balances, list) else []

    # 1. Explicit active balance flag on exactly one balance entry (supports bool True, int 1, str 'true'/'1')
    active_entries = [
        b
        for b in bal_list
        if any(_is_truthy_flag(b.get(flag)) for flag in ('is_active', 'active', 'is_selected', 'selected', 'is_current', 'current'))
    ]
    if len(active_entries) == 1:
        b = active_entries[0]
        btype = _coerce_int(b.get('type'))
        curr = str(b.get('currency') or 'USD').upper()
        if btype == 1:
            return ('REAL', _coerce_balance_id(b.get('id')), curr)
        if btype == 4:
            return ('PRACTICE', _coerce_balance_id(b.get('id')), curr)

    # 1b. Dedicated explicit active balance ID key on profile (distinct from legacy profile_msg['balance_id'])
    if bal_list:
        for active_key in ('active_balance_id', 'selected_balance_id', 'current_balance_id', 'activeBalanceId', 'selectedBalanceId', 'currentBalanceId'):
            explicit_bid = _coerce_balance_id(profile_msg.get(active_key))
            if explicit_bid is not None:
                m, bid, curr = _resolve_mode_from_balances(bal_list, explicit_bid)
                if m in ('PRACTICE', 'REAL') and bid is not None:
                    return (m, bid, curr)

    real_entries = [b for b in bal_list if _coerce_int(b.get('type')) == 1]
    practice_entries = [b for b in bal_list if _coerce_int(b.get('type')) == 4]

    # 2. Single-wallet account (unambiguous)
    if practice_entries and not real_entries:
        b = practice_entries[0]
        return ('PRACTICE', _coerce_balance_id(b.get('id')), str(b.get('currency') or 'USD').upper())
    if real_entries and not practice_entries:
        b = real_entries[0]
        return ('REAL', _coerce_balance_id(b.get('id')), str(b.get('currency') or 'USD').upper())

    # 3. Explicit PRACTICE signal in profile (safe — never assumes REAL)
    prof_bal_id = _coerce_balance_id(profile_msg.get('balance_id'))
    if prof_bal_id is not None and bal_list:
        m, bid, curr = _resolve_mode_from_balances(bal_list, prof_bal_id)
        if m == 'PRACTICE':
            return ('PRACTICE', bid, curr)

    bal_type = _coerce_int(profile_msg.get('balance_type'))
    if bal_type == 4 or _is_truthy_flag(profile_msg.get('is_demo')):
        if practice_entries:
            b = practice_entries[0]
            return ('PRACTICE', _coerce_balance_id(b.get('id')), str(b.get('currency') or 'USD').upper())
        return ('PRACTICE', prof_bal_id, str(profile_msg.get('currency') or 'USD').upper())

    # 4. Dual-wallet account with legacy balance_type == 1 or 0: AMBIGUOUS — do NOT assume REAL or PRACTICE!
    if real_entries and practice_entries:
        return (None, None, None)

    # 5. Profile without balances array: only trust explicit PRACTICE; never assume REAL without balances list
    return (None, None, None)


def _resolve_mock_client_balance_id(client: Any, mode: str) -> Any:
    """Resolve dynamic balance_id from a non-iqoptionapi test/mock client without hard-coding IDs."""
    for attr in ('get_active_balance_id', 'get_balance_id'):
        fn = getattr(client, attr, None)
        if callable(fn):
            try:
                bid = _coerce_balance_id(fn())
                if bid is not None:
                    return bid
            except Exception:
                pass
    for attr in ('active_balance_id', 'balance_id'):
        bid = _coerce_balance_id(getattr(client, attr, None))
        if bid is not None:
            return bid
    get_bals = getattr(client, 'get_balances', None)
    if callable(get_bals):
        try:
            bals = get_bals()
            expected_type = 1 if mode == 'REAL' else 4
            if isinstance(bals, list):
                for entry in bals:
                    if isinstance(entry, dict) and _coerce_int(entry.get('type')) == expected_type:
                        bid = _coerce_balance_id(entry.get('id'))
                        if bid is not None:
                            return bid
        except Exception:
            pass
    return None


def _select_live_ws_balance_signal(api: Any) -> Tuple[Any, Optional[str], float]:
    """Return the freshest live WS active balance_id signal across user-settings, balance-changed, and profile-changed."""
    candidates: List[Tuple[float, Any, str]] = []

    us_id = _coerce_balance_id(getattr(api, '_nt_user_settings_balance_id', None))
    us_src = getattr(api, '_nt_user_settings_source', None) or 'user_settings'
    us_at = float(getattr(api, '_nt_user_settings_at', 0.0) or 0.0)
    if us_id is not None:
        candidates.append((us_at, us_id, str(us_src)))

    bc_id = _coerce_balance_id(getattr(api, '_nt_balance_changed_id', None))
    bc_src = getattr(api, '_nt_balance_changed_source', None) or 'balance-changed'
    bc_at = float(getattr(api, '_nt_balance_changed_at', 0.0) or 0.0)
    if bc_id is not None:
        candidates.append((bc_at, bc_id, str(bc_src)))

    pc_id = _coerce_balance_id(getattr(api, '_nt_profile_active_id', None))
    pc_src = getattr(api, '_nt_profile_active_source', None) or 'profile-changed'
    pc_at = float(getattr(api, '_nt_profile_active_at', 0.0) or 0.0)
    if pc_id is not None:
        candidates.append((pc_at, pc_id, str(pc_src)))

    if not candidates:
        return (None, None, 0.0)
    # Pick freshest timestamp; on ties, prefer user_settings/balance-changed deterministically
    candidates.sort(key=lambda item: item[0], reverse=True)
    best_at, best_id, best_src = candidates[0]
    return (best_id, best_src, best_at)


def _clear_unverified_account_state(reason: str, diag: Optional[dict] = None) -> Tuple[str, bool]:
    """Fail closed when account identity or account type cannot be verified.
    Clears active balance ID and invalidates cached balances so the previous account is NEVER treated as active.
    """
    global _confirmed_mode, _mode_verified, _broker_wallet_confirmed, _active_balance_id, _mode_detection_diag, _last_error
    _confirmed_mode = 'UNVERIFIED'
    _mode_verified = False
    _broker_wallet_confirmed = False
    _active_balance_id = None
    _invalidate_balance_cache()
    try:
        import iqoptionapi.global_value as _gv_clear
        _gv_clear.balance_id = None
    except Exception:
        pass
    if diag is not None:
        _mode_detection_diag = diag
    _last_error = reason
    _log_diag(
        logging.WARNING,
        'wallet_verification_failed',
        reason=reason,
        connectStage=_last_connect_stage,
        failureCode=diag.get('verificationFailureReason') if isinstance(diag, dict) else None,
        availableModes=diag.get('availableModes') if isinstance(diag, dict) else None,
        profileDiag=diag.get('profileDiag') if isinstance(diag, dict) else None,
        userSettingsAttempts=diag.get('userSettingsAttempts') if isinstance(diag, dict) else None,
        wsTelemetry=diag.get('wsTelemetry') if isinstance(diag, dict) else None,
    )
    return ('UNVERIFIED', False)


def _apply_explicit_practice_wallet_selection(
    client: Any,
    balance_id: Optional[str] = None,
    mode: str = 'PRACTICE',
) -> Tuple[Any, str, float, str, List[dict]]:
    """Explicitly bind the session to a user-selected PRACTICE wallet ID and re-verify against live broker balances."""
    global _confirmed_mode, _mode_verified, _broker_wallet_confirmed, _active_balance_id, _active_currency
    global _user_selected_balance_id, _user_selected_mode, _user_selected_at, _mode_detection_diag, _last_error

    norm_req_mode = _normalize_mode(mode) or 'PRACTICE'
    if norm_req_mode == 'REAL':
        raise HTTPException(
            403,
            'Real-money wallet selection and trading are disabled unconditionally. Select a PRACTICE wallet.',
        )
    if norm_req_mode != 'PRACTICE':
        raise HTTPException(400, f'Explicit wallet selection only supports PRACTICE mode (received {mode}).')

    if client is None or not _is_client_alive(client):
        raise HTTPException(409, 'IQ Option broker session is not authenticated.')

    api = getattr(client, 'api', None)
    norm_requested_bid = _coerce_balance_id(balance_id) if balance_id is not None and str(balance_id).strip() else None

    if api is not None:
        bal_list = _get_balances_list(client, refresh=True, timeout_seconds=min(_MODE_TIMEOUT, 3.0))
        ib_cached = getattr(api, '_nt_internal_balances_raw', None)
        if isinstance(ib_cached, dict) and isinstance(ib_cached.get('msg'), list) and ib_cached['msg']:
            bal_list = _merge_balance_lists(bal_list, [b for b in ib_cached['msg'] if isinstance(b, dict)])
    elif hasattr(client, 'get_balances') and callable(client.get_balances):
        raw_b = client.get_balances()
        bal_list = raw_b if isinstance(raw_b, list) else (raw_b.get('msg', []) if isinstance(raw_b, dict) else [])
    else:
        bal_list = []

    practice_entries: List[Tuple[Any, str]] = []
    real_id_strs: set = set()
    for b in bal_list:
        if not isinstance(b, dict):
            continue
        btype = _coerce_int(
            b.get('type')
            if b.get('type') is not None
            else (b.get('balance_type') if b.get('balance_type') is not None else b.get('balanceType'))
        )
        bid = _coerce_balance_id(
            b.get('id')
            if b.get('id') is not None
            else (b.get('balance_id') if b.get('balance_id') is not None else b.get('balanceId'))
        )
        if bid is None:
            continue
        if btype == 1:
            real_id_strs.add(str(bid))
        elif btype == 4:
            curr = str(b.get('currency') or b.get('curr') or 'USD').upper()
            practice_entries.append((bid, curr))

    if norm_requested_bid is not None:
        if str(norm_requested_bid) in real_id_strs:
            raise HTTPException(
                403,
                'REAL-money wallets cannot be selected for execution; select a PRACTICE wallet.',
            )
        matched_p = [pair for pair in practice_entries if str(pair[0]) == str(norm_requested_bid)]
        if not matched_p:
            if api is not None or bal_list:
                raise HTTPException(
                    404,
                    'Requested PRACTICE wallet ID was not found in your authenticated IQ Option session.',
                )
            target_bid = norm_requested_bid
            target_curr = str(getattr(client, 'currency', None) or _active_currency or 'USD').upper()
        else:
            target_bid, target_curr = matched_p[0]
    else:
        if len(practice_entries) > 1:
            raise HTTPException(
                409,
                'Multiple PRACTICE wallets are available on this account; select a specific PRACTICE wallet ID.',
            )
        if len(practice_entries) == 1:
            target_bid, target_curr = practice_entries[0]
        elif api is None and hasattr(client, 'get_balance_mode'):
            target_bid = _resolve_mock_client_balance_id(client, 'PRACTICE')
            target_curr = str(getattr(client, 'currency', None) or _active_currency or 'USD').upper()
        else:
            raise HTTPException(404, 'No PRACTICE wallet available on this IQ Option account.')

    if api is None and hasattr(client, 'get_balance_mode') and hasattr(client, 'change_balance') and callable(client.change_balance):
        try:
            _run_with_timeout(lambda: client.change_balance('PRACTICE'), _MODE_TIMEOUT, 'select_wallet_change_balance')
        except TimeoutError:
            raise HTTPException(504, 'IQ Option timed out selecting PRACTICE wallet.') from None
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(502, _sanitize_error(f'Failed to select PRACTICE wallet ({type(exc).__name__}): {exc}')) from None

    if api is not None:
        bal_list_after = _get_balances_list(client, refresh=False)
        resolved_mode, resolved_bid, resolved_curr = _resolve_mode_from_balances(bal_list_after, target_bid)
        if resolved_mode != 'PRACTICE' or resolved_bid is None:
            raise HTTPException(409, 'Failed to confirm selected PRACTICE wallet against live broker balances.')
        target_bid = resolved_bid
        if resolved_curr:
            target_curr = resolved_curr
        _sync_local_balance_id(client, target_bid)

    selected_ts = time.time()
    _user_selected_balance_id = target_bid
    _user_selected_mode = 'PRACTICE'
    _user_selected_at = selected_ts
    _confirmed_mode = 'PRACTICE'
    _mode_verified = True
    _broker_wallet_confirmed = True
    _active_balance_id = target_bid
    _active_currency = target_curr
    _last_error = None
    _invalidate_balance_cache()

    avail_modes: List[str] = []
    if real_id_strs:
        avail_modes.append('REAL')
    if practice_entries:
        avail_modes.append('PRACTICE')
    _mode_detection_diag = {
        'source': 'explicit_user_wallet_selection',
        'verified': True,
        'brokerWalletConfirmed': True,
        'companionVerified': False,
        'realOrdersAllowed': False,
        'connectStage': _last_connect_stage,
        'availableModes': avail_modes or ['PRACTICE'],
        'lastCheckedAt': selected_ts,
    }
    _log_diag(
        logging.INFO,
        'wallet_explicitly_selected',
        mode='PRACTICE',
        source='explicit_user_wallet_selection',
        availableModes=avail_modes or ['PRACTICE'],
    )
    balance_val, live_curr = _fetch_balance_safe(client, 'PRACTICE', allow_cache=False)
    wallets = _extract_available_wallets(
        client,
        active_balance_id=target_bid,
        mode_verified=True,
        confirmed_mode='PRACTICE',
    )
    return (target_bid, 'PRACTICE', balance_val, live_curr, wallets)


def _peek_balance_mode_nonblocking(client: Any, target_mode: str = 'AUTO') -> Tuple[str, bool]:
    """Read current IQ Option active balance mode strictly from in-memory verified state (never triggers WS I/O)."""
    global _confirmed_mode, _mode_verified, _broker_wallet_confirmed, _active_balance_id, _active_currency, _mode_detection_diag
    global _user_selected_balance_id, _user_selected_mode, _user_selected_at
    if client is None:
        return ('UNVERIFIED', False)

    api = getattr(client, 'api', None)
    if api is not None:
        bal_list = _get_balances_list(client, refresh=False)
        # 1. Live user-settings / user-settings-changed / balance-changed / profile-changed balanceId captured on WebSocket
        live_bal_id, live_src, live_at = _select_live_ws_balance_signal(api)
        use_live_ws = (
            live_bal_id is not None
            and (
                _user_selected_balance_id is None
                or (
                    str(live_bal_id) != str(_user_selected_balance_id)
                    and live_at >= _user_selected_at
                )
            )
        )
        if use_live_ws:
            mode, bid, curr = _resolve_mode_from_balances(bal_list, live_bal_id)
            if mode in ('PRACTICE', 'REAL') and bid is not None:
                prev_mode = _confirmed_mode
                prev_bid = _active_balance_id
                prev_confirmed = _broker_wallet_confirmed
                if _user_selected_balance_id is not None and (str(bid) != str(_user_selected_balance_id) or mode != _user_selected_mode):
                    _user_selected_balance_id = None
                    _user_selected_mode = None
                    _user_selected_at = 0.0
                _confirmed_mode = mode
                _mode_verified = True
                _broker_wallet_confirmed = True
                _active_balance_id = bid
                _sync_local_balance_id(client, bid)
                if curr:
                    _active_currency = curr
                if prev_mode != mode or str(prev_bid) != str(bid) or not prev_confirmed:
                    _invalidate_balance_cache()
                    if isinstance(_mode_detection_diag, dict):
                        _mode_detection_diag = {
                            **_mode_detection_diag,
                            'source': live_src or 'user_settings_changed',
                            'verified': True,
                            'brokerWalletConfirmed': True,
                            'companionVerified': False,
                            'realOrdersAllowed': False,
                            'userSettingsMode': mode,
                            'wsTelemetry': _collect_ws_telemetry(api),
                            'lastCheckedAt': time.time(),
                        }
                matches = True if target_mode == 'AUTO' else (mode == target_mode)
                return (mode, matches)

        # 2. Explicit user PRACTICE wallet selection bound directly to broker balance_id
        if _user_selected_balance_id is not None and _user_selected_mode == 'PRACTICE':
            sel_mode, sel_bid, sel_curr = _resolve_mode_from_balances(bal_list, _user_selected_balance_id)
            if sel_mode == 'PRACTICE' and sel_bid is not None:
                _confirmed_mode = 'PRACTICE'
                _mode_verified = True
                _broker_wallet_confirmed = True
                _active_balance_id = sel_bid
                _sync_local_balance_id(client, sel_bid)
                if sel_curr:
                    _active_currency = sel_curr
                matches = True if target_mode == 'AUTO' else (target_mode == 'PRACTICE')
                return ('PRACTICE', bool(matches))

        # 3. Previously verified direct broker session mode (never relies on Android Companion)
        if _mode_verified and _confirmed_mode in ('PRACTICE', 'REAL') and _active_balance_id is not None and _broker_wallet_confirmed:
            matches = True if target_mode == 'AUTO' else (_confirmed_mode == target_mode)
            return (_confirmed_mode, bool(matches))
        return ('UNVERIFIED', False)

    # Non-iqoptionapi mock client in unit tests
    if hasattr(client, 'get_balance_mode'):
        try:
            raw = client.get_balance_mode()
            if raw:
                confirmed = str(raw).strip().upper()
                if confirmed in ('PRACTICE', 'REAL'):
                    resolved_bid = _resolve_mock_client_balance_id(client, confirmed)
                    if _confirmed_mode != confirmed or (
                        resolved_bid is not None and str(_active_balance_id) != str(resolved_bid)
                    ):
                        _invalidate_balance_cache()
                    _confirmed_mode = confirmed
                    _mode_verified = True
                    _broker_wallet_confirmed = True
                    if resolved_bid is not None:
                        _active_balance_id = resolved_bid
                    matches = True if target_mode == 'AUTO' else (confirmed == target_mode)
                    return (confirmed, matches)
        except Exception:
            return ('UNVERIFIED', False)
        return ('UNVERIFIED', False)
    if _mode_verified and _confirmed_mode in ('PRACTICE', 'REAL'):
        matches = True if target_mode == 'AUTO' else (_confirmed_mode == target_mode)
        return (_confirmed_mode, bool(matches))
    return ('UNVERIFIED', False)


def _detect_balance_mode(
    client: Any,
    timeout_seconds: Optional[float] = None,
    refresh: bool = False,
) -> Tuple[str, bool]:
    """Detect whichever account mode (PRACTICE or REAL) and balance_id is currently active inside IQ Option.
    NEVER calls client.change_balance(), NEVER silently switches modes, and NEVER falls back to an unverified account.
    If active account identity or account type cannot be verified from the authenticated broker session,
    fails closed as UNVERIFIED ('Account Not Verified') and clears previous account state and cached balance.
    """
    global _confirmed_mode, _mode_verified, _broker_wallet_confirmed, _active_balance_id, _active_currency, _mode_detection_diag, _last_error, _companion_observation
    global _user_selected_balance_id, _user_selected_mode, _user_selected_at
    timeout = _MODE_TIMEOUT if timeout_seconds is None else timeout_seconds

    if client is None:
        return _clear_unverified_account_state('Account Not Verified — no active IQ Option session.')

    prev_mode = _confirmed_mode
    prev_bid = _active_balance_id
    api = getattr(client, 'api', None)

    if api is not None:
        bal_list = _get_balances_list(client, refresh=refresh, timeout_seconds=min(timeout, 2.5))
        # Merge any previously received internal-billing.balances frame (non-blocking)
        ib_cached = getattr(api, '_nt_internal_balances_raw', None)
        if isinstance(ib_cached, dict) and isinstance(ib_cached.get('msg'), list) and ib_cached['msg']:
            bal_list = _merge_balance_lists(bal_list, [b for b in ib_cached['msg'] if isinstance(b, dict)])
        profile_msg = getattr(getattr(api, 'profile', None), 'msg', None)
        known_bal_ids = {
            str(_coerce_balance_id(b.get('id')))
            for b in bal_list
            if isinstance(b, dict) and _coerce_balance_id(b.get('id')) is not None
        }
        available_modes: List[str] = []
        if any(_coerce_int(b.get('type')) == 1 for b in bal_list):
            available_modes.append('REAL')
        if any(_coerce_int(b.get('type')) == 4 for b in bal_list):
            available_modes.append('PRACTICE')

        legacy_profile_mode: Optional[str] = None
        prof_btype_coerced: Optional[int] = None
        prof_bal_id_mode: Optional[str] = None
        profile_keys: List[str] = []
        if isinstance(profile_msg, dict):
            profile_keys = sorted(str(k) for k in profile_msg.keys())
            prof_btype_coerced = _coerce_int(profile_msg.get('balance_type'))
            if prof_btype_coerced == 1:
                legacy_profile_mode = 'REAL'
            elif prof_btype_coerced == 4:
                legacy_profile_mode = 'PRACTICE'
            raw_pbid = _coerce_balance_id(profile_msg.get('balance_id'))
            if raw_pbid is not None and bal_list:
                prof_bal_id_mode, _, _ = _resolve_mode_from_balances(bal_list, raw_pbid)

        bal_item_keys = sorted(
            {str(k) for b in bal_list[:4] if isinstance(b, dict) for k in b.keys()}
        )[:25]
        bal_types_present = sorted(
            {t for b in bal_list if isinstance(b, dict) for t in [_coerce_int(b.get('type'))] if t is not None}
        )

        profile_diag: dict = {
            'hasProfileMsg': isinstance(profile_msg, dict),
            'profileKeys': profile_keys,
            'hasBalanceType': isinstance(profile_msg, dict) and profile_msg.get('balance_type') is not None,
            'balanceTypeValue': prof_btype_coerced,
            'hasBalanceId': isinstance(profile_msg, dict) and _coerce_balance_id(profile_msg.get('balance_id')) is not None,
            'balanceIdMode': prof_bal_id_mode,
            'balancesCount': len(bal_list),
            'balanceTypes': bal_types_present,
            'balanceItemKeys': bal_item_keys,
            'internalBillingChecked': False,
            'internalBillingStatus': None,
            'internalBillingCount': 0,
            'internalBillingItemKeys': [],
            'httpProfileChecked': False,
            'httpProfileKeys': [],
            'httpProfileBalanceType': None,
            'httpProfileBalanceIdMode': None,
        }

        # 1. Authoritative: IQ Option traderoom_gl_common user-settings or live balance-changed / profile-changed push
        live_bal_id, live_src, live_at = _select_live_ws_balance_signal(api)
        live_age = time.time() - live_at if live_at > 0 else float('inf')
        us_diag: dict = {
            'queried': False,
            'attempts': 0,
            'responseName': None,
            'responseStatus': None,
            'configsType': None,
            'configsLen': None,
            'matchedQuery': None,
            'foundBalanceId': live_bal_id is not None,
            'conflictDetected': False,
            'conflictReason': None,
            'configEntries': [],
            'attemptsSummary': [],
        }

        last_empty_probe_at = float(getattr(api, '_nt_last_empty_probe_at', 0.0) or 0.0)
        recent_empty_probe = last_empty_probe_at > 0.0 and (time.monotonic() - last_empty_probe_at) < _EMPTY_MODE_PROBE_COOLDOWN_SECONDS
        has_explicit_user_selection = _user_selected_balance_id is not None and _user_selected_mode == 'PRACTICE'
        # If user explicitly selected a PRACTICE wallet and no newer conflicting live WS push occurred, honor it after live balance verification
        live_overrides_user_selection = (
            live_bal_id is not None
            and has_explicit_user_selection
            and str(live_bal_id) != str(_user_selected_balance_id)
            and live_at >= _user_selected_at
        )
        skip_redundant_sweep = (
            (not refresh and recent_empty_probe)
            or (has_explicit_user_selection and not live_overrides_user_selection)
        )
        should_query_settings = (not skip_redundant_sweep) and (refresh or live_bal_id is None or live_age > 30.0)
        unmatched_settings_id = False
        if should_query_settings:
            query_started_at = time.time()
            q_bal_id, q_src, q_diag = _query_user_settings_balance_id(
                client,
                timeout_seconds=min(timeout, 5.5),
                known_balance_ids=known_bal_ids,
                balances=bal_list,
            )
            us_diag = q_diag
            if us_diag.get('conflictDetected'):
                live_bal_id = None
                api._nt_user_settings_balance_id = None
            elif q_bal_id is not None:
                live_bal_id = q_bal_id
                live_src = q_src or 'user_settings'
            else:
                # Re-check if an async push arrived during the query window before clearing stale state
                fresh_id, fresh_src, fresh_at = _select_live_ws_balance_signal(api)
                if fresh_id is not None and fresh_at >= query_started_at:
                    live_bal_id = fresh_id
                    live_src = fresh_src
                elif refresh and live_src not in (
                    'user-settings-changed',
                    'user_settings_changed',
                    'balance-changed',
                    'internal-billing.balance-changed',
                    'internal-billing.auth-balance-changed',
                    'profile-changed',
                ):
                    # Fresh query did not return an active balanceId and there is no live push confirming it;
                    # never reuse a stale cached get-user-settings response from an earlier check.
                    live_bal_id = None
                    api._nt_user_settings_balance_id = None

        if us_diag.get('conflictDetected'):
            conflict_diag = {
                'source': 'unverified_conflicting_wallet_signals',
                'verified': False,
                'brokerWalletConfirmed': False,
                'realOrdersAllowed': False,
                'connectStage': _last_connect_stage,
                'verificationFailureReason': 'user_settings_conflicting_wallet_signals',
                'userSettingsConflictReason': us_diag.get('conflictReason'),
                'userSettingsQueried': us_diag.get('queried', False),
                'userSettingsResponseName': us_diag.get('responseName'),
                'userSettingsResponseStatus': us_diag.get('responseStatus'),
                'userSettingsConfigsType': us_diag.get('configsType'),
                'userSettingsConfigsLen': us_diag.get('configsLen'),
                'userSettingsConfigEntries': us_diag.get('configEntries', []),
                'userSettingsMatchedQuery': us_diag.get('matchedQuery'),
                'userSettingsAttempts': us_diag.get('attemptsSummary', []),
                'userSettingsMode': None,
                'profileLegacyMode': legacy_profile_mode,
                'profileDiag': profile_diag,
                'wsTelemetry': _collect_ws_telemetry(api),
                'availableModes': available_modes,
                'lastCheckedAt': time.time(),
            }
            return _clear_unverified_account_state(
                'Account Not Verified — IQ Option user-settings returned conflicting or unverified wallet signals.',
                diag=conflict_diag,
            )

        # 1a. Check explicit user PRACTICE wallet selection unless superseded by a newer live WS push
        if has_explicit_user_selection and not live_overrides_user_selection:
            sel_mode, sel_bid, sel_curr = _resolve_mode_from_balances(bal_list, _user_selected_balance_id)
            if sel_mode == 'PRACTICE' and sel_bid is not None:
                account_switched = (prev_mode != 'PRACTICE') or (str(prev_bid) != str(sel_bid))
                _active_balance_id = sel_bid
                _sync_local_balance_id(client, sel_bid)
                if sel_curr:
                    _active_currency = sel_curr
                _confirmed_mode = 'PRACTICE'
                _mode_verified = True
                _broker_wallet_confirmed = True
                _last_error = None
                if account_switched:
                    _invalidate_balance_cache()
                _mode_detection_diag = {
                    'source': 'explicit_user_wallet_selection',
                    'verified': True,
                    'brokerWalletConfirmed': True,
                    'companionVerified': False,
                    'realOrdersAllowed': False,
                    'accountSwitched': account_switched,
                    'connectStage': _last_connect_stage,
                    'userSettingsQueried': us_diag.get('queried', False),
                    'userSettingsResponseName': us_diag.get('responseName'),
                    'userSettingsResponseStatus': us_diag.get('responseStatus'),
                    'userSettingsConfigsType': us_diag.get('configsType'),
                    'userSettingsConfigsLen': us_diag.get('configsLen'),
                    'userSettingsConfigEntries': us_diag.get('configEntries', []),
                    'userSettingsMatchedQuery': us_diag.get('matchedQuery'),
                    'userSettingsAttempts': us_diag.get('attemptsSummary', []),
                    'userSettingsMode': 'PRACTICE',
                    'profileLegacyMode': legacy_profile_mode,
                    'profileDiag': profile_diag,
                    'wsTelemetry': _collect_ws_telemetry(api),
                    'availableModes': available_modes,
                    'lastCheckedAt': time.time(),
                }
                return ('PRACTICE', True)

        if live_bal_id is not None:
            us_mode, us_bid, us_curr = _resolve_mode_from_balances(bal_list, live_bal_id)
            if us_mode in ('PRACTICE', 'REAL') and us_bid is not None:
                account_switched = (prev_mode != us_mode) or (str(prev_bid) != str(us_bid))
                if has_explicit_user_selection and (us_mode != 'PRACTICE' or str(us_bid) != str(_user_selected_balance_id)):
                    _user_selected_balance_id = None
                    _user_selected_mode = None
                    _user_selected_at = 0.0
                _active_balance_id = us_bid
                _sync_local_balance_id(client, us_bid)
                if us_curr:
                    _active_currency = us_curr
                _confirmed_mode = us_mode
                _mode_verified = True
                _broker_wallet_confirmed = True
                _last_error = None
                if account_switched:
                    _invalidate_balance_cache()
                _mode_detection_diag = {
                    'source': live_src or 'user_settings',
                    'verified': True,
                    'brokerWalletConfirmed': True,
                    'companionVerified': False,
                    'realOrdersAllowed': False,
                    'accountSwitched': account_switched,
                    'connectStage': _last_connect_stage,
                    'userSettingsQueried': us_diag.get('queried', False),
                    'userSettingsResponseName': us_diag.get('responseName'),
                    'userSettingsResponseStatus': us_diag.get('responseStatus'),
                    'userSettingsConfigsType': us_diag.get('configsType'),
                    'userSettingsConfigsLen': us_diag.get('configsLen'),
                    'userSettingsConfigEntries': us_diag.get('configEntries', []),
                    'userSettingsMatchedQuery': us_diag.get('matchedQuery'),
                    'userSettingsAttempts': us_diag.get('attemptsSummary', []),
                    'userSettingsMode': us_mode,
                    'profileLegacyMode': legacy_profile_mode,
                    'profileDiag': profile_diag,
                    'wsTelemetry': _collect_ws_telemetry(api),
                    'availableModes': available_modes,
                    'lastCheckedAt': time.time(),
                }
                _log_diag(
                    logging.INFO,
                    'wallet_verified',
                    mode=us_mode,
                    source=live_src or 'user_settings',
                    matchedQuery=us_diag.get('matchedQuery'),
                    accountSwitched=account_switched,
                    availableModes=available_modes,
                )
                return (us_mode, True)
            unmatched_settings_id = True

        # 2. Unambiguous profile / balances signals (explicit active flag, single-wallet, or explicit PRACTICE)
        #    NEVER assumes REAL or PRACTICE on ambiguous dual-wallet accounts from legacy profile fields!
        merged_profile = dict(profile_msg) if isinstance(profile_msg, dict) else {}
        if bal_list:
            merged_profile['balances'] = bal_list
        prof_mode, prof_bal_id, prof_curr = _extract_mode_from_profile(merged_profile)
        prof_source = 'single_wallet_or_explicit_profile'

        # 2a. Read-only internal-billing.get-balances query if WS profile & user-settings did not verify mode.
        if (prof_mode not in ('PRACTICE', 'REAL') or prof_bal_id is None) and not skip_redundant_sweep:
            ib_items, ib_diag = _query_internal_billing_balances(client, timeout_seconds=min(timeout, 0.85))
            profile_diag['internalBillingChecked'] = ib_diag.get('checked', False)
            profile_diag['internalBillingStatus'] = ib_diag.get('status')
            profile_diag['internalBillingCount'] = ib_diag.get('count', 0)
            profile_diag['internalBillingItemKeys'] = ib_diag.get('itemKeys', [])
            if ib_items:
                bal_list = _merge_balance_lists(bal_list, ib_items)
                profile_diag['balancesCount'] = len(bal_list)
                profile_diag['balanceItemKeys'] = sorted(
                    {str(k) for b in bal_list[:4] if isinstance(b, dict) for k in b.keys()}
                )[:25]
                merged_ib_profile = dict(merged_profile)
                merged_ib_profile['balances'] = bal_list
                ib_mode, ib_bal_id, ib_curr = _extract_mode_from_profile(merged_ib_profile)
                if ib_mode in ('PRACTICE', 'REAL') and ib_bal_id is not None:
                    prof_mode, prof_bal_id, prof_curr = ib_mode, ib_bal_id, ib_curr
                    prof_source = 'internal_billing_balances_explicit'

        # 2b. Read-only HTTP /api/getprofile cross-check if WS profile, user-settings & internal-billing did not verify mode.
        #     Still obeys strict safety rule: NEVER assumes REAL on dual-wallet accounts!
        if (prof_mode not in ('PRACTICE', 'REAL') or prof_bal_id is None) and not skip_redundant_sweep:
            http_profile = _query_http_getprofile(client, timeout_seconds=1.5)
            profile_diag['httpProfileChecked'] = True
            if isinstance(http_profile, dict):
                profile_diag['httpProfileKeys'] = sorted(str(k) for k in http_profile.keys())
                http_btype = _coerce_int(http_profile.get('balance_type'))
                profile_diag['httpProfileBalanceType'] = http_btype
                http_bid = _coerce_balance_id(http_profile.get('balance_id'))
                if http_bid is not None and bal_list:
                    http_bid_mode, _, _ = _resolve_mode_from_balances(bal_list, http_bid)
                    profile_diag['httpProfileBalanceIdMode'] = http_bid_mode
                merged_http = dict(http_profile)
                if bal_list and not isinstance(merged_http.get('balances'), list):
                    merged_http['balances'] = bal_list
                h_mode, h_bal_id, h_curr = _extract_mode_from_profile(merged_http)
                if h_mode in ('PRACTICE', 'REAL') and h_bal_id is not None:
                    prof_mode, prof_bal_id, prof_curr = h_mode, h_bal_id, h_curr
                    prof_source = 'http_getprofile_explicit'

        if prof_mode in ('PRACTICE', 'REAL') and prof_bal_id is not None:
            account_switched = (prev_mode != prof_mode) or (str(prev_bid) != str(prof_bal_id))
            _active_balance_id = prof_bal_id
            _sync_local_balance_id(client, prof_bal_id)
            if prof_curr:
                _active_currency = prof_curr
            _confirmed_mode = prof_mode
            _mode_verified = True
            _broker_wallet_confirmed = True
            _last_error = None
            if account_switched:
                _invalidate_balance_cache()
            _mode_detection_diag = {
                'source': prof_source,
                'verified': True,
                'brokerWalletConfirmed': True,
                'companionVerified': False,
                'realOrdersAllowed': False,
                'accountSwitched': account_switched,
                'connectStage': _last_connect_stage,
                'userSettingsQueried': us_diag.get('queried', False),
                'userSettingsResponseName': us_diag.get('responseName'),
                'userSettingsResponseStatus': us_diag.get('responseStatus'),
                'userSettingsConfigsType': us_diag.get('configsType'),
                'userSettingsConfigsLen': us_diag.get('configsLen'),
                'userSettingsConfigEntries': us_diag.get('configEntries', []),
                'userSettingsMatchedQuery': us_diag.get('matchedQuery'),
                'userSettingsAttempts': us_diag.get('attemptsSummary', []),
                'userSettingsMode': None,
                'profileLegacyMode': legacy_profile_mode,
                'profileDiag': profile_diag,
                'wsTelemetry': _collect_ws_telemetry(api),
                'availableModes': available_modes,
                'lastCheckedAt': time.time(),
            }
            _log_diag(
                logging.INFO,
                'wallet_verified',
                mode=prof_mode,
                source=prof_source,
                accountSwitched=account_switched,
                availableModes=available_modes,
            )
            return (prof_mode, True)

        # Record when an exhaustive sweep yielded no broker-side wallet pointer so polling routes don't spam 25 WS queries + HTTP /api/getprofile
        if should_query_settings and (prof_mode not in ('PRACTICE', 'REAL') or prof_bal_id is None):
            try:
                api._nt_last_empty_probe_at = time.monotonic()
            except Exception:
                pass

        # 3. Active wallet identity/type requires explicit selection or could not be confirmed:
        #    NEVER guess PRACTICE or REAL on dual-wallet accounts and NEVER rely on Android Companion!
        if not bal_list:
            failure_reason = 'no_balances_returned_by_broker'
        elif unmatched_settings_id:
            failure_reason = 'user_settings_balance_id_not_found_in_balances'
        elif len(available_modes) >= 2:
            failure_reason = 'dual_wallet_selection_required'
        else:
            failure_reason = 'profile_and_user_settings_lacked_verifiable_wallet'

        unverified_diag = {
            'source': 'unverified_ambiguous_profile',
            'verified': False,
            'brokerWalletConfirmed': False,
            'companionVerified': False,
            'realOrdersAllowed': False,
            'connectStage': _last_connect_stage,
            'verificationFailureReason': failure_reason,
            'userSettingsQueried': us_diag.get('queried', False),
            'userSettingsResponseName': us_diag.get('responseName'),
            'userSettingsResponseStatus': us_diag.get('responseStatus'),
            'userSettingsConfigsType': us_diag.get('configsType'),
            'userSettingsConfigsLen': us_diag.get('configsLen'),
            'userSettingsConfigEntries': us_diag.get('configEntries', []),
            'userSettingsMatchedQuery': us_diag.get('matchedQuery'),
            'userSettingsAttempts': us_diag.get('attemptsSummary', []),
            'userSettingsMode': None,
            'profileLegacyMode': legacy_profile_mode,
            'profileDiag': profile_diag,
            'wsTelemetry': _collect_ws_telemetry(api),
            'availableModes': available_modes,
            'lastCheckedAt': time.time(),
        }
        return _clear_unverified_account_state(
            f'Account Not Verified — select your PRACTICE wallet in NovaTrade to continue ({failure_reason}).',
            diag=unverified_diag,
        )

    # Non-iqoptionapi mock/test client without `.api`: read-only query via client.get_balance_mode()
    if hasattr(client, 'get_balance_mode'):
        try:
            raw_cur = _run_with_timeout(client.get_balance_mode, timeout, 'get_balance_mode')
            if raw_cur:
                normalized = str(raw_cur).strip().upper()
                if normalized in ('PRACTICE', 'REAL'):
                    resolved_bid = _resolve_mock_client_balance_id(client, normalized)
                    account_switched = (prev_mode != normalized) or (
                        resolved_bid is not None and str(prev_bid) != str(resolved_bid)
                    )
                    _confirmed_mode = normalized
                    _mode_verified = True
                    _broker_wallet_confirmed = True
                    _active_balance_id = resolved_bid
                    _last_error = None
                    if account_switched:
                        _invalidate_balance_cache()
                    _mode_detection_diag = {
                        'source': 'client_get_balance_mode',
                        'verified': True,
                        'brokerWalletConfirmed': True,
                        'realOrdersAllowed': False,
                        'accountSwitched': account_switched,
                        'userSettingsQueried': False,
                        'userSettingsResponseName': None,
                        'userSettingsMode': normalized,
                        'profileLegacyMode': None,
                        'availableModes': [normalized],
                        'lastCheckedAt': time.time(),
                    }
                    return (normalized, True)
        except Exception as exc:
            return _clear_unverified_account_state(
                _sanitize_error(f'Account Not Verified — active account check failed ({type(exc).__name__}).')
            )

    return _clear_unverified_account_state(
        'Account Not Verified — IQ Option active account identity or account type could not be verified.'
    )


def _ensure_balance_mode(
    client: Any,
    target_mode: str = 'AUTO',
    timeout_seconds: Optional[float] = None,
    refresh: bool = False,
) -> Tuple[str, bool]:
    """Detect IQ Option's live active account mode without EVER silently calling change_balance().
    If target_mode is 'AUTO', follows whichever mode (PRACTICE or REAL) IQ Option reports.
    If an explicit mode assertion ('PRACTICE' or 'REAL') is supplied and mismatches IQ Option's live mode,
    returns (actual_mode, False) without altering the user's IQ Option account mode.
    """
    global _last_error
    confirmed, verified = _detect_balance_mode(client, timeout_seconds=timeout_seconds, refresh=refresh)
    if not verified or confirmed not in ('PRACTICE', 'REAL'):
        return (confirmed, False)
    if target_mode in ('PRACTICE', 'REAL') and confirmed != target_mode:
        _last_error = (
            f'IQ Option active account mode is {confirmed}, which differs from expected {target_mode}. '
            'Switch account mode inside IQ Option directly; NovaTrade never switches modes silently.'
        )
        return (confirmed, False)
    return (confirmed, True)


def _require_verified_mode(
    client: Any,
    target_mode: str = 'AUTO',
    refresh: bool = False,
) -> Tuple[str, bool]:
    confirmed, verified = _ensure_balance_mode(client, target_mode=target_mode, refresh=refresh)
    if not verified or confirmed not in ('PRACTICE', 'REAL'):
        if target_mode in ('PRACTICE', 'REAL') and confirmed in ('PRACTICE', 'REAL') and confirmed != target_mode:
            raise HTTPException(
                409,
                f'IQ Option is currently in {confirmed} mode (expected {target_mode}). Switch mode inside IQ Option first; NovaTrade will never silently switch your account mode.',
            )
        raise HTTPException(
            409,
            f'Account Not Verified — IQ Option connector could not verify active account mode (reported {confirmed}).',
        )
    return (confirmed, verified)


def connect(
    email: Optional[str] = None,
    password: Optional[str] = None,
    target_mode: Optional[str] = None,
    force_reconnect: bool = False,
):
    """Single-flight, generation-fenced IQ Option session establishment.
    Reuses any existing healthy authenticated session without redundant reconnects,
    coalesces concurrent callers cleanly, and follows IQ Option's active account mode.
    """
    global _client, _last_error, _connected_at, _requested_mode, _confirmed_mode, _mode_verified, _broker_wallet_confirmed
    global _active_ws_url, _active_ws_via_proxy, _opcodes_updated, _last_balance_cache, _active_balance_id
    global _session_generation, _inflight_connect, _last_connect_stage, _last_connect_duration_ms

    resolved_mode = _normalize_mode(target_mode) or 'AUTO'
    existing_flight: Optional[_InFlightConnect] = None
    flight: Optional[_InFlightConnect] = None
    stale_client: Any = None
    superseded_client: Any = None
    target_email: Optional[str] = None
    target_password: Optional[str] = None
    credential_source: str = 'missing'

    # Ensure standalone connect() invocations (outside POST /connect) still track attempt diagnostics
    with _state_lock:
        needs_attempt_start = _last_connect_attempt.get('outcome') != 'in_progress'
    if needs_attempt_start:
        _begin_connect_attempt(stage='connect_internal')

    with _state_lock:
        prior_email = getattr(_client, 'email', None) if _client is not None else None
        prior_password = getattr(_client, 'password', None) if _client is not None else None

        # Only force reconnect if a genuinely different email account is requested
        email_changed = bool(
            email
            and prior_email
            and str(email).strip().lower() != str(prior_email).strip().lower()
        )
        effective_force = force_reconnect or email_changed

        if _client is not None and not effective_force:
            if _is_client_alive(_client):
                _requested_mode = resolved_mode
                reused_client = _client
                reused_ws_url = _active_ws_url
                reused_mode = _confirmed_mode
                reused_verified = _mode_verified
            else:
                reused_client = None
        else:
            reused_client = None

    if reused_client is not None:
        _update_connect_attempt(
            stage='reused_session',
            credentialSource='prior_session',
            wsOpened=True,
            wsUrl=reused_ws_url,
            authSucceeded=True,
            ssidAccepted=True,
            authenticated=True,
            mode=reused_mode,
            modeVerified=reused_verified,
        )
        _log_diag(
            logging.INFO,
            'connect_session_reused',
            sessionGeneration=_session_generation,
            mode=reused_mode,
            modeVerified=reused_verified,
        )
        return reused_client

    with _state_lock:
        prior_email = getattr(_client, 'email', None) if _client is not None else None
        prior_password = getattr(_client, 'password', None) if _client is not None else None
        email_changed = bool(
            email
            and prior_email
            and str(email).strip().lower() != str(prior_email).strip().lower()
        )
        effective_force = force_reconnect or email_changed

        if _client is not None and not effective_force:
            if _is_client_alive(_client):
                _requested_mode = resolved_mode
                return _client
            stale_client = _client
            _client = None
            _connected_at = None
            _confirmed_mode = 'UNVERIFIED'
            _mode_verified = False
            _broker_wallet_confirmed = False
            _active_balance_id = None
            _active_ws_url = None
            _active_ws_via_proxy = False
            _opcodes_updated = False
            _last_balance_cache = None
            _last_error = 'IQ Option WebSocket session disconnected; reconnecting.'

        if _inflight_connect is not None and not effective_force:
            existing_flight = _inflight_connect
        else:
            env_email = os.environ.get('IQ_EMAIL')
            env_password = os.environ.get('IQ_PASSWORD')
            if email and password:
                credential_source = 'request_body'
            elif env_email and env_password:
                credential_source = 'connector_env'
            elif prior_email and prior_password:
                credential_source = 'prior_session'
            else:
                credential_source = 'missing'

            target_email = email or env_email or prior_email
            target_password = password or env_password or prior_password
            if not target_email or not target_password:
                _last_error = 'IQ Option email and password are required.'
                missing_creds = True
            else:
                missing_creds = False
                if effective_force and _client is not None:
                    stale_client = _client
                    _client = None
                    _connected_at = None
                    _confirmed_mode = 'UNVERIFIED'
                    _mode_verified = False
                    _broker_wallet_confirmed = False
                    _active_balance_id = None
                    _active_ws_url = None
                    _active_ws_via_proxy = False
                    _opcodes_updated = False
                    _last_balance_cache = None

                if _inflight_connect is not None:
                    _inflight_connect.cancel_event.set()
                    superseded_client = _inflight_connect.client_ref

                _session_generation += 1
                flight = _InFlightConnect(generation=_session_generation, target_mode=resolved_mode)
                _inflight_connect = flight
                _last_connect_stage = 'initializing'

    if existing_flight is None and flight is None:
        _finalize_connect_attempt(
            'missing_credentials',
            stage='credential_check',
            failure_reason='IQ Option email and password are required.',
            credentialSource='missing',
            authenticated=False,
            connected=False,
        )
        _log_diag(
            logging.WARNING,
            'connect_missing_credentials',
            credentialSource='missing',
            hasBodyEmail=bool(email),
            hasBodyPassword=bool(password),
            hasEnvCredentials=bool(os.environ.get('IQ_EMAIL') and os.environ.get('IQ_PASSWORD')),
        )
        raise HTTPException(503, 'IQ Option email and password are required.')

    # Joiner path: wait for the single active connection leader without holding _lock
    if existing_flight is not None:
        _log_diag(
            logging.INFO,
            'connect_joined_inflight',
            sessionGeneration=existing_flight.generation,
        )
        wait_cap = max(2.0, _CONNECT_TIMEOUT + _MODE_TIMEOUT + 2.0)
        finished = existing_flight.done.wait(timeout=wait_cap)
        if not finished:
            _finalize_connect_attempt(
                'timeout',
                stage='timeout',
                failure_reason='IQ Option broker connection timed out waiting for in-flight attempt.',
            )
            raise HTTPException(504, 'IQ Option broker connection timed out; please retry.')
        if existing_flight.error is not None:
            raise existing_flight.error
        if existing_flight.result_client is not None and _is_client_alive(existing_flight.result_client):
            return existing_flight.result_client
        with _state_lock:
            if _client is not None and _is_client_alive(_client):
                return _client
        raise HTTPException(502, 'Broker connection did not establish an active session; please retry.')

    assert flight is not None
    my_gen = flight.generation
    _update_connect_attempt(stage='initializing', credentialSource=credential_source)
    proxy_configured_now = False
    try:
        proxy_configured_now = bool(_get_proxy_url())
    except ValueError:
        proxy_configured_now = False
    _log_diag(
        logging.INFO,
        'connect_started',
        sessionGeneration=my_gen,
        credentialSource=credential_source,
        proxyConfigured=proxy_configured_now,
        wsProxyMode=_get_ws_proxy_mode(),
        connectTimeoutSeconds=_CONNECT_TIMEOUT,
    )
    cooldown_rem = _get_upstream_auth_cooldown_remaining()
    if cooldown_rem > 0:
        _finalize_connect_attempt(
            'rate_limited',
            stage='auth',
            failure_reason=f'IQ Option auth.iqoption.com is rate-limited (HTTP 429). Retry after {cooldown_rem}s.',
            authenticated=False,
            connected=False,
        )
        err = _make_429_http_exception(
            f'IQ Option auth.iqoption.com temporarily rate-limited (HTTP 429). Retry after {cooldown_rem}s.',
            cooldown_rem,
        )
        flight.error = err
        with _state_lock:
            if _inflight_connect is flight:
                _inflight_connect = None
        flight.done.set()
        raise err

    client: Any = None
    try:
        if stale_client is not None:
            _safe_close_client(stale_client, reset_globals=True)
        if superseded_client is not None and superseded_client is not stale_client:
            _safe_close_client(superseded_client, reset_globals=False)

        _patch_iqoptionapi()
        _reset_iq_global_locks()

        from iqoptionapi.stable_api import IQ_Option
        client = IQ_Option(target_email, target_password)
        flight.client_ref = client

        deadline = time.monotonic() + _CONNECT_TIMEOUT
        result = _run_with_timeout(
            client.connect,
            _CONNECT_TIMEOUT,
            'iq_connect',
            cancel_event=flight.cancel_event,
            generation=my_gen,
            deadline=deadline,
        )
        if not result or not result[0]:
            reason = result[1] if isinstance(result, (list, tuple)) and len(result) > 1 else 'Authentication failed or 2FA required.'
            flight.cancel_event.set()
            _safe_close_client(client, reset_globals=False)
            raise RuntimeError(str(reason))

        # Fence before mutating shared state: if superseded or cancelled while finishing, discard safely
        with _state_lock:
            still_current = (not flight.cancel_event.is_set()) and (_session_generation == my_gen)
        if not still_current:
            _safe_close_client(client, reset_globals=False)
            err = HTTPException(409, 'Connection attempt was superseded by a newer session; please retry.')
            flight.error = err
            raise err

        _set_connect_stage('mode_detect')
        confirmed_mode, mode_verified = _detect_balance_mode(client, timeout_seconds=_MODE_TIMEOUT, refresh=False)

        with _state_lock:
            still_current = (not flight.cancel_event.is_set()) and (_session_generation == my_gen)
            if not still_current:
                discard_client = client
            else:
                discard_client = None
                _requested_mode = resolved_mode
                _client = client
                _confirmed_mode = confirmed_mode
                _mode_verified = mode_verified
                _last_error = None if mode_verified else _last_error
                _connected_at = time.time()
                _last_balance_cache = None
                _last_assets_cache = None
                _last_connect_stage = 'connected'
                _last_connect_duration_ms = round((time.monotonic() - flight.started_at) * 1000, 1)
                flight.result_client = client

        if discard_client is not None:
            _safe_close_client(discard_client, reset_globals=False)
            err = HTTPException(409, 'Connection attempt was superseded by a newer session; please retry.')
            flight.error = err
            raise err

        _finalize_connect_attempt(
            'connected' if mode_verified else 'authenticated_unverified',
            stage='connected',
            failure_reason=None if mode_verified else _last_error,
            authenticated=True,
            connected=bool(mode_verified),
            mode=confirmed_mode,
            modeVerified=bool(mode_verified),
        )
        _log_diag(
            logging.INFO,
            'connect_completed',
            sessionGeneration=my_gen,
            mode=confirmed_mode,
            modeVerified=mode_verified,
            durationMs=_last_connect_duration_ms,
        )
        return client
    except _UpstreamAuthRateLimitError as rl_exc:
        flight.cancel_event.set()
        with _state_lock:
            if _session_generation == my_gen:
                _session_generation += 1
                _last_connect_stage = 'auth'
                _last_connect_duration_ms = round((time.monotonic() - flight.started_at) * 1000, 1)
                _last_error = str(rl_exc)
        _finalize_connect_attempt(
            'rate_limited',
            stage='auth',
            failure_reason=str(rl_exc),
            authenticated=False,
            connected=False,
        )
        _log_diag(
            logging.WARNING,
            'connect_rate_limited',
            sessionGeneration=my_gen,
            failedStage='auth',
            retryAfterSeconds=rl_exc.retry_after_seconds,
            durationMs=_last_connect_duration_ms,
        )
        if client is not None:
            _safe_close_client(client, reset_globals=False)
        err = _make_429_http_exception(str(rl_exc), rl_exc.retry_after_seconds)
        flight.error = err
        raise err from None
    except HTTPException as http_exc:
        flight.cancel_event.set()
        if flight.error is None:
            flight.error = http_exc
        _finalize_connect_attempt(
            'failed',
            stage=_last_connect_stage or 'failed',
            failure_reason=getattr(http_exc, 'detail', str(http_exc)),
            authenticated=False,
            connected=False,
        )
        raise
    except TimeoutError as exc:
        flight.cancel_event.set()
        failed_stage = _last_connect_stage or 'timeout'
        with _state_lock:
            if _session_generation == my_gen:
                _session_generation += 1
                _last_connect_stage = 'timeout'
                _last_connect_duration_ms = round((time.monotonic() - flight.started_at) * 1000, 1)
                _last_error = _sanitize_error(f'Connection timed out at stage {failed_stage}: {exc}', (target_email, target_password))
        _finalize_connect_attempt(
            'timeout',
            stage='timeout',
            failure_reason=_last_error,
            authenticated=False,
            connected=False,
        )
        _log_diag(
            logging.WARNING,
            'connect_timeout',
            sessionGeneration=my_gen,
            failedStage=failed_stage,
            durationMs=_last_connect_duration_ms,
            error=_last_error,
        )
        if client is not None:
            _safe_close_client(client, reset_globals=False)
        err = HTTPException(504, 'IQ Option broker connection timed out; please retry.')
        flight.error = err
        raise err from None
    except Exception as exc:
        flight.cancel_event.set()
        failed_stage = _last_connect_stage or 'failed'
        with _state_lock:
            if _session_generation == my_gen:
                _session_generation += 1
                _last_connect_stage = 'failed'
                _last_connect_duration_ms = round((time.monotonic() - flight.started_at) * 1000, 1)
                _last_error = _sanitize_error(f'{type(exc).__name__}: {exc}', (target_email, target_password))
        classified_outcome = (
            'ws_failed'
            if failed_stage == 'ws_open'
            else 'auth_rejected'
            if failed_stage in ('auth', 'send_ssid')
            else 'failed'
        )
        _finalize_connect_attempt(
            classified_outcome,
            stage=failed_stage,
            failure_reason=_last_error,
            authenticated=False,
            connected=False,
        )
        _log_diag(
            logging.WARNING,
            'connect_failed',
            sessionGeneration=my_gen,
            failedStage=failed_stage,
            outcome=classified_outcome,
            errorType=type(exc).__name__,
            durationMs=_last_connect_duration_ms,
            error=_last_error,
        )
        if client is not None:
            _safe_close_client(client, reset_globals=False)
        err = HTTPException(502, f'Broker connection failed ({type(exc).__name__}); check connector configuration.')
        flight.error = err
        raise err from None
    finally:
        with _state_lock:
            if _inflight_connect is flight:
                _inflight_connect = None
        flight.done.set()


def _try_reconnect_session(client: Any, target_mode: str = 'AUTO') -> Optional[Any]:
    """Attempt a single safe, generation-fenced reconnect ONLY when the existing socket is genuinely dead."""
    if _is_client_alive(client):
        return client
    email = getattr(client, 'email', None) or os.environ.get('IQ_EMAIL')
    password = getattr(client, 'password', None) or os.environ.get('IQ_PASSWORD')
    if email and password:
        new_client = connect(email=email, password=password, target_mode=target_mode, force_reconnect=True)
        return new_client
    if hasattr(client, 'connect'):
        cancel_ev = threading.Event()
        with _state_lock:
            cur_gen = _session_generation
        res = _run_with_timeout(
            client.connect,
            _CONNECT_TIMEOUT,
            'client_reconnect',
            cancel_event=cancel_ev,
            generation=cur_gen,
            deadline=time.monotonic() + _CONNECT_TIMEOUT,
        )
        if isinstance(res, (list, tuple)) and res and res[0]:
            _invalidate_balance_cache()
            _detect_balance_mode(client, refresh=True)
            return client
    return None


def _fetch_balance_safe(
    client: Any,
    active_mode: str,
    timeout_seconds: Optional[float] = None,
    allow_cache: bool = True,
) -> Tuple[float, str]:
    """Retrieve IQ Option balance for the active verified account (mode + balance_id) with strict cache keying.
    Never reuses a cached balance belonging to a different account or mode, and preserves exact 0.0 balances.
    Returns (balance_float, currency_code).
    """
    global _last_error, _last_balance_cache, _active_currency
    if active_mode not in ('PRACTICE', 'REAL'):
        raise HTTPException(
            409,
            f'Account Not Verified — cannot fetch IQ Option balance while active mode is {active_mode}.',
        )
    timeout = _BALANCE_TIMEOUT if timeout_seconds is None else timeout_seconds
    current_balance_id_key = str(_active_balance_id) if _active_balance_id is not None else None

    if allow_cache and _BALANCE_CACHE_TTL_SECONDS > 0:
        with _state_lock:
            cached = _last_balance_cache
        if (
            cached is not None
            and cached.get('mode') == active_mode
            and cached.get('balanceId') == current_balance_id_key
            and cached.get('sessionGeneration') == _session_generation
            and (time.monotonic() - float(cached.get('ts', 0))) <= _BALANCE_CACHE_TTL_SECONDS
            and _is_client_alive(client)
        ):
            return (float(cached['balance']), str(cached.get('currency') or _active_currency or 'USD'))

    has_low_level_api = hasattr(client, 'api') and hasattr(client.api, 'get_balances')

    if not has_low_level_api:
        try:
            raw_bal = _run_with_timeout(client.get_balance, timeout, 'get_balance')
        except TimeoutError:
            _last_error = f'Timed out retrieving IQ Option balance after {timeout:.1f}s.'
            raise HTTPException(504, 'IQ Option upstream timed out retrieving account balance.') from None
        except HTTPException:
            raise
        except Exception as exc:
            _last_error = _sanitize_error(f'get_balance() failed: {type(exc).__name__}: {exc}')
            raise HTTPException(502, f'Failed to retrieve account balance ({type(exc).__name__}).') from None
        parsed_bal = _parse_finite_float(raw_bal)
        if parsed_bal is None:
            _last_error = 'Broker did not return a valid numeric account balance.'
            raise HTTPException(502, 'Broker did not return a valid numeric account balance.')
        curr = str(getattr(client, 'currency', None) or _active_currency or 'USD').upper()
        with _state_lock:
            _last_balance_cache = {
                'balance': parsed_bal,
                'currency': curr,
                'mode': active_mode,
                'balanceId': current_balance_id_key,
                'sessionGeneration': _session_generation,
                'ts': time.monotonic(),
            }
        return (parsed_bal, curr)

    last_exc: Optional[Exception] = None
    for attempt in range(2):
        try:
            if not _is_client_alive(client):
                reconnected = _try_reconnect_session(client, 'AUTO')
                if reconnected is None:
                    raise ConnectionError('IQ Option WebSocket session is disconnected.')
                client = reconnected
            _reset_iq_global_locks()
            client.api.balances_raw = None
            _run_with_timeout(client.api.get_balances, min(timeout, 4.0), 'send_get_balances')
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                raw = getattr(client.api, 'balances_raw', None)
                if raw is not None:
                    msg_list = raw.get('msg') if isinstance(raw, dict) else None
                    if not isinstance(msg_list, list):
                        raise RuntimeError('Invalid balances payload from broker.')
                    target_id = _active_balance_id
                    if target_id is None:
                        try:
                            import iqoptionapi.global_value as global_value
                            target_id = _coerce_balance_id(getattr(global_value, 'balance_id', None))
                        except Exception:
                            target_id = None
                    expected_type = 1 if active_mode == 'REAL' else 4
                    matched_amount = None
                    matched_currency = _active_currency or 'USD'
                    found_entry = False
                    # Match strictly by active balance_id first, verifying type agrees with detected active_mode.
                    # Never fall back to a different wallet's balance if target_id was explicitly verified!
                    if target_id is not None:
                        for entry in msg_list:
                            if not isinstance(entry, dict):
                                continue
                            entry_bid = _coerce_balance_id(entry.get('id'))
                            if entry_bid is not None and str(entry_bid) == str(target_id):
                                if _coerce_int(entry.get('type')) in (None, expected_type):
                                    matched_amount = entry.get('amount')
                                    if entry.get('currency'):
                                        matched_currency = str(entry.get('currency')).upper()
                                    found_entry = True
                                    break
                    else:
                        for entry in msg_list:
                            if isinstance(entry, dict) and _coerce_int(entry.get('type')) == expected_type:
                                matched_amount = entry.get('amount')
                                if entry.get('currency'):
                                    matched_currency = str(entry.get('currency')).upper()
                                found_entry = True
                                break
                    if not found_entry:
                        raise RuntimeError(f'Balance entry for verified {active_mode} account not found.')
                    parsed_amount = _parse_finite_float(matched_amount)
                    if parsed_amount is None:
                        raise RuntimeError('Broker returned missing or non-numeric balance amount.')
                    _active_currency = matched_currency
                    with _state_lock:
                        _last_balance_cache = {
                            'balance': parsed_amount,
                            'currency': matched_currency,
                            'mode': active_mode,
                            'balanceId': str(target_id) if target_id is not None else current_balance_id_key,
                            'sessionGeneration': _session_generation,
                            'ts': time.monotonic(),
                        }
                    return (parsed_amount, matched_currency)
                if not _is_client_alive(client):
                    break
                time.sleep(0.05)
        except HTTPException:
            raise
        except Exception as exc:
            last_exc = exc
            _last_error = _sanitize_error(f'get_balances failed: {type(exc).__name__}: {exc}')

        # Only reconnect if the WebSocket actually died; if still alive, retry read on the SAME healthy session
        if attempt == 0 and not _is_client_alive(client):
            try:
                reconnected = _try_reconnect_session(client, 'AUTO')
                if reconnected is None:
                    break
                client = reconnected
            except HTTPException:
                break
            except Exception as exc:
                last_exc = exc
                _last_error = _sanitize_error(f'balance reconnect failed: {type(exc).__name__}: {exc}')
                break

    if last_exc is not None:
        raise HTTPException(502, f'IQ Option upstream error retrieving balance ({type(last_exc).__name__}).') from None
    _last_error = 'Timed out waiting for IQ Option account balance.'
    raise HTTPException(504, 'IQ Option upstream timed out retrieving account balance.')


def _resolve_active_id(client: Any, clean_symbol: str) -> Optional[int]:
    global _opcodes_updated
    try:
        from iqoptionapi.constants import ACTIVES
    except Exception:
        return None

    if clean_symbol in ACTIVES:
        return int(ACTIVES[clean_symbol])

    upper_map = {str(k).upper(): v for k, v in ACTIVES.items()}
    if clean_symbol in upper_map:
        return int(upper_map[clean_symbol])

    if not _opcodes_updated and hasattr(client, 'update_ACTIVES_OPCODE'):
        _opcodes_updated = True
        try:
            _run_with_timeout(client.update_ACTIVES_OPCODE, 5.0, 'update_ACTIVES_OPCODE')
            if clean_symbol in ACTIVES:
                return int(ACTIVES[clean_symbol])
            upper_map = {str(k).upper(): v for k, v in ACTIVES.items()}
            if clean_symbol in upper_map:
                return int(upper_map[clean_symbol])
        except Exception:
            pass
    return None


def _fetch_candles_safe(
    client: Any,
    clean_symbol: str,
    interval: int,
    count: int,
    active_mode: str = 'AUTO',
    timeout_seconds: Optional[float] = None,
) -> list:
    global _last_error
    timeout = _CANDLES_TIMEOUT if timeout_seconds is None else timeout_seconds
    has_low_level_api = (
        hasattr(client, 'api')
        and hasattr(client.api, 'getcandles')
        and hasattr(client.api, 'candles')
    )

    if not has_low_level_api:
        try:
            rows = _run_with_timeout(
                lambda: client.get_candles(clean_symbol, interval, count, int(time.time())),
                timeout,
                f'get_candles_{clean_symbol}',
            )
        except TimeoutError:
            _last_error = f'Timed out waiting for IQ Option candles for {clean_symbol}.'
            raise HTTPException(504, f'IQ Option upstream timed out returning candles for {clean_symbol}.') from None
        except HTTPException:
            raise
        except Exception as exc:
            _last_error = _sanitize_error(f'get_candles({clean_symbol}) failed: {type(exc).__name__}: {exc}')
            raise HTTPException(502, f'Broker failed to retrieve candles for {clean_symbol} ({type(exc).__name__}).') from None
        if not isinstance(rows, list):
            raise HTTPException(502, f'Broker did not return valid candles for {clean_symbol}.')
        return rows

    active_id = _resolve_active_id(client, clean_symbol)
    if active_id is None:
        raise HTTPException(404, f'Unsupported or unknown IQ Option symbol "{clean_symbol}".')

    last_exc: Optional[Exception] = None
    for attempt in range(2):
        try:
            if not _is_client_alive(client):
                reconnected = _try_reconnect_session(client, 'AUTO')
                if reconnected is None:
                    raise ConnectionError('IQ Option WebSocket session is disconnected.')
                client = reconnected
            _reset_iq_global_locks()
            client.api.candles.candles_data = None
            _run_with_timeout(
                lambda: client.api.getcandles(int(active_id), int(interval), int(count), int(time.time())),
                min(timeout, 4.0),
                f'send_getcandles_{clean_symbol}',
            )
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                rows = getattr(client.api.candles, 'candles_data', None)
                if rows is not None:
                    if not isinstance(rows, list):
                        raise HTTPException(502, f'Broker returned invalid candle payload for {clean_symbol}.')
                    return rows
                if not _is_client_alive(client):
                    break
                time.sleep(0.05)
        except HTTPException:
            raise
        except Exception as exc:
            last_exc = exc
            _last_error = _sanitize_error(f'getcandles({clean_symbol}) failed: {type(exc).__name__}: {exc}')

        # Only reconnect if the WebSocket actually died; preserve healthy sessions on transient read timeouts
        if attempt == 0 and not _is_client_alive(client):
            try:
                reconnected = _try_reconnect_session(client, 'AUTO')
                if reconnected is None:
                    break
                client = reconnected
            except HTTPException:
                break
            except Exception as exc:
                last_exc = exc
                _last_error = _sanitize_error(f'reconnect failed: {type(exc).__name__}: {exc}')
                break

    if last_exc is not None:
        raise HTTPException(502, f'IQ Option upstream error retrieving candles for {clean_symbol} ({type(last_exc).__name__}).') from None
    _last_error = f'Timed out waiting for IQ Option candles for {clean_symbol}.'
    raise HTTPException(504, f'IQ Option upstream timed out returning candles for {clean_symbol}.')


_BUILTIN_ACTIVES_MAP: Dict[int, str] = {
    1: 'EURUSD',
    2: 'EURGBP',
    3: 'GBPJPY',
    4: 'EURJPY',
    5: 'GBPUSD',
    6: 'USDJPY',
    7: 'AUDCAD',
    8: 'NZDUSD',
    72: 'USDCHF',
    76: 'EURUSD-OTC',
    77: 'EURGBP-OTC',
    78: 'USDCHF-OTC',
    79: 'EURJPY-OTC',
    80: 'NZDUSD-OTC',
    81: 'GBPUSD-OTC',
    82: 'GBPJPY-OTC',
    83: 'AUDCAD-OTC',
    84: 'AUDUSD-OTC',
    85: 'USDJPY-OTC',
    86: 'AUDJPY-OTC',
    99: 'AUDUSD',
    100: 'USDCAD',
    101: 'AUDJPY',
    102: 'GBPCAD',
    103: 'EURCAD',
    104: 'EURAUD',
    105: 'EURNZD',
    107: 'CHFJPY',
    108: 'CADCHF',
    168: 'USDNOK',
    212: 'GBPCHF',
}

_DIGITAL_INST_RE = re.compile(r'^do([A-Z0-9-]+?)(?:20\d{6}|\d{8,12})(?:PT\d+[MH]([CP]))?', re.IGNORECASE)


def _normalize_symbol_token(raw: Any) -> str:
    return str(raw or '').strip().upper().replace('/', '')


def _resolve_symbol_from_active_id(active_id: Any) -> Optional[str]:
    aid = _coerce_int(active_id)
    if aid is None:
        return None
    try:
        from iqoptionapi.constants import ACTIVES
        matched_names = [str(k) for k, v in ACTIVES.items() if _coerce_int(v) == aid]
        if matched_names:
            non_op = [n for n in matched_names if not n.lower().endswith('-op')]
            chosen = (non_op[0] if non_op else matched_names[0])
            return _normalize_symbol_token(chosen)
    except Exception:
        pass
    return _BUILTIN_ACTIVES_MAP.get(aid)


def _parse_digital_instrument_id(inst_id: Any) -> Tuple[Optional[str], Optional[str]]:
    if not inst_id or not isinstance(inst_id, str):
        return (None, None)
    m = _DIGITAL_INST_RE.match(inst_id.strip())
    if not m:
        return (None, None)
    sym = _normalize_symbol_token(m.group(1)) or None
    cp = (m.group(2) or '').upper()
    direction = 'CALL' if cp == 'C' else ('PUT' if cp == 'P' else None)
    return (sym, direction)


def _normalize_epoch_seconds(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return None
        try:
            num = float(s)
        except ValueError:
            try:
                iso = s[:-1] + '+00:00' if s.endswith('Z') else s
                dt = datetime.fromisoformat(iso)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return dt.timestamp()
            except Exception:
                return None
    elif isinstance(val, (int, float)):
        num = float(val)
    else:
        return None
    if not math.isfinite(num) or num <= 0:
        return None
    if num > 1e14:
        num /= 1_000_000.0
    elif num > 1e11:
        num /= 1000.0
    return num


def _normalize_direction_token(val: Any) -> Optional[str]:
    if val is None:
        return None
    raw = str(val).strip().upper()
    if not raw:
        return None
    if raw in ('CALL', 'BUY'):
        return 'CALL'
    if raw in ('PUT', 'SELL'):
        return 'PUT'
    return raw


def _format_iso_utc(ts: Optional[float]) -> Optional[str]:
    norm = _normalize_epoch_seconds(ts)
    if norm is None:
        return None
    try:
        return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(norm))
    except Exception:
        return None


def _symbols_match(sym_a: Any, sym_b: Any) -> bool:
    norm_a = _normalize_symbol_token(sym_a)
    norm_b = _normalize_symbol_token(sym_b)
    if not norm_a or not norm_b or norm_a == 'UNKNOWN' or norm_b == 'UNKNOWN':
        return False
    if norm_a == norm_b:
        return True
    if norm_a.replace('-', '') == norm_b.replace('-', ''):
        return True
    return False


def _extract_order_candidate_fields(item: dict, fallback_open_ts: Optional[float] = None) -> dict:
    """Normalize IQ Option binary, turbo, digital, optioninfo, and WS event item shapes."""
    raw_event = item.get('raw_event') if isinstance(item.get('raw_event'), dict) else {}
    nested_result = item.get('result') if isinstance(item.get('result'), dict) else {}
    nested_option = item.get('option') if isinstance(item.get('option'), dict) else {}

    oid: Any = None
    all_ids: List[str] = []
    for src in (item, raw_event, nested_result, nested_option):
        if not isinstance(src, dict):
            continue
        for key in ('external_id', 'option_id', 'order_id', 'id', 'position_id', 'ticket'):
            val = src.get(key)
            if val is not None and not isinstance(val, (bool, dict, list)) and str(val).strip() != '':
                s_val = str(val).strip()
                if oid is None:
                    oid = s_val
                if s_val not in all_ids:
                    all_ids.append(s_val)
        order_ids = src.get('order_ids')
        if isinstance(order_ids, list):
            for ov in order_ids:
                if ov is not None and not isinstance(ov, (bool, dict, list)) and str(ov).strip() != '':
                    s_ov = str(ov).strip()
                    if oid is None:
                        oid = s_ov
                    if s_ov not in all_ids:
                        all_ids.append(s_ov)

    inst_id = (
        item.get('instrument_id')
        or raw_event.get('instrument_id')
        or item.get('instrumentId')
        or nested_option.get('instrument_id')
    )
    inst_sym, inst_dir = _parse_digital_instrument_id(inst_id)

    raw_sym = (
        item.get('active')
        or item.get('instrument_underlying')
        or item.get('underlying')
        or item.get('symbol')
        or item.get('active_name')
        or item.get('asset')
        or raw_event.get('active')
        or raw_event.get('instrument_underlying')
        or raw_event.get('underlying')
        or raw_event.get('symbol')
        or nested_result.get('active')
        or nested_result.get('symbol')
        or nested_option.get('active')
        or nested_option.get('symbol')
        or inst_sym
    )
    symbol = _normalize_symbol_token(raw_sym) if raw_sym else ''
    if not symbol:
        for aid_val in (
            item.get('active_id'),
            item.get('asset_id'),
            item.get('instrument_active_id'),
            raw_event.get('active_id'),
            raw_event.get('asset_id'),
            raw_event.get('instrument_active_id'),
            nested_result.get('active_id'),
            nested_option.get('active_id'),
        ):
            resolved = _resolve_symbol_from_active_id(aid_val)
            if resolved:
                symbol = resolved
                break

    raw_dir = None
    for src in (item, raw_event, nested_result, nested_option):
        if not isinstance(src, dict):
            continue
        for key in ('direction', 'instrument_dir', 'dir', 'side'):
            if src.get(key):
                raw_dir = src.get(key)
                break
        if raw_dir is not None:
            break
    if raw_dir is None:
        raw_dir = inst_dir
    direction = _normalize_direction_token(raw_dir)

    amount: Optional[float] = None
    for src in (item, raw_event, nested_result, nested_option):
        if not isinstance(src, dict):
            continue
        for key in ('invest', 'buy_amount', 'amount', 'volume', 'sum', 'enrolled_amount', 'price'):
            parsed = _parse_finite_float(src.get(key))
            if parsed is not None and parsed > 0:
                amount = parsed
                break
        if amount is not None:
            break

    open_ts: Optional[float] = None
    for src in (item, raw_event, nested_result, nested_option):
        if not isinstance(src, dict):
            continue
        for key in (
            'open_time_millisecond',
            'open_time_ms',
            'open_time',
            'created_millisecond',
            'created_at',
            'create_at',
            'created',
            'openedAtEpoch',
            'openedAt',
            'open_at',
            'at',
            'timestamp',
        ):
            parsed_ts = _normalize_epoch_seconds(src.get(key))
            if parsed_ts is not None:
                open_ts = parsed_ts
                break
        if open_ts is not None:
            break
    has_explicit_open_ts = open_ts is not None
    if open_ts is None and fallback_open_ts is not None:
        open_ts = _normalize_epoch_seconds(fallback_open_ts)

    close_ts: Optional[float] = None
    for src in (item, raw_event, nested_result, nested_option):
        if not isinstance(src, dict):
            continue
        for key in ('close_time_millisecond', 'close_time', 'expired', 'expiration_time', 'expiresAt', 'closedAt'):
            parsed_ts = _normalize_epoch_seconds(src.get(key))
            if parsed_ts is not None:
                close_ts = parsed_ts
                break
        if close_ts is not None:
            break

    open_price: Optional[float] = None
    for src in (item, raw_event, nested_result, nested_option):
        if not isinstance(src, dict):
            continue
        for key in ('open_quote', 'openPrice', 'value', 'open_underlying_price'):
            parsed_p = _parse_finite_float(src.get(key))
            if parsed_p is not None:
                open_price = parsed_p
                break
        if open_price is not None:
            break

    curr_price: Optional[float] = None
    for src in (item, raw_event, nested_option):
        if not isinstance(src, dict):
            continue
        for key in ('current_quote', 'currentPrice', 'close_quote', 'close_value'):
            parsed_c = _parse_finite_float(src.get(key))
            if parsed_c is not None:
                curr_price = parsed_c
                break
        if curr_price is not None:
            break

    win_amount = _parse_finite_float(
        item.get('win_amount')
        if item.get('win_amount') is not None
        else (
            raw_event.get('win_amount')
            if raw_event.get('win_amount') is not None
            else nested_option.get('win_amount')
        )
    )
    pnl = None
    for src in (item, raw_event, nested_option):
        if not isinstance(src, dict):
            continue
        for key in ('pnl_realized', 'pnl', 'profit'):
            parsed_pnl = _parse_finite_float(src.get(key))
            if parsed_pnl is not None:
                pnl = parsed_pnl
                break
        if pnl is not None:
            break
    close_profit = _parse_finite_float(
        item.get('close_profit')
        if item.get('close_profit') is not None
        else (
            raw_event.get('close_profit')
            if raw_event.get('close_profit') is not None
            else nested_option.get('close_profit')
        )
    )
    if pnl is None and win_amount is not None and amount is not None:
        pnl = round(win_amount - amount, 4)
    elif pnl is None and close_profit is not None and amount is not None:
        pnl = round(close_profit - amount, 4)

    status_raw = str(
        item.get('status')
        or raw_event.get('status')
        or nested_option.get('status')
        or item.get('win')
        or ''
    ).strip().lower()
    is_closed = bool(
        status_raw in ('closed', 'settled', 'win', 'loose', 'loss', 'equal')
        or item.get('close_time') is not None
        or (win_amount is not None and status_raw != 'open')
    )

    inst_hint = str(
        item.get('instrument_type')
        or item.get('instrumentType')
        or item.get('source')
        or raw_event.get('instrument_type')
        or ('digital' if inst_id else 'binary')
    ).lower()
    instrument_type = 'digital' if 'digital' in inst_hint else 'binary'

    return {
        'id': oid,
        'all_ids': all_ids,
        'symbol': symbol or 'UNKNOWN',
        'direction': direction,
        'amount': amount,
        'open_ts': open_ts,
        'has_explicit_open_ts': has_explicit_open_ts,
        'close_ts': close_ts,
        'open_price': open_price,
        'curr_price': curr_price,
        'win_amount': win_amount,
        'pnl': pnl,
        'status_raw': status_raw,
        'is_closed': is_closed,
        'instrument_type': instrument_type,
    }


def _normalize_broker_position(raw: dict, default_mode: str, instrument_hint: str = 'binary') -> Optional[dict]:
    if not isinstance(raw, dict):
        return None
    fields = _extract_order_candidate_fields(raw)
    if fields['id'] is None:
        return None
    raw_dir = fields['direction'] or 'CALL'
    side = 'BUY' if raw_dir in ('CALL', 'BUY') else 'SELL'
    stake = fields['amount'] if fields['amount'] is not None else 0.0
    open_price = fields['open_price'] if fields['open_price'] is not None else 0.0
    opened_at = raw.get('openedAt') or _format_iso_utc(fields['open_ts'])
    expires_at = raw.get('expiresAt') or _format_iso_utc(fields['close_ts'])
    inst_str = str(raw.get('instrument_type') or raw.get('instrumentType') or instrument_hint or fields['instrument_type'])
    return {
        'ticket': str(fields['id']),
        'symbol': fields['symbol'],
        'side': side,
        'volume': stake,
        'openPrice': open_price,
        'currentPrice': fields['curr_price'],
        'profit': fields['pnl'],
        'sl': None,
        'tp': None,
        'openedAt': opened_at,
        'expiresAt': expires_at,
        'instrumentType': inst_str,
        'mode': str(raw.get('mode') or default_mode).upper(),
        'canClose': True,
        'comment': f"IQ Option {inst_str.upper()} ({default_mode})",
    }


def _extract_positions_list(res: Any) -> Optional[List[dict]]:
    raw_list = None
    if isinstance(res, (list, tuple)) and len(res) >= 2 and res[0]:
        if isinstance(res[1], dict):
            msg_sub = res[1].get('msg') if isinstance(res[1].get('msg'), dict) else {}
            raw_list = (
                res[1].get('positions')
                or msg_sub.get('positions')
                or res[1].get('items')
                or msg_sub.get('items')
            )
        elif isinstance(res[1], list):
            raw_list = res[1]
    elif isinstance(res, dict):
        msg_sub = res.get('msg') if isinstance(res.get('msg'), dict) else {}
        raw_list = (
            res.get('positions')
            or msg_sub.get('positions')
            or res.get('items')
            or msg_sub.get('items')
        )
    elif isinstance(res, list):
        raw_list = res
    if isinstance(raw_list, list):
        return [x for x in raw_list if isinstance(x, dict)]
    return None


def _query_positions_safe(client: Any, inst: str, timeout_s: float = 1.8) -> List[dict]:
    """Query broker open positions safely without leaving hung spinning worker threads on real iqoptionapi clients."""
    api = getattr(client, 'api', None)
    if api is not None and hasattr(api, 'get_positions') and hasattr(api, 'send_websocket_request') and hasattr(api, 'positions'):
        try:
            api.positions = None
            api.get_positions(inst)
            deadline = time.monotonic() + timeout_s
            while time.monotonic() < deadline:
                if _is_worker_cancelled():
                    return []
                pos_payload = getattr(api, 'positions', None)
                if isinstance(pos_payload, dict):
                    st = pos_payload.get('status')
                    if st in (None, 200, 2000):
                        extracted = _extract_positions_list(pos_payload.get('msg'))
                        if extracted is None:
                            extracted = _extract_positions_list(pos_payload)
                        return extracted or []
                    return []
                time.sleep(0.05)
            return []
        except Exception:
            return []
    if hasattr(client, 'get_positions'):
        try:
            res = _run_with_timeout(lambda i=inst: client.get_positions(i), max(timeout_s, 2.0), f'get_positions_{inst}')
            return _extract_positions_list(res) or []
        except Exception:
            return []
    return []


def _query_portfolio_positions_safe(client: Any, timeout_s: float = 1.8) -> List[dict]:
    """Query unified portfolio.get-positions when client.api exposes direct WebSocket RPC."""
    api = getattr(client, 'api', None)
    if api is None or not hasattr(api, 'send_websocket_request'):
        return []
    try:
        import iqoptionapi.global_value as global_value
        bal_id = _coerce_int(getattr(global_value, 'balance_id', None))
    except Exception:
        bal_id = None
    if bal_id is None:
        bal_id = _coerce_int(_active_balance_id)
    if bal_id is None:
        return []

    req_id = f'nt-portfolio-pos-{int(time.time() * 1000)}'
    pending_ids = getattr(api, '_nt_pending_req_ids', None)
    if not isinstance(pending_ids, set):
        pending_ids = set()
        api._nt_pending_req_ids = pending_ids
    resp_map = getattr(api, '_nt_ws_responses', None)
    if not isinstance(resp_map, dict):
        resp_map = {}
        api._nt_ws_responses = resp_map
    pending_ids.add(req_id)
    try:
        api.send_websocket_request(
            'sendMessage',
            {
                'name': 'portfolio.get-positions',
                'body': {
                    'instrument_types': ['turbo-option', 'binary-option', 'digital-option'],
                    'user_balance_id': int(bal_id),
                },
            },
            request_id=req_id,
        )
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if _is_worker_cancelled():
                return []
            if req_id in resp_map:
                raw_resp = resp_map.pop(req_id, None)
                if isinstance(raw_resp, dict):
                    return _extract_positions_list(raw_resp) or []
                return []
            time.sleep(0.05)
    except Exception:
        return []
    finally:
        pending_ids.discard(req_id)
        resp_map.pop(req_id, None)
    return []


def _extract_optioninfo_items(data: Any) -> Tuple[List[dict], List[dict]]:
    """Return (open_items, closed_items) from get_optioninfo_v2 or get_optioninfo responses."""
    payload = None
    if isinstance(data, dict):
        payload = data
    elif isinstance(data, (list, tuple)) and len(data) >= 2 and data[0] and isinstance(data[1], dict):
        payload = data[1]
    if not isinstance(payload, dict):
        return ([], [])

    open_items: List[dict] = []
    closed_items: List[dict] = []

    containers = [payload]
    if isinstance(payload.get('msg'), dict):
        containers.append(payload['msg'])
        if isinstance(payload['msg'].get('result'), dict):
            containers.append(payload['msg']['result'])
    if isinstance(payload.get('result'), dict):
        containers.append(payload['result'])

    for box in containers:
        for key in ('open_options', 'active_options', 'opened_options'):
            val = box.get(key)
            if isinstance(val, list):
                open_items.extend(x for x in val if isinstance(x, dict))
        for key in ('closed_options', 'closed', 'options'):
            val = box.get(key)
            if isinstance(val, list):
                closed_items.extend(x for x in val if isinstance(x, dict))

    msg_val = payload.get('msg')
    if isinstance(msg_val, list):
        closed_items.extend(x for x in msg_val if isinstance(x, dict))
    res_val = payload.get('result')
    if isinstance(res_val, list):
        closed_items.extend(x for x in res_val if isinstance(x, dict))

    return (open_items, closed_items)


def _query_optioninfo_safe(client: Any, limit: int = 30, timeout_s: float = 2.5) -> Tuple[List[dict], List[dict]]:
    open_all: List[dict] = []
    closed_all: List[dict] = []
    api = getattr(client, 'api', None)

    # Low-level non-spinning query for get_options_v2 if real iqoptionapi client
    if api is not None and hasattr(api, 'get_options_v2') and hasattr(api, 'send_websocket_request') and hasattr(api, 'get_options_v2_data'):
        try:
            api.get_options_v2_data = None
            api.get_options_v2(limit, 'binary,turbo')
            deadline = time.monotonic() + timeout_s
            while time.monotonic() < deadline:
                if _is_worker_cancelled():
                    break
                val = getattr(api, 'get_options_v2_data', None)
                if val is not None:
                    o_items, c_items = _extract_optioninfo_items(val)
                    open_all.extend(o_items)
                    closed_all.extend(c_items)
                    break
                time.sleep(0.05)
        except Exception:
            pass
    elif hasattr(client, 'get_optioninfo_v2'):
        try:
            data = _run_with_timeout(lambda: client.get_optioninfo_v2(limit), timeout_s, 'get_optioninfo_v2')
            o_items, c_items = _extract_optioninfo_items(data)
            open_all.extend(o_items)
            closed_all.extend(c_items)
        except Exception:
            pass

    if not open_all and not closed_all:
        if api is not None and hasattr(api, 'get_options') and hasattr(api, 'send_websocket_request') and hasattr(api, 'api_game_getoptions_result'):
            try:
                api.api_game_getoptions_result = None
                api.get_options(limit)
                deadline = time.monotonic() + min(timeout_s, 1.8)
                while time.monotonic() < deadline:
                    if _is_worker_cancelled():
                        break
                    val = getattr(api, 'api_game_getoptions_result', None)
                    if val is not None:
                        o_items, c_items = _extract_optioninfo_items(val)
                        open_all.extend(o_items)
                        closed_all.extend(c_items)
                        break
                    time.sleep(0.05)
            except Exception:
                pass
        elif hasattr(client, 'get_optioninfo'):
            try:
                data = _run_with_timeout(lambda: client.get_optioninfo(limit), min(timeout_s, 2.0), 'get_optioninfo')
                o_items, c_items = _extract_optioninfo_items(data)
                open_all.extend(o_items)
                closed_all.extend(c_items)
            except Exception:
                pass

    return (open_all, closed_all)


def _query_position_history_v2_safe(client: Any, submit_ts: float, timeout_s: float = 2.0) -> List[dict]:
    items: List[dict] = []
    api = getattr(client, 'api', None)
    start_s = max(0, int(submit_ts) - 180)
    end_s = int(time.time()) + 180

    if api is not None and hasattr(api, 'get_position_history_v2') and hasattr(api, 'send_websocket_request') and hasattr(api, 'position_history_v2'):
        for inst in ('digital-option', 'turbo-option', 'binary-option'):
            try:
                api.position_history_v2 = None
                api.get_position_history_v2(inst, 20, 0, start_s, end_s)
                deadline = time.monotonic() + 1.2
                while time.monotonic() < deadline:
                    if _is_worker_cancelled():
                        return items
                    ph = getattr(api, 'position_history_v2', None)
                    if isinstance(ph, dict):
                        st = ph.get('status')
                        if st in (None, 200, 2000):
                            extracted = _extract_positions_list(ph.get('msg'))
                            if extracted is None:
                                extracted = _extract_positions_list(ph)
                            if extracted:
                                items.extend(extracted)
                        break
                    time.sleep(0.05)
            except Exception:
                continue
        return items

    if hasattr(client, 'get_position_history_v2'):
        for inst in ('digital-option', 'turbo-option', 'binary-option'):
            try:
                res = _run_with_timeout(
                    lambda i=inst: client.get_position_history_v2(i, 20, 0, start_s, end_s),
                    min(timeout_s, 1.8),
                    f'reconcile_pos_hist_{inst}',
                )
                extracted = _extract_positions_list(res)
                if extracted:
                    items.extend(extracted)
            except Exception:
                continue
    return items


def _check_order_outcome_safe(client: Any, order_id: str, tracked: Optional[dict] = None) -> dict:
    """Inspect IQ Option order status / win-loss outcome with bounded non-blocking timeout."""
    now_iso = _format_iso_utc(time.time()) or ''
    instrument_type = (tracked or {}).get('instrumentType', 'binary')
    numeric_id: Any = int(order_id) if str(order_id).isdigit() else order_id
    target_oid_str = str(order_id)

    # 1. Try digital position settlement check
    if instrument_type == 'digital' and hasattr(client, 'check_win_digital_v2'):
        try:
            res = _run_with_timeout(lambda: client.check_win_digital_v2(numeric_id), 2.5, 'check_win_digital_v2')
            if isinstance(res, (list, tuple)) and len(res) >= 2 and res[0]:
                pnl = _parse_finite_float(res[1])
                return {
                    'found': True,
                    'brokerOrderId': target_oid_str,
                    'status': 'CLOSED',
                    'filledPrice': (tracked or {}).get('filledPrice'),
                    'realizedPnl': pnl,
                    'updatedAt': now_iso,
                    'note': f'IQ Option digital trade settled (P&L: {pnl}).',
                }
        except Exception:
            pass

    # 2. Check recent WS order frames captured on client.api
    api = getattr(client, 'api', None)
    if api is not None:
        buf = getattr(api, '_nt_recent_order_events', None)
        if isinstance(buf, deque):
            for ev in reversed(list(buf)):
                raw = ev.get('raw') if isinstance(ev, dict) else None
                if not isinstance(raw, dict):
                    continue
                inner = raw.get('msg') if isinstance(raw.get('msg'), dict) else raw
                fields = _extract_order_candidate_fields(inner)
                if target_oid_str in fields['all_ids']:
                    if fields['is_closed'] or ev.get('name') == 'option-closed':
                        return {
                            'found': True,
                            'brokerOrderId': target_oid_str,
                            'status': 'CLOSED',
                            'filledPrice': fields['open_price'] or (tracked or {}).get('filledPrice'),
                            'realizedPnl': fields['pnl'],
                            'updatedAt': now_iso,
                            'note': f"IQ Option WS trade settled (P&L: {fields['pnl']}).",
                        }

    # 3. Try binary/turbo async order lookup (non-blocking — avoids check_win_v3 infinite wait!)
    if hasattr(client, 'get_async_order'):
        try:
            info = _run_with_timeout(lambda: client.get_async_order(numeric_id), 2.5, 'get_async_order')
            if isinstance(info, dict):
                pos_changed = info.get('position-changed') or info.get('option-closed')
                if isinstance(pos_changed, dict):
                    msg = pos_changed.get('msg') if isinstance(pos_changed.get('msg'), dict) else pos_changed
                    status_raw = str(msg.get('status') or '').lower()
                    pnl = _parse_finite_float(msg.get('pnl_realized') if msg.get('pnl_realized') is not None else msg.get('pnl'))
                    close_profit = _parse_finite_float(msg.get('close_profit'))
                    invest = _parse_finite_float(msg.get('invest')) or _parse_finite_float((tracked or {}).get('amount'))
                    if pnl is None and close_profit is not None and invest is not None:
                        pnl = round(close_profit - invest, 4)
                    open_quote = _parse_finite_float(msg.get('open_quote')) or (tracked or {}).get('filledPrice')
                    if status_raw == 'closed' or 'option-closed' in info or msg.get('close_time'):
                        return {
                            'found': True,
                            'brokerOrderId': target_oid_str,
                            'status': 'CLOSED',
                            'filledPrice': open_quote,
                            'realizedPnl': pnl,
                            'updatedAt': now_iso,
                            'note': f'IQ Option trade settled (P&L: {pnl}).',
                        }
                    return {
                        'found': True,
                        'brokerOrderId': target_oid_str,
                        'status': 'FILLED',
                        'filledPrice': open_quote,
                        'realizedPnl': pnl,
                        'updatedAt': now_iso,
                        'note': 'IQ Option trade currently open.',
                    }
        except Exception:
            pass

    # 4. Query open/closed options history safely
    open_opts, closed_opts = _query_optioninfo_safe(client, limit=25, timeout_s=3.0)
    for item in closed_opts:
        fields = _extract_order_candidate_fields(item)
        if target_oid_str in fields['all_ids']:
            invest = fields['amount'] or _parse_finite_float((tracked or {}).get('amount')) or 0.0
            pnl = fields['pnl']
            if pnl is None and fields['win_amount'] is not None:
                pnl = round(fields['win_amount'] - invest, 4)
            return {
                'found': True,
                'brokerOrderId': target_oid_str,
                'status': 'CLOSED',
                'filledPrice': fields['open_price'] or (tracked or {}).get('filledPrice'),
                'realizedPnl': pnl,
                'updatedAt': now_iso,
                'note': f"IQ Option closed history match ({item.get('win') or 'settled'}).",
            }
    for item in open_opts:
        fields = _extract_order_candidate_fields(item)
        if target_oid_str in fields['all_ids']:
            return {
                'found': True,
                'brokerOrderId': target_oid_str,
                'status': 'FILLED',
                'filledPrice': fields['open_price'] or (tracked or {}).get('filledPrice'),
                'realizedPnl': None,
                'updatedAt': now_iso,
                'note': 'IQ Option trade open in option history.',
            }

    # 5. Fallback: check settled portfolio history v2 for digital/turbo/binary trades already expired
    submit_hint = _normalize_epoch_seconds((tracked or {}).get('submittedAt') or (tracked or {}).get('openedAt')) or (time.time() - 600.0)
    for item in _query_position_history_v2_safe(client, submit_hint, timeout_s=1.8):
        fields = _extract_order_candidate_fields(item)
        if target_oid_str in fields['all_ids']:
            invest = fields['amount'] or _parse_finite_float((tracked or {}).get('amount')) or 0.0
            pnl = fields['pnl']
            if pnl is None and fields['win_amount'] is not None:
                pnl = round(fields['win_amount'] - invest, 4)
            is_settled = bool(fields['is_closed'] or pnl is not None)
            return {
                'found': True,
                'brokerOrderId': target_oid_str,
                'status': 'CLOSED' if is_settled else 'FILLED',
                'filledPrice': fields['open_price'] or (tracked or {}).get('filledPrice'),
                'realizedPnl': pnl,
                'updatedAt': now_iso,
                'note': f'IQ Option portfolio history match (status: {"CLOSED" if is_settled else "OPEN"}).',
            }

    if tracked is not None:
        return {
            'found': True,
            'brokerOrderId': target_oid_str,
            'status': tracked.get('status', 'FILLED'),
            'filledPrice': tracked.get('filledPrice'),
            'realizedPnl': tracked.get('realizedPnl'),
            'updatedAt': now_iso,
            'note': tracked.get('note') or 'Tracked active IQ Option order.',
        }

    return {
        'found': False,
        'brokerOrderId': target_oid_str,
        'status': 'UNKNOWN',
        'filledPrice': None,
        'realizedPnl': None,
        'updatedAt': now_iso,
        'note': f'Order {order_id} not found on current IQ Option session.',
    }


def _collect_ws_order_candidates(
    client: Any,
    clean_target_symbol: str,
    target_dir: str,
    amount: float,
    confirmed_mode: str,
    active_balance_id: Any,
    ref_timestamps: List[float],
    time_window_before: float,
    time_window_after: float,
    check_request_scoped_ids: bool = False,
) -> List[dict]:
    """Scan in-memory iqoptionapi and connector WebSocket order buffers for a timed-out order."""
    api = getattr(client, 'api', None)
    if api is None:
        return []
    candidates: List[dict] = []

    def _matches_time(ts_val: Optional[float], close_ts_val: Optional[float] = None) -> bool:
        if ts_val is None:
            if close_ts_val is not None and ref_timestamps:
                return close_ts_val >= (min(ref_timestamps) - 60.0)
            return True
        return any((rt - time_window_before) <= ts_val <= (rt + time_window_after) for rt in ref_timestamps)

    def _matches_tight_submit_arrival(received_at: Optional[float]) -> bool:
        if received_at is None or not ref_timestamps:
            return False
        return any((rt - 3.0) <= received_at <= (rt + 30.0) for rt in ref_timestamps)

    def _try_add_payload(
        payload: Any,
        inst_default: str = 'binary',
        allow_minimal_req_id: bool = False,
        event_received_at: Optional[float] = None,
    ) -> None:
        if not isinstance(payload, dict):
            return
        if payload.get('message') or payload.get('error') or payload.get('isSuccessful') is False:
            return
        if not _item_matches_active_wallet(payload, confirmed_mode, active_balance_id):
            return
        fields = _extract_order_candidate_fields(payload, fallback_open_ts=event_received_at)
        if fields['id'] is None:
            return
        has_attrs = (
            fields['symbol'] != 'UNKNOWN'
            and fields['direction'] is not None
            and fields['amount'] is not None
        )
        if has_attrs:
            if (
                not _symbols_match(fields['symbol'], clean_target_symbol)
                or fields['direction'] != target_dir
                or abs(float(fields['amount']) - amount) >= 0.01
                or not _matches_time(fields['open_ts'], fields.get('close_ts'))
            ):
                return
        elif not allow_minimal_req_id:
            return
        else:
            # Verify no conflicting partial attribute disagrees
            if fields['symbol'] != 'UNKNOWN' and not _symbols_match(fields['symbol'], clean_target_symbol):
                return
            if fields['direction'] is not None and fields['direction'] != target_dir:
                return
            if fields['amount'] is not None and abs(float(fields['amount']) - amount) >= 0.01:
                return
            if not _matches_time(fields['open_ts'], fields.get('close_ts')):
                return

        open_ts = fields['open_ts'] or ref_timestamps[0]
        candidates.append({
            'brokerOrderId': str(fields['id']),
            'instrumentType': fields['instrument_type'] or inst_default,
            'filledPrice': fields['open_price'],
            'submittedAt': _format_iso_utc(open_ts),
            'expiresAt': _format_iso_utc(fields['close_ts'] or (open_ts + 60)),
            'status': 'CLOSED' if fields['is_closed'] else 'FILLED',
            'realizedPnl': fields['pnl'],
        })

    # a) Request-scoped buy_multi_option / digital_option_placed_id / buy_id (only on direct timeout path)
    if check_request_scoped_ids:
        bmo = getattr(api, 'buy_multi_option', None)
        if isinstance(bmo, dict):
            for rk, rv in bmo.items():
                if isinstance(rv, dict):
                    _try_add_payload(rv, inst_default='binary', allow_minimal_req_id=(str(rk) == 'buy'))
        dig_id = getattr(api, 'digital_option_placed_id', None)
        if isinstance(dig_id, int) and dig_id > 0:
            candidates.append({
                'brokerOrderId': str(dig_id),
                'instrumentType': 'digital',
                'filledPrice': None,
                'submittedAt': _format_iso_utc(ref_timestamps[0]),
                'expiresAt': _format_iso_utc(ref_timestamps[0] + 60),
                'status': 'FILLED',
                'realizedPnl': None,
            })
        buy_id = getattr(api, 'buy_id', None)
        if isinstance(buy_id, int) and buy_id > 0:
            candidates.append({
                'brokerOrderId': str(buy_id),
                'instrumentType': 'binary',
                'filledPrice': None,
                'submittedAt': _format_iso_utc(ref_timestamps[0]),
                'expiresAt': _format_iso_utc(ref_timestamps[0] + 60),
                'status': 'FILLED',
                'realizedPnl': None,
            })

    # b) socket_option_opened
    soo = getattr(api, 'socket_option_opened', None)
    if isinstance(soo, dict):
        for rv in soo.values():
            if isinstance(rv, dict):
                inner = rv.get('msg') if isinstance(rv.get('msg'), dict) else rv
                _try_add_payload(inner, inst_default='binary')

    # c) order_async
    o_async = getattr(api, 'order_async', None)
    if isinstance(o_async, dict):
        for oid_key, ev_map in o_async.items():
            if not isinstance(ev_map, dict):
                continue
            for ev_payload in ev_map.values():
                if not isinstance(ev_payload, dict):
                    continue
                inner = ev_payload.get('msg') if isinstance(ev_payload.get('msg'), dict) else ev_payload
                if isinstance(inner, dict) and inner.get('id') is None and inner.get('external_id') is None:
                    inner = {**inner, 'id': oid_key}
                _try_add_payload(inner, inst_default='binary')

    # d) _nt_recent_order_events
    buf = getattr(api, '_nt_recent_order_events', None)
    if isinstance(buf, deque):
        for entry in list(buf):
            raw = entry.get('raw') if isinstance(entry, dict) else None
            if not isinstance(raw, dict):
                continue
            ev_name = str(entry.get('name') or '')
            ev_req_id = str(entry.get('request_id') or '')
            ev_received_at = _normalize_epoch_seconds(entry.get('received_at'))
            inner = raw.get('msg') if isinstance(raw.get('msg'), dict) else raw
            allow_req_scoped = (
                (check_request_scoped_ids and ev_name == 'option' and ev_req_id == 'buy')
                or (
                    _matches_tight_submit_arrival(ev_received_at)
                    and ev_name in ('option', 'digital-option-placed', 'buyComplete')
                    and (ev_name != 'option' or ev_req_id == 'buy')
                )
            )
            _try_add_payload(
                inner,
                inst_default='digital' if 'digital' in ev_name else 'binary',
                allow_minimal_req_id=allow_req_scoped,
                event_received_at=ev_received_at,
            )

    return candidates


def _reconcile_timed_out_order(
    client: Any,
    symbol: str,
    direction: str,
    amount: float,
    confirmed_mode: str,
    active_balance_id: Any,
    submit_ts: float,
    server_submit_ts: Optional[float] = None,
    time_window_before: float = 30.0,
    time_window_after: float = 60.0,
    include_closed: bool = True,
    poll_ws_seconds: float = 0.6,
    check_request_scoped_ids: bool = False,
) -> Optional[dict]:
    """After order placement timeout, inspect WS frames, open positions, and recent history to recover brokerOrderId."""
    matched_candidates: List[dict] = []
    clean_target_symbol = _normalize_symbol_token(symbol)
    target_dir = _normalize_direction_token(direction) or direction.strip().upper()

    ref_timestamps: List[float] = [submit_ts]
    norm_srv_ts = _normalize_epoch_seconds(server_submit_ts)
    if norm_srv_ts is not None:
        ref_timestamps.append(norm_srv_ts)

    def _matches_time(ts_val: Optional[float], close_ts_val: Optional[float] = None) -> bool:
        if ts_val is None:
            if close_ts_val is not None:
                return close_ts_val >= (min(ref_timestamps) - 60.0)
            return True
        return any((rt - time_window_before) <= ts_val <= (rt + time_window_after) for rt in ref_timestamps)

    def _append_if_matched(item: dict, default_inst: str = 'binary') -> None:
        if not isinstance(item, dict):
            return
        if not _item_matches_active_wallet(item, confirmed_mode, active_balance_id):
            return
        fields = _extract_order_candidate_fields(item)
        if fields['id'] is None:
            return
        if (
            _symbols_match(fields['symbol'], clean_target_symbol)
            and fields['direction'] == target_dir
            and fields['amount'] is not None
            and abs(float(fields['amount']) - amount) < 0.01
            and _matches_time(fields['open_ts'], fields.get('close_ts'))
        ):
            open_ts = fields['open_ts'] or submit_ts
            matched_candidates.append({
                'brokerOrderId': str(fields['id']),
                'instrumentType': fields['instrument_type'] or default_inst,
                'filledPrice': fields['open_price'],
                'submittedAt': _format_iso_utc(open_ts),
                'expiresAt': _format_iso_utc(fields['close_ts'] or (open_ts + 60)),
                'status': 'CLOSED' if fields['is_closed'] else 'FILLED',
                'realizedPnl': fields['pnl'],
            })

    # 1. Inspect in-memory WebSocket order/position buffers (with bounded settle poll for live sessions)
    api = getattr(client, 'api', None)
    has_live_ws = api is not None and hasattr(api, 'send_websocket_request')
    ws_matches = _collect_ws_order_candidates(
        client,
        clean_target_symbol,
        target_dir,
        amount,
        confirmed_mode,
        active_balance_id,
        ref_timestamps,
        time_window_before,
        time_window_after,
        check_request_scoped_ids=check_request_scoped_ids,
    )
    if not ws_matches and poll_ws_seconds > 0 and has_live_ws:
        poll_deadline = time.monotonic() + min(2.5, poll_ws_seconds)
        while time.monotonic() < poll_deadline and not _is_worker_cancelled():
            time.sleep(0.1)
            ws_matches = _collect_ws_order_candidates(
                client,
                clean_target_symbol,
                target_dir,
                amount,
                confirmed_mode,
                active_balance_id,
                ref_timestamps,
                time_window_before,
                time_window_after,
                check_request_scoped_ids=check_request_scoped_ids,
            )
            if ws_matches:
                break
    matched_candidates.extend(ws_matches)

    # 2. Check open positions via get_positions and unified portfolio.get-positions
    if not matched_candidates:
        for inst in ('turbo-option', 'binary-option', 'digital-option'):
            for item in _query_positions_safe(client, inst, timeout_s=1.8):
                _append_if_matched(item, default_inst='digital' if 'digital' in inst else 'binary')
        if not matched_candidates:
            for item in _query_portfolio_positions_safe(client, timeout_s=1.8):
                _append_if_matched(item, default_inst='binary')

    # 3. Check open_options and closed_options via get_optioninfo_v2 / get_optioninfo
    if not matched_candidates:
        open_opts, closed_opts = _query_optioninfo_safe(client, limit=30, timeout_s=2.5)
        for item in open_opts:
            _append_if_matched(item, default_inst='binary')
        if include_closed:
            for item in closed_opts:
                _append_if_matched(item, default_inst='binary')

    # 4. Fallback: check settled portfolio history v2 (for delayed digital/binary reconciliation)
    if not matched_candidates and include_closed:
        for item in _query_position_history_v2_safe(client, submit_ts, timeout_s=2.0):
            _append_if_matched(item, default_inst='binary')

    dedup: Dict[str, dict] = {}
    for m in matched_candidates:
        oid = m['brokerOrderId']
        if oid not in dedup:
            dedup[oid] = dict(m)
        else:
            prev = dedup[oid]
            if prev.get('filledPrice') is None and m.get('filledPrice') is not None:
                prev['filledPrice'] = m['filledPrice']
            if m.get('status') == 'CLOSED' and prev.get('status') != 'CLOSED':
                prev['status'] = 'CLOSED'
                prev['realizedPnl'] = m.get('realizedPnl')

    unique_matches = list(dedup.values())
    ws_buf = getattr(api, '_nt_recent_order_events', None) if api is not None else None
    _log_diag(
        logging.INFO,
        'reconcile_order_outcome',
        symbol=clean_target_symbol,
        direction=target_dir,
        amount=amount,
        mode=confirmed_mode,
        wsOrderBufferLen=len(ws_buf) if isinstance(ws_buf, deque) else 0,
        matchCount=len(unique_matches),
        recovered=len(unique_matches) == 1,
        ambiguous=len(unique_matches) > 1,
    )
    if len(unique_matches) == 1:
        return unique_matches[0]
    return None


def _normalize_history_item(item: Any, default_mode: str) -> Optional[dict]:
    if not isinstance(item, dict):
        return None
    fields = _extract_order_candidate_fields(item)
    item_id = fields['id']
    symbol = fields['symbol']
    direction = fields['direction'] or 'CALL'
    amount = fields['amount']
    win_amount = fields['win_amount']
    pnl = fields['pnl']
    outcome = str(item.get('win') or item.get('status') or ('win' if (pnl or 0) > 0 else 'loose' if (pnl or 0) < 0 else 'closed')).upper()
    return {
        'id': str(item_id) if item_id is not None else None,
        'symbol': symbol,
        'direction': direction,
        'amount': amount,
        'winAmount': win_amount,
        'pnl': pnl,
        'outcome': outcome,
        'openPrice': fields['open_price'],
        'closePrice': fields['curr_price'],
        'openedAt': item.get('openedAt') or _format_iso_utc(fields['open_ts']),
        'closedAt': item.get('closedAt') or _format_iso_utc(fields['close_ts']),
        'mode': str(item.get('mode') or default_mode).upper(),
    }


@app.get('/health')
async def health(
    mode: Optional[str] = Query(default=None),
    x_iq_mode: Optional[str] = Header(default=None),
):
    """Non-blocking event-loop health endpoint; reports IQ Option's live detected active mode without mutating state."""
    target_mode = _resolve_target_mode(x_iq_mode=x_iq_mode, query_mode=mode)
    connected = False
    confirmed_mode = 'UNVERIFIED'
    mode_verified = False
    lock_busy = False
    connect_in_flight = _inflight_connect is not None

    acquired = _lock.acquire(blocking=False)
    if acquired:
        try:
            cur_client = _client
            if cur_client is not None:
                connected = _is_client_alive(cur_client)
                if connected:
                    confirmed_mode, mode_verified = _peek_balance_mode_nonblocking(cur_client, 'AUTO')
        finally:
            _lock.release()
    else:
        lock_busy = True
        cur_client = _client
        connected = _is_client_alive(cur_client)
        confirmed_mode = _confirmed_mode if connected else 'UNVERIFIED'
        mode_verified = bool(_mode_verified) if connected else False

    busy = bool(lock_busy or connect_in_flight)
    active_op = 'connect' if connect_in_flight else (_busy_operation if lock_busy else None)

    proxy_config_error: Optional[str] = None
    try:
        proxy_configured = bool(_get_proxy_url())
    except ValueError as exc:
        proxy_configured = False
        proxy_config_error = _sanitize_error(str(exc))

    mode_matches = True if target_mode == 'AUTO' else (confirmed_mode == target_mode)
    verified_connected = connected and mode_verified and mode_matches

    verified_account_id = str(_active_balance_id) if (verified_connected and _active_balance_id is not None) else None
    verified_balance_id = _active_balance_id if (verified_connected and _active_balance_id is not None) else None
    avail_wallets = (
        _extract_available_wallets(
            cur_client,
            active_balance_id=_active_balance_id,
            mode_verified=bool(mode_verified),
            confirmed_mode=confirmed_mode,
        )
        if connected
        else []
    )
    wallet_selection_required = bool(
        connected
        and (not verified_connected or confirmed_mode not in ('PRACTICE', 'REAL'))
        and len(avail_wallets) > 0
    )

    return {
        'status': 'running',
        'version': getattr(app, 'version', '0.5.6'),
        'gitCommit': _get_build_commit_sha(),
        'serviceAvailable': True,
        'busy': busy,
        'connectInFlight': connect_in_flight,
        'assetsInFlight': _inflight_assets is not None,
        'busyOperation': active_op,
        'sessionGeneration': _session_generation,
        'connectRequestCount': _connect_request_count,
        'neverConnectedSinceBoot': _connect_request_count == 0,
        'lastConnectStage': _last_connect_stage,
        'lastConnectDurationMs': _last_connect_duration_ms,
        'lastConnectAttempt': _get_safe_last_connect_attempt(),
        'authenticated': bool(connected),
        'authenticatedSession': bool(connected),
        'connected': verified_connected,
        'mode': confirmed_mode if connected else None,
        'activeMode': confirmed_mode if connected else None,
        'requestedMode': target_mode,
        'accountType': confirmed_mode if connected else None,
        'accountId': verified_account_id,
        'balanceId': verified_balance_id,
        'externalAccountId': verified_account_id,
        'accountVerified': bool(verified_connected),
        'modeVerified': mode_verified if connected else False,
        'brokerWalletConfirmed': bool(_broker_wallet_confirmed) if connected else False,
        'availableWalletsCount': len(avail_wallets),
        'availableWalletModes': sorted({w['mode'] for w in avail_wallets}),
        'walletSelectionRequired': wallet_selection_required,
        'companionVerified': False,
        'companionObservationActive': _companion_observation is not None,
        'companionMatchDiag': _companion_match_diag,
        'verificationFailureReason': (
            _mode_detection_diag.get('verificationFailureReason')
            if connected and isinstance(_mode_detection_diag, dict)
            else ('no_authenticated_broker_session' if not connected else None)
        ),
        'modeFollowsBroker': True,
        'modeDetection': _mode_detection_diag if connected else None,
        'activeWsUrl': _active_ws_url if connected else None,
        'activeWsViaProxy': _active_ws_via_proxy if connected else False,
        'proxyConfigured': proxy_configured,
        'proxyConfigError': proxy_config_error,
        'wsProxyMode': _get_ws_proxy_mode(),
        'wsProxyEnabled': _is_ws_proxy_enabled(),
        'candleRetrievalReady': bool(verified_connected),
        'lastCandleCheck': _last_candle_check,
        'orderExecutionSupported': bool(
            (not connected)
            or (verified_connected and confirmed_mode == 'PRACTICE')
        ),
        'positionsSupported': True,
        'closePositionSupported': True,
        'realTradingEnabled': False,
        'credentialsConfigured': bool(os.getenv('IQ_EMAIL') and os.getenv('IQ_PASSWORD')),
        'lastError': _last_error,
        'connectedAt': _connected_at,
    }


@app.get('/network-check')
async def network_check(
    x_connector_token: Optional[str] = Header(default=None),
):
    """Secure, read-only DNS/TCP/TLS/WebSocket/Proxy diagnostic probe (never exposes credentials or modifies session)."""
    _check_auth(x_connector_token)
    ws_urls = _get_ws_candidates()
    ws_probes = await asyncio.gather(
        *(asyncio.to_thread(_probe_ws_endpoint, url, _WS_CONNECT_TIMEOUT, True) for url in ws_urls)
    )
    auth_probe = await asyncio.to_thread(_probe_https_endpoint, 'https://auth.iqoption.com', _WS_CONNECT_TIMEOUT)

    proxy_probe: Optional[dict] = None
    proxy_ws_probes: List[dict] = []
    proxy_configured = False
    proxy_config_error: Optional[str] = None
    try:
        proxy_url = _get_proxy_url()
        if proxy_url:
            proxy_configured = True
            proxy_probe, *proxy_ws_probes = await asyncio.gather(
                asyncio.to_thread(_probe_https_via_proxy, 'https://auth.iqoption.com', proxy_url, _HTTP_CONNECT_TIMEOUT),
                *(asyncio.to_thread(_probe_ws_via_proxy, url, proxy_url, _WS_CONNECT_TIMEOUT) for url in ws_urls),
            )
    except ValueError as exc:
        proxy_config_error = _sanitize_error(str(exc))
        proxy_probe = {
            'proxy': None,
            'target': 'auth.iqoption.com:443',
            'viaProxy': True,
            'ok': False,
            'stage': 'config',
            'error': proxy_config_error,
        }

    proxy_auth_verified = bool(proxy_probe and proxy_probe.get('ok'))
    proxy_ws_verified = any(bool(p.get('ok')) for p in proxy_ws_probes)
    alive_now = _is_client_alive(_client)

    return {
        'status': 'ok',
        'version': getattr(app, 'version', '0.5.6'),
        'gitCommit': _get_build_commit_sha(),
        'serviceAvailable': True,
        'timeoutSeconds': _WS_CONNECT_TIMEOUT,
        'activeWsUrl': _active_ws_url,
        'activeWsViaProxy': _active_ws_via_proxy,
        'proxyConfigured': proxy_configured,
        'proxyConfigError': proxy_config_error,
        'proxyConnectivityVerified': proxy_auth_verified,
        'wsProxyMode': _get_ws_proxy_mode(),
        'wsProxyEnabled': _is_ws_proxy_enabled(),
        'wsProxyConnectivityVerified': proxy_ws_verified,
        'direct': {
            'wsEndpoints': ws_probes,
            'authEndpoint': auth_probe,
        },
        'proxied': {
            'configured': proxy_configured,
            'verified': proxy_auth_verified,
            'wsVerified': proxy_ws_verified,
            'authEndpoint': proxy_probe,
            'wsEndpoints': proxy_ws_probes,
        },
        'brokerSession': {
            'authenticated': alive_now,
            'connected': alive_now and _mode_verified,
            'connectInFlight': _inflight_connect is not None,
            'busyOperation': 'connect' if _inflight_connect is not None else _busy_operation,
            'sessionGeneration': _session_generation,
            'connectRequestCount': _connect_request_count,
            'lastConnectStage': _last_connect_stage,
            'lastConnectDurationMs': _last_connect_duration_ms,
            'lastConnectAttempt': _get_safe_last_connect_attempt(),
            'mode': _confirmed_mode if alive_now else None,
            'accountId': str(_active_balance_id) if (alive_now and _mode_verified and _active_balance_id is not None) else None,
            'balanceId': _active_balance_id if (alive_now and _mode_verified and _active_balance_id is not None) else None,
            'accountVerified': bool(alive_now and _mode_verified),
            'modeVerified': bool(_mode_verified) if alive_now else False,
            'brokerWalletConfirmed': bool(_broker_wallet_confirmed) if alive_now else False,
            'modeFollowsBroker': True,
            'modeDetection': _mode_detection_diag if alive_now else None,
            'candleRetrievalReady': bool(alive_now and _mode_verified),
            'lastCandleCheck': _last_candle_check,
            'lastError': _last_error,
        },
        'wsEndpoints': ws_probes,
        'authEndpoint': auth_probe,
        'proxyAuthEndpoint': proxy_probe,
        'proxyWsEndpoints': proxy_ws_probes,
        'lastConnectDiagnostics': _last_ws_diagnostics,
        'orderExecutionSupported': bool(
            (not alive_now)
            or (_mode_verified and _confirmed_mode == 'PRACTICE')
        ),
        'realTradingEnabled': False,
    }


@app.post('/companion-observation')
def companion_observation_route(
    body: CompanionObservationBody,
    x_connector_token: Optional[str] = Header(default=None),
):
    """Record or clear optional Android Companion telemetry. Never verifies or overrides direct broker wallet state."""
    global _companion_observation, _companion_match_diag
    _check_auth(x_connector_token)

    if not body.active:
        res = _set_companion_observation_state(body)
        return {
            **res,
            'optionalTelemetryOnly': True,
            'authenticatedSession': _is_client_alive(_client),
        }

    # Companion observation alone NEVER establishes an authenticated broker session.
    if _client is None or not _is_client_alive(_client):
        with _state_lock:
            _companion_observation = None
            _companion_match_diag = {
                'hasObservation': False,
                'observationMode': None,
                'observationExpiresAt': None,
                'userId': (body.userId or '').strip()[:120] or None,
                'deviceId': (body.deviceId or '').strip()[:120] or None,
                'accountId': (body.accountId or '').strip()[:120] or None,
                'balancesCount': 0,
                'expectedBalanceType': None,
                'matchedBalanceType': None,
                'matchingWalletsCount': 0,
                'matchResult': 'REJECTED',
                'rejectionReason': 'broker_session_not_authenticated',
                'matchedBalanceId': None,
                'checkedAt': time.time(),
            }
        return {
            'accepted': False,
            'cleared': False,
            'optionalTelemetryOnly': True,
            'authenticatedSession': False,
            'mode': None,
            'reason': 'broker_session_not_authenticated',
            'connectRequestCount': _connect_request_count,
        }

    res = _set_companion_observation_state(body)
    return {
        **res,
        'optionalTelemetryOnly': True,
    }


@app.get('/wallets')
def list_wallets_route(
    x_connector_token: Optional[str] = Header(default=None),
):
    """Return available wallets for the active authenticated IQ Option session."""
    _check_auth(x_connector_token)
    alive = _is_client_alive(_client)
    if not alive or _client is None:
        return {
            'authenticated': False,
            'connected': False,
            'mode': None,
            'walletSelectionRequired': False,
            'availableWallets': [],
            'realTradingEnabled': False,
        }
    avail_wallets = _extract_available_wallets(
        _client,
        active_balance_id=_active_balance_id,
        mode_verified=bool(_mode_verified),
        confirmed_mode=_confirmed_mode,
    )
    wallet_selection_required = bool(
        (not _mode_verified or _confirmed_mode not in ('PRACTICE', 'REAL'))
        and len(avail_wallets) > 0
    )
    return {
        'authenticated': True,
        'connected': bool(_mode_verified and _confirmed_mode in ('PRACTICE', 'REAL')),
        'mode': _confirmed_mode,
        'walletSelectionRequired': wallet_selection_required,
        'availableWallets': avail_wallets,
        'realTradingEnabled': False,
    }


@app.post('/select-wallet')
def select_wallet_route(
    body: SelectWalletBody,
    x_connector_token: Optional[str] = Header(default=None),
):
    """Explicitly select and verify a PRACTICE wallet on the authenticated IQ Option session."""
    _check_auth(x_connector_token)
    norm_mode = _normalize_mode(body.mode) if body.mode else 'PRACTICE'
    if norm_mode == 'REAL':
        raise HTTPException(
            403,
            'Real-money wallet selection and trading are disabled unconditionally. Select a PRACTICE wallet.',
        )
    client = connect(target_mode='AUTO')
    with _bounded_lock(op_name='select_wallet'):
        target_bid, confirmed_mode, balance_val, currency, avail_wallets = _apply_explicit_practice_wallet_selection(
            client,
            balance_id=body.balanceId,
            mode='PRACTICE',
        )
        account_id_str = str(target_bid) if target_bid is not None else None
        return {
            'authenticated': True,
            'connected': True,
            'mode': confirmed_mode,
            'activeMode': confirmed_mode,
            'accountType': confirmed_mode,
            'accountId': account_id_str,
            'balanceId': target_bid,
            'externalAccountId': account_id_str,
            'accountVerified': True,
            'modeVerified': True,
            'brokerWalletConfirmed': True,
            'modeFollowsBroker': True,
            'balance': balance_val,
            'currency': currency,
            'availableWallets': avail_wallets,
            'walletSelectionRequired': False,
            'orderExecutionSupported': True,
            'positionsSupported': True,
            'closePositionSupported': True,
            'realTradingEnabled': False,
            'source': 'IQ_OPTION_UNOFFICIAL',
        }


@app.post('/connect')
def connect_route(
    body: Optional[ConnectBody] = None,
    mode: Optional[str] = Query(default=None),
    x_iq_mode: Optional[str] = Header(default=None),
    x_connector_token: Optional[str] = Header(default=None),
):
    has_body_email = bool(body and body.email and str(body.email).strip())
    has_body_password = bool(body and body.password and str(body.password).strip())
    has_env_creds = bool(os.getenv('IQ_EMAIL') and os.getenv('IQ_PASSWORD'))
    token_required = bool(os.environ.get('IQ_CONNECTOR_TOKEN', '').strip())
    has_token_header = bool(x_connector_token and str(x_connector_token).strip())
    existing_alive = _is_client_alive(_client)
    preliminary_source = (
        'request_body'
        if (has_body_email and has_body_password)
        else 'connector_env'
        if has_env_creds
        else 'prior_session'
        if existing_alive
        else 'missing'
    )
    attempt_id = _begin_connect_attempt(credential_source=preliminary_source, stage='request_received')
    _log_diag(
        logging.INFO,
        'connect_request_received',
        attemptId=attempt_id,
        credentialSource=preliminary_source,
        hasBodyEmail=has_body_email,
        hasBodyPassword=has_body_password,
        hasEnvCredentials=has_env_creds,
        tokenRequired=token_required,
        hasTokenHeader=has_token_header,
        existingSessionAlive=existing_alive,
    )
    try:
        _check_auth(x_connector_token)
    except HTTPException as auth_exc:
        _finalize_connect_attempt(
            'token_rejected',
            stage='token_check',
            failure_reason='Invalid connector token (HTTP 401).',
            authenticated=False,
            connected=False,
        )
        _log_diag(
            logging.WARNING,
            'connect_token_rejected',
            attemptId=attempt_id,
            statusCode=auth_exc.status_code,
            tokenRequired=token_required,
            hasTokenHeader=has_token_header,
        )
        raise

    requested_sel_mode = _normalize_mode(body.selectedMode) if (body and body.selectedMode) else None
    requested_sel_id = (body.selectedWalletId or '').strip() if (body and body.selectedWalletId) else None
    if requested_sel_mode == 'REAL':
        _finalize_connect_attempt(
            'failed',
            stage='wallet_selection',
            failure_reason='Real-money wallet selection is disabled unconditionally.',
            authenticated=False,
            connected=False,
        )
        raise HTTPException(
            403,
            'Real-money wallet selection and trading are disabled unconditionally. Select a PRACTICE wallet.',
        )

    try:
        client = connect(
            email=body.email if body else None,
            password=body.password if body else None,
            target_mode='AUTO',
        )
        with _bounded_lock(op_name='connect_verify'):
            is_connected = _is_client_alive(client)
            if is_connected and requested_sel_id and requested_sel_mode == 'PRACTICE':
                try:
                    _apply_explicit_practice_wallet_selection(
                        client,
                        balance_id=requested_sel_id,
                        mode='PRACTICE',
                    )
                except HTTPException as sel_exc:
                    if sel_exc.status_code not in (404, 409):
                        raise
            last_checked = float((_mode_detection_diag or {}).get('lastCheckedAt') or 0.0)
            just_verified = bool(
                is_connected
                and _mode_verified
                and _confirmed_mode in ('PRACTICE', 'REAL')
                and _active_balance_id is not None
                and (time.time() - last_checked) < 2.0
            )
            if just_verified:
                confirmed_mode, mode_verified = (_confirmed_mode, True)
            else:
                confirmed_mode, mode_verified = _detect_balance_mode(client, refresh=True)
            reported_mode = confirmed_mode if (is_connected and mode_verified) else ('UNVERIFIED' if is_connected else None)
            verified_ok = bool(is_connected and mode_verified)
            verified_account_id = str(_active_balance_id) if (verified_ok and _active_balance_id is not None) else None
            verified_balance_id = _active_balance_id if (verified_ok and _active_balance_id is not None) else None
            avail_wallets = (
                _extract_available_wallets(
                    client,
                    active_balance_id=_active_balance_id,
                    mode_verified=bool(mode_verified),
                    confirmed_mode=confirmed_mode,
                )
                if is_connected
                else []
            )
            wallet_selection_required = bool(
                is_connected
                and (not verified_ok or confirmed_mode not in ('PRACTICE', 'REAL'))
                and len(avail_wallets) > 0
            )
            final_outcome = (
                'connected'
                if verified_ok
                else 'authenticated_unverified'
                if is_connected
                else 'failed'
            )
            _finalize_connect_attempt(
                final_outcome,
                stage='connected' if is_connected else (_last_connect_stage or 'failed'),
                failure_reason=None if verified_ok else (_last_error or 'Account Not Verified — select your PRACTICE wallet to continue.'),
                authenticated=bool(is_connected),
                connected=bool(verified_ok),
                mode=reported_mode,
                modeVerified=bool(mode_verified if is_connected else False),
            )
            _log_diag(
                logging.INFO if verified_ok else logging.WARNING,
                'connect_result',
                attemptId=attempt_id,
                outcome=final_outcome,
                authenticated=bool(is_connected),
                connected=bool(verified_ok),
                mode=reported_mode,
                modeVerified=bool(mode_verified if is_connected else False),
                failureReason=None if verified_ok else _last_error,
            )
            return {
                'authenticated': is_connected,
                'connected': verified_ok,
                'mode': reported_mode,
                'activeMode': reported_mode,
                'requestedMode': _resolve_target_mode(
                    explicit_mode=body.mode if body else None,
                    x_iq_mode=x_iq_mode,
                    query_mode=mode,
                ),
                'accountType': reported_mode,
                'accountId': verified_account_id,
                'balanceId': verified_balance_id,
                'externalAccountId': verified_account_id,
                'accountVerified': verified_ok,
                'modeVerified': mode_verified if is_connected else False,
                'brokerWalletConfirmed': bool(_broker_wallet_confirmed) if is_connected else False,
                'availableWallets': avail_wallets,
                'walletSelectionRequired': wallet_selection_required,
                'modeFollowsBroker': True,
                'modeDetection': _mode_detection_diag if is_connected else None,
                'lastConnectAttempt': _get_safe_last_connect_attempt(),
                'orderExecutionSupported': bool(verified_ok and confirmed_mode == 'PRACTICE'),
                'positionsSupported': True,
                'closePositionSupported': True,
                'realTradingEnabled': False,
                'detail': None if verified_ok else _last_error,
                'connectedAt': _connected_at,
            }
    except HTTPException as exc:
        with _state_lock:
            still_in_progress = _last_connect_attempt.get('outcome') == 'in_progress'
        if still_in_progress:
            _finalize_connect_attempt(
                'timeout' if exc.status_code == 504 else 'failed',
                stage=_last_connect_stage or 'failed',
                failure_reason=getattr(exc, 'detail', str(exc)),
                authenticated=False,
                connected=False,
            )
        _log_diag(
            logging.WARNING,
            'connect_result',
            attemptId=attempt_id,
            outcome=_get_safe_last_connect_attempt().get('outcome'),
            statusCode=exc.status_code,
            authenticated=False,
            connected=False,
            failureReason=getattr(exc, 'detail', str(exc)),
        )
        raise


@app.get('/account')
def account(
    fresh: bool = Query(default=False),
    mode: Optional[str] = Query(default=None),
    x_iq_mode: Optional[str] = Header(default=None),
    x_connector_token: Optional[str] = Header(default=None),
):
    _check_auth(x_connector_token)
    client = connect(target_mode='AUTO')
    with _bounded_lock(op_name='account', is_mutation=False):
        confirmed_mode, mode_verified = _require_verified_mode(client, 'AUTO', refresh=fresh)
        balance_val, currency = _fetch_balance_safe(client, confirmed_mode, allow_cache=not fresh)
        account_id_str = str(_active_balance_id) if _active_balance_id is not None else None
        avail_wallets = _extract_available_wallets(
            client,
            active_balance_id=_active_balance_id,
            mode_verified=bool(mode_verified),
            confirmed_mode=confirmed_mode,
        )
        return {
            'connected': True,
            'mode': confirmed_mode,
            'activeMode': confirmed_mode,
            'accountType': confirmed_mode,
            'accountId': account_id_str,
            'balanceId': _active_balance_id,
            'externalAccountId': account_id_str,
            'accountVerified': bool(mode_verified),
            'modeVerified': mode_verified,
            'brokerWalletConfirmed': bool(_broker_wallet_confirmed),
            'availableWallets': avail_wallets,
            'walletSelectionRequired': False,
            'modeFollowsBroker': True,
            'balance': balance_val,
            'currency': currency,
            'orderExecutionSupported': bool(mode_verified and confirmed_mode == 'PRACTICE'),
            'positionsSupported': True,
            'closePositionSupported': True,
            'realTradingEnabled': False,
            'source': 'IQ_OPTION_UNOFFICIAL',
        }


@app.get('/balance')
def balance(
    fresh: bool = Query(default=False),
    mode: Optional[str] = Query(default=None),
    x_iq_mode: Optional[str] = Header(default=None),
    x_connector_token: Optional[str] = Header(default=None),
):
    _check_auth(x_connector_token)
    client = connect(target_mode='AUTO')
    with _bounded_lock(op_name='balance', is_mutation=False):
        confirmed_mode, mode_verified = _require_verified_mode(client, 'AUTO', refresh=fresh)
        balance_val, currency = _fetch_balance_safe(client, confirmed_mode, allow_cache=not fresh)
        account_id_str = str(_active_balance_id) if _active_balance_id is not None else None
        avail_wallets = _extract_available_wallets(
            client,
            active_balance_id=_active_balance_id,
            mode_verified=bool(mode_verified),
            confirmed_mode=confirmed_mode,
        )
        return {
            'balance': balance_val,
            'currency': currency,
            'mode': confirmed_mode,
            'activeMode': confirmed_mode,
            'accountType': confirmed_mode,
            'accountId': account_id_str,
            'balanceId': _active_balance_id,
            'externalAccountId': account_id_str,
            'accountVerified': bool(mode_verified),
            'modeVerified': mode_verified,
            'brokerWalletConfirmed': bool(_broker_wallet_confirmed),
            'availableWallets': avail_wallets,
            'walletSelectionRequired': False,
            'modeFollowsBroker': True,
            'orderExecutionSupported': bool(mode_verified and confirmed_mode == 'PRACTICE'),
            'realTradingEnabled': False,
            'source': 'IQ_OPTION_UNOFFICIAL',
        }


_IQ_CRYPTO_BASES = (
    'BTC', 'ETH', 'SOL', 'XRP', 'LTC', 'BCH', 'ADA', 'DOGE', 'BNB', 'DOT',
    'TRX', 'EOS', 'AVAX', 'LINK', 'UNI', 'MATIC', 'XLM', 'SHIB', 'TON', 'ATOM',
)
_IQ_COMMODITY_HINTS = ('XAU', 'XAG', 'GOLD', 'SILVER', 'OIL', 'BRENT', 'WTI', 'USOIL', 'UKOIL', 'NATGAS', 'COPPER', 'PLATINUM')
_IQ_CFD_HINTS = ('US30', 'US500', 'SP500', 'NAS100', 'US100', 'UK100', 'GER30', 'GER40', 'DAX', 'FRA40', 'JP225', 'AUS200', 'HK50', 'SPX', 'NDX', 'DJI', 'SPY', 'QQQ', 'VIX')
_IQ_FIAT_CODES = {'EUR', 'USD', 'GBP', 'JPY', 'AUD', 'NZD', 'CAD', 'CHF', 'SEK', 'NOK', 'SGD', 'HKD', 'MXN', 'ZAR', 'TRY', 'PLN', 'CNH'}


def _infer_iq_asset_class(symbol: str, raw_category: str = '') -> str:
    clean = str(symbol or '').upper().replace('/', '')
    base_clean = clean[:-4] if clean.endswith('-OTC') else clean
    cat = str(raw_category or '').strip().lower()
    if any(k in base_clean for k in _IQ_COMMODITY_HINTS) or 'commodit' in cat:
        return 'COMMODITY'
    if 'crypto' in cat or any(base_clean.startswith(c) for c in _IQ_CRYPTO_BASES):
        return 'CRYPTO'
    if 'stock' in cat or 'equit' in cat:
        return 'STOCKS'
    if cat in ('cfd', 'indices', 'index', 'etf', 'etfs') or any(k in base_clean for k in _IQ_CFD_HINTS):
        return 'CFD'
    if len(base_clean) == 6 and base_clean[:3] in _IQ_FIAT_CODES and base_clean[3:6] in _IQ_FIAT_CODES:
        return 'FOREX'
    if 'forex' in cat or 'fx' in cat:
        return 'FOREX'
    return 'BINARY'


def _infer_iq_decimals(symbol: str, asset_class: str) -> int:
    clean = str(symbol or '').upper()
    if 'JPY' in clean:
        return 3
    if asset_class in ('CRYPTO', 'COMMODITY', 'CFD', 'STOCKS'):
        return 2
    return 5


def _is_iq_ws_connected(stable_self: Any) -> bool:
    try:
        import iqoptionapi.global_value as global_value
        if global_value.check_websocket_if_connect == 0 or global_value.check_websocket_if_error:
            return False
    except Exception:
        pass
    api_obj = getattr(stable_self, 'api', None)
    if api_obj is not None and hasattr(api_obj, 'websocket_alive'):
        try:
            if not api_obj.websocket_alive():
                return False
        except Exception:
            return False
    return True


def _clear_ws_bucket_status(api_obj: Any, event_name: str) -> None:
    ws_status = getattr(api_obj, '_nt_ws_bucket_status', None)
    if isinstance(ws_status, dict):
        ws_status.pop(event_name, None)


def _has_ws_bucket_error(api_obj: Any, event_name: str) -> bool:
    ws_status = getattr(api_obj, '_nt_ws_bucket_status', None)
    if isinstance(ws_status, dict):
        entry = ws_status.get(event_name)
        return isinstance(entry, dict) and bool(entry.get('error'))
    return False


def _safe_get_all_init_v2_impl(stable_self: Any, timeout_seconds: Optional[float] = None) -> Optional[dict]:
    api_obj = getattr(stable_self, 'api', None)
    if api_obj is None:
        return None
    wait_budget = _remaining_connect_budget(4.0 if timeout_seconds is None else float(timeout_seconds))
    api_obj.api_option_init_all_result_v2 = None
    _clear_ws_bucket_status(api_obj, 'initialization-data')
    try:
        api_obj.get_api_option_init_all_v2()
    except Exception:
        return None
    deadline = time.monotonic() + wait_budget
    while time.monotonic() < deadline:
        if _is_worker_cancelled():
            raise TimeoutError('get_all_init_v2 cancelled after timeout.')
        res = getattr(api_obj, 'api_option_init_all_result_v2', None)
        if res is not None:
            if _has_ws_bucket_error(api_obj, 'initialization-data'):
                return None
            return res if isinstance(res, dict) else None
        if not _is_iq_ws_connected(stable_self):
            raise ConnectionError('IQ Option WebSocket disconnected during get_all_init_v2.')
        time.sleep(0.02)
    raise TimeoutError(f'get_all_init_v2 timed out after {wait_budget:.1f}s.')


def _safe_get_digital_underlying_impl(stable_self: Any, timeout_seconds: Optional[float] = None) -> Optional[dict]:
    api_obj = getattr(stable_self, 'api', None)
    if api_obj is None:
        return None
    wait_budget = _remaining_connect_budget(3.0 if timeout_seconds is None else float(timeout_seconds))
    api_obj.underlying_list_data = None
    _clear_ws_bucket_status(api_obj, 'underlying-list')
    try:
        api_obj.get_digital_underlying()
    except Exception:
        return None
    deadline = time.monotonic() + wait_budget
    while time.monotonic() < deadline:
        if _is_worker_cancelled():
            raise TimeoutError('get_digital_underlying_list_data cancelled after timeout.')
        res = getattr(api_obj, 'underlying_list_data', None)
        if res is not None:
            if _has_ws_bucket_error(api_obj, 'underlying-list'):
                return None
            return res if isinstance(res, dict) else None
        if not _is_iq_ws_connected(stable_self):
            raise ConnectionError('IQ Option WebSocket disconnected during get_digital_underlying_list_data.')
        time.sleep(0.02)
    raise TimeoutError(f'get_digital_underlying_list_data timed out after {wait_budget:.1f}s.')


def _safe_get_instruments_impl(stable_self: Any, instrument_type: str, timeout_seconds: Optional[float] = None) -> Optional[dict]:
    api_obj = getattr(stable_self, 'api', None)
    if api_obj is None:
        return None
    wait_budget = _remaining_connect_budget(2.5 if timeout_seconds is None else float(timeout_seconds))
    suspend = _parse_finite_float(getattr(stable_self, 'suspend', 0.0)) or 0.0
    if suspend > 0:
        time.sleep(min(0.25, suspend))
    api_obj.instruments = None
    _clear_ws_bucket_status(api_obj, 'instruments')
    try:
        api_obj.get_instruments(instrument_type)
    except Exception:
        return None
    deadline = time.monotonic() + wait_budget
    while time.monotonic() < deadline:
        if _is_worker_cancelled():
            raise TimeoutError(f'get_instruments({instrument_type}) cancelled after timeout.')
        res = getattr(api_obj, 'instruments', None)
        if res is not None:
            if _has_ws_bucket_error(api_obj, 'instruments'):
                return None
            return res if isinstance(res, dict) else None
        if not _is_iq_ws_connected(stable_self):
            raise ConnectionError(f'IQ Option WebSocket disconnected during get_instruments({instrument_type}).')
        time.sleep(0.02)
    raise TimeoutError(f'get_instruments({instrument_type}) timed out after {wait_budget:.1f}s.')


def _is_schedule_open_now(schedule: Any, now_ts: float) -> bool:
    if not isinstance(schedule, list):
        return False
    for window in schedule:
        if not isinstance(window, dict):
            continue
        start_num = _parse_finite_float(window.get('open'))
        end_num = _parse_finite_float(window.get('close'))
        if start_num is None or end_num is None:
            continue
        if start_num > 1e11:
            start_num /= 1000.0
        if end_num > 1e11:
            end_num /= 1000.0
        if start_num < now_ts < end_num:
            return True
    return False


def _extract_iq_active_symbol(raw_name: Any) -> str:
    text = str(raw_name or '').strip()
    if not text:
        return ''
    if '.' in text:
        parts = text.split('.', 1)
        tail = parts[1].strip()
        if tail:
            return tail.upper().replace('/', '')
    return text.upper().replace('/', '')


def _safe_get_all_open_time_impl(stable_self: Any) -> dict:
    """Safely collect asset availability across IQ Option buckets with per-bucket fault & timeout isolation."""
    open_time: Dict[str, Dict[str, dict]] = {}
    succeeded_buckets = 0
    timed_out_buckets = 0
    ws_disconnected = False
    bucket_errors: List[str] = []
    now_ts = time.time()

    # 1. Binary & Turbo options via get_all_init_v2()
    try:
        raw_init = stable_self.get_all_init_v2()
        init_root = raw_init.get('result') if isinstance(raw_init, dict) and isinstance(raw_init.get('result'), dict) else raw_init
        if isinstance(init_root, dict):
            for option_bucket in ('binary', 'turbo'):
                bucket_obj = init_root.get(option_bucket)
                if not isinstance(bucket_obj, dict):
                    continue
                actives_obj = bucket_obj.get('actives')
                if isinstance(actives_obj, dict):
                    iter_actives = actives_obj.values()
                elif isinstance(actives_obj, list):
                    iter_actives = actives_obj
                else:
                    continue
                parsed_map: Dict[str, dict] = {}
                for active in iter_actives:
                    if not isinstance(active, dict):
                        continue
                    sym = _extract_iq_active_symbol(active.get('name') or active.get('ticker') or active.get('symbol'))
                    if not sym:
                        continue
                    is_enabled = active.get('enabled', True) is not False
                    is_suspended = bool(active.get('is_suspended') or active.get('suspended'))
                    is_open = bool(is_enabled and not is_suspended)
                    parsed_map[sym] = {
                        'open': is_open,
                        'suspended': is_suspended,
                        'enabled': is_enabled,
                        'name': str(active.get('name') or sym).strip(),
                    }
                if parsed_map:
                    open_time[option_bucket] = parsed_map
                    succeeded_buckets += 1
    except TimeoutError as exc:
        timed_out_buckets += 1
        bucket_errors.append(f'init_v2:{exc}')
    except ConnectionError as exc:
        ws_disconnected = True
        bucket_errors.append(f'init_v2:{exc}')
    except Exception as exc:
        bucket_errors.append(f'init_v2:{type(exc).__name__}')

    def _budget_exhausted_with_partial() -> bool:
        if succeeded_buckets <= 0:
            return False
        deadline = getattr(_worker_ctx, 'deadline', None)
        return deadline is not None and (deadline - time.monotonic()) < 0.6

    # 2. Digital options via get_digital_underlying_list_data()
    if not ws_disconnected and not _is_worker_cancelled() and not _budget_exhausted_with_partial():
        try:
            raw_digital = stable_self.get_digital_underlying_list_data()
            dig_root = raw_digital.get('msg') if isinstance(raw_digital, dict) and isinstance(raw_digital.get('msg'), dict) else raw_digital
            underlying_list = dig_root.get('underlying') if isinstance(dig_root, dict) else (dig_root if isinstance(dig_root, list) else None)
            if isinstance(underlying_list, list):
                dig_map: Dict[str, dict] = {}
                for item in underlying_list:
                    if not isinstance(item, dict):
                        continue
                    sym = _extract_iq_active_symbol(item.get('underlying') or item.get('name') or item.get('symbol'))
                    if not sym:
                        continue
                    is_suspended = bool(item.get('suspended') or item.get('is_suspended'))
                    is_enabled = item.get('enabled', True) is not False
                    is_open = bool(is_enabled and not is_suspended and _is_schedule_open_now(item.get('schedule'), now_ts))
                    dig_map[sym] = {
                        'open': is_open,
                        'suspended': is_suspended,
                        'enabled': is_enabled,
                        'name': str(item.get('name') or sym).strip(),
                    }
                if dig_map:
                    open_time['digital'] = dig_map
                    succeeded_buckets += 1
        except TimeoutError as exc:
            timed_out_buckets += 1
            bucket_errors.append(f'digital:{exc}')
        except ConnectionError as exc:
            ws_disconnected = True
            bucket_errors.append(f'digital:{exc}')
        except Exception as exc:
            bucket_errors.append(f'digital:{type(exc).__name__}')

    # 3. CFD, Forex & Crypto instruments via get_instruments(type)
    for inst_type in ('cfd', 'forex', 'crypto'):
        if ws_disconnected or _is_worker_cancelled() or _budget_exhausted_with_partial():
            break
        try:
            raw_ins = stable_self.get_instruments(inst_type)
            ins_root = raw_ins.get('msg') if isinstance(raw_ins, dict) and isinstance(raw_ins.get('msg'), dict) else raw_ins
            ins_list = ins_root.get('instruments') if isinstance(ins_root, dict) else (ins_root if isinstance(ins_root, list) else None)
            if not isinstance(ins_list, list):
                continue
            inst_map: Dict[str, dict] = {}
            for detail in ins_list:
                if not isinstance(detail, dict):
                    continue
                sym = _extract_iq_active_symbol(detail.get('name') or detail.get('id') or detail.get('ticker'))
                if not sym:
                    continue
                is_suspended = bool(detail.get('is_suspended') or detail.get('suspended'))
                is_enabled = detail.get('enabled', True) is not False
                is_open = bool(is_enabled and not is_suspended and _is_schedule_open_now(detail.get('schedule'), now_ts))
                inst_map[sym] = {
                    'open': is_open,
                    'suspended': is_suspended,
                    'enabled': is_enabled,
                    'name': str(detail.get('name') or sym).strip(),
                }
            if inst_map:
                open_time[inst_type] = inst_map
                succeeded_buckets += 1
        except TimeoutError as exc:
            timed_out_buckets += 1
            bucket_errors.append(f'{inst_type}:{exc}')
        except ConnectionError as exc:
            ws_disconnected = True
            bucket_errors.append(f'{inst_type}:{exc}')
        except Exception as exc:
            bucket_errors.append(f'{inst_type}:{type(exc).__name__}')

    if bucket_errors:
        _log_diag(
            logging.WARNING,
            'assets_open_time_partial_or_degraded',
            succeededBuckets=succeeded_buckets,
            timedOutBuckets=timed_out_buckets,
            wsDisconnected=ws_disconnected,
            errors=bucket_errors[:6],
        )

    if succeeded_buckets == 0:
        if ws_disconnected:
            raise ConnectionError('IQ Option WebSocket disconnected while retrieving market catalogue.')
        if timed_out_buckets > 0:
            raise TimeoutError('Timed out waiting for IQ Option market catalogue buckets.')

    return open_time


def _get_cached_assets_payload(client: Any, include_closed: bool, fresh: bool) -> Optional[dict]:
    include_closed_flag = bool(include_closed)
    fresh_flag = bool(fresh) if isinstance(fresh, bool) else False
    if fresh_flag or _ASSETS_CACHE_TTL_SECONDS <= 0:
        return None
    with _state_lock:
        cached_assets = _last_assets_cache
        current_gen = _session_generation
    if (
        isinstance(cached_assets, dict)
        and cached_assets.get('sessionGeneration') == current_gen
        and cached_assets.get('clientId') == id(client)
        and cached_assets.get('includeClosed') == include_closed_flag
        and isinstance(cached_assets.get('payload'), dict)
        and len(cached_assets['payload'].get('assets') or []) > 0
        and (time.monotonic() - float(cached_assets.get('ts', 0))) <= _ASSETS_CACHE_TTL_SECONDS
        and _is_client_alive(client)
    ):
        cached_payload = cached_assets['payload']
        return {
            **cached_payload,
            'assets': [dict(item) for item in cached_payload['assets']],
            'categories': list(cached_payload.get('categories') or []),
        }
    return None


def _build_iq_catalogue(
    client: Any,
    include_closed: bool = True,
    fresh: bool = False,
    cancel_event: Optional[threading.Event] = None,
    generation: Optional[int] = None,
) -> dict:
    global _last_assets_cache
    include_closed_flag = bool(include_closed)
    fresh_flag = bool(fresh) if isinstance(fresh, bool) else False

    cached_hit = _get_cached_assets_payload(client, include_closed_flag, fresh_flag)
    if cached_hit is not None:
        return cached_hit

    open_time: Any = None
    last_exc: Optional[Exception] = None
    active_client = client
    overall_deadline = time.monotonic() + _ASSETS_TIMEOUT
    for attempt in range(2):
        remaining = overall_deadline - time.monotonic()
        if remaining <= 0.15 and attempt > 0:
            break
        attempt_timeout = max(0.25, remaining)
        try:
            active_gen = generation
            if attempt > 0:
                _reset_iq_global_locks()
                if not _is_client_alive(active_client):
                    reconnected = _try_reconnect_session(active_client, 'AUTO')
                    if reconnected is not None:
                        active_client = reconnected
                        with _state_lock:
                            active_gen = _session_generation
                time.sleep(min(0.2, max(0.02, (overall_deadline - time.monotonic()) * 0.1)))
                attempt_timeout = max(0.25, overall_deadline - time.monotonic())
            attempt_deadline = min(overall_deadline, time.monotonic() + attempt_timeout)
            candidate = _run_with_timeout(
                active_client.get_all_open_time,
                attempt_timeout,
                'get_all_open_time',
                cancel_event=cancel_event,
                generation=active_gen,
                deadline=attempt_deadline,
            )
            if isinstance(candidate, dict) and len(candidate) > 0:
                open_time = candidate
                last_exc = None
                break
            open_time = candidate
            if attempt == 0 and (overall_deadline - time.monotonic()) >= 1.5:
                continue
        except TimeoutError as exc:
            # Never double a full timeout wait inside a single /assets HTTP call.
            last_exc = exc
            raise
        except (ConnectionError, OSError, KeyError, IndexError, AttributeError, TypeError, ValueError, RuntimeError) as exc:
            last_exc = exc
            if attempt == 0 and (overall_deadline - time.monotonic()) >= 1.5:
                continue
            raise

    if last_exc is not None and not isinstance(open_time, dict):
        raise last_exc

    entries: List[dict] = []
    seen_pairs: set[tuple[str, str]] = set()
    categories_present: set[str] = set()
    known_open_by_symbol: dict[str, bool] = {}
    open_count = 0
    closed_count = 0

    if isinstance(open_time, dict):
        # Collect all buckets reported by IQ Option (not just 5 hardcoded categories)
        ordered_buckets: List[str] = list(open_time.keys())
        for raw_cat in ordered_buckets:
            bucket = open_time.get(raw_cat)
            if not isinstance(bucket, dict):
                continue
            cat_lower = str(raw_cat).strip().lower()
            for raw_symbol, info in bucket.items():
                sym = str(raw_symbol or '').strip().upper().replace('/', '')
                if not sym:
                    continue
                is_dict = isinstance(info, dict)
                is_suspended = bool(info.get('suspended')) if is_dict else False
                is_enabled = (info.get('enabled', True) is not False) if is_dict else True
                raw_open = bool(info.get('open')) if is_dict else bool(info)
                is_open = bool(raw_open and not is_suspended and is_enabled)
                status = 'SUSPENDED' if is_suspended else ('OPEN' if is_open else 'CLOSED')
                if is_open:
                    known_open_by_symbol[sym] = True
                else:
                    known_open_by_symbol.setdefault(sym, False)

                if not include_closed_flag and not is_open:
                    continue
                pair_key = (sym, cat_lower)
                if pair_key in seen_pairs:
                    continue
                seen_pairs.add(pair_key)
                asset_class = _infer_iq_asset_class(sym, cat_lower)
                categories_present.add(cat_lower)
                if is_open:
                    open_count += 1
                else:
                    closed_count += 1
                entries.append(
                    {
                        'symbol': sym,
                        'brokerSymbol': str(raw_symbol).strip(),
                        'name': str(info.get('name')).strip() if is_dict and info.get('name') else sym,
                        'category': cat_lower,
                        'assetClass': asset_class,
                        'open': is_open,
                        'status': status,
                        'decimals': _infer_iq_decimals(sym, asset_class),
                    }
                )

    if include_closed_flag:
        try:
            from iqoptionapi.constants import ACTIVES
            actives_keys = list(ACTIVES.keys()) if isinstance(ACTIVES, dict) else []
        except Exception:
            actives_keys = []
        for raw_name in actives_keys:
            sym = str(raw_name or '').strip().upper().replace('/', '')
            if not sym or sym in known_open_by_symbol:
                continue
            pair_key = (sym, 'catalog')
            if pair_key in seen_pairs:
                continue
            seen_pairs.add(pair_key)
            asset_class = _infer_iq_asset_class(sym, 'binary')
            categories_present.add('catalog')
            closed_count += 1
            entries.append(
                {
                    'symbol': sym,
                    'brokerSymbol': str(raw_name).strip(),
                    'name': sym,
                    'category': 'binary',
                    'assetClass': asset_class,
                    'open': False,
                    'status': 'CLOSED',
                    'decimals': _infer_iq_decimals(sym, asset_class),
                }
            )

    entries.sort(key=lambda item: (not item['open'], item['symbol'], item['category']))
    payload = {
        'assets': entries,
        'count': len(entries),
        'openCount': open_count,
        'closedCount': closed_count,
        'categories': sorted(categories_present),
        'source': 'IQ_OPTION_UNOFFICIAL',
    }
    if len(entries) > 0 and _ASSETS_CACHE_TTL_SECONDS > 0:
        with _state_lock:
            _last_assets_cache = {
                'sessionGeneration': _session_generation,
                'clientId': id(client),
                'includeClosed': include_closed_flag,
                'ts': time.monotonic(),
                'payload': payload,
            }
    return payload


def _check_iq_asset_availability(client: Any, symbol: str, instrument_type: str = 'auto') -> dict:
    clean_sym = str(symbol or '').strip().upper().replace('/', '')
    if not clean_sym:
        return {
            'checked': True,
            'available': False,
            'openBuckets': [],
            'closedBuckets': [],
            'reason': 'Missing instrument symbol.',
        }
    if not hasattr(client, 'get_all_open_time'):
        return {
            'checked': False,
            'available': True,
            'openBuckets': [],
            'closedBuckets': [],
            'reason': None,
        }
    lock_acquired = _assets_lock.acquire(timeout=2.5)
    if not lock_acquired:
        return {
            'checked': False,
            'available': True,
            'openBuckets': [],
            'closedBuckets': [],
            'reason': None,
        }
    try:
        open_time = _run_with_timeout(client.get_all_open_time, min(6.0, _ASSETS_TIMEOUT), 'get_all_open_time_validate')
    finally:
        _assets_lock.release()
    if not isinstance(open_time, dict) or len(open_time) == 0:
        return {
            'checked': False,
            'available': True,
            'openBuckets': [],
            'closedBuckets': [],
            'reason': None,
        }

    inst = str(instrument_type or 'auto').strip().lower()
    if inst == 'binary':
        target_buckets = ('binary', 'turbo')
    elif inst == 'digital':
        target_buckets = ('digital',)
    else:
        target_buckets = ('binary', 'turbo', 'digital')

    open_buckets: List[str] = []
    closed_buckets: List[str] = []
    found_any = False

    def _scan_bucket(b_name: str, b_map: Any) -> None:
        nonlocal found_any
        if not isinstance(b_map, dict):
            return
        for raw_k, info in b_map.items():
            if str(raw_k or '').strip().upper().replace('/', '') != clean_sym:
                continue
            found_any = True
            is_dict = isinstance(info, dict)
            is_suspended = bool(info.get('suspended')) if is_dict else False
            is_enabled = (info.get('enabled', True) is not False) if is_dict else True
            is_open = bool(info.get('open')) if is_dict else bool(info)
            if is_open and not is_suspended and is_enabled:
                open_buckets.append(b_name)
            else:
                state_tag = 'suspended' if is_suspended else ('disabled' if not is_enabled else 'closed')
                closed_buckets.append(f'{b_name}:{state_tag}')

    for b_key in target_buckets:
        _scan_bucket(b_key, open_time.get(b_key))

    if not found_any and inst == 'auto':
        for b_key, b_map in open_time.items():
            if str(b_key).strip().lower() not in target_buckets:
                _scan_bucket(str(b_key).strip().lower(), b_map)

    if open_buckets:
        return {
            'checked': True,
            'available': True,
            'openBuckets': open_buckets,
            'closedBuckets': closed_buckets,
            'reason': f'{clean_sym} is OPEN on IQ Option ({", ".join(open_buckets)}).',
        }
    if closed_buckets:
        return {
            'checked': True,
            'available': False,
            'openBuckets': [],
            'closedBuckets': closed_buckets,
            'reason': f'Instrument {clean_sym} is currently CLOSED or suspended on IQ Option ({", ".join(closed_buckets)}).',
        }
    return {
        'checked': True,
        'available': False,
        'openBuckets': [],
        'closedBuckets': [],
        'reason': f'Instrument {clean_sym} is unavailable or not offered in IQ Option\'s active market catalogue.',
    }


def _copy_assets_payload(payload: dict) -> dict:
    return {
        **payload,
        'assets': [dict(item) for item in (payload.get('assets') or [])],
        'categories': list(payload.get('categories') or []),
    }


def _raise_mapped_assets_error(exc: BaseException):
    if isinstance(exc, TimeoutError):
        _log_diag(logging.WARNING, 'assets_catalogue_timeout', error=_sanitize_error(str(exc)))
        raise HTTPException(504, 'IQ Option upstream timed out retrieving broker assets.') from None
    if isinstance(exc, ConnectionError):
        _log_diag(logging.WARNING, 'assets_catalogue_disconnected', error=_sanitize_error(str(exc)))
        raise HTTPException(503, 'IQ Option WebSocket disconnected while retrieving broker assets.') from None
    if isinstance(exc, HTTPException):
        raise exc
    _log_diag(
        logging.WARNING,
        'assets_catalogue_failed',
        errorType=type(exc).__name__,
        error=_sanitize_error(str(exc)),
    )
    raise HTTPException(502, f'Failed to retrieve broker assets ({type(exc).__name__}).') from None


@app.get('/assets')
def assets(
    include_closed: bool = Query(default=True),
    fresh: bool = False,
    x_connector_token: Optional[str] = Header(default=None),
):
    """Retrieve IQ Option's live market catalogue using an independent lock and single-flight coalescing.
    Never blocks behind unrelated /candles, /account, /price, or /positions operations holding _lock.
    """
    global _inflight_assets
    _check_auth(x_connector_token)
    if _busy_operation == 'disconnect':
        raise HTTPException(503, 'IQ Option connector is disconnecting; please retry shortly.')

    include_closed_flag = bool(include_closed)
    fresh_flag = bool(fresh) if isinstance(fresh, bool) else False
    client = connect(target_mode='AUTO')

    cached_hit = _get_cached_assets_payload(client, include_closed_flag, fresh_flag)
    if cached_hit is not None:
        return cached_hit

    existing_flight: Optional[_InFlightAssets] = None
    flight: Optional[_InFlightAssets] = None
    client_id = id(client)
    with _state_lock:
        current_gen = _session_generation

    with _assets_inflight_lock:
        cand = _inflight_assets
        if (
            cand is not None
            and not cand.done.is_set()
            and not cand.cancel_event.is_set()
            and cand.generation == current_gen
            and cand.client_id == client_id
            and cand.include_closed == include_closed_flag
            and (not fresh_flag or cand.fresh or (time.monotonic() - cand.started_at) < 2.0)
        ):
            existing_flight = cand
        else:
            flight = _InFlightAssets(
                generation=current_gen,
                client_id=client_id,
                include_closed=include_closed_flag,
                fresh=fresh_flag,
            )
            _inflight_assets = flight

    if existing_flight is not None:
        wait_cap = max(2.0, _ASSETS_TIMEOUT + 1.5)
        if not existing_flight.done.wait(timeout=wait_cap):
            _raise_mapped_assets_error(TimeoutError('Timed out waiting for in-flight broker assets retrieval.'))
        if existing_flight.error is not None:
            _raise_mapped_assets_error(existing_flight.error)
        if existing_flight.result is not None:
            return _copy_assets_payload(existing_flight.result)
        raise HTTPException(502, 'Broker assets retrieval returned an empty result.')

    assert flight is not None
    try:
        with _bounded_assets_lock():
            result = _build_iq_catalogue(
                client,
                include_closed=include_closed_flag,
                fresh=fresh_flag,
                cancel_event=flight.cancel_event,
                generation=flight.generation,
            )
            flight.result = result
            return _copy_assets_payload(result)
    except BaseException as exc:
        flight.error = exc
        _raise_mapped_assets_error(exc)
    finally:
        with _assets_inflight_lock:
            if _inflight_assets is flight:
                _inflight_assets = None
        flight.done.set()


@app.post('/order/validate')
def validate_order(
    req: OrderRequest,
    x_connector_token: Optional[str] = Header(default=None),
):
    _check_auth(x_connector_token)
    expected_mode = _normalize_mode(req.expectedMode) if req.expectedMode else 'AUTO'
    client = connect(target_mode='AUTO')
    with _bounded_lock(op_name='validate_order', is_mutation=False):
        confirmed_mode, mode_verified = _require_verified_mode(client, expected_mode, refresh=True)
        if confirmed_mode == 'REAL' or expected_mode == 'REAL':
            return {
                'valid': False,
                'compatible': False,
                'symbol': req.symbol,
                'mappedSymbol': req.symbol,
                'mode': confirmed_mode,
                'modeVerified': mode_verified,
                'reason': 'Real-money IQ Option trading is disabled unconditionally. Select and verify a PRACTICE wallet.',
            }
        avail = _check_iq_asset_availability(client, req.symbol, req.instrumentType)
        if not avail['available']:
            return {
                'valid': False,
                'compatible': False,
                'symbol': req.symbol,
                'mappedSymbol': None,
                'mode': confirmed_mode,
                'modeVerified': mode_verified,
                'openBuckets': avail['openBuckets'],
                'closedBuckets': avail['closedBuckets'],
                'reason': avail['reason'],
            }
        return {
            'valid': True,
            'compatible': True,
            'symbol': req.symbol,
            'mappedSymbol': req.symbol,
            'mode': confirmed_mode,
            'modeVerified': mode_verified,
            'openBuckets': avail['openBuckets'],
            'closedBuckets': avail['closedBuckets'],
            'reason': avail['reason'] or f'IQ Option PRACTICE order validated for {req.symbol}.',
        }


@app.get('/price/{symbol}')
def latest_price(
    symbol: str,
    mode: Optional[str] = Query(default=None),
    x_iq_mode: Optional[str] = Header(default=None),
    x_connector_token: Optional[str] = Header(default=None),
):
    _check_auth(x_connector_token)
    clean = symbol.strip().upper().replace('/', '')
    if not clean or len(clean) < 3 or len(clean) > 25:
        raise HTTPException(400, 'Invalid symbol format.')
    client = connect(target_mode='AUTO')
    with _bounded_lock(op_name='price', is_mutation=False):
        confirmed_mode, _ = _require_verified_mode(client, 'AUTO', refresh=False)
        rows = _fetch_candles_safe(client, clean, 60, 2, confirmed_mode)
        if not isinstance(rows, list) or len(rows) == 0:
            raise HTTPException(502, f'Broker did not return valid candle price for {clean}.')
        normalized = [b for b in (_normalize_candle_bar(r) for r in rows) if b is not None]
        if not normalized:
            raise HTTPException(502, f'Broker candles for {clean} contained invalid OHLCV or timestamp values.')
        bar = normalized[-1]
        return {
            'symbol': clean,
            'bid': None,
            'ask': None,
            'last': bar['close'],
            'spread': None,
            'time': bar['time'],
            'mode': confirmed_mode,
            'brokerWalletConfirmed': bool(_broker_wallet_confirmed),
            'orderExecutionSupported': bool(confirmed_mode == 'PRACTICE'),
            'realTradingEnabled': False,
            'source': 'IQ_OPTION_UNOFFICIAL',
            'note': f'Live 1m reference price from IQ Option ({confirmed_mode}).',
        }


@app.post('/candles')
def candles(
    query: CandlesQuery,
    mode: Optional[str] = Query(default=None),
    x_iq_mode: Optional[str] = Header(default=None),
    x_connector_token: Optional[str] = Header(default=None),
):
    global _last_candle_check
    _check_auth(x_connector_token)
    client = connect(target_mode='AUTO')
    with _bounded_lock(op_name='candles', is_mutation=False):
        confirmed_mode, _ = _require_verified_mode(client, 'AUTO', refresh=False)
        rows = _fetch_candles_safe(client, query.symbol, query.interval, query.count, confirmed_mode)
        normalized = [b for b in (_normalize_candle_bar(c) for c in rows) if b is not None]
        if not normalized:
            _last_candle_check = {
                'ok': False,
                'symbol': query.symbol,
                'count': 0,
                'checkedAt': time.time(),
                'error': f'Broker returned no valid candles for {query.symbol}.',
            }
            raise HTTPException(502, f'Broker returned no valid candles for {query.symbol}.')
        _last_candle_check = {
            'ok': True,
            'symbol': query.symbol,
            'count': len(normalized),
            'checkedAt': time.time(),
            'error': None,
        }
        return {
            'symbol': query.symbol,
            'interval': query.interval,
            'candles': normalized,
            'mode': confirmed_mode,
            'brokerWalletConfirmed': bool(_broker_wallet_confirmed),
            'orderExecutionSupported': bool(confirmed_mode == 'PRACTICE'),
            'realTradingEnabled': False,
            'source': 'IQ_OPTION_UNOFFICIAL',
            'note': f'Live candles from IQ Option ({confirmed_mode}).',
        }


@app.post('/order')
def place_order(
    req: OrderRequest,
    x_connector_token: Optional[str] = Header(default=None),
):
    """Execute an IQ Option trade strictly on the live active account mode verified directly from IQ Option.
    Never silently changes the user's IQ Option account mode.
    """
    _check_auth(x_connector_token)
    expected_mode = _normalize_mode(req.expectedMode) if req.expectedMode else 'AUTO'

    # Idempotency check (including timed-out PENDING_RECONCILIATION orders)
    if req.idempotencyKey:
        with _state_lock:
            existing_id = _idempotency_index.get(req.idempotencyKey)
            existing = _tracked_orders.get(existing_id) if existing_id else None
            pending_entry = None if existing else _pending_reconciliations.get(req.idempotencyKey)
        if existing_id == 'REJECTED':
            return {
                'accepted': False,
                'duplicatePrevented': True,
                'status': 'REJECTED',
                'brokerOrderId': None,
                'mappedSymbol': req.symbol,
                'direction': req.direction,
                'amount': float(req.amount),
                'expirySeconds': req.expirySeconds,
                'instrumentType': req.instrumentType,
                'mode': 'PRACTICE',
                'accountType': 'PRACTICE',
                'modeVerified': True,
                'message': 'Duplicate order rejected: prior order with this idempotency key was reconciled as unconfirmed/rejected by broker.',
                'submittedAt': _format_iso_utc(time.time()),
            }
        if existing:
            return {
                'accepted': True,
                'duplicatePrevented': True,
                'brokerOrderId': existing['brokerOrderId'],
                'status': existing['status'],
                'mappedSymbol': existing['symbol'],
                'direction': existing['direction'],
                'amount': existing['amount'],
                'expirySeconds': existing['expirySeconds'],
                'instrumentType': existing['instrumentType'],
                'mode': existing['mode'],
                'accountType': existing['mode'],
                'modeVerified': True,
                'filledPrice': existing.get('filledPrice'),
                'message': 'Duplicate order prevented via idempotency key.',
                'submittedAt': existing['submittedAt'],
            }
        if pending_entry:
            # Read-only reconciliation check first (NEVER re-submits!)
            client = connect(target_mode='AUTO')
            with _bounded_lock(op_name='reconcile_idempotent_pending', is_mutation=False):
                rec_mode, rec_verified = _require_verified_mode(client, expected_mode, refresh=False)
                if rec_mode == 'REAL' or expected_mode == 'REAL':
                    raise HTTPException(
                        403,
                        'Real-money IQ Option trading is disabled unconditionally. Select and verify a PRACTICE wallet.',
                    )
                order_age = max(0.0, time.time() - float(pending_entry['submitTs']))
                win_before = max(60.0, min(1800.0, order_age + 60.0))
                win_after = max(120.0, min(1800.0, order_age + 300.0))
                reconciled = _reconcile_timed_out_order(
                    client,
                    pending_entry['symbol'],
                    pending_entry['direction'],
                    float(pending_entry['amount']),
                    rec_mode,
                    _active_balance_id,
                    float(pending_entry['submitTs']),
                    server_submit_ts=pending_entry.get('serverSubmitTs'),
                    time_window_before=win_before,
                    time_window_after=win_after,
                    include_closed=True,
                    poll_ws_seconds=0.0,
                    check_request_scoped_ids=False,
                )
                if reconciled:
                    broker_order_id = reconciled['brokerOrderId']
                    rec_status = reconciled.get('status') or 'FILLED'
                    rec_pnl = reconciled.get('realizedPnl')
                    used_inst = reconciled.get('instrumentType', 'binary')
                    sub_at = reconciled.get('submittedAt') or pending_entry['submittedAt']
                    exp_at = reconciled.get('expiresAt') or _format_iso_utc(float(pending_entry['submitTs']) + int(pending_entry['expirySeconds']))
                    ref_p = reconciled.get('filledPrice', pending_entry.get('filledPrice'))
                    record = {
                        'brokerOrderId': broker_order_id,
                        'symbol': pending_entry['symbol'],
                        'direction': pending_entry['direction'],
                        'side': 'BUY' if pending_entry['direction'] == 'CALL' else 'SELL',
                        'amount': float(pending_entry['amount']),
                        'expirySeconds': int(pending_entry['expirySeconds']),
                        'instrumentType': used_inst,
                        'mode': rec_mode,
                        'balanceId': str(_active_balance_id) if _active_balance_id is not None else None,
                        'filledPrice': ref_p,
                        'realizedPnl': rec_pnl,
                        'status': rec_status,
                        'submittedAt': sub_at,
                        'openedAt': sub_at,
                        'expiresAt': exp_at,
                        'expiresAtEpoch': float(pending_entry['submitTs']) + int(pending_entry['expirySeconds']),
                        'note': f'Recovered timed-out {pending_entry["direction"]} {pending_entry["symbol"]} (${pending_entry["amount"]:.2f}) via idempotent reconciliation.',
                    }
                    with _state_lock:
                        _tracked_orders[broker_order_id] = record
                        _idempotency_index[req.idempotencyKey] = broker_order_id
                        _pending_reconciliations.pop(req.idempotencyKey, None)
                    _invalidate_balance_cache()
                    return {
                        'accepted': True,
                        'duplicatePrevented': True,
                        'reconciledAfterTimeout': True,
                        'brokerOrderId': broker_order_id,
                        'status': rec_status,
                        'mappedSymbol': pending_entry['symbol'],
                        'direction': pending_entry['direction'],
                        'amount': float(pending_entry['amount']),
                        'expirySeconds': int(pending_entry['expirySeconds']),
                        'instrumentType': used_inst,
                        'mode': rec_mode,
                        'accountType': rec_mode,
                        'modeVerified': rec_verified,
                        'filledPrice': ref_p,
                        'filledUnits': float(pending_entry['amount']),
                        'rawStatus': 'CLOSED' if rec_status == 'CLOSED' else 'OPEN',
                        'message': record['note'],
                        'submittedAt': sub_at,
                    }
                if order_age >= 240.0:
                    with _state_lock:
                        _pending_reconciliations.pop(req.idempotencyKey, None)
                        _idempotency_index[req.idempotencyKey] = 'REJECTED'
                    return {
                        'accepted': False,
                        'duplicatePrevented': True,
                        'status': 'REJECTED',
                        'brokerOrderId': None,
                        'mappedSymbol': pending_entry['symbol'],
                        'direction': pending_entry['direction'],
                        'amount': float(pending_entry['amount']),
                        'mode': pending_entry['mode'],
                        'accountType': pending_entry['mode'],
                        'modeVerified': rec_verified,
                        'message': f'Prior order with idempotency key was unconfirmed after {int(order_age)}s expiration window; reconciled as rejected.',
                        'submittedAt': pending_entry['submittedAt'],
                    }
                return {
                    'accepted': False,
                    'duplicatePrevented': True,
                    'status': 'PENDING_RECONCILIATION',
                    'brokerOrderId': None,
                    'mappedSymbol': pending_entry['symbol'],
                    'direction': pending_entry['direction'],
                    'amount': float(pending_entry['amount']),
                    'mode': pending_entry['mode'],
                    'accountType': pending_entry['mode'],
                    'modeVerified': rec_verified,
                    'message': 'Duplicate retry blocked while prior order remains pending reconciliation.',
                    'submittedAt': pending_entry['submittedAt'],
                }

    client = connect(target_mode='AUTO')
    with _bounded_lock(op_name='place_order'):
        # Mandatory fresh live mode verification before every single order (never silently calls change_balance)
        confirmed_mode, mode_verified = _require_verified_mode(client, expected_mode, refresh=True)

        # Unconditional REAL-money order block (regardless of environment variables)
        if confirmed_mode == 'REAL' or expected_mode == 'REAL':
            raise HTTPException(
                403,
                'Real-money IQ Option trading is disabled unconditionally. Select and verify a PRACTICE wallet.',
            )

        # Strict pre-buy wallet-mode cross-check: guarantee iqoptionapi's bound balance_id matches confirmed_mode
        if getattr(client, 'api', None) is not None:
            bal_list = _get_balances_list(client, refresh=False)
            bound_id = _active_balance_id
            try:
                import iqoptionapi.global_value as global_value
                gv_id = _coerce_balance_id(getattr(global_value, 'balance_id', None))
            except Exception:
                gv_id = bound_id
            if bound_id is None or gv_id is None or str(gv_id) != str(bound_id):
                raise HTTPException(
                    409,
                    'IQ Option active balance_id is unverified or mismatched with detected account mode; order blocked.',
                )
            resolved_mode, _rbid, _rcurr = _resolve_mode_from_balances(bal_list, bound_id)
            if resolved_mode != confirmed_mode or resolved_mode != 'PRACTICE':
                raise HTTPException(
                    409,
                    f'IQ Option wallet verification mismatch (bound wallet resolves to {resolved_mode}, expected PRACTICE); order blocked.',
                )
            if not _broker_wallet_confirmed:
                raise HTTPException(
                    409,
                    'Order blocked: active PRACTICE wallet is not confirmed by broker session or explicit PRACTICE wallet selection.',
                )

        action = 'call' if req.direction == 'CALL' else 'put'
        duration_min = max(1, int(round(req.expirySeconds / 60.0)))
        clean_symbol = req.symbol

        # Verify live broker instrument availability before dispatch (blocks CLOSED / suspended / unoffered assets)
        try:
            avail = _check_iq_asset_availability(client, clean_symbol, req.instrumentType)
        except TimeoutError:
            avail = {'checked': False, 'available': True, 'reason': None}
        if avail.get('checked') and not avail.get('available'):
            raise HTTPException(409, avail.get('reason') or f'Instrument {clean_symbol} is unavailable or closed on IQ Option.')

        # Fetch latest reference entry price (non-fatal if unavailable)
        ref_price: Optional[float] = None
        try:
            rows = _fetch_candles_safe(client, clean_symbol, 60, 2, confirmed_mode, timeout_seconds=3.0)
            norm = [b for b in (_normalize_candle_bar(r) for r in rows) if b is not None]
            if norm:
                ref_price = norm[-1]['close']
        except Exception:
            ref_price = None

        order_id: Any = None
        used_instrument = 'binary'
        last_reason: Optional[str] = None

        # FINAL PRE-SUBMISSION INVARIANT (immediately before client.buy / client.buy_digital_spot):
        # Mode must be strictly verified as PRACTICE, and bound balance_id must still match.
        if confirmed_mode != 'PRACTICE':
            raise HTTPException(
                403,
                'Order blocked immediately before submission: active mode is unverified or REAL trading is disabled unconditionally.',
            )
        if getattr(client, 'api', None) is not None:
            try:
                import iqoptionapi.global_value as _gv_final
                final_gv_id = _coerce_balance_id(getattr(_gv_final, 'balance_id', None))
            except Exception:
                final_gv_id = _active_balance_id
            bal_list_final = _get_balances_list(client, refresh=False)
            final_mode, _, _ = _resolve_mode_from_balances(
                bal_list_final,
                final_gv_id,
            )
            if final_gv_id is None or str(final_gv_id) != str(_active_balance_id) or final_mode != 'PRACTICE':
                raise HTTPException(
                    409,
                    'Order blocked immediately before submission: bound wallet changed or mismatched verified PRACTICE mode.',
                )
            if not _broker_wallet_confirmed:
                raise HTTPException(
                    409,
                    'Order blocked immediately before submission: active PRACTICE wallet verification lapsed.',
                )

        # Capture submit timestamps BEFORE invoking buy() / buy_digital_spot()
        submit_ts = time.time()
        server_submit_ts: Optional[float] = None
        api_obj = getattr(client, 'api', None)
        if api_obj is not None:
            ts_obj = getattr(api_obj, 'timesync', None)
            if ts_obj is not None:
                server_submit_ts = _normalize_epoch_seconds(getattr(ts_obj, 'server_timestamp', None))
            try:
                api_obj.buy_id = None
                api_obj.buy_multi_option = {}
                api_obj.buy_successful = None
                api_obj.digital_option_placed_id = None
            except Exception:
                pass

        try:
            if req.instrumentType in ('auto', 'binary') and hasattr(client, 'buy'):
                res = _run_with_timeout(
                    lambda: client.buy(float(req.amount), clean_symbol, action, duration_min),
                    _ORDER_TIMEOUT,
                    f'buy_{clean_symbol}',
                )
                if isinstance(res, (list, tuple)) and len(res) >= 2 and res[0]:
                    order_id = res[1]
                    used_instrument = 'binary'
                else:
                    raw_reason = res[1] if isinstance(res, (list, tuple)) and len(res) >= 2 else None
                    # iqoptionapi.buy() returns (False, None) on its internal 5s WebSocket ACK timeout!
                    # NEVER assume rejection or fall through into a duplicate buy_digital_spot() while status is unknown.
                    if raw_reason is None or str(raw_reason).strip() == '' or str(raw_reason).strip().lower() == 'none':
                        used_instrument = 'binary'
                        raise TimeoutError(f'buy_{clean_symbol} timed out waiting for broker WebSocket confirmation.')
                    last_reason = str(raw_reason)

            if order_id is None and req.instrumentType in ('auto', 'digital') and hasattr(client, 'buy_digital_spot'):
                res_dig = _run_with_timeout(
                    lambda: client.buy_digital_spot(clean_symbol, float(req.amount), action, duration_min),
                    _ORDER_TIMEOUT,
                    f'buy_digital_{clean_symbol}',
                )
                if isinstance(res_dig, (list, tuple)) and len(res_dig) >= 2 and res_dig[0]:
                    order_id = res_dig[1]
                    used_instrument = 'digital'
                else:
                    dig_reason = res_dig[1] if isinstance(res_dig, (list, tuple)) and len(res_dig) >= 2 else None
                    if dig_reason is None or str(dig_reason).strip() == '' or str(dig_reason).strip().lower() == 'none':
                        used_instrument = 'digital'
                        raise TimeoutError(f'buy_digital_{clean_symbol} timed out waiting for broker WebSocket confirmation.')
                    if not last_reason:
                        last_reason = str(dig_reason)
        except TimeoutError:
            reconciled = _reconcile_timed_out_order(
                client,
                clean_symbol,
                req.direction,
                float(req.amount),
                confirmed_mode,
                _active_balance_id,
                submit_ts,
                server_submit_ts=server_submit_ts,
                poll_ws_seconds=2.0,
                check_request_scoped_ids=True,
            )
            if reconciled:
                broker_order_id = reconciled['brokerOrderId']
                used_instrument = reconciled.get('instrumentType', used_instrument)
                rec_status = reconciled.get('status') or 'FILLED'
                rec_pnl = reconciled.get('realizedPnl')
                submitted_at = reconciled.get('submittedAt') or _format_iso_utc(submit_ts) or ''
                expires_at = reconciled.get('expiresAt') or _format_iso_utc(submit_ts + duration_min * 60)
                ref_price = reconciled.get('filledPrice', ref_price)

                record = {
                    'brokerOrderId': broker_order_id,
                    'symbol': clean_symbol,
                    'direction': req.direction,
                    'side': 'BUY' if req.direction == 'CALL' else 'SELL',
                    'amount': float(req.amount),
                    'expirySeconds': duration_min * 60,
                    'instrumentType': used_instrument,
                    'mode': confirmed_mode,
                    'balanceId': str(_active_balance_id) if _active_balance_id is not None else None,
                    'filledPrice': ref_price,
                    'realizedPnl': rec_pnl,
                    'status': rec_status,
                    'submittedAt': submitted_at,
                    'openedAt': submitted_at,
                    'expiresAt': expires_at,
                    'expiresAtEpoch': submit_ts + duration_min * 60,
                    'note': f'Reconciled timed-out {req.direction} {clean_symbol} (${req.amount:.2f}, {duration_min}m {used_instrument}) on verified IQ Option {confirmed_mode} account.',
                }
                with _state_lock:
                    _tracked_orders[broker_order_id] = record
                    if req.idempotencyKey:
                        _idempotency_index[req.idempotencyKey] = broker_order_id
                        _pending_reconciliations.pop(req.idempotencyKey, None)
                _invalidate_balance_cache()

                return {
                    'accepted': True,
                    'reconciledAfterTimeout': True,
                    'brokerOrderId': broker_order_id,
                    'status': rec_status,
                    'mappedSymbol': clean_symbol,
                    'direction': req.direction,
                    'amount': float(req.amount),
                    'expirySeconds': duration_min * 60,
                    'instrumentType': used_instrument,
                    'mode': confirmed_mode,
                    'accountType': confirmed_mode,
                    'modeVerified': mode_verified,
                    'filledPrice': ref_price,
                    'filledUnits': float(req.amount),
                    'rawStatus': 'CLOSED' if rec_status == 'CLOSED' else 'OPEN',
                    'message': record['note'],
                    'submittedAt': submitted_at,
                }
            else:
                # Check if WS event buffer captured an explicit broker rejection after submit_ts
                ws_rej_reason: Optional[str] = None
                ws_buf = getattr(api_obj, '_nt_recent_order_events', None) if api_obj is not None else None
                if isinstance(ws_buf, deque):
                    for ev in reversed(list(ws_buf)):
                        if not isinstance(ev, dict):
                            continue
                        ev_ts = _normalize_epoch_seconds(ev.get('received_at'))
                        if ev_ts is not None and ev_ts < submit_ts - 1.0:
                            continue
                        raw_ev = ev.get('raw') if isinstance(ev.get('raw'), dict) else {}
                        ev_name = str(ev.get('name') or '')
                        ev_req = str(ev.get('request_id') or '')
                        inner_ev = raw_ev.get('msg') if isinstance(raw_ev.get('msg'), dict) else {}
                        if ev_name in ('option', 'buyComplete', 'buyV2_result', 'digital-option-placed') or (ev_name == 'result' and ev_req == 'buy'):
                            err_txt = inner_ev.get('message') or inner_ev.get('error') or inner_ev.get('reason')
                            has_id = bool(inner_ev.get('id') or inner_ev.get('position_id') or inner_ev.get('option_id'))
                            is_rej = (not has_id) and (
                                bool(err_txt)
                                or inner_ev.get('success') is False
                                or inner_ev.get('isSuccessful') is False
                                or (isinstance(raw_ev.get('status'), int) and raw_ev['status'] >= 4000)
                            )
                            if is_rej:
                                ws_rej_reason = str(err_txt or f'Broker rejected via WS ({ev_name} status={raw_ev.get("status")})')
                                break

                if ws_rej_reason:
                    raise HTTPException(
                        409,
                        _sanitize_error(
                            f'IQ Option rejected {req.direction} {clean_symbol} ({confirmed_mode}): {ws_rej_reason}'
                        ),
                    )

                submitted_iso = _format_iso_utc(submit_ts) or ''
                if req.idempotencyKey:
                    with _state_lock:
                        _pending_reconciliations[req.idempotencyKey] = {
                            'idempotencyKey': req.idempotencyKey,
                            'symbol': clean_symbol,
                            'direction': req.direction,
                            'amount': float(req.amount),
                            'expirySeconds': duration_min * 60,
                            'mode': confirmed_mode,
                            'balanceId': str(_active_balance_id) if _active_balance_id is not None else None,
                            'filledPrice': ref_price,
                            'submitTs': submit_ts,
                            'serverSubmitTs': server_submit_ts,
                            'submittedAt': submitted_iso,
                        }
                return {
                    'accepted': False,
                    'status': 'PENDING_RECONCILIATION',
                    'brokerOrderId': None,
                    'mappedSymbol': clean_symbol,
                    'direction': req.direction,
                    'amount': float(req.amount),
                    'mode': confirmed_mode,
                    'accountType': confirmed_mode,
                    'modeVerified': mode_verified,
                    'failureStage': 'broker_ws_confirmation_timeout',
                    'reconciliationStatus': 'PENDING_RECONCILIATION',
                    'message': f'IQ Option order placement timed out at WebSocket confirmation stage for {req.direction} {clean_symbol}; acceptance unconfirmed. Pending reconciliation (no automatic retry).',
                    'submittedAt': submitted_iso,
                }
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(502, _sanitize_error(f'IQ Option order placement failed ({type(exc).__name__}): {exc}')) from None

        if order_id is None:
            raise HTTPException(
                409,
                _sanitize_error(
                    f'IQ Option rejected {req.direction} {clean_symbol} ({confirmed_mode}): {last_reason or "asset may be closed or payout unavailable."}'
                ),
            )

        now_ts = time.time()
        submitted_at = _format_iso_utc(submit_ts or now_ts) or ''
        expires_at = _format_iso_utc(submit_ts + duration_min * 60)
        broker_order_id = str(order_id)

        record = {
            'brokerOrderId': broker_order_id,
            'symbol': clean_symbol,
            'direction': req.direction,
            'side': 'BUY' if req.direction == 'CALL' else 'SELL',
            'amount': float(req.amount),
            'expirySeconds': duration_min * 60,
            'instrumentType': used_instrument,
            'mode': confirmed_mode,
            'balanceId': str(_active_balance_id) if _active_balance_id is not None else None,
            'filledPrice': ref_price,
            'realizedPnl': None,
            'status': 'FILLED',
            'submittedAt': submitted_at,
            'openedAt': submitted_at,
            'expiresAt': expires_at,
            'expiresAtEpoch': submit_ts + duration_min * 60,
            'note': f'Opened {req.direction} {clean_symbol} (${req.amount:.2f}, {duration_min}m {used_instrument}) on verified IQ Option {confirmed_mode} account.',
        }
        with _state_lock:
            _tracked_orders[broker_order_id] = record
            if req.idempotencyKey:
                _idempotency_index[req.idempotencyKey] = broker_order_id
        _invalidate_balance_cache()

        return {
            'accepted': True,
            'brokerOrderId': broker_order_id,
            'status': 'FILLED',
            'mappedSymbol': clean_symbol,
            'direction': req.direction,
            'amount': float(req.amount),
            'expirySeconds': duration_min * 60,
            'instrumentType': used_instrument,
            'mode': confirmed_mode,
            'accountType': confirmed_mode,
            'modeVerified': mode_verified,
            'filledPrice': ref_price,
            'filledUnits': float(req.amount),
            'rawStatus': 'OPEN',
            'message': record['note'],
            'submittedAt': submitted_at,
        }


@app.post('/orders/reconcile-pending')
def reconcile_pending_order(
    req: ReconcilePendingOrderRequest,
    x_connector_token: Optional[str] = Header(default=None),
):
    """Read-only attribute-based reconciliation for timed-out PENDING_RECONCILIATION orders."""
    _check_auth(x_connector_token)
    expected_mode = _normalize_mode(req.expectedMode) if req.expectedMode else 'AUTO'
    now_iso = _format_iso_utc(time.time()) or ''

    if req.idempotencyKey:
        with _state_lock:
            existing_id = _idempotency_index.get(req.idempotencyKey)
            tracked_existing = _tracked_orders.get(existing_id) if existing_id else None
        if existing_id == 'REJECTED':
            return {
                'found': True,
                'brokerOrderId': None,
                'status': 'REJECTED',
                'filledPrice': None,
                'realizedPnl': 0.0,
                'updatedAt': now_iso,
                'mode': 'PRACTICE',
                'note': 'Order was previously reconciled as unconfirmed/rejected by broker.',
            }
        if tracked_existing and existing_id:
            client = connect(target_mode='AUTO')
            with _bounded_lock(op_name='reconcile_pending_tracked', is_mutation=False):
                confirmed_mode, _ = _require_verified_mode(client, expected_mode, refresh=False)
                outcome = _check_order_outcome_safe(client, str(existing_id), tracked_existing)
                if outcome.get('status') == 'CLOSED':
                    with _state_lock:
                        if str(existing_id) in _tracked_orders:
                            _tracked_orders[str(existing_id)]['status'] = 'CLOSED'
                            _tracked_orders[str(existing_id)]['realizedPnl'] = outcome.get('realizedPnl')
                            _tracked_orders[str(existing_id)]['note'] = outcome.get('note')
                outcome['mode'] = confirmed_mode
                return outcome

    _reconcile_in_flight_keys = getattr(app, '_reconcile_in_flight_keys', None)
    if _reconcile_in_flight_keys is None:
        _reconcile_in_flight_keys = set()
        app._reconcile_in_flight_keys = _reconcile_in_flight_keys

    rec_key = req.idempotencyKey or f"{req.symbol}-{req.direction}-{req.amount}"
    with _state_lock:
        if rec_key in _reconcile_in_flight_keys:
            return {
                'found': False,
                'brokerOrderId': None,
                'status': 'PENDING_RECONCILIATION',
                'filledPrice': None,
                'realizedPnl': None,
                'updatedAt': now_iso,
                'mode': confirmed_mode if 'confirmed_mode' in locals() else 'PRACTICE',
                'note': 'Reconciliation job already in flight for this pending order.',
            }
        _reconcile_in_flight_keys.add(rec_key)

    try:
        client = connect(target_mode='AUTO')
        with _bounded_lock(op_name='reconcile_pending_order', is_mutation=False):
            confirmed_mode, _ = _require_verified_mode(client, expected_mode, refresh=False)
            if confirmed_mode == 'REAL' or expected_mode == 'REAL':
                raise HTTPException(
                    403,
                    'Real-money IQ Option reconciliation for trading is restricted to PRACTICE orders.',
                )
            pending_entry = None
            if req.idempotencyKey:
                with _state_lock:
                    pending_entry = _pending_reconciliations.get(req.idempotencyKey)
            submit_ts = (
                _normalize_epoch_seconds(req.submittedAt)
                or (float(pending_entry['submitTs']) if pending_entry else None)
                or time.time()
            )
            server_submit_ts = pending_entry.get('serverSubmitTs') if pending_entry else None
            if server_submit_ts is None:
                api_obj = getattr(client, 'api', None)
                ts_obj = getattr(api_obj, 'timesync', None) if api_obj is not None else None
                srv_now = _normalize_epoch_seconds(getattr(ts_obj, 'server_timestamp', None)) if ts_obj is not None else None
                if srv_now is not None:
                    clock_offset = srv_now - time.time()
                    if abs(clock_offset) >= 3.0:
                        server_submit_ts = submit_ts + clock_offset

            order_age = max(0.0, time.time() - submit_ts)
            win_before = max(120.0, min(1800.0, order_age + 60.0))
            win_after = max(180.0, min(1800.0, order_age + 300.0))

            reconciled = _reconcile_timed_out_order(
                client,
                req.symbol,
                req.direction,
                float(req.amount),
                confirmed_mode,
                _active_balance_id,
                submit_ts,
                server_submit_ts=server_submit_ts,
                time_window_before=win_before,
                time_window_after=win_after,
                include_closed=req.includeClosed,
                poll_ws_seconds=0.0,
                check_request_scoped_ids=False,
            )
            if not reconciled:
                # If past expiration window (e.g. 240s = 4 minutes, well beyond any 60s/180s expiry + network settlement time),
                # exhaustive search across broker open positions, closed optioninfo, and position_history_v2
                # confirms the order was never executed on the broker. Reconcile definitively to REJECTED.
                if order_age >= 240.0:
                    with _state_lock:
                        if req.idempotencyKey:
                            _pending_reconciliations.pop(req.idempotencyKey, None)
                            _idempotency_index[req.idempotencyKey] = 'REJECTED'
                    return {
                        'found': True,
                        'brokerOrderId': None,
                        'status': 'REJECTED',
                        'filledPrice': None,
                        'realizedPnl': 0.0,
                        'updatedAt': now_iso,
                        'mode': confirmed_mode,
                        'note': f'Reconciled: No order record found on IQ Option ({confirmed_mode}) in active positions or closed history after {int(order_age)}s expiration window. Order unconfirmed by broker.',
                    }

                return {
                    'found': False,
                    'brokerOrderId': None,
                    'status': 'PENDING_RECONCILIATION',
                    'filledPrice': None,
                    'realizedPnl': None,
                    'updatedAt': now_iso,
                    'mode': confirmed_mode,
                    'note': f'No confirmed IQ Option match yet for pending {req.direction} {req.symbol} (${req.amount:.2f}). Elapsed {int(order_age)}s; awaiting settlement.',
                }

            broker_order_id = reconciled['brokerOrderId']
            inst_type = reconciled.get('instrumentType', 'binary')
            sub_at = reconciled.get('submittedAt') or _format_iso_utc(submit_ts) or now_iso
            exp_at = reconciled.get('expiresAt') or _format_iso_utc(submit_ts + 60)
            rec_status = reconciled.get('status') or 'FILLED'
            rec_pnl = reconciled.get('realizedPnl')
            rec_price = reconciled.get('filledPrice')

            record = {
                'brokerOrderId': broker_order_id,
                'symbol': req.symbol,
                'direction': req.direction,
                'side': 'BUY' if req.direction == 'CALL' else 'SELL',
                'amount': float(req.amount),
                'expirySeconds': int(pending_entry.get('expirySeconds', 60)) if pending_entry else 60,
                'instrumentType': inst_type,
                'mode': confirmed_mode,
                'balanceId': str(_active_balance_id) if _active_balance_id is not None else None,
                'filledPrice': rec_price,
                'realizedPnl': rec_pnl,
                'status': rec_status,
                'submittedAt': sub_at,
                'openedAt': sub_at,
                'expiresAt': exp_at,
                'expiresAtEpoch': submit_ts + 60,
                'note': f'Reconciled delayed IQ Option {req.direction} {req.symbol} (${req.amount:.2f}, ticket {broker_order_id}).',
            }
            with _state_lock:
                _tracked_orders[broker_order_id] = record
                if req.idempotencyKey:
                    _idempotency_index[req.idempotencyKey] = broker_order_id
                    _pending_reconciliations.pop(req.idempotencyKey, None)
            _invalidate_balance_cache()

            if rec_status != 'CLOSED':
                outcome = _check_order_outcome_safe(client, broker_order_id, record)
                if outcome.get('found') and outcome.get('status') != 'UNKNOWN':
                    if outcome.get('status') == 'CLOSED':
                        with _state_lock:
                            _tracked_orders[broker_order_id]['status'] = 'CLOSED'
                            _tracked_orders[broker_order_id]['realizedPnl'] = outcome.get('realizedPnl')
                            _tracked_orders[broker_order_id]['note'] = outcome.get('note')
                    outcome['mode'] = confirmed_mode
                    return outcome

            return {
                'found': True,
                'brokerOrderId': broker_order_id,
                'status': rec_status,
                'filledPrice': rec_price,
                'realizedPnl': rec_pnl,
                'updatedAt': now_iso,
                'mode': confirmed_mode,
                'note': record['note'],
            }
    finally:
        with _state_lock:
            _reconcile_in_flight_keys.discard(rec_key)


@app.get('/positions')
def positions(x_connector_token: Optional[str] = Header(default=None)):
    """Retrieve active open IQ Option trades/positions on the verified active account."""
    _check_auth(x_connector_token)
    client = connect(target_mode='AUTO')
    with _bounded_lock(op_name='positions', is_mutation=False):
        confirmed_mode, _ = _require_verified_mode(client, 'AUTO', refresh=False)
        open_positions: Dict[str, dict] = {}

        # 1. Poll broker open positions where iqoptionapi exposes them
        for inst in ('turbo-option', 'binary-option', 'digital-option'):
            for item in _query_positions_safe(client, inst, timeout_s=2.5):
                if (
                    isinstance(item, dict)
                    and str(item.get('status') or 'open').lower() in ('open', 'active', '')
                    and _item_matches_active_wallet(item, confirmed_mode, _active_balance_id)
                ):
                    norm = _normalize_broker_position(item, confirmed_mode, 'digital' if 'digital' in inst else 'binary')
                    if norm:
                        open_positions[norm['ticket']] = norm

        # 2. Merge still-active tracked orders and auto-reconcile any expired tracked orders
        now_ts = time.time()
        with _state_lock:
            tracked_snapshot = list(_tracked_orders.values())
        for rec in tracked_snapshot:
            if rec.get('status') in ('CLOSED', 'CANCELLED', 'REJECTED'):
                continue
            oid = rec['brokerOrderId']
            if now_ts >= float(rec.get('expiresAtEpoch', 0)):
                outcome = _check_order_outcome_safe(client, oid, rec)
                if outcome.get('status') == 'CLOSED':
                    with _state_lock:
                        if oid in _tracked_orders:
                            _tracked_orders[oid]['status'] = 'CLOSED'
                            _tracked_orders[oid]['realizedPnl'] = outcome.get('realizedPnl')
                            _tracked_orders[oid]['note'] = outcome.get('note')
                    _invalidate_balance_cache()
                    continue
            if oid not in open_positions and _record_matches_active_wallet(rec, confirmed_mode, _active_balance_id):
                open_positions[oid] = {
                    'ticket': oid,
                    'symbol': rec['symbol'],
                    'side': rec['side'],
                    'volume': rec['amount'],
                    'openPrice': rec.get('filledPrice') or 0.0,
                    'currentPrice': None,
                    'profit': rec.get('realizedPnl'),
                    'sl': None,
                    'tp': None,
                    'openedAt': rec.get('openedAt'),
                    'expiresAt': rec.get('expiresAt'),
                    'instrumentType': rec.get('instrumentType', 'binary'),
                    'mode': confirmed_mode,
                    'canClose': True,
                    'comment': rec.get('note'),
                }

        pos_list = list(open_positions.values())
        return {
            'supported': True,
            'mode': confirmed_mode,
            'accountType': confirmed_mode,
            'positions': pos_list,
            'count': len(pos_list),
            'source': 'IQ_OPTION_UNOFFICIAL',
            'note': f'Active IQ Option trades ({confirmed_mode}).',
        }


@app.get('/orders/{order_id}')
def order_status(
    order_id: str,
    x_connector_token: Optional[str] = Header(default=None),
):
    _check_auth(x_connector_token)
    client = connect(target_mode='AUTO')
    with _bounded_lock(op_name='order_status', is_mutation=False):
        confirmed_mode, _ = _require_verified_mode(client, 'AUTO', refresh=False)
        with _state_lock:
            tracked = _tracked_orders.get(str(order_id))
        outcome = _check_order_outcome_safe(client, str(order_id), tracked)
        if outcome.get('status') == 'CLOSED' and tracked is not None:
            with _state_lock:
                if str(order_id) in _tracked_orders:
                    _tracked_orders[str(order_id)]['status'] = 'CLOSED'
                    _tracked_orders[str(order_id)]['realizedPnl'] = outcome.get('realizedPnl')
                    _tracked_orders[str(order_id)]['note'] = outcome.get('note')
            _invalidate_balance_cache()
        outcome['mode'] = confirmed_mode
        return outcome


@app.post('/positions/{order_id}/close')
@app.post('/orders/{order_id}/close')
def close_position(
    order_id: str,
    x_connector_token: Optional[str] = Header(default=None),
):
    """Close / sell back an open IQ Option trade where supported by the broker API."""
    _check_auth(x_connector_token)
    client = connect(target_mode='AUTO')
    with _bounded_lock(op_name='close_position'):
        confirmed_mode, _ = _require_verified_mode(client, 'AUTO', refresh=True)
        with _state_lock:
            tracked = _tracked_orders.get(str(order_id))
        instrument_type = (tracked or {}).get('instrumentType', 'binary')
        numeric_id: Any = int(order_id) if str(order_id).isdigit() else order_id

        closed = False
        message = ''
        try:
            if instrument_type == 'digital' and hasattr(client, 'close_digital_option'):
                res = _run_with_timeout(lambda: client.close_digital_option(numeric_id), _ORDER_TIMEOUT, 'close_digital_option')
                closed = bool(res is True or (isinstance(res, (list, tuple)) and res and res[0]))
                message = 'Digital option closed on IQ Option.' if closed else f'IQ Option could not close digital option {order_id}.'
            elif hasattr(client, 'sell_option'):
                res = _run_with_timeout(lambda: client.sell_option(numeric_id), _ORDER_TIMEOUT, 'sell_option')
                if isinstance(res, dict):
                    closed = bool(res.get('msg') or res.get('result') or res.get('status') == 'ok')
                elif isinstance(res, (list, tuple)):
                    closed = bool(res and res[0])
                else:
                    closed = bool(res)
                message = 'Trade sold/closed early on IQ Option.' if closed else f'IQ Option sell_option rejected early close for {order_id} (may be expired or outside sellback window).'
            else:
                raise HTTPException(501, 'Installed iqoptionapi package does not expose sell_option/close_digital_option.')
        except TimeoutError:
            raise HTTPException(504, f'IQ Option timed out closing position {order_id}.') from None
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(502, _sanitize_error(f'Failed to close IQ Option position {order_id} ({type(exc).__name__}): {exc}')) from None

        if closed:
            outcome = _check_order_outcome_safe(client, str(order_id), tracked)
            pnl = outcome.get('realizedPnl')
            with _state_lock:
                if str(order_id) in _tracked_orders:
                    _tracked_orders[str(order_id)]['status'] = 'CLOSED'
                    _tracked_orders[str(order_id)]['realizedPnl'] = pnl
                    _tracked_orders[str(order_id)]['note'] = message
            _invalidate_balance_cache()
            return {
                'closed': True,
                'brokerOrderId': str(order_id),
                'status': 'CLOSED',
                'realizedPnl': pnl,
                'mode': confirmed_mode,
                'accountType': confirmed_mode,
                'message': message,
                'closedAt': _format_iso_utc(time.time()),
            }

        raise HTTPException(409, message or f'Unable to close IQ Option position {order_id}.')


@app.get('/history')
def history(
    x_connector_token: Optional[str] = Header(default=None),
):
    _check_auth(x_connector_token)
    client = connect(target_mode='AUTO')
    with _bounded_lock(op_name='history', is_mutation=False):
        confirmed_mode, mode_verified = _require_verified_mode(client, 'AUTO', refresh=False)
        normalized_trades: List[dict] = []
        seen_ids = set()
        note = f'Synchronized closed trade history from IQ Option ({confirmed_mode}).'
        supported = False

        try:
            if hasattr(client, 'get_optioninfo_v2'):
                supported = True
                data = _run_with_timeout(lambda: client.get_optioninfo_v2(30), _HISTORY_TIMEOUT, 'get_optioninfo_v2')
                payload = None
                if isinstance(data, dict):
                    payload = data
                elif isinstance(data, (list, tuple)) and len(data) >= 2 and data[0] and isinstance(data[1], dict):
                    payload = data[1]
                closed = []
                if isinstance(payload, dict):
                    if isinstance(payload.get('msg'), dict) and isinstance(payload['msg'].get('closed_options'), list):
                        closed = payload['msg']['closed_options']
                    elif isinstance(payload.get('closed_options'), list):
                        closed = payload['closed_options']
                for item in closed:
                    if isinstance(item, dict) and not _item_matches_active_wallet(item, confirmed_mode, _active_balance_id):
                        continue
                    norm = _normalize_history_item(item, confirmed_mode)
                    if norm:
                        if norm.get('id'):
                            seen_ids.add(norm['id'])
                        normalized_trades.append(norm)
        except TimeoutError:
            note = 'IQ Option history retrieval timed out; returning cached session records.'
        except Exception as exc:
            note = _sanitize_error(f'IQ Option history retrieval warning ({type(exc).__name__}): {exc}')

        # Include any settled tracked orders from the active wallet only (prevent PRACTICE/REAL leakage)
        with _state_lock:
            for rec in _tracked_orders.values():
                if (
                    rec.get('status') == 'CLOSED'
                    and rec['brokerOrderId'] not in seen_ids
                    and _record_matches_active_wallet(rec, confirmed_mode, _active_balance_id)
                ):
                    normalized_trades.insert(0, {
                        'id': rec['brokerOrderId'],
                        'symbol': rec['symbol'],
                        'direction': rec['direction'],
                        'amount': rec['amount'],
                        'winAmount': None,
                        'pnl': rec.get('realizedPnl'),
                        'outcome': 'WIN' if (rec.get('realizedPnl') or 0) > 0 else ('LOSS' if (rec.get('realizedPnl') or 0) < 0 else 'CLOSED'),
                        'openPrice': rec.get('filledPrice'),
                        'closePrice': None,
                        'openedAt': rec.get('openedAt'),
                        'closedAt': _format_iso_utc(time.time()),
                        'mode': rec.get('mode', confirmed_mode),
                    })
                    supported = True

        return {
            'supported': supported,
            'mode': confirmed_mode,
            'activeMode': confirmed_mode,
            'accountType': confirmed_mode,
            'modeVerified': mode_verified,
            'trades': normalized_trades,
            'note': note,
            'source': 'IQ_OPTION_UNOFFICIAL',
        }


@app.post('/disconnect')
def disconnect(x_connector_token: Optional[str] = Header(default=None)):
    _check_auth(x_connector_token)
    global _requested_mode, _confirmed_mode, _mode_verified, _broker_wallet_confirmed, _mode_detection_diag
    global _user_selected_balance_id, _user_selected_mode, _user_selected_at
    with _bounded_lock(op_name='disconnect'):
        _invalidate_client(cancel_inflight=True)
        _clear_companion_observation_state()
        _requested_mode = 'AUTO'
        _confirmed_mode = 'UNVERIFIED'
        _mode_verified = False
        _broker_wallet_confirmed = False
        _user_selected_balance_id = None
        _user_selected_mode = None
        _user_selected_at = 0.0
        _mode_detection_diag = None
    return {'connected': False}

