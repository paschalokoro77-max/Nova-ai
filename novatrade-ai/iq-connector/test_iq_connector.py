"""Unit tests for novatrade-ai/iq-connector/app.py.
Tests mode normalization, PRACTICE/REAL balance mode verification, fail-closed behavior, and order locking.
"""
import asyncio
import json
import logging
import os
import sys
import threading
import time
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace

# Provide lightweight stubs for fastapi & pydantic if not installed in current environment
if "fastapi" not in sys.modules:
    try:
        import fastapi
    except ModuleNotFoundError:
        class HTTPException(Exception):
            def __init__(self, status_code: int, detail: str = ""):
                self.status_code = status_code
                self.detail = detail
                super().__init__(f"HTTP {status_code}: {detail}")

        class FastAPI:
            def __init__(self, *args, **kwargs):
                pass
            def get(self, *args, **kwargs):
                return lambda fn: fn
            def post(self, *args, **kwargs):
                return lambda fn: fn
            def exception_handler(self, *args, **kwargs):
                return lambda fn: fn

        class Request:
            pass

        class JSONResponse:
            def __init__(self, status_code: int = 200, content=None):
                self.status_code = status_code
                self.content = content

        def Header(*args, **kwargs):
            return None
        def Query(*args, **kwargs):
            return None

        m_fastapi = ModuleType("fastapi")
        m_fastapi.FastAPI = FastAPI
        m_fastapi.Header = Header
        m_fastapi.HTTPException = HTTPException
        m_fastapi.Query = Query
        m_fastapi.Request = Request
        sys.modules["fastapi"] = m_fastapi

        m_fastapi_responses = ModuleType("fastapi.responses")
        m_fastapi_responses.JSONResponse = JSONResponse
        sys.modules["fastapi.responses"] = m_fastapi_responses

if "pydantic" not in sys.modules:
    try:
        import pydantic
    except ModuleNotFoundError:
        class BaseModel:
            def __init__(self, **kwargs):
                for k, v in kwargs.items():
                    setattr(self, k, v)
        def Field(*args, **kwargs):
            return kwargs.get("default", None)
        def field_validator(*args, **kwargs):
            return lambda fn: fn
        m_pydantic = ModuleType("pydantic")
        m_pydantic.BaseModel = BaseModel
        m_pydantic.Field = Field
        m_pydantic.field_validator = field_validator
        sys.modules["pydantic"] = m_pydantic

sys.path.insert(0, str(Path(__file__).resolve().parent))
import app  # noqa: E402


class FakeIqClient:
    def __init__(self, initial_mode="PRACTICE", allow_real_switch=True, candles_rows=None, raise_on_candles=None):
        self.mode = initial_mode
        self.allow_real_switch = allow_real_switch
        self.change_balance_called_with = None
        self.change_balance_calls = []
        self.candles_rows = candles_rows
        self.raise_on_candles = raise_on_candles
        self.buy_calls = []
        self.sell_calls = []
        self.closed_digital_calls = []
        self.open_positions = []
        self.option_outcomes = {}
        self._next_order_id = 50001

    def check_connect(self):
        return True

    def get_balance_mode(self):
        return self.mode

    def change_balance(self, target_mode):
        self.change_balance_called_with = target_mode
        self.change_balance_calls.append(target_mode)
        if target_mode == "REAL" and not self.allow_real_switch:
            self.mode = "PRACTICE"
            return
        self.mode = target_mode

    def get_balance(self):
        return 10000.0 if self.mode == "PRACTICE" else 250.0

    def get_candles(self, symbol, interval, count, endtime):
        if self.raise_on_candles is not None:
            raise self.raise_on_candles
        if self.candles_rows is not None:
            return self.candles_rows
        return [
            {"from": 1700000000, "open": 1.0840, "max": 1.0855, "min": 1.0835, "close": 1.0850, "volume": 12},
            {"from": 1700000060, "open": 1.0850, "max": 1.0862, "min": 1.0848, "close": 1.0860, "volume": 15},
        ]

    def get_currency(self):
        return "USD"

    def get_balances(self):
        return [
            {"id": 1, "type": 1, "amount": 250.0, "currency": "USD"},
            {"id": 2, "type": 4, "amount": 10000.0, "currency": "USD"},
        ]

    def get_profile_ansyc(self):
        return {
            "result": {
                "id": 998877,
                "email": "trader@example.com",
                "name": "Nova Trader",
                "currency": "USD",
                "balance_type": 4 if self.mode == "PRACTICE" else 1,
                "balance_id": 2 if self.mode == "PRACTICE" else 1,
                "is_activated": True,
            }
        }

    def buy(self, amount, symbol, direction, duration_min):
        oid = self._next_order_id
        self._next_order_id += 1
        self.buy_calls.append((amount, symbol, direction, duration_min, self.mode))
        self.open_positions.append({
            "id": oid,
            "active": symbol,
            "direction": direction,
            "amount": amount,
            "open_quote": 1.0860,
            "current_price": 1.0864,
            "pnl": 4.25,
            "open_time": int(time.time()),
            "expiration_time": int(time.time()) + duration_min * 60,
            "instrument_type": "turbo-option",
        })
        return True, oid

    def sell_option(self, order_id):
        self.sell_calls.append(order_id)
        self.open_positions = [p for p in self.open_positions if str(p.get("id")) != str(order_id)]
        return True

    def close_digital_option(self, order_id):
        self.closed_digital_calls.append(order_id)
        self.open_positions = [p for p in self.open_positions if str(p.get("id")) != str(order_id)]
        return True

    def get_positions(self, instrument_type):
        if instrument_type == "turbo-option":
            return True, {"positions": list(self.open_positions)}
        return True, {"positions": []}

    def get_optioninfo_v2(self, count):
        return {"msg": {"closed_options": list(self.option_outcomes.values())}}

    def get_option_history_v2(self, active, count):
        return (
            True,
            {
                "operations": [
                    {
                        "id": 101,
                        "raw_event": {
                            "active": "EURUSD",
                            "dir": "call",
                            "amount": 10.0,
                            "profit": 8.0,
                            "open_quote": 1.0850,
                            "close_quote": 1.0855,
                            "close_time": 1700000000,
                        },
                    }
                ]
            },
        )


class TestIqConnectorModes(unittest.TestCase):
    def setUp(self):
        app._client = None
        app._session_generation = 0
        app._inflight_connect = None
        app._busy_operation = None
        app._last_connect_stage = None
        app._last_connect_duration_ms = None
        app._requested_mode = "AUTO"
        app._confirmed_mode = "PRACTICE"
        app._mode_verified = False
        app._last_error = None
        app._connected_at = None
        app._active_ws_url = None
        app._active_ws_via_proxy = False
        app._last_ws_diagnostics = None
        app._last_candle_check = None
        app._opcodes_updated = False
        app._companion_observation = None
        app._broker_wallet_confirmed = False
        app._active_balance_id = None
        app._mode_detection_diag = None
        app._tracked_orders.clear()
        app._idempotency_index.clear()
        app._pending_reconciliations.clear()
        app._invalidate_balance_cache()

    def test_normalize_mode(self):
        self.assertEqual(app._normalize_mode("demo"), "PRACTICE")
        self.assertEqual(app._normalize_mode("practice"), "PRACTICE")
        self.assertEqual(app._normalize_mode("PRACTICE"), "PRACTICE")
        self.assertEqual(app._normalize_mode("real"), "REAL")
        self.assertEqual(app._normalize_mode("REAL"), "REAL")
        self.assertEqual(app._normalize_mode("live"), "REAL")
        self.assertIsNone(app._normalize_mode(None))
        with self.assertRaises(app.HTTPException):
            app._normalize_mode("unsupported_mode")

    def test_resolve_target_mode(self):
        # Default fallback is AUTO (follows live IQ Option active mode)
        self.assertEqual(app._resolve_target_mode(), "AUTO")

        # Header takes precedence
        self.assertEqual(app._resolve_target_mode(x_iq_mode="REAL"), "REAL")
        self.assertEqual(app._resolve_target_mode(x_iq_mode="DEMO"), "PRACTICE")
        self.assertEqual(app._resolve_target_mode(x_iq_mode="AUTO"), "AUTO")

        # Query param
        self.assertEqual(app._resolve_target_mode(query_mode="REAL"), "REAL")

        # Explicit mode param
        self.assertEqual(app._resolve_target_mode(explicit_mode="real"), "REAL")

    def test_ensure_balance_mode_practice(self):
        client = FakeIqClient(initial_mode="PRACTICE")
        active, ok = app._ensure_balance_mode(client, "PRACTICE")
        self.assertTrue(ok)
        self.assertEqual(active, "PRACTICE")
        self.assertEqual(client.change_balance_calls, [])

    def test_ensure_balance_mode_never_silently_switches_mode(self):
        # Even if REAL is expected, connector MUST NOT silently call change_balance()
        client = FakeIqClient(initial_mode="PRACTICE", allow_real_switch=True)
        active, ok = app._ensure_balance_mode(client, "REAL")
        self.assertFalse(ok)
        self.assertEqual(active, "PRACTICE")
        self.assertEqual(client.change_balance_calls, [])

        # When user already switched IQ Option to REAL, AUTO and REAL both verify REAL
        real_client = FakeIqClient(initial_mode="REAL", allow_real_switch=True)
        active_auto, ok_auto = app._ensure_balance_mode(real_client, "AUTO")
        self.assertTrue(ok_auto)
        self.assertEqual(active_auto, "REAL")
        self.assertEqual(real_client.change_balance_calls, [])

    def test_ensure_balance_mode_real_fail_closed(self):
        client = FakeIqClient(initial_mode="PRACTICE", allow_real_switch=False)
        active, ok = app._ensure_balance_mode(client, "REAL")
        self.assertFalse(ok)
        self.assertEqual(active, "PRACTICE")
        self.assertNotEqual(active, "REAL")

    def test_require_verified_mode_raises_on_unverified_real(self):
        client = FakeIqClient(initial_mode="PRACTICE", allow_real_switch=False)
        with self.assertRaises(app.HTTPException) as ctx:
            app._require_verified_mode(client, "REAL")
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertIn("REAL", str(ctx.exception.detail))

    def test_require_verified_mode_passes_on_verified_real(self):
        client = FakeIqClient(initial_mode="REAL", allow_real_switch=True)
        active, ok = app._require_verified_mode(client, "REAL")
        self.assertEqual(active, "REAL")
        self.assertTrue(ok)

    def test_order_placement_in_practice_and_mode_mismatch_guard(self):
        client = FakeIqClient(initial_mode="PRACTICE")
        app._client = client
        req = app.OrderRequest(
            symbol="EURUSD",
            direction="CALL",
            amount=15.0,
            expirySeconds=180,
            expectedMode="PRACTICE",
            idempotencyKey="test-idem-1",
        )
        res = app.place_order(req, x_connector_token=None)
        self.assertTrue(res["accepted"])
        self.assertEqual(res["mode"], "PRACTICE")
        self.assertEqual(res["mappedSymbol"], "EURUSD")
        self.assertEqual(res["direction"], "CALL")
        self.assertEqual(len(client.buy_calls), 1)
        self.assertEqual(client.change_balance_calls, [])

        # Duplicate idempotencyKey returns cached order without double execution
        dup = app.place_order(req, x_connector_token=None)
        self.assertTrue(dup["duplicatePrevented"])
        self.assertEqual(dup["brokerOrderId"], res["brokerOrderId"])
        self.assertEqual(len(client.buy_calls), 1)

        # If caller expected REAL while IQ Option is in PRACTICE, fail closed with HTTP 409
        mismatch_req = app.OrderRequest(
            symbol="EURUSD",
            direction="CALL",
            amount=10.0,
            expirySeconds=180,
            expectedMode="REAL",
            idempotencyKey="test-idem-mismatch",
        )
        with self.assertRaises(app.HTTPException) as ctx:
            app.place_order(mismatch_req, x_connector_token=None)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(client.change_balance_calls, [])

    def test_price_endpoint_returns_latest_close_in_practice(self):
        app._client = FakeIqClient(initial_mode="PRACTICE")
        res = app.latest_price("EUR/USD", mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
        self.assertEqual(res["symbol"], "EURUSD")
        self.assertEqual(res["last"], 1.0860)
        self.assertEqual(res["mode"], "PRACTICE")
        self.assertTrue(res["orderExecutionSupported"])
        self.assertFalse(res["realTradingEnabled"])

    def test_candles_endpoint_returns_normalized_bars(self):
        app._client = FakeIqClient(initial_mode="PRACTICE")
        query = app.CandlesQuery(symbol="EURUSD", interval=60, count=2)
        res = app.candles(query, mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
        self.assertEqual(res["symbol"], "EURUSD")
        self.assertEqual(len(res["candles"]), 2)
        self.assertEqual(res["candles"][-1]["close"], 1.0860)
        self.assertTrue(res["orderExecutionSupported"])
        self.assertFalse(res["realTradingEnabled"])

    def test_price_and_candles_handle_upstream_exception_as_json_http_exception(self):
        app._client = FakeIqClient(initial_mode="PRACTICE", raise_on_candles=RuntimeError("WebSocket closed"))
        with self.assertRaises(app.HTTPException) as price_ctx:
            app.latest_price("EURUSD", mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
        self.assertEqual(price_ctx.exception.status_code, 502)

        query = app.CandlesQuery(symbol="EURUSD", interval=60, count=2)
        with self.assertRaises(app.HTTPException) as candle_ctx:
            app.candles(query, mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
        self.assertEqual(candle_ctx.exception.status_code, 502)

    def test_price_handles_empty_candles_with_502_json_error(self):
        app._client = FakeIqClient(initial_mode="PRACTICE", candles_rows=[])
        with self.assertRaises(app.HTTPException) as ctx:
            app.latest_price("EURUSD", mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
        self.assertEqual(ctx.exception.status_code, 502)

    def test_health_reports_live_detected_mode_and_trading_capabilities(self):
        app._client = FakeIqClient(initial_mode="PRACTICE")
        res = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
        self.assertEqual(res["status"], "running")
        self.assertFalse(res["busy"])
        self.assertTrue(res["connected"])
        self.assertEqual(res["mode"], "PRACTICE")
        self.assertTrue(res["modeFollowsBroker"])
        self.assertTrue(res["orderExecutionSupported"])
        self.assertFalse(res["realTradingEnabled"])

    def test_fetch_candles_safe_handles_unknown_symbol_and_bounded_timeout(self):
        class FakeLowLevelCandles:
            candles_data = None

        class FakeLowLevelApi:
            def __init__(self, populate_rows=False):
                self.candles = FakeLowLevelCandles()
                self.populate_rows = populate_rows

            def getcandles(self, active_id, interval, count, endtime):
                if self.populate_rows:
                    self.candles.candles_data = [
                        {"from": 1700000060, "open": 1.085, "max": 1.086, "min": 1.084, "close": 1.0858, "volume": 9}
                    ]

        class FakeLowLevelClient(FakeIqClient):
            def __init__(self, populate_rows=False):
                super().__init__(initial_mode="PRACTICE")
                self.api = FakeLowLevelApi(populate_rows=populate_rows)

        orig_iq = sys.modules.get("iqoptionapi")
        orig_iq_const = sys.modules.get("iqoptionapi.constants")
        m_iq = ModuleType("iqoptionapi")
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.constants"] = m_const
        try:
            ok_client = FakeLowLevelClient(populate_rows=True)
            rows = app._fetch_candles_safe(ok_client, "EURUSD", 60, 1, "PRACTICE", timeout_seconds=0.1)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["close"], 1.0858)

            with self.assertRaises(app.HTTPException) as unknown_ctx:
                app._fetch_candles_safe(ok_client, "NOTREALPAIR", 60, 1, "PRACTICE", timeout_seconds=0.05)
            self.assertEqual(unknown_ctx.exception.status_code, 404)

            timeout_client = FakeLowLevelClient(populate_rows=False)
            app._client = timeout_client
            with self.assertRaises(app.HTTPException) as timeout_ctx:
                app._fetch_candles_safe(timeout_client, "EURUSD", 60, 1, "PRACTICE", timeout_seconds=0.05)
            self.assertEqual(timeout_ctx.exception.status_code, 504)
        finally:
            if orig_iq is None:
                sys.modules.pop("iqoptionapi", None)
            else:
                sys.modules["iqoptionapi"] = orig_iq
            if orig_iq_const is None:
                sys.modules.pop("iqoptionapi.constants", None)
            else:
                sys.modules["iqoptionapi.constants"] = orig_iq_const

    def test_endpoints_remain_responsive_under_lock_contention(self):
        app._client = FakeIqClient(initial_mode="PRACTICE")
        app._confirmed_mode = "PRACTICE"
        app._mode_verified = True
        orig_lock_timeout = app._LOCK_ACQUIRE_TIMEOUT
        app._LOCK_ACQUIRE_TIMEOUT = 0.05

        lock_acquired = threading.Event()
        release_lock = threading.Event()

        def hold_lock():
            app._lock.acquire()
            try:
                lock_acquired.set()
                release_lock.wait(timeout=2.0)
            finally:
                app._lock.release()

        holder = threading.Thread(target=hold_lock, daemon=True)
        holder.start()
        self.assertTrue(lock_acquired.wait(timeout=1.0))
        try:
            # /health must return immediately (<0.2s) with busy=True even while _lock is held
            t0 = time.monotonic()
            health_res = asyncio.run(app.health(mode=None, x_iq_mode="PRACTICE"))
            elapsed_health = time.monotonic() - t0
            self.assertLess(elapsed_health, 0.25)
            self.assertEqual(health_res["status"], "running")
            self.assertTrue(health_res["busy"])
            self.assertTrue(health_res["orderExecutionSupported"])
            self.assertFalse(health_res["realTradingEnabled"])

            # /balance, /price, and /candles must succeed concurrently without 503 busy errors
            bal_res = app.balance(mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertIsInstance(bal_res, dict)

            price_res = app.latest_price("EURUSD", mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertIsInstance(price_res, dict)

            q = app.CandlesQuery(symbol="EURUSD", interval=60, count=2)
            candle_res = app.candles(q, mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertIsInstance(candle_res, dict)
            self.assertIn("candles", candle_res)
        finally:
            release_lock.set()
            holder.join(timeout=1.0)
            app._LOCK_ACQUIRE_TIMEOUT = orig_lock_timeout

        # After lock release, all endpoints recover immediately
        bal_ok = app.balance(mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
        self.assertEqual(bal_ok["balance"], 10000.0)
        self.assertTrue(bal_ok["orderExecutionSupported"])
        self.assertFalse(bal_ok["realTradingEnabled"])

    def test_hanging_balance_and_candles_timeout_and_release_lock(self):
        release_blocker = threading.Event()

        class HangingClient(FakeIqClient):
            def get_balance(self):
                release_blocker.wait(timeout=3.0)
                return 10000.0

            def get_candles(self, symbol, interval, count, endtime):
                release_blocker.wait(timeout=3.0)
                return []

        orig_bal_timeout = app._BALANCE_TIMEOUT
        orig_candle_timeout = app._CANDLES_TIMEOUT
        app._BALANCE_TIMEOUT = 0.08
        app._CANDLES_TIMEOUT = 0.08
        app._client = HangingClient(initial_mode="PRACTICE")
        try:
            t0 = time.monotonic()
            with self.assertRaises(app.HTTPException) as bal_ctx:
                app.balance(mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertEqual(bal_ctx.exception.status_code, 504)
            self.assertLess(time.monotonic() - t0, 1.0)

            t1 = time.monotonic()
            with self.assertRaises(app.HTTPException) as price_ctx:
                app.latest_price("EURUSD", mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertEqual(price_ctx.exception.status_code, 504)
            self.assertLess(time.monotonic() - t1, 1.0)

            t2 = time.monotonic()
            q = app.CandlesQuery(symbol="EURUSD", interval=60, count=2)
            with self.assertRaises(app.HTTPException) as candle_ctx:
                app.candles(q, mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertEqual(candle_ctx.exception.status_code, 504)
            self.assertLess(time.monotonic() - t2, 1.0)

            # Confirm _lock is guaranteed released and /health responds immediately
            other_acquired = []

            def probe_lock():
                got = app._lock.acquire(blocking=False)
                if got:
                    app._lock.release()
                other_acquired.append(got)

            t = threading.Thread(target=probe_lock)
            t.start()
            t.join(timeout=1.0)
            self.assertEqual(other_acquired, [True])

            health_res = asyncio.run(app.health(mode=None, x_iq_mode="PRACTICE"))
            self.assertEqual(health_res["status"], "running")
            self.assertFalse(health_res["busy"])
        finally:
            release_blocker.set()
            app._BALANCE_TIMEOUT = orig_bal_timeout
            app._CANDLES_TIMEOUT = orig_candle_timeout

    def test_dead_websocket_thread_detected_and_close_is_bounded(self):
        class DeadWsApi:
            def websocket_alive(self):
                return False

            class _WsClient:
                class _Wss:
                    def close(self):
                        pass
                wss = _Wss()

            websocket_client = _WsClient()

            class _HangingThread:
                def join(self, timeout=None):
                    if timeout is None:
                        time.sleep(5.0)
                    else:
                        time.sleep(min(timeout, 0.02))

            websocket_thread = _HangingThread()

        class DeadWsClient(FakeIqClient):
            def __init__(self):
                super().__init__(initial_mode="PRACTICE")
                self.api = DeadWsApi()

        dead_client = DeadWsClient()
        app._client = dead_client
        self.assertFalse(app._is_client_alive(dead_client))

        health_res = asyncio.run(app.health(mode=None, x_iq_mode="PRACTICE"))
        self.assertEqual(health_res["status"], "running")
        self.assertFalse(health_res["connected"])

        t0 = time.monotonic()
        app._safe_close_client(dead_client, timeout_seconds=0.05)
        self.assertLess(time.monotonic() - t0, 0.5)

    def test_patch_iqoptionapi_prevents_ssl_lock_leaks_and_untimed_close(self):
        saved_modules = {}
        module_names = [
            "requests",
            "iqoptionapi",
            "iqoptionapi.global_value",
            "iqoptionapi.api",
            "iqoptionapi.stable_api",
            "iqoptionapi.ws",
            "iqoptionapi.ws.client",
        ]
        for name in module_names:
            saved_modules[name] = sys.modules.get(name)

        orig_patched = app._iqoptionapi_patched
        app._iqoptionapi_patched = False

        try:
            m_req = ModuleType("requests")
            m_req.utils = type("U", (), {"add_dict_to_cookiejar": staticmethod(lambda *a, **k: None)})()

            m_iq = ModuleType("iqoptionapi")
            m_gv = ModuleType("iqoptionapi.global_value")
            m_gv.ssl_Mutual_exclusion = False
            m_gv.ssl_Mutual_exclusion_write = False
            m_gv.check_websocket_if_connect = 1
            m_gv.check_websocket_if_error = False
            m_gv.websocket_error_reason = None
            m_gv.SSID = None
            m_gv.balance_id = None

            class StubWebsocketClient:
                def on_message(self, message):
                    m_gv.ssl_Mutual_exclusion = True
                    raise ValueError("Malformed frame")

            class StubIQOptionAPI:
                def __init__(self, *args, **kwargs):
                    self.session = type("S", (), {"request": lambda *_a, **_k: None})()
                    self.websocket_client = None
                    self.websocket_thread = None

                @property
                def websocket(self):
                    return self._wss

            class StubIQOption:
                def connect(self):
                    return True, None

            m_api = ModuleType("iqoptionapi.api")
            m_api.IQOptionAPI = StubIQOptionAPI
            m_stable = ModuleType("iqoptionapi.stable_api")
            m_stable.IQ_Option = StubIQOption
            m_ws = ModuleType("iqoptionapi.ws")
            m_ws_client = ModuleType("iqoptionapi.ws.client")
            m_ws_client.WebsocketClient = StubWebsocketClient

            sys.modules["requests"] = m_req
            sys.modules["iqoptionapi"] = m_iq
            sys.modules["iqoptionapi.global_value"] = m_gv
            sys.modules["iqoptionapi.api"] = m_api
            sys.modules["iqoptionapi.stable_api"] = m_stable
            sys.modules["iqoptionapi.ws"] = m_ws
            sys.modules["iqoptionapi.ws.client"] = m_ws_client

            app._patch_iqoptionapi()
            self.assertTrue(app._iqoptionapi_patched)

            # 1. on_message exception MUST still clear ssl_Mutual_exclusion
            ws_client = StubWebsocketClient()
            with self.assertRaises(ValueError):
                ws_client.on_message("bad")
            self.assertFalse(m_gv.ssl_Mutual_exclusion)

            # 2. send_websocket_request failure MUST still clear ssl_Mutual_exclusion_write
            api_inst = StubIQOptionAPI()

            class FailingWss:
                def send(self, _data):
                    raise OSError("Broken pipe")

                def close(self):
                    pass

            api_inst._wss = FailingWss()
            with self.assertRaises(OSError):
                api_inst.send_websocket_request("test", {})
            self.assertFalse(m_gv.ssl_Mutual_exclusion_write)

            # 3. close() MUST pass a finite timeout to websocket_thread.join and reset connect flag
            join_timeouts = []

            class SpyThread:
                def join(self, timeout=None):
                    join_timeouts.append(timeout)

            api_inst.websocket_client = type("WC", (), {"wss": FailingWss()})()
            api_inst.websocket_thread = SpyThread()
            m_gv.check_websocket_if_connect = 1
            api_inst.close()
            self.assertEqual(len(join_timeouts), 1)
            self.assertIsNotNone(join_timeouts[0])
            self.assertGreater(join_timeouts[0], 0)
            self.assertEqual(m_gv.check_websocket_if_connect, 0)
        finally:
            app._iqoptionapi_patched = orig_patched
            for name, mod in saved_modules.items():
                if mod is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = mod

    def _with_patched_ws_stubs(self, ws_behavior):
        """Helper context installing minimal iqoptionapi/websocket stubs and returning (api_inst, records)."""
        saved_modules = {}
        module_names = [
            "requests",
            "websocket",
            "iqoptionapi",
            "iqoptionapi.global_value",
            "iqoptionapi.api",
            "iqoptionapi.stable_api",
            "iqoptionapi.ws",
            "iqoptionapi.ws.client",
        ]
        for name in module_names:
            saved_modules[name] = sys.modules.get(name)

        records = {
            "setdefaulttimeout_calls": [],
            "ws_attempts": [],
            "close_calls": 0,
        }

        m_req = ModuleType("requests")
        m_req.utils = type("U", (), {"add_dict_to_cookiejar": staticmethod(lambda *a, **k: None)})()

        m_ws_lib = ModuleType("websocket")

        def _setdefaulttimeout(t):
            records["setdefaulttimeout_calls"].append(t)

        m_ws_lib.setdefaulttimeout = _setdefaulttimeout

        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_gv.check_websocket_if_connect = None
        m_gv.check_websocket_if_error = False
        m_gv.websocket_error_reason = None
        m_gv.SSID = None
        m_gv.balance_id = None

        class SpyWss:
            def __init__(self, url):
                self.url = url
                self.header = None
                self.closed = False

            def run_forever(self, **kwargs):
                records["ws_attempts"].append(
                    {
                        "url": self.url,
                        "header": list(self.header) if isinstance(self.header, list) else self.header,
                        "kwargs": dict(kwargs),
                    }
                )
                ws_behavior(self.url, m_gv, self)

            def close(self):
                self.closed = True
                records["close_calls"] += 1

        class StubWebsocketClient:
            def __init__(self, api):
                self.api = api
                self.wss = SpyWss(api.wss_url)

            def on_message(self, message):
                return None

        class StubIQOptionAPI:
            def __init__(self):
                self.session = type("S", (), {"request": lambda *_a, **_k: None})()
                self.wss_url = app._WS_PRIMARY_URL
                self.websocket_client = None
                self.websocket_thread = None

            @property
            def websocket(self):
                return self.websocket_client.wss

        class StubIQOption:
            def connect(self):
                return True, None

        m_api = ModuleType("iqoptionapi.api")
        m_api.IQOptionAPI = StubIQOptionAPI
        m_stable = ModuleType("iqoptionapi.stable_api")
        m_stable.IQ_Option = StubIQOption
        m_ws = ModuleType("iqoptionapi.ws")
        m_ws_client = ModuleType("iqoptionapi.ws.client")
        m_ws_client.WebsocketClient = StubWebsocketClient

        sys.modules["requests"] = m_req
        sys.modules["websocket"] = m_ws_lib
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.api"] = m_api
        sys.modules["iqoptionapi.stable_api"] = m_stable
        sys.modules["iqoptionapi.ws"] = m_ws
        sys.modules["iqoptionapi.ws.client"] = m_ws_client

        orig_patched = app._iqoptionapi_patched
        app._iqoptionapi_patched = False
        app._patch_iqoptionapi()

        def cleanup():
            app._iqoptionapi_patched = orig_patched
            for name, mod in saved_modules.items():
                if mod is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = mod

        return StubIQOptionAPI(), records, cleanup

    def test_ws_primary_connection_success_headers_and_no_cacert(self):
        probe_calls = []
        orig_probe = app._probe_ws_endpoint
        orig_env_ws = os.environ.pop("IQ_WS_URL", None)

        def fake_probe(ws_url, timeout_seconds=None, include_upgrade=False):
            probe_calls.append(ws_url)
            return {
                "url": ws_url,
                "host": "iqoption.com",
                "port": 443,
                "ok": True,
                "stage": "ok",
                "resolvedIps": ["45.88.36.129"],
                "dnsMs": 10.0,
                "tcpMs": 12.0,
                "tlsMs": 15.0,
                "upgradeMs": None,
                "tlsVersion": "TLSv1.3",
                "httpStatus": None,
                "error": None,
            }

        def ws_open_immediately(_url, gv, _wss):
            gv.check_websocket_if_connect = 1

        api_inst, records, cleanup = self._with_patched_ws_stubs(ws_open_immediately)
        app._probe_ws_endpoint = fake_probe
        try:
            ok, reason = api_inst.start_websocket()
            self.assertTrue(ok)
            self.assertIsNone(reason)
            self.assertEqual(probe_calls, [app._WS_PRIMARY_URL])
            self.assertEqual(len(records["ws_attempts"]), 1)
            attempt = records["ws_attempts"][0]
            self.assertEqual(attempt["url"], app._WS_PRIMARY_URL)
            # Explicit Origin and User-Agent headers must be passed
            self.assertEqual(attempt["kwargs"].get("origin"), app._WS_ORIGIN)
            self.assertIn(f"User-Agent: {app._WS_USER_AGENT}", attempt["header"])
            # Nonexistent cacert.pem MUST NOT be passed in sslopt
            sslopt = attempt["kwargs"].get("sslopt") or {}
            self.assertNotIn("ca_certs", sslopt)
            self.assertFalse(sslopt.get("check_hostname"))
            self.assertEqual(app._active_ws_url, app._WS_PRIMARY_URL)
            self.assertEqual(records["setdefaulttimeout_calls"], [app._WS_CONNECT_TIMEOUT])
        finally:
            app._probe_ws_endpoint = orig_probe
            if orig_env_ws is not None:
                os.environ["IQ_WS_URL"] = orig_env_ws
            cleanup()

    def test_ws_fallback_succeeds_when_primary_fails(self):
        probe_calls = []
        orig_probe = app._probe_ws_endpoint
        orig_env_ws = os.environ.pop("IQ_WS_URL", None)

        def fake_probe(ws_url, timeout_seconds=None, include_upgrade=False):
            probe_calls.append(ws_url)
            if ws_url == app._WS_PRIMARY_URL:
                return {
                    "url": ws_url,
                    "host": "iqoption.com",
                    "port": 443,
                    "ok": False,
                    "stage": "tcp",
                    "resolvedIps": ["45.88.36.129"],
                    "dnsMs": 12.0,
                    "tcpMs": 6000.0,
                    "tlsMs": None,
                    "upgradeMs": None,
                    "tlsVersion": None,
                    "httpStatus": None,
                    "error": "TCP connect timed out to iqoption.com (45.88.36.129:443) after 6.0s.",
                }
            return {
                "url": ws_url,
                "host": "ws.iqoption.com",
                "port": 443,
                "ok": True,
                "stage": "ok",
                "resolvedIps": ["104.18.16.240"],
                "dnsMs": 5.0,
                "tcpMs": 4.0,
                "tlsMs": 8.0,
                "upgradeMs": None,
                "tlsVersion": "TLSv1.3",
                "httpStatus": None,
                "error": None,
            }

        def ws_open_on_fallback(url, gv, _wss):
            if url == app._WS_FALLBACK_URL:
                gv.check_websocket_if_connect = 1

        api_inst, records, cleanup = self._with_patched_ws_stubs(ws_open_on_fallback)
        app._probe_ws_endpoint = fake_probe
        try:
            ok, reason = api_inst.start_websocket()
            self.assertTrue(ok)
            self.assertIsNone(reason)
            self.assertEqual(probe_calls, [app._WS_PRIMARY_URL, app._WS_FALLBACK_URL])
            self.assertEqual(len(records["ws_attempts"]), 1)
            self.assertEqual(records["ws_attempts"][0]["url"], app._WS_FALLBACK_URL)
            self.assertEqual(api_inst.wss_url, app._WS_FALLBACK_URL)
            self.assertEqual(app._active_ws_url, app._WS_FALLBACK_URL)
            self.assertEqual(len(app._last_ws_diagnostics), 2)
            self.assertEqual(app._last_ws_diagnostics[0]["stage"], "tcp")
            self.assertEqual(app._last_ws_diagnostics[1]["stage"], "ok")
        finally:
            app._probe_ws_endpoint = orig_probe
            if orig_env_ws is not None:
                os.environ["IQ_WS_URL"] = orig_env_ws
            cleanup()

    def test_ws_both_endpoints_failing_reports_stage_diagnostics(self):
        orig_probe = app._probe_ws_endpoint
        orig_env_ws = os.environ.pop("IQ_WS_URL", None)

        def fake_probe(ws_url, timeout_seconds=None, include_upgrade=False):
            if ws_url == app._WS_PRIMARY_URL:
                return {
                    "url": ws_url,
                    "host": "iqoption.com",
                    "port": 443,
                    "ok": False,
                    "stage": "dns",
                    "resolvedIps": [],
                    "dnsMs": 15.0,
                    "tcpMs": None,
                    "tlsMs": None,
                    "upgradeMs": None,
                    "tlsVersion": None,
                    "httpStatus": None,
                    "error": "DNS lookup failed for iqoption.com: gaierror",
                }
            return {
                "url": ws_url,
                "host": "ws.iqoption.com",
                "port": 443,
                "ok": False,
                "stage": "tls",
                "resolvedIps": ["104.18.16.240"],
                "dnsMs": 5.0,
                "tcpMs": 6.0,
                "tlsMs": 20.0,
                "upgradeMs": None,
                "tlsVersion": None,
                "httpStatus": None,
                "error": "TLS handshake failed for ws.iqoption.com: SSLError",
            }

        api_inst, records, cleanup = self._with_patched_ws_stubs(lambda *_a: None)
        app._probe_ws_endpoint = fake_probe
        try:
            ok, reason = api_inst.start_websocket()
            self.assertFalse(ok)
            self.assertIsNotNone(reason)
            self.assertIn(app._WS_PRIMARY_URL, reason)
            self.assertIn("[dns:", reason)
            self.assertIn(app._WS_FALLBACK_URL, reason)
            self.assertIn("[tls:", reason)
            self.assertIsNone(app._active_ws_url)
            self.assertEqual(len(records["ws_attempts"]), 0)
            self.assertEqual(len(app._last_ws_diagnostics), 2)
        finally:
            app._probe_ws_endpoint = orig_probe
            if orig_env_ws is not None:
                os.environ["IQ_WS_URL"] = orig_env_ws
            cleanup()

    def test_ws_timeout_handling_and_six_second_default(self):
        # Default socket connect timeout must be strictly 6.0 seconds
        self.assertEqual(app._WS_CONNECT_TIMEOUT, 6.0)

        orig_ws_timeout = app._WS_CONNECT_TIMEOUT
        orig_close_timeout = app._CLOSE_TIMEOUT
        orig_probe = app._probe_ws_endpoint
        orig_env_ws = os.environ.pop("IQ_WS_URL", None)
        release_hang = threading.Event()

        def fake_probe(ws_url, timeout_seconds=None, include_upgrade=False):
            return {
                "url": ws_url,
                "host": "host",
                "port": 443,
                "ok": True,
                "stage": "ok",
                "resolvedIps": ["1.2.3.4"],
                "dnsMs": 2.0,
                "tcpMs": 2.0,
                "tlsMs": 2.0,
                "upgradeMs": None,
                "tlsVersion": "TLSv1.3",
                "httpStatus": None,
                "error": None,
            }

        def ws_hang_upgrade(_url, _gv, _wss):
            release_hang.wait(timeout=2.0)

        api_inst, records, cleanup = self._with_patched_ws_stubs(ws_hang_upgrade)
        app._probe_ws_endpoint = fake_probe
        app._WS_CONNECT_TIMEOUT = 0.08
        app._CLOSE_TIMEOUT = 0.05
        try:
            t0 = time.monotonic()
            ok, reason = api_inst.start_websocket()
            elapsed = time.monotonic() - t0
            self.assertFalse(ok)
            self.assertLess(elapsed, 1.0)
            self.assertIn("[ws_upgrade:", reason)
            self.assertIn("timed out", reason.lower())
            self.assertEqual(len(records["ws_attempts"]), 2)
            self.assertGreaterEqual(records["close_calls"], 2)
            self.assertEqual(records["setdefaulttimeout_calls"], [0.08])
        finally:
            release_hang.set()
            app._WS_CONNECT_TIMEOUT = orig_ws_timeout
            app._CLOSE_TIMEOUT = orig_close_timeout
            app._probe_ws_endpoint = orig_probe
            if orig_env_ws is not None:
                os.environ["IQ_WS_URL"] = orig_env_ws
            cleanup()

    def test_network_check_enforces_auth_and_returns_stage_diagnostics(self):
        orig_token = os.environ.get("IQ_CONNECTOR_TOKEN")
        orig_probe_ws = app._probe_ws_endpoint
        orig_probe_https = app._probe_https_endpoint
        os.environ["IQ_CONNECTOR_TOKEN"] = "secret-diag-token"

        def fake_ws_probe(url, timeout_seconds=None, include_upgrade=False):
            return {
                "url": url,
                "ok": url == app._WS_FALLBACK_URL,
                "stage": "ok" if url == app._WS_FALLBACK_URL else "tcp",
                "httpStatus": 101 if url == app._WS_FALLBACK_URL else None,
                "error": None if url == app._WS_FALLBACK_URL else "TCP connect timed out",
            }

        def fake_https_probe(url, timeout_seconds=None):
            return {"url": url, "ok": True, "stage": "ok", "tlsVersion": "TLSv1.3", "error": None}

        app._probe_ws_endpoint = fake_ws_probe
        app._probe_https_endpoint = fake_https_probe
        try:
            with self.assertRaises(app.HTTPException) as unauth_ctx:
                asyncio.run(app.network_check(x_connector_token="wrong-token"))
            self.assertEqual(unauth_ctx.exception.status_code, 401)

            res = asyncio.run(app.network_check(x_connector_token="secret-diag-token"))
            self.assertEqual(res["status"], "ok")
            self.assertEqual(res["timeoutSeconds"], app._WS_CONNECT_TIMEOUT)
            self.assertEqual(len(res["wsEndpoints"]), 2)
            self.assertEqual(res["wsEndpoints"][0]["url"], app._WS_PRIMARY_URL)
            self.assertEqual(res["wsEndpoints"][0]["stage"], "tcp")
            self.assertEqual(res["wsEndpoints"][1]["url"], app._WS_FALLBACK_URL)
            self.assertEqual(res["wsEndpoints"][1]["httpStatus"], 101)
            self.assertTrue(res["authEndpoint"]["ok"])
            self.assertTrue(res["orderExecutionSupported"])
            self.assertFalse(res["realTradingEnabled"])
        finally:
            app._probe_ws_endpoint = orig_probe_ws
            app._probe_https_endpoint = orig_probe_https
            if orig_token is None:
                os.environ.pop("IQ_CONNECTOR_TOKEN", None)
            else:
                os.environ["IQ_CONNECTOR_TOKEN"] = orig_token

    def _with_patched_http_auth_stubs(self, get_ssid_behavior=None):
        """Helper installing stubs for IQOptionAPI HTTP session, HTTPAdapter, and auth flow."""
        saved_modules = {}
        module_names = [
            "requests",
            "requests.adapters",
            "websocket",
            "iqoptionapi",
            "iqoptionapi.global_value",
            "iqoptionapi.api",
            "iqoptionapi.stable_api",
            "iqoptionapi.ws",
            "iqoptionapi.ws.client",
        ]
        for name in module_names:
            saved_modules[name] = sys.modules.get(name)

        records = {
            "request_calls": [],
            "mounted_adapters": {},
            "get_ssid_calls": 0,
            "ws_attempts": [],
            "close_calls": 0,
        }

        class StubHTTPAdapter:
            def __init__(self, pool_connections=10, pool_maxsize=10, max_retries=0):
                self.pool_connections = pool_connections
                self.pool_maxsize = pool_maxsize
                self.max_retries = max_retries

        m_req = ModuleType("requests")
        m_req.utils = type("U", (), {"add_dict_to_cookiejar": staticmethod(lambda *a, **k: None)})()
        m_req_adapters = ModuleType("requests.adapters")
        m_req_adapters.HTTPAdapter = StubHTTPAdapter
        m_req.adapters = m_req_adapters

        m_ws_lib = ModuleType("websocket")
        m_ws_lib.setdefaulttimeout = lambda _t: None

        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_gv.check_websocket_if_connect = None
        m_gv.check_websocket_if_error = False
        m_gv.websocket_error_reason = None
        m_gv.SSID = None
        m_gv.balance_id = None

        class StubSession:
            def __init__(self):
                self.verify = False  # Mirrors upstream iqoptionapi default
                self.trust_env = True
                self.cookies = {}

            def mount(self, prefix, adapter):
                records["mounted_adapters"][prefix] = adapter

            def request(self, *args, **kwargs):
                records["request_calls"].append({"args": args, "kwargs": dict(kwargs)})
                return {"ok": True}

        class SpyWss:
            def __init__(self, url):
                self.url = url
                self.header = None

            def run_forever(self, **kwargs):
                records["ws_attempts"].append({"url": self.url, "kwargs": dict(kwargs)})
                m_gv.check_websocket_if_connect = 1

            def close(self):
                records["close_calls"] += 1

        class StubWebsocketClient:
            def __init__(self, api):
                self.api = api
                self.wss = SpyWss(api.wss_url)

            def on_message(self, message):
                return None

        class StubIQOptionAPI:
            def __init__(self, host="iqoption.com", username="trader@example.com", password="iq-secret-password", proxies=None):
                self.host = host
                self.username = username
                self.password = password
                self.wss_url = app._WS_PRIMARY_URL
                self.session = StubSession()
                self.proxies = proxies
                self.websocket_client = None
                self.websocket_thread = None
                self.profile = type("P", (), {"msg": None})()
                self.timesync = type("T", (), {"server_timestamp": None})()

            @property
            def websocket(self):
                return self.websocket_client.wss

            def get_ssid(self):
                records["get_ssid_calls"] += 1
                if get_ssid_behavior is not None:
                    return get_ssid_behavior(self)
                return type("Resp", (), {"status_code": 200, "cookies": {"ssid": "sid-123"}, "text": "ok"})()

            def ssid(self, _val):
                self.profile.msg = {"balances": []}

        class StubIQOption:
            def connect(self):
                return True, None

        m_api = ModuleType("iqoptionapi.api")
        m_api.IQOptionAPI = StubIQOptionAPI
        m_stable = ModuleType("iqoptionapi.stable_api")
        m_stable.IQ_Option = StubIQOption
        m_ws = ModuleType("iqoptionapi.ws")
        m_ws_client = ModuleType("iqoptionapi.ws.client")
        m_ws_client.WebsocketClient = StubWebsocketClient

        sys.modules["requests"] = m_req
        sys.modules["requests.adapters"] = m_req_adapters
        sys.modules["websocket"] = m_ws_lib
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.api"] = m_api
        sys.modules["iqoptionapi.stable_api"] = m_stable
        sys.modules["iqoptionapi.ws"] = m_ws
        sys.modules["iqoptionapi.ws.client"] = m_ws_client

        orig_patched = app._iqoptionapi_patched
        app._iqoptionapi_patched = False
        app._patch_iqoptionapi()

        def cleanup():
            app._iqoptionapi_patched = orig_patched
            for name, mod in saved_modules.items():
                if mod is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = mod

        return StubIQOptionAPI, m_gv, records, cleanup

    def test_proxy_disabled_by_default_and_direct_connection_preserved(self):
        saved_env = {k: os.environ.get(k) for k in ("IQ_PROXY_URL", "IQ_PROXY_WS", "HTTPS_PROXY")}
        os.environ.pop("IQ_PROXY_URL", None)
        os.environ.pop("IQ_PROXY_WS", None)
        # Even if ambient HTTPS_PROXY exists, proxy must remain opt-in/disabled by default
        os.environ["HTTPS_PROXY"] = "http://ambient-should-be-ignored.local:8080"

        api_cls, _gv, records, cleanup = self._with_patched_http_auth_stubs()
        try:
            self.assertIsNone(app._get_proxy_url())
            self.assertIsNone(app._get_requests_proxies())
            self.assertFalse(app._is_ws_proxy_enabled())
            self.assertEqual(app._get_ws_proxy_kwargs(), {})

            api_inst = api_cls()
            self.assertIsNone(api_inst.proxies)
            self.assertFalse(api_inst.session.trust_env)
            self.assertTrue(api_inst.session.verify)
            self.assertIn("https://", records["mounted_adapters"])
            self.assertEqual(records["mounted_adapters"]["https://"].max_retries, 0)

            api_inst.session.request("POST", app._AUTH_LOGIN_URL, verify=False)
            self.assertEqual(len(records["request_calls"]), 1)
            req_kw = records["request_calls"][0]["kwargs"]
            # Certificate verification must stay enforced even if caller passed verify=False
            self.assertTrue(req_kw["verify"])
            self.assertEqual(req_kw["timeout"], (app._HTTP_CONNECT_TIMEOUT, app._HTTP_TIMEOUT))
            self.assertNotIn("proxies", req_kw)

            health_res = asyncio.run(app.health(mode=None, x_iq_mode="PRACTICE"))
            self.assertFalse(health_res["proxyConfigured"])
            self.assertFalse(health_res["wsProxyEnabled"])
            self.assertTrue(health_res["orderExecutionSupported"])
            self.assertFalse(health_res["realTradingEnabled"])
        finally:
            for k, v in saved_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
            cleanup()

    def test_proxy_opt_in_routes_http_with_verified_tls_and_keeps_ws_direct_by_default(self):
        saved_env = {k: os.environ.get(k) for k in ("IQ_PROXY_URL", "IQ_PROXY_WS", "IQ_WS_URL")}
        proxy_url = "http://eu_user:MyProxySecret123@eu-proxy.example:8443"
        os.environ["IQ_PROXY_URL"] = proxy_url
        os.environ.pop("IQ_PROXY_WS", None)
        os.environ.pop("IQ_WS_URL", None)

        orig_probe = app._probe_ws_endpoint
        api_cls, _gv, records, cleanup = self._with_patched_http_auth_stubs()
        app._probe_ws_endpoint = lambda ws_url, timeout_seconds=None, include_upgrade=False, verify_tls=False: {
            "url": ws_url,
            "host": "iqoption.com",
            "port": 443,
            "ok": True,
            "stage": "ok",
            "resolvedIps": ["45.88.36.129"],
            "dnsMs": 5.0,
            "tcpMs": 5.0,
            "tlsMs": 8.0,
            "upgradeMs": None,
            "tlsVersion": "TLSv1.3",
            "httpStatus": None,
            "error": None,
        }
        try:
            api_inst = api_cls()
            self.assertEqual(api_inst.proxies, {"http": proxy_url, "https": proxy_url})
            self.assertTrue(api_inst.session.verify)
            self.assertFalse(api_inst.session.trust_env)

            api_inst.session.request("POST", app._AUTH_LOGIN_URL)
            req_kw = records["request_calls"][0]["kwargs"]
            self.assertTrue(req_kw["verify"])
            self.assertEqual(req_kw["proxies"], {"http": proxy_url, "https": proxy_url})
            self.assertEqual(req_kw["timeout"], (app._HTTP_CONNECT_TIMEOUT, app._HTTP_TIMEOUT))

            # WebSocket MUST remain direct by default even when IQ_PROXY_URL is set
            self.assertFalse(app._is_ws_proxy_enabled())
            ok, reason = api_inst.start_websocket()
            self.assertTrue(ok)
            self.assertIsNone(reason)
            self.assertEqual(len(records["ws_attempts"]), 1)
            ws_kw = records["ws_attempts"][0]["kwargs"]
            self.assertNotIn("http_proxy_host", ws_kw)
            self.assertNotIn("http_proxy_port", ws_kw)
            self.assertNotIn("http_proxy_auth", ws_kw)

            # /health exposes only safe boolean flags and never proxy URL/credentials
            health_res = asyncio.run(app.health(mode=None, x_iq_mode="PRACTICE"))
            self.assertTrue(health_res["proxyConfigured"])
            self.assertFalse(health_res["wsProxyEnabled"])
            self.assertNotIn("MyProxySecret123", str(health_res))
            self.assertNotIn("eu_user", str(health_res))

            # Invalid proxy scheme fails closed without echoing credentials
            os.environ["IQ_PROXY_URL"] = "ftp://leak_user:leak_pass@bad.example:21"
            with self.assertRaises(ValueError) as bad_ctx:
                app._get_proxy_url()
            self.assertNotIn("leak_pass", str(bad_ctx.exception))
            self.assertNotIn("leak_user", str(bad_ctx.exception))
        finally:
            app._probe_ws_endpoint = orig_probe
            for k, v in saved_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
            cleanup()

    def test_auth_failures_classify_errors_and_never_switch_auth_host(self):
        orig_probe = app._probe_ws_endpoint
        app._probe_ws_endpoint = lambda ws_url, timeout_seconds=None, include_upgrade=False, verify_tls=False: {
            "url": ws_url,
            "host": "iqoption.com",
            "port": 443,
            "ok": True,
            "stage": "ok",
            "resolvedIps": ["45.88.36.129"],
            "dnsMs": 5.0,
            "tcpMs": 5.0,
            "tlsMs": 8.0,
            "upgradeMs": None,
            "tlsVersion": "TLSv1.3",
            "httpStatus": None,
            "error": None,
        }

        class FakeSSLError(Exception):
            pass

        class FakeProxyError(Exception):
            pass

        scenarios = [
            (
                "http_401",
                lambda _api: type(
                    "Resp",
                    (),
                    {
                        "status_code": 401,
                        "cookies": {},
                        "text": "invalid_credentials",
                        "json": staticmethod(lambda: {"code": "invalid_credentials"}),
                    },
                )(),
                "auth.iqoption.com (HTTP 401)",
            ),
            (
                "ssl_error",
                lambda _api: (_ for _ in ()).throw(FakeSSLError("CERTIFICATE_VERIFY_FAILED")),
                "TLS verification failed",
            ),
            (
                "proxy_error",
                lambda _api: (_ for _ in ()).throw(
                    FakeProxyError("Cannot connect to proxy http://puser:ppass@proxy.local:8080")
                ),
                "proxy tunnel failed",
            ),
        ]

        try:
            for _label, behavior, expected_text in scenarios:
                api_cls, _gv, records, cleanup = self._with_patched_http_auth_stubs(get_ssid_behavior=behavior)
                try:
                    api_inst = api_cls()
                    ok, reason = api_inst.connect()
                    self.assertFalse(ok)
                    self.assertIn(expected_text, reason)
                    # Exactly one auth attempt on canonical host; never silently switch hosts or retry
                    self.assertEqual(records["get_ssid_calls"], 1)
                    self.assertGreaterEqual(records["close_calls"], 1)
                    # Proxy credentials must never leak into reason
                    self.assertNotIn("ppass", reason)
                    self.assertNotIn("puser", reason)
                    self.assertNotIn("iq-secret-password", reason)
                finally:
                    cleanup()
        finally:
            app._probe_ws_endpoint = orig_probe

    def test_auth_timeout_handling_bounded_no_retries_and_closes_ws(self):
        orig_probe = app._probe_ws_endpoint
        app._probe_ws_endpoint = lambda ws_url, timeout_seconds=None, include_upgrade=False, verify_tls=False: {
            "url": ws_url,
            "host": "iqoption.com",
            "port": 443,
            "ok": True,
            "stage": "ok",
            "resolvedIps": ["45.88.36.129"],
            "dnsMs": 5.0,
            "tcpMs": 5.0,
            "tlsMs": 8.0,
            "upgradeMs": None,
            "tlsVersion": "TLSv1.3",
            "httpStatus": None,
            "error": None,
        }

        class ConnectTimeout(Exception):
            pass

        class ReadTimeout(Exception):
            pass

        try:
            for exc_cls, expected_phrase in (
                (ConnectTimeout, "TCP connection timed out"),
                (ReadTimeout, "read timed out"),
            ):
                api_cls, _gv, records, cleanup = self._with_patched_http_auth_stubs(
                    get_ssid_behavior=lambda _api, e=exc_cls: (_ for _ in ()).throw(
                        e("auth.iqoption.com timed out")
                    )
                )
                try:
                    api_inst = api_cls()
                    ok, reason = api_inst.connect()
                    self.assertFalse(ok)
                    self.assertIn(expected_phrase, reason)
                    self.assertEqual(records["get_ssid_calls"], 1)
                    self.assertGreaterEqual(records["close_calls"], 1)
                finally:
                    cleanup()
        finally:
            app._probe_ws_endpoint = orig_probe

    def test_secret_redaction_strips_proxy_and_iq_credentials_everywhere(self):
        saved_env = {
            k: os.environ.get(k)
            for k in ("IQ_EMAIL", "IQ_PASSWORD", "IQ_CONNECTOR_TOKEN", "IQ_PROXY_URL", "IQ_PROXY_WS")
        }
        os.environ["IQ_EMAIL"] = "private.trader@example.com"
        os.environ["IQ_PASSWORD"] = "UltraSecretIQPass!99"
        os.environ["IQ_CONNECTOR_TOKEN"] = "ConnTok-887766"
        os.environ["IQ_PROXY_URL"] = "http://prox_usr:ProxPass%402026@eu-egress.example:3128"
        os.environ.pop("IQ_PROXY_WS", None)

        orig_probe_ws = app._probe_ws_endpoint
        orig_probe_https = app._probe_https_endpoint
        orig_probe_proxy = app._probe_https_via_proxy

        try:
            # Redacted proxy helper strips credentials and keeps only scheme://host:port
            self.assertEqual(
                app._redact_proxy_url(os.environ["IQ_PROXY_URL"]),
                "http://eu-egress.example:3128",
            )

            import base64
            basic_b64 = base64.b64encode(b"prox_usr:ProxPass@2026").decode("ascii")
            noisy = (
                "ProxyError connecting via http://prox_usr:ProxPass%402026@eu-egress.example:3128 "
                f"Proxy-Authorization: Basic {basic_b64} "
                "email=private.trader@example.com pwd=UltraSecretIQPass!99 tok=ConnTok-887766 "
                "other=https://inline_u:inline_p@other.example:9000 raw=ProxPass@2026"
            )
            cleaned = app._sanitize_error(noisy)
            for forbidden in (
                "prox_usr",
                "ProxPass%402026",
                "ProxPass@2026",
                basic_b64,
                "private.trader@example.com",
                "UltraSecretIQPass!99",
                "ConnTok-887766",
                "inline_u",
                "inline_p",
            ):
                self.assertNotIn(forbidden, cleaned)
            self.assertIn("eu-egress.example:3128", cleaned)

            # Verify /network-check proxyAuthEndpoint never exposes credentials
            app._probe_ws_endpoint = lambda url, timeout_seconds=None, include_upgrade=False: {
                "url": url,
                "ok": True,
                "stage": "ok",
            }
            app._probe_https_endpoint = lambda url, timeout_seconds=None: {
                "url": url,
                "ok": False,
                "stage": "tcp",
            }
            app._probe_https_via_proxy = lambda target_url, proxy_url, timeout_seconds=None, **_kw: {
                "proxy": app._redact_proxy_url(proxy_url),
                "target": "auth.iqoption.com:443",
                "ok": True,
                "stage": "ok",
                "tlsVerified": True,
                "tlsVersion": "TLSv1.3",
                "error": None,
            }
            net_res = asyncio.run(app.network_check(x_connector_token="ConnTok-887766"))
            self.assertTrue(net_res["proxyConfigured"])
            self.assertFalse(net_res["wsProxyEnabled"])
            self.assertEqual(net_res["proxyAuthEndpoint"]["proxy"], "http://eu-egress.example:3128")
            self.assertTrue(net_res["proxyAuthEndpoint"]["tlsVerified"])
            self.assertTrue(net_res["orderExecutionSupported"])
            self.assertFalse(net_res["realTradingEnabled"])
            serialized = str(net_res)
            for forbidden in ("prox_usr", "ProxPass", "UltraSecretIQPass", "private.trader@example.com", "ConnTok-887766"):
                self.assertNotIn(forbidden, serialized)
        finally:
            app._probe_ws_endpoint = orig_probe_ws
            app._probe_https_endpoint = orig_probe_https
            app._probe_https_via_proxy = orig_probe_proxy
            for k, v in saved_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_timesync_none_timestamp_does_not_raise_typeerror_during_connect(self):
        """Regression test for: TypeError: unsupported operand type(s) for /: 'NoneType' and 'int'."""
        saved_modules = {
            name: sys.modules.get(name)
            for name in ("iqoptionapi.ws.objects", "iqoptionapi.ws.objects.timesync")
        }

        class UpstreamTimeSync:
            """Reproduces exact upstream iqoptionapi/ws/objects/timesync.py bug."""
            def __init__(self):
                self.__server_timestamp = None

            @property
            def server_timestamp(self):
                return self.__server_timestamp / 1000

            @server_timestamp.setter
            def server_timestamp(self, timestamp):
                self.__server_timestamp = timestamp

        m_objects = ModuleType("iqoptionapi.ws.objects")
        m_timesync = ModuleType("iqoptionapi.ws.objects.timesync")
        m_timesync.TimeSync = UpstreamTimeSync
        sys.modules["iqoptionapi.ws.objects"] = m_objects
        sys.modules["iqoptionapi.ws.objects.timesync"] = m_timesync

        orig_probe = app._probe_ws_endpoint
        app._probe_ws_endpoint = lambda ws_url, timeout_seconds=None, include_upgrade=False, verify_tls=False: {
            "url": ws_url,
            "ok": True,
            "stage": "ok",
        }
        api_cls, _gv, _records, cleanup = self._with_patched_http_auth_stubs()
        try:
            # Verify patched TimeSync property returns None while unset instead of crashing on None / 1000
            ts = UpstreamTimeSync()
            self.assertIsNone(ts.server_timestamp)
            ts.server_timestamp = 1710000000000
            self.assertEqual(ts.server_timestamp, 1710000000.0)

            # Simulate real connect() where timeSync arrives asynchronously 50ms after ssid
            api_inst = api_cls()
            api_inst.timesync = UpstreamTimeSync()

            def deliver_timesync():
                time.sleep(0.05)
                api_inst.timesync.server_timestamp = 1710000060000

            t = threading.Thread(target=deliver_timesync, daemon=True)
            t.start()
            ok, reason = api_inst.connect()
            t.join(timeout=1.0)
            self.assertTrue(ok, f"Expected connect() to succeed without TypeError, got: {reason}")
            self.assertIsNone(reason)

            # Also verify _safe_api_connect survives an unpatched TimeSync-like object raising TypeError
            class BrokenTimeSync:
                def __init__(self):
                    self.raw = None

                @property
                def server_timestamp(self):
                    return self.raw / 1000

                @server_timestamp.setter
                def server_timestamp(self, val):
                    self.raw = val

            api_inst2 = api_cls()
            api_inst2.timesync = BrokenTimeSync()

            def deliver_broken_ts():
                time.sleep(0.05)
                api_inst2.timesync.server_timestamp = 1710000120000

            t2 = threading.Thread(target=deliver_broken_ts, daemon=True)
            t2.start()
            ok2, reason2 = api_inst2.connect()
            t2.join(timeout=1.0)
            self.assertTrue(ok2, f"Expected fallback TypeError guard to succeed, got: {reason2}")
            self.assertIsNone(reason2)
        finally:
            app._probe_ws_endpoint = orig_probe
            cleanup()
            for name, mod in saved_modules.items():
                if mod is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = mod

    def test_get_ssid_exception_return_and_login_patch_redact_secrets(self):
        """Ensure returned Exception objects or raised login() exceptions are classified & redacted cleanly."""
        orig_probe = app._probe_ws_endpoint
        app._probe_ws_endpoint = lambda ws_url, timeout_seconds=None, include_upgrade=False, verify_tls=False: {
            "url": ws_url,
            "ok": True,
            "stage": "ok",
        }

        class ProxyError(Exception):
            pass

        # Case 1: get_ssid returns an Exception object (upstream iqoptionapi behavior if unpatched)
        api_cls, _gv, _records, cleanup = self._with_patched_http_auth_stubs(
            get_ssid_behavior=lambda _api: ProxyError("Proxy 407 for http://ws_u:ws_secret@proxy.webshare.io:80")
        )
        try:
            api_inst = api_cls()
            ok, reason = api_inst.connect()
            self.assertFalse(ok)
            self.assertIn("proxy tunnel failed", reason)
            self.assertNotIn("ws_secret", reason)
            self.assertNotIn("ws_u", reason)
        finally:
            cleanup()

        # Case 2: instance has callable login() which raises ProxyError directly
        api_cls2, _gv2, _records2, cleanup2 = self._with_patched_http_auth_stubs()
        try:
            api_inst2 = api_cls2()
            api_inst2.login = lambda _u, _p: (_ for _ in ()).throw(
                ProxyError("Failed via http://enc_u:enc_secret%21@proxy.webshare.io:80")
            )
            ok2, reason2 = api_inst2.connect()
            self.assertFalse(ok2)
            self.assertIn("proxy tunnel failed", reason2)
            self.assertNotIn("enc_secret", reason2)
            self.assertNotIn("enc_u", reason2)
        finally:
            app._probe_ws_endpoint = orig_probe
            cleanup2()

    def test_webshare_ws_proxy_modes_url_decoding_and_http11_tunnel_patch(self):
        """Verify IQ_PROXY_WS=true/auto, URL-decoded Webshare credentials, HTTP/1.1 CONNECT tunnel, and direct vs proxied network-check."""
        saved_env = {k: os.environ.get(k) for k in ("IQ_PROXY_URL", "IQ_PROXY_WS", "IQ_WS_URL", "IQ_CONNECTOR_TOKEN")}
        proxy_url = "http://user%2Bwebshare:p%40ss%3Aword%231@p.webshare.io:80"
        os.environ["IQ_PROXY_URL"] = proxy_url
        os.environ["IQ_PROXY_WS"] = "true"
        os.environ.pop("IQ_WS_URL", None)
        os.environ["IQ_CONNECTOR_TOKEN"] = "diag-tok-1"

        # Install a minimal websocket._http stub to verify _safe_ws_tunnel sends HTTP/1.1 + Host + Basic auth
        saved_ws_http = sys.modules.get("websocket._http")
        tunnel_sent = []

        class StubWebSocketProxyException(Exception):
            pass

        m_ws_http = ModuleType("websocket._http")
        m_ws_http.WebSocketProxyException = StubWebSocketProxyException
        m_ws_http._tunnel = lambda sock, host, port, auth: sock
        m_ws_http.send = lambda sock, data: tunnel_sent.append(data)
        m_ws_http.read_headers = lambda sock: (200, {}, "Connection established")
        sys.modules["websocket._http"] = m_ws_http

        orig_probe_ws = app._probe_ws_endpoint
        orig_probe_https = app._probe_https_endpoint
        orig_probe_proxy = app._probe_https_via_proxy
        orig_probe_ws_proxy = app._probe_ws_via_proxy

        api_cls, _gv, records, cleanup = self._with_patched_http_auth_stubs()
        try:
            # 1. URL-decoded Webshare proxy credentials for websocket-client
            ws_kwargs = app._get_ws_proxy_kwargs()
            self.assertEqual(ws_kwargs["http_proxy_host"], "p.webshare.io")
            self.assertEqual(ws_kwargs["http_proxy_port"], 80)
            self.assertEqual(ws_kwargs["proxy_type"], "http")
            self.assertEqual(ws_kwargs["http_proxy_auth"], ("user+webshare", "p@ss:word#1"))

            # 2. Patched websocket._http._tunnel sends HTTP/1.1 + Host + Base64 Basic auth
            m_ws_http._tunnel(object(), "iqoption.com", 443, ws_kwargs["http_proxy_auth"])
            self.assertEqual(len(tunnel_sent), 1)
            hdr = tunnel_sent[0]
            self.assertIn("CONNECT iqoption.com:443 HTTP/1.1\r\n", hdr)
            self.assertIn("Host: iqoption.com:443\r\n", hdr)
            import base64
            expected_b64 = base64.b64encode(b"user+webshare:p@ss:word#1").decode("ascii")
            self.assertIn(f"Proxy-Authorization: Basic {expected_b64}\r\n", hdr)

            # 3. IQ_PROXY_WS=true routes WS through proxy kwargs
            app._probe_https_via_proxy = lambda target_url, p_url, timeout_seconds=None, include_upgrade=False, verify_tls=True: {
                "url": target_url,
                "proxy": app._redact_proxy_url(p_url),
                "viaProxy": True,
                "ok": True,
                "stage": "ok",
                "error": None,
            }
            api_inst = api_cls()
            ok, reason = api_inst.start_websocket()
            self.assertTrue(ok, f"Expected proxied WS open, got: {reason}")
            self.assertTrue(app._active_ws_via_proxy)
            ws_run_kw = records["ws_attempts"][0]["kwargs"]
            self.assertEqual(ws_run_kw["http_proxy_host"], "p.webshare.io")
            self.assertEqual(ws_run_kw["http_proxy_port"], 80)
            self.assertEqual(ws_run_kw["proxy_type"], "http")
            self.assertEqual(ws_run_kw["http_proxy_auth"], ("user+webshare", "p@ss:word#1"))

            # 4. IQ_PROXY_WS=auto tries direct first, then falls back to proxy when direct fails
            os.environ["IQ_PROXY_WS"] = "auto"
            records["ws_attempts"].clear()
            app._probe_ws_endpoint = lambda ws_url, timeout_seconds=None, include_upgrade=False, verify_tls=False: {
                "url": ws_url,
                "ok": False,
                "stage": "tcp",
                "error": "Direct TCP blocked",
            }
            ok_auto, reason_auto = api_inst.start_websocket()
            self.assertTrue(ok_auto, f"Expected auto WS proxy fallback to succeed, got: {reason_auto}")
            self.assertTrue(app._active_ws_via_proxy)
            self.assertEqual(len(records["ws_attempts"]), 1)
            self.assertEqual(records["ws_attempts"][0]["kwargs"]["http_proxy_host"], "p.webshare.io")

            # 5. /network-check distinguishes proxyConfigured from proxyConnectivityVerified and direct vs proxied
            app._probe_https_endpoint = lambda url, timeout_seconds=None: {
                "url": url,
                "ok": False,
                "stage": "tcp",
                "error": "Direct auth TCP timeout",
            }
            app._probe_https_via_proxy = lambda target_url, p_url, timeout_seconds=None: {
                "url": target_url,
                "proxy": app._redact_proxy_url(p_url),
                "viaProxy": True,
                "ok": False,
                "stage": "proxy_connect",
                "httpStatus": 407,
                "error": "Proxy CONNECT rejected tunnel: HTTP 407",
            }
            app._probe_ws_via_proxy = lambda ws_url, p_url, timeout_seconds=None: {
                "url": ws_url,
                "proxy": app._redact_proxy_url(p_url),
                "viaProxy": True,
                "ok": False,
                "stage": "proxy_connect",
                "httpStatus": 407,
                "error": "Proxy CONNECT rejected tunnel: HTTP 407",
            }
            net_res = asyncio.run(app.network_check(x_connector_token="diag-tok-1"))
            self.assertTrue(net_res["proxyConfigured"])
            # Must NOT claim proxy is working merely because IQ_PROXY_URL is configured
            self.assertFalse(net_res["proxyConnectivityVerified"])
            self.assertFalse(net_res["wsProxyConnectivityVerified"])
            self.assertFalse(net_res["proxied"]["verified"])
            self.assertFalse(net_res["direct"]["authEndpoint"]["ok"])
            self.assertNotIn("p@ss:word#1", str(net_res))
            self.assertNotIn("user+webshare", str(net_res))
        finally:
            app._probe_ws_endpoint = orig_probe_ws
            app._probe_https_endpoint = orig_probe_https
            app._probe_https_via_proxy = orig_probe_proxy
            app._probe_ws_via_proxy = orig_probe_ws_proxy
            cleanup()
            if saved_ws_http is None:
                sys.modules.pop("websocket._http", None)
            else:
                sys.modules["websocket._http"] = saved_ws_http
            for k, v in saved_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_missing_or_invalid_balance_and_candles_never_fabricate_values(self):
        """Ensure None/NaN/Inf balances and empty/malformed candles return HTTP 502 instead of fabricating 0 or empty 200."""
        class BadBalanceClient(FakeIqClient):
            def __init__(self, bad_balance):
                super().__init__(initial_mode="PRACTICE")
                self._bad_balance = bad_balance

            def get_balance(self):
                return self._bad_balance

        for bad_val in (None, float("nan"), float("inf"), "not-a-number", True):
            app._client = BadBalanceClient(bad_val)
            with self.assertRaises(app.HTTPException) as bal_ctx:
                app.balance(mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertEqual(bal_ctx.exception.status_code, 502)
            with self.assertRaises(app.HTTPException) as acct_ctx:
                app.account(mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertEqual(acct_ctx.exception.status_code, 502)

        # Empty candle list must raise HTTP 502 (not 200 with empty list)
        app._client = FakeIqClient(initial_mode="PRACTICE", candles_rows=[])
        q = app.CandlesQuery(symbol="EURUSD", interval=60, count=5)
        with self.assertRaises(app.HTTPException) as empty_ctx:
            app.candles(q, mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
        self.assertEqual(empty_ctx.exception.status_code, 502)
        self.assertFalse(app._last_candle_check["ok"])

        # Malformed candles (None/NaN/negative/high<low) must be rejected with HTTP 502
        bad_rows = [
            {"from": None, "open": 1.1, "max": 1.2, "min": 1.0, "close": 1.15, "volume": 5},
            {"from": 1700000000, "open": float("nan"), "max": 1.2, "min": 1.0, "close": 1.15, "volume": 5},
            {"from": 1700000060, "open": 1.1, "max": 1.0, "min": 1.2, "close": 1.15, "volume": 5},
            {"from": 1700000120, "open": -1.0, "max": 1.2, "min": 1.0, "close": 1.15, "volume": 5},
        ]
        app._client = FakeIqClient(initial_mode="PRACTICE", candles_rows=bad_rows)
        with self.assertRaises(app.HTTPException) as bad_c_ctx:
            app.candles(q, mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
        self.assertEqual(bad_c_ctx.exception.status_code, 502)
        with self.assertRaises(app.HTTPException) as bad_p_ctx:
            app.latest_price("EURUSD", mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
        self.assertEqual(bad_p_ctx.exception.status_code, 502)

    def test_simultaneous_connect_requests_coalesce_via_single_flight_and_slow_ws(self):
        """Simulate a slow WebSocket connect + 5 simultaneous POST /connect calls:
        only ONE upstream IQ_Option.connect() runs, /health stays non-blocking and reports connectInFlight=True,
        and all 5 callers succeed cleanly without HTTP 503 busy errors.
        """
        saved_modules = {
            k: sys.modules.get(k)
            for k in ("iqoptionapi", "iqoptionapi.stable_api", "iqoptionapi.global_value")
        }
        orig_patched = app._iqoptionapi_patched
        orig_connect_timeout = app._CONNECT_TIMEOUT
        orig_lock_timeout = app._LOCK_ACQUIRE_TIMEOUT
        app._iqoptionapi_patched = True
        app._CONNECT_TIMEOUT = 3.0
        app._LOCK_ACQUIRE_TIMEOUT = 0.08  # Much shorter than slow connect delay (0.28s)!

        connect_calls = []
        connect_started = threading.Event()
        release_connect = threading.Event()

        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_gv.check_websocket_if_connect = 1

        class SlowFakeIQOption(FakeIqClient):
            def __init__(self, email, password):
                super().__init__(initial_mode="PRACTICE")
                self.email = email
                self.password = password

            def connect(self):
                connect_calls.append(time.monotonic())
                connect_started.set()
                release_connect.wait(timeout=2.0)
                return True, None

        m_stable = ModuleType("iqoptionapi.stable_api")
        m_stable.IQ_Option = SlowFakeIQOption
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.stable_api"] = m_stable

        results = []
        errors = []

        def worker():
            try:
                body = app.ConnectBody(email="trader@example.com", password="secret-pass", mode="PRACTICE")
                res = app.connect_route(body=body, mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
                results.append(res)
            except BaseException as exc:
                errors.append(exc)

        try:
            threads = [threading.Thread(target=worker) for _ in range(5)]
            for t in threads:
                t.start()

            self.assertTrue(connect_started.wait(timeout=1.0))
            # Allow all 5 threads to reach single-flight barrier
            time.sleep(0.15)
            # While slow connect is in flight (> _LOCK_ACQUIRE_TIMEOUT), /health stays non-blocking
            t0 = time.monotonic()
            h = asyncio.run(app.health(mode=None, x_iq_mode="PRACTICE"))
            self.assertLess(time.monotonic() - t0, 0.2)
            self.assertTrue(h["connectInFlight"])
            self.assertTrue(h["busy"])
            self.assertEqual(h["busyOperation"], "connect")

            release_connect.set()
            for t in threads:
                t.join(timeout=3.0)

            self.assertEqual(errors, [])
            self.assertEqual(len(results), 5)
            self.assertEqual(len(connect_calls), 1)
            for res in results:
                self.assertTrue(res["connected"])
                self.assertEqual(res["mode"], "PRACTICE")
                self.assertTrue(res["modeVerified"])
                self.assertTrue(res["orderExecutionSupported"])
                self.assertFalse(res["realTradingEnabled"])

            # After completion, connector is idle and connected
            h_after = asyncio.run(app.health(mode=None, x_iq_mode="PRACTICE"))
            self.assertFalse(h_after["busy"])
            self.assertFalse(h_after["connectInFlight"])
            self.assertTrue(h_after["connected"])
            self.assertEqual(h_after["lastConnectStage"], "connected")
        finally:
            release_connect.set()
            app._iqoptionapi_patched = orig_patched
            app._CONNECT_TIMEOUT = orig_connect_timeout
            app._LOCK_ACQUIRE_TIMEOUT = orig_lock_timeout
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_connect_timeout_closes_local_client_fences_abandoned_worker_and_clears_busy(self):
        """Simulate a hanging connect() that times out:
        1. Returns HTTP 504 promptly.
        2. Closes the local client instance so the abandoned thread unblocks.
        3. Connector is NOT left permanently busy (connectInFlight=False, busy=False).
        4. Subsequent connect() establishes a healthy session and the late-exiting abandoned worker
           CANNOT overwrite app._client or reset global_value.check_websocket_if_connect to 0.
        """
        saved_modules = {
            k: sys.modules.get(k)
            for k in ("iqoptionapi", "iqoptionapi.stable_api", "iqoptionapi.global_value")
        }
        orig_patched = app._iqoptionapi_patched
        orig_connect_timeout = app._CONNECT_TIMEOUT
        app._iqoptionapi_patched = True
        app._CONNECT_TIMEOUT = 0.12

        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_gv.check_websocket_if_connect = 0

        attempt_counter = {"n": 0}
        first_client_closed = threading.Event()
        release_abandoned_worker = threading.Event()
        abandoned_worker_saw_cancel = []
        created_clients = []

        class ControllableIQOption(FakeIqClient):
            def __init__(self, email, password):
                super().__init__(initial_mode="PRACTICE")
                self.email = email
                self.password = password
                attempt_counter["n"] += 1
                self.attempt_num = attempt_counter["n"]
                created_clients.append(self)

            def close(self):
                if self.attempt_num == 1:
                    first_client_closed.set()

            def connect(self):
                if self.attempt_num == 1:
                    # Stay blocked past _CONNECT_TIMEOUT until explicitly released AFTER session 2 connects
                    release_abandoned_worker.wait(timeout=3.0)
                    abandoned_worker_saw_cancel.append(app._is_worker_cancelled())
                    # Even if abandoned worker returns (True, None) late, it MUST be fenced out
                    return True, None
                m_gv.check_websocket_if_connect = 1
                return True, None

        m_stable = ModuleType("iqoptionapi.stable_api")
        m_stable.IQ_Option = ControllableIQOption
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.stable_api"] = m_stable

        try:
            body = app.ConnectBody(email="trader@example.com", password="secret-pass", mode="PRACTICE")
            with self.assertRaises(app.HTTPException) as ctx:
                app.connect_route(body=body, mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertEqual(ctx.exception.status_code, 504)

            # Local client from timed-out attempt MUST have been closed
            self.assertTrue(first_client_closed.is_set())

            # Connector MUST NOT be stuck busy after failed/timed-out request
            h_failed = asyncio.run(app.health(mode=None, x_iq_mode="PRACTICE"))
            self.assertFalse(h_failed["busy"])
            self.assertFalse(h_failed["connectInFlight"])
            self.assertFalse(h_failed["connected"])
            self.assertEqual(h_failed["lastConnectStage"], "timeout")

            # Now establish a new healthy session (attempt 2) while worker 1 is still alive!
            app._CONNECT_TIMEOUT = 2.0
            res2 = app.connect_route(body=body, mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertTrue(res2["connected"])
            active_client = app._client
            self.assertIs(active_client, created_clients[1])
            self.assertEqual(m_gv.check_websocket_if_connect, 1)

            # Release abandoned worker 1 and confirm it saw cancellation and did NOT corrupt session 2
            release_abandoned_worker.set()
            time.sleep(0.1)
            self.assertEqual(abandoned_worker_saw_cancel, [True])
            self.assertIs(app._client, active_client)
            self.assertEqual(m_gv.check_websocket_if_connect, 1)
            h_ok = asyncio.run(app.health(mode=None, x_iq_mode="PRACTICE"))
            self.assertTrue(h_ok["connected"])
            self.assertFalse(h_ok["busy"])
        finally:
            release_abandoned_worker.set()
            app._iqoptionapi_patched = orig_patched
            app._CONNECT_TIMEOUT = orig_connect_timeout
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_abandoned_api_close_does_not_reset_newer_session_websocket_flag(self):
        """Ensure patched IQOptionAPI.close() called from a cancelled worker does NOT reset global_value.check_websocket_if_connect."""
        api_inst, _records, cleanup = self._with_patched_ws_stubs(lambda _u, gv, _w: setattr(gv, "check_websocket_if_connect", 1))
        try:
            import iqoptionapi.global_value as m_gv
            m_gv.check_websocket_if_connect = 1
            cancel_ev = threading.Event()
            cancel_ev.set()

            def run_cancelled_close():
                app._worker_ctx.cancel_event = cancel_ev
                app._worker_ctx.generation = 1
                try:
                    api_inst.close()
                finally:
                    app._worker_ctx.cancel_event = None
                    app._worker_ctx.generation = None

            t = threading.Thread(target=run_cancelled_close)
            t.start()
            t.join(timeout=1.0)
            # Active session's WebSocket flag MUST remain 1
            self.assertEqual(m_gv.check_websocket_if_connect, 1)
        finally:
            cleanup()

    def test_repeated_health_and_balance_requests_succeed_without_busy_starvation(self):
        """Simulate rapid repeated Health & Balance requests concurrently and verify zero 503 busy errors."""
        app._client = FakeIqClient(initial_mode="PRACTICE")
        app._confirmed_mode = "PRACTICE"
        app._mode_verified = True
        errors = []
        balances = []

        def hit_balance():
            try:
                res = app.balance(mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
                balances.append(res["balance"])
            except BaseException as exc:
                errors.append(exc)

        def hit_health():
            try:
                res = asyncio.run(app.health(mode=None, x_iq_mode="PRACTICE"))
                self.assertEqual(res["status"], "running")
                self.assertTrue(res["connected"])
            except BaseException as exc:
                errors.append(exc)

        threads = []
        for _ in range(10):
            threads.append(threading.Thread(target=hit_balance))
            threads.append(threading.Thread(target=hit_health))
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=3.0)

        self.assertEqual(errors, [])
        self.assertEqual(len(balances), 10)
        self.assertTrue(all(b == 10000.0 for b in balances))

    def test_reconnect_after_disconnect_replaces_stale_session_cleanly(self):
        """Verify force_reconnect / dead-client reconnect replaces stale session without leaving stale references or busy state."""
        saved_modules = {
            k: sys.modules.get(k)
            for k in ("iqoptionapi", "iqoptionapi.stable_api", "iqoptionapi.global_value")
        }
        orig_patched = app._iqoptionapi_patched
        app._iqoptionapi_patched = True

        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_gv.check_websocket_if_connect = 1

        instances = []

        class ReconnectableClient(FakeIqClient):
            def __init__(self, email, password):
                super().__init__(initial_mode="PRACTICE")
                self.email = email
                self.password = password
                self.alive = True
                self.closed = False
                instances.append(self)

            def check_connect(self):
                return self.alive

            def close(self):
                self.closed = True
                self.alive = False

            def connect(self):
                self.alive = True
                return True, None

        m_stable = ModuleType("iqoptionapi.stable_api")
        m_stable.IQ_Option = ReconnectableClient
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.stable_api"] = m_stable

        try:
            c1 = app.connect(email="trader@example.com", password="pw", target_mode="PRACTICE")
            gen1 = app._session_generation
            self.assertIs(c1, instances[0])
            self.assertTrue(app._is_client_alive(c1))

            # Simulate socket drop on c1
            c1.alive = False
            c2 = app._try_reconnect_session(c1, "PRACTICE")
            self.assertIsNotNone(c2)
            self.assertIsNot(c2, c1)
            self.assertIs(app._client, c2)
            self.assertTrue(c1.closed)
            self.assertGreater(app._session_generation, gen1)
            self.assertTrue(app._is_client_alive(c2))
            bal = app.balance(mode=None, x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertEqual(bal["balance"], 10000.0)
            self.assertTrue(bal["orderExecutionSupported"])
            self.assertFalse(bal["realTradingEnabled"])
        finally:
            app._iqoptionapi_patched = orig_patched
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_dynamic_real_mode_detection_and_execution_without_switching(self):
        """When the user switches their IQ Option account to REAL inside IQ Option, NovaTrade auto-detects REAL without calling change_balance() and allows verified REAL execution (and respects kill switch)."""
        client = FakeIqClient(initial_mode="PRACTICE")
        app._client = client

        acc_practice = app.account(fresh=True, x_connector_token=None)
        self.assertEqual(acc_practice["mode"], "PRACTICE")
        self.assertEqual(acc_practice["balance"], 10000.0)
        self.assertFalse(acc_practice["realTradingEnabled"])
        self.assertEqual(client.change_balance_calls, [])

        # User switches to REAL inside IQ Option app -> connector detects REAL read-only and blocks REAL execution unconditionally
        client.mode = "REAL"
        acc_real = app.account(fresh=True, x_connector_token=None)
        self.assertEqual(acc_real["mode"], "REAL")
        self.assertEqual(acc_real["accountType"], "REAL")
        self.assertEqual(acc_real["balance"], 250.0)
        self.assertFalse(acc_real["realTradingEnabled"])
        self.assertFalse(acc_real["orderExecutionSupported"])
        self.assertEqual(client.change_balance_calls, [])

        # Health also reflects REAL read-only with real trading unconditionally disabled
        h_real = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
        self.assertTrue(h_real["connected"])
        self.assertEqual(h_real["mode"], "REAL")
        self.assertFalse(h_real["realTradingEnabled"])
        self.assertFalse(h_real["orderExecutionSupported"])

        # REAL-money order execution is blocked unconditionally EVEN when IQ_REAL_TRADING_ENABLED=true
        prev_flag = os.environ.get("IQ_REAL_TRADING_ENABLED")
        os.environ["IQ_REAL_TRADING_ENABLED"] = "true"
        try:
            with self.assertRaises(app.HTTPException) as ctx_real:
                app.place_order(
                    app.OrderRequest(
                        symbol="EURUSD",
                        direction="PUT",
                        amount=5.0,
                        expirySeconds=60,
                        expectedMode="REAL",
                        idempotencyKey="real-mode-order-1",
                    ),
                    x_connector_token=None,
                )
            self.assertEqual(ctx_real.exception.status_code, 403)
            self.assertIn("disabled", str(ctx_real.exception.detail).lower())
            self.assertEqual(len(client.buy_calls), 0)
            self.assertEqual(client.change_balance_calls, [])
        finally:
            if prev_flag is None:
                os.environ.pop("IQ_REAL_TRADING_ENABLED", None)
            else:
                os.environ["IQ_REAL_TRADING_ENABLED"] = prev_flag

    def test_full_practice_trade_lifecycle_open_monitor_close_and_history(self):
        """End-to-end connector test: open PRACTICE trade -> list active position -> close trade -> verify history sync."""
        client = FakeIqClient(initial_mode="PRACTICE")
        app._client = client

        # 1. Open trade in PRACTICE
        order_res = app.place_order(
            app.OrderRequest(
                symbol="EURUSD",
                direction="CALL",
                amount=20.0,
                expirySeconds=180,
                expectedMode="PRACTICE",
                idempotencyKey="lifecycle-1",
            ),
            x_connector_token=None,
        )
        self.assertTrue(order_res["accepted"])
        oid = order_res["brokerOrderId"]
        self.assertEqual(order_res["mode"], "PRACTICE")

        # 2. Monitor active positions
        pos_res = app.positions(x_connector_token=None)
        self.assertTrue(pos_res["supported"])
        self.assertEqual(pos_res["mode"], "PRACTICE")
        self.assertEqual(len(pos_res["positions"]), 1)
        self.assertEqual(pos_res["positions"][0]["ticket"], oid)
        self.assertEqual(pos_res["positions"][0]["symbol"], "EURUSD")

        # 3. Check single order status while open
        st_open = app.order_status(oid, x_connector_token=None)
        self.assertIn(st_open["status"], ("OPEN", "FILLED"))
        self.assertEqual(st_open["brokerOrderId"], oid)

        # 4. Close trade
        close_res = app.close_position(oid, x_connector_token=None)
        self.assertTrue(close_res["closed"])
        self.assertEqual(close_res["status"], "CLOSED")
        self.assertEqual(close_res["mode"], "PRACTICE")
        self.assertEqual(len(client.sell_calls), 1)

        # 5. Active positions list is now empty
        pos_after = app.positions(x_connector_token=None)
        self.assertEqual(len(pos_after["positions"]), 0)

        # 6. History contains both IQ Option closed history and settled tracked order
        client.option_outcomes["101"] = {
            "id": 101,
            "active": "EURUSD",
            "direction": "call",
            "amount": 10.0,
            "win_amount": 18.0,
            "profit_amount": 8.0,
            "close_time": 1700000000,
        }
        hist = app.history(x_connector_token=None)
        self.assertTrue(hist["supported"])
        ids = [str(t.get("id")) for t in hist["trades"]]
        self.assertIn("101", ids)
        self.assertIn(oid, ids)

    def test_transient_timeout_preserves_alive_client_session(self):
        """A single transient timeout reading balance must NOT tear down a healthy alive WebSocket session."""
        release_event = threading.Event()
        calls = {"count": 0}

        class FlakyOnceClient(FakeIqClient):
            def get_balance(self):
                calls["count"] += 1
                if calls["count"] == 1:
                    release_event.wait(timeout=2.0)
                return 7428.71

        orig_timeout = app._BALANCE_TIMEOUT
        app._BALANCE_TIMEOUT = 0.05
        client = FlakyOnceClient(initial_mode="PRACTICE")
        app._client = client
        try:
            with self.assertRaises(app.HTTPException) as ctx:
                app.balance(fresh=True, x_connector_token=None)
            self.assertEqual(ctx.exception.status_code, 504)
            # Crucially, _client must still be preserved because check_connect() is still alive!
            self.assertIs(app._client, client)

            # Subsequent call succeeds immediately using the preserved session
            ok_bal = app.balance(fresh=True, x_connector_token=None)
            self.assertEqual(ok_bal["balance"], 7428.71)
            self.assertEqual(ok_bal["mode"], "PRACTICE")
        finally:
            release_event.set()
            app._BALANCE_TIMEOUT = orig_timeout


    def test_flexible_trade_duration_and_stake_limit(self):
        client = FakeIqClient(initial_mode="PRACTICE")
        app._client = client

        # 1-minute (60s) duration -> duration_min = 1
        req_1m = app.OrderRequest(
            symbol="EURUSD",
            direction="CALL",
            amount=25.0,
            expirySeconds=60,
            expectedMode="PRACTICE",
            idempotencyKey="test-flex-1m",
        )
        res_1m = app.place_order(req_1m, x_connector_token=None)
        self.assertTrue(res_1m["accepted"])
        self.assertEqual(res_1m["expirySeconds"], 60)
        self.assertEqual(client.buy_calls[-1][3], 1, "1-minute trade must pass duration_min=1 to IQ Option")

        # 5-minute (300s) duration -> duration_min = 5
        req_5m = app.OrderRequest(
            symbol="EURUSD",
            direction="CALL",
            amount=50.0,
            expirySeconds=300,
            expectedMode="PRACTICE",
            idempotencyKey="test-flex-5m",
        )
        res_5m = app.place_order(req_5m, x_connector_token=None)
        self.assertTrue(res_5m["accepted"])
        self.assertEqual(res_5m["expirySeconds"], 300)
        self.assertEqual(client.buy_calls[-1][3], 5, "5-minute trade must pass duration_min=5 to IQ Option")

        # 15-minute (900s) duration -> duration_min = 15
        req_15m = app.OrderRequest(
            symbol="EURUSD",
            direction="PUT",
            amount=100.0,
            expirySeconds=900,
            expectedMode="PRACTICE",
            idempotencyKey="test-flex-15m",
        )
        res_15m = app.place_order(req_15m, x_connector_token=None)
        self.assertTrue(res_15m["accepted"])
        self.assertEqual(res_15m["expirySeconds"], 900)
        self.assertEqual(client.buy_calls[-1][3], 15, "15-minute trade must pass duration_min=15 to IQ Option")
        self.assertEqual(res_15m["amount"], 100.0, "Stake of exactly $100 must be supported")

    def _make_dual_wallet_protocol_client(
        self,
        settings_balance_id=444004,
        legacy_profile_balance_id=111001,
        legacy_profile_balance_type=1,
    ):
        """Build a realistic iqoptionapi-shaped dual-wallet client (REAL=111001 type 1, PRACTICE=444004 type 4)."""
        balances = [
            {"id": 111001, "type": 1, "amount": 15.0, "currency": "USD"},
            {"id": 444004, "type": 4, "amount": 9850.5, "currency": "USD"},
        ]

        class DualWalletApi:
            def __init__(self):
                self.profile = type(
                    "Profile",
                    (),
                    {
                        "msg": {
                            "balance_id": legacy_profile_balance_id,
                            "balance_type": legacy_profile_balance_type,
                            "currency": "USD",
                            "balances": list(balances),
                        }
                    },
                )()
                self.balances_raw = {"msg": list(balances)}
                self.candles = type("Candles", (), {"candles_data": None})()
                self.websocket_thread = type("T", (), {"is_alive": staticmethod(lambda: True)})()
                self._nt_pending_req_ids = set()
                self._nt_ws_responses = {}
                self._nt_user_settings_balance_id = None
                self._nt_user_settings_source = None
                self._nt_user_settings_at = 0.0
                self.ws_sent = []
                self.settings_balance_id = settings_balance_id

            def get_balances(self):
                self.balances_raw = {"msg": list(balances)}

            def getcandles(self, active_id, interval, count, end_ts):
                self.candles.candles_data = [
                    {"from": end_ts - 60, "open": 1.1, "max": 1.11, "min": 1.09, "close": 1.105, "volume": 10}
                ]

            def send_websocket_request(self, name, msg, request_id=""):
                self.ws_sent.append((name, msg, request_id))
                if isinstance(msg, dict) and msg.get("name") == "get-user-settings" and request_id:
                    if self.settings_balance_id is not None:
                        self._nt_ws_responses[request_id] = {
                            "name": "user-settings",
                            "request_id": request_id,
                            "msg": {
                                "result": {
                                    "configs": [
                                        {
                                            "name": "traderoom_gl_common",
                                            "version": 3,
                                            "config": {"balanceId": self.settings_balance_id},
                                        }
                                    ]
                                }
                            },
                        }
                    else:
                        self._nt_ws_responses[request_id] = {
                            "name": "user-settings",
                            "request_id": request_id,
                            "msg": {"result": {"configs": []}},
                        }

        class DualWalletClient:
            def __init__(self):
                self.api = DualWalletApi()
                self.change_balance_calls = []
                self.buy_calls = []
                self.alive = True

            def check_connect(self):
                return self.alive

            def change_balance(self, mode):
                self.change_balance_calls.append(mode)
                raise AssertionError("NovaTrade must NEVER call change_balance() on IQ Option!")

            def buy(self, amount, symbol, action, duration):
                import iqoptionapi.global_value as gv
                self.buy_calls.append((amount, symbol, action, duration, getattr(gv, "balance_id", None)))
                return (True, 88001)

        return DualWalletClient()

    def test_dual_wallet_practice_detected_via_user_settings_despite_legacy_real_profile(self):
        """Regression test for v0.5.0 bug: legacy profile has balance_type=1 (REAL) while IQ Option traderoom is in PRACTICE."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = 111001  # Simulate legacy REAL binding before mode verification
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=444004)
            app._client = client

            confirmed, verified = app._detect_balance_mode(client, refresh=True)
            self.assertEqual(confirmed, "PRACTICE")
            self.assertTrue(verified)
            self.assertEqual(m_gv.balance_id, 444004, "Local global_value.balance_id must bind to PRACTICE wallet 444004")
            self.assertEqual(client.change_balance_calls, [])

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertTrue(h["connected"])
            self.assertEqual(h["mode"], "PRACTICE")
            self.assertEqual(h["accountType"], "PRACTICE")
            self.assertTrue(h["modeVerified"])
            self.assertFalse(h["realTradingEnabled"])
            self.assertEqual(h["modeDetection"]["source"], "user_settings")
            self.assertEqual(h["modeDetection"]["userSettingsMode"], "PRACTICE")
            self.assertEqual(h["modeDetection"]["profileLegacyMode"], "REAL")

            acc = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acc["mode"], "PRACTICE")
            self.assertEqual(acc["balance"], 9850.5)
            self.assertFalse(acc["realTradingEnabled"])

            order_res = app.place_order(
                app.OrderRequest(
                    symbol="EURUSD",
                    direction="CALL",
                    amount=10.0,
                    expirySeconds=60,
                    expectedMode="PRACTICE",
                    idempotencyKey="dual-wallet-practice-1",
                ),
                x_connector_token=None,
            )
            self.assertTrue(order_res["accepted"])
            self.assertEqual(order_res["mode"], "PRACTICE")
            self.assertEqual(client.buy_calls[-1][4], 444004)
            self.assertEqual(client.change_balance_calls, [])
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_dual_wallet_real_detected_via_user_settings_and_live_switch_back_to_practice(self):
        """Dual-wallet account detects REAL when traderoom_gl_common points to REAL wallet, and follows live switch to PRACTICE."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=111001)
            app._client = client

            confirmed, verified = app._detect_balance_mode(client, refresh=True)
            self.assertEqual(confirmed, "REAL")
            self.assertTrue(verified)
            self.assertEqual(m_gv.balance_id, 111001)

            h_real = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertTrue(h_real["connected"])
            self.assertEqual(h_real["mode"], "REAL")
            self.assertEqual(h_real["accountId"], "111001")
            self.assertEqual(h_real["balanceId"], 111001)
            self.assertTrue(h_real["modeVerified"])
            self.assertFalse(h_real["realTradingEnabled"])
            self.assertFalse(h_real["orderExecutionSupported"])

            acc_real = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acc_real["mode"], "REAL")
            self.assertEqual(acc_real["accountId"], "111001")
            self.assertEqual(acc_real["balance"], 15.0)
            self.assertFalse(acc_real["realTradingEnabled"])

            # User switches to PRACTICE inside IQ Option -> live user-settings-changed push updates immediately
            client.api.settings_balance_id = 444004
            client.api._nt_user_settings_balance_id = 444004
            client.api._nt_user_settings_source = "user_settings_changed"
            client.api._nt_user_settings_at = time.time()

            h_prac = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertTrue(h_prac["connected"])
            self.assertEqual(h_prac["mode"], "PRACTICE")
            self.assertEqual(h_prac["accountId"], "444004")
            self.assertFalse(h_prac["realTradingEnabled"])
            self.assertTrue(h_prac["orderExecutionSupported"])

            acc_prac = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acc_prac["mode"], "PRACTICE")
            self.assertEqual(acc_prac["accountId"], "444004")
            self.assertEqual(acc_prac["balance"], 9850.5)
            self.assertEqual(m_gv.balance_id, 444004)
            self.assertEqual(client.change_balance_calls, [])
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_dual_wallet_ambiguous_profile_fails_closed_as_account_not_verified(self):
        """When user-settings is unavailable and balance_type=0 on a dual-wallet account, NEVER guess PRACTICE or REAL; fail closed as Account Not Verified until IQ Option confirms an active wallet."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = 111001  # Simulate legacy REAL binding before mode verification
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            # Match exact production profile shape: balance_type=0 with legacy balance_id pointing to REAL
            client.api.profile.msg["balance_type"] = 0
            client.api.profile.msg["balance_id"] = 111001
            app._client = client

            confirmed, verified = app._detect_balance_mode(client, refresh=True)
            self.assertEqual(confirmed, "UNVERIFIED")
            self.assertFalse(verified)
            self.assertFalse(app._broker_wallet_confirmed)
            self.assertIsNone(app._active_balance_id)
            self.assertIsNone(m_gv.balance_id)
            self.assertEqual(client.change_balance_calls, [])

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertTrue(h["authenticated"])
            self.assertFalse(h["connected"])
            self.assertEqual(h["mode"], "UNVERIFIED")
            self.assertEqual(h["accountType"], "UNVERIFIED")
            self.assertIsNone(h["accountId"])
            self.assertIsNone(h["balanceId"])
            self.assertFalse(h["modeVerified"])
            self.assertFalse(h["accountVerified"])
            self.assertFalse(h["brokerWalletConfirmed"])
            self.assertFalse(h["realTradingEnabled"])
            self.assertEqual(h["modeDetection"]["source"], "unverified_ambiguous_profile")
            self.assertFalse(h["modeDetection"]["realOrdersAllowed"])
            self.assertIn("Account Not Verified", str(h.get("lastError") or ""))

            # /account and /balance MUST fail closed with HTTP 409 rather than guessing PRACTICE balance
            with self.assertRaises(app.HTTPException) as ctx_acc:
                app.account(fresh=True, x_connector_token=None)
            self.assertEqual(ctx_acc.exception.status_code, 409)
            self.assertIn("Account Not Verified", str(ctx_acc.exception.detail))

            # Orders MUST be blocked while UNVERIFIED
            with self.assertRaises(app.HTTPException) as ctx_ord:
                app.place_order(
                    app.OrderRequest(
                        symbol="EURUSD",
                        direction="CALL",
                        amount=10.0,
                        expirySeconds=60,
                        expectedMode="PRACTICE",
                        idempotencyKey="unverified-block-1",
                    ),
                    x_connector_token=None,
                )
            self.assertEqual(ctx_ord.exception.status_code, 409)
            self.assertEqual(client.buy_calls, [])

            # Once user switches wallet inside IQ Option (live user-settings-changed push to REAL 111001),
            # NovaTrade automatically verifies REAL with zero change_balance() calls and binds execution to REAL wallet 111001.
            client.api.settings_balance_id = 111001
            client.api._nt_user_settings_balance_id = 111001
            client.api._nt_user_settings_source = "user-settings-changed"
            client.api._nt_user_settings_at = time.time()

            h_live = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertTrue(h_live["connected"])
            self.assertEqual(h_live["mode"], "REAL")
            self.assertEqual(h_live["accountId"], "111001")
            self.assertTrue(h_live["modeVerified"])
            self.assertTrue(h_live["accountVerified"])
            self.assertTrue(h_live["brokerWalletConfirmed"])
            self.assertFalse(h_live["realTradingEnabled"])
            self.assertFalse(h_live["orderExecutionSupported"])
            self.assertEqual(m_gv.balance_id, 111001)
            self.assertEqual(client.change_balance_calls, [])

            # REAL order must remain unconditionally blocked HTTP 403
            with self.assertRaises(app.HTTPException) as ctx_real:
                app.place_order(
                    app.OrderRequest(
                        symbol="EURUSD",
                        direction="CALL",
                        amount=10.0,
                        expirySeconds=60,
                        expectedMode="REAL",
                        idempotencyKey="real-verified-order-1",
                    ),
                    x_connector_token=None,
                )
            self.assertEqual(ctx_real.exception.status_code, 403)
            self.assertEqual(client.buy_calls, [])
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_user_settings_result_ack_waits_for_real_user_settings_frame(self):
        """A {'name': 'result', 'msg': {'success': true}} transport ACK must NOT abort waiting for the async user-settings frame."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)

            def ack_then_async_user_settings(name, msg, request_id="", no_force_send=True):
                if name == "sendMessage" and isinstance(msg, dict) and msg.get("name") == "get-user-settings":
                    body = msg.get("body") or {}
                    if body.get("name") == "traderoom_gl_common" and body.get("version") == 3:
                        # Step 1: simulate transport ACK recorded by _safe_on_message (success: True)
                        ack_map = getattr(client.api, "_nt_ws_acks", None)
                        if not isinstance(ack_map, dict):
                            ack_map = {}
                            client.api._nt_ws_acks = ack_map
                        ack_map[str(request_id)] = True

                        # Step 2: deliver the real async user-settings frame 50ms later
                        def _deliver():
                            time.sleep(0.05)
                            client.api._nt_ws_responses[str(request_id)] = {
                                "name": "user-settings",
                                "status": 2000,
                                "request_id": str(request_id),
                                "msg": {
                                    "result": {
                                        "configs": {
                                            "traderoom_gl_common": {
                                                "version": 3,
                                                "config": {"balanceId": 444004},
                                            }
                                        }
                                    }
                                },
                            }

                        threading.Thread(target=_deliver, daemon=True).start()
                    else:
                        client.api._nt_ws_responses[str(request_id)] = {
                            "name": "user-settings",
                            "status": 4004,
                            "request_id": str(request_id),
                            "msg": {"error": "user settings not found"},
                        }

            client.api.send_websocket_request = ack_then_async_user_settings
            app._client = client

            confirmed, verified = app._detect_balance_mode(client, refresh=True)
            self.assertEqual(confirmed, "PRACTICE")
            self.assertTrue(verified)
            self.assertTrue(app._broker_wallet_confirmed)
            self.assertEqual(m_gv.balance_id, 444004)
            self.assertEqual(app._mode_detection_diag["source"], "user_settings")
            self.assertEqual(app._mode_detection_diag["userSettingsMatchedQuery"], "traderoom_gl_common_v3_api_v2")
            self.assertEqual(client.change_balance_calls, [])
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_unknown_wallet_without_practice_wallet_remains_unverified_and_blocks_all_orders(self):
        """When active wallet is unknown AND no verified PRACTICE (type=4) wallet exists, stay strictly UNVERIFIED and block ALL orders."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = 111001
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            # Remove all wallet entries so no verified PRACTICE wallet exists and active wallet is unknown
            client.api.balances_raw = {"msg": []}
            client.api.get_balances = lambda: None
            client.api.profile.msg = {"balance_type": 0, "balance_id": None, "balances": []}
            app._client = client

            confirmed, verified = app._detect_balance_mode(client, refresh=True)
            self.assertEqual(confirmed, "UNVERIFIED")
            self.assertFalse(verified)
            self.assertFalse(app._broker_wallet_confirmed)
            self.assertNotEqual(m_gv.balance_id, 111001)

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertTrue(h["authenticated"])
            self.assertFalse(h["connected"])
            self.assertEqual(h["mode"], "UNVERIFIED")
            self.assertFalse(h["modeVerified"])
            self.assertFalse(h["brokerWalletConfirmed"])
            self.assertFalse(h["realTradingEnabled"])

            with self.assertRaises(app.HTTPException) as ctx:
                app.place_order(
                    app.OrderRequest(
                        symbol="EURUSD",
                        direction="CALL",
                        amount=10.0,
                        expirySeconds=60,
                        idempotencyKey="unknown-no-practice-block-1",
                    ),
                    x_connector_token=None,
                )
            self.assertEqual(ctx.exception.status_code, 409)
            self.assertEqual(client.buy_calls, [])
            self.assertEqual(client.change_balance_calls, [])
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_versioned_get_user_settings_and_nested_stringified_config_verify_practice(self):
        """When IQ Option requires version=3 in get-user-settings body and returns nested/stringified config, PRACTICE is verified accurately."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            seen_requests = []

            def strict_versioned_send(name, msg, request_id="", no_force_send=True):
                seen_requests.append((name, msg, request_id))
                if name == "sendMessage" and isinstance(msg, dict) and msg.get("name") == "get-user-settings":
                    body = msg.get("body") or {}
                    if body.get("name") == "traderoom_gl_common" and body.get("version") == 3:
                        # Real-world nested & JSON-stringified config with an unrelated numeric ID plus real PRACTICE balanceId
                        client.api._nt_ws_responses[request_id] = {
                            "name": "user-settings",
                            "status": 2000,
                            "request_id": request_id,
                            "msg": {
                                "result": {
                                    "configs": {
                                        "traderoom_gl_common": {
                                            "version": 3,
                                            "config": json.dumps({
                                                "theme": "dark",
                                                "unrelatedId": 999999,
                                                "trading": {"selectedBalanceId": "444004"},
                                            }),
                                        }
                                    }
                                }
                            },
                        }
                    else:
                        client.api._nt_ws_responses[request_id] = {
                            "name": "user-settings",
                            "status": 4000,
                            "request_id": request_id,
                            "msg": {"message": "version is required"},
                        }

            client.api.send_websocket_request = strict_versioned_send
            app._client = client

            confirmed, verified = app._detect_balance_mode(client, refresh=True)
            self.assertEqual(confirmed, "PRACTICE")
            self.assertTrue(verified)
            self.assertEqual(m_gv.balance_id, 444004)
            # Clean numeric request_id used
            self.assertTrue(all(str(rid).isdigit() for _, _, rid in seen_requests))

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertTrue(h["connected"])
            self.assertEqual(h["mode"], "PRACTICE")
            self.assertTrue(h["brokerWalletConfirmed"])
            self.assertEqual(h["modeDetection"]["userSettingsMatchedQuery"], "traderoom_gl_common_v3_api_v2")
            self.assertEqual(h["modeDetection"]["userSettingsResponseStatus"], 2000)
            # Diagnostics must NEVER leak raw balance IDs or amounts
            diag_json = json.dumps(h["modeDetection"])
            self.assertNotIn("444004", diag_json)
            self.assertNotIn("111001", diag_json)
            self.assertNotIn("9850.5", diag_json)
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_http_getprofile_explicit_practice_verifies_but_legacy_real_never_assumed(self):
        """HTTP getprofile read-only cross-check accepts explicit PRACTICE (including string '4') but NEVER assumes REAL on dual-wallet accounts."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            # Case A: WS profile omits balance_type, user-settings returns 4004, HTTP getprofile explicitly reports balance_type="4" (PRACTICE)
            client_prac = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            client_prac.api.profile.msg = {
                "balances": client_prac.api.balances_raw["msg"],
            }
            client_prac.api.getprofile = lambda: {
                "isSuccessful": True,
                "result": {"balance_type": "4", "balance_id": 444004},
            }
            app._client = client_prac
            confirmed, verified = app._detect_balance_mode(client_prac, refresh=True)
            self.assertEqual(confirmed, "PRACTICE")
            self.assertTrue(verified)
            self.assertTrue(app._broker_wallet_confirmed)
            self.assertEqual(m_gv.balance_id, 444004)
            self.assertEqual(app._mode_detection_diag["source"], "http_getprofile_explicit")

            # Case B: HTTP getprofile reports legacy balance_type=1 (REAL) on dual-wallet account -> MUST NEVER assume REAL or guess PRACTICE!
            # Fails closed as UNVERIFIED (Account Not Verified) with realOrdersAllowed=False.
            client_ambig = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            client_ambig.api.profile.msg = {
                "balances": client_ambig.api.balances_raw["msg"],
            }
            client_ambig.api.getprofile = lambda: {
                "isSuccessful": True,
                "result": {"balance_type": 1, "balance_id": 111001},
            }
            app._client = client_ambig
            confirmed2, verified2 = app._detect_balance_mode(client_ambig, refresh=True)
            self.assertEqual(confirmed2, "UNVERIFIED")
            self.assertFalse(verified2)
            self.assertFalse(app._broker_wallet_confirmed)
            self.assertIsNone(app._active_balance_id)
            self.assertIsNone(m_gv.balance_id)
            self.assertEqual(app._mode_detection_diag["source"], "unverified_ambiguous_profile")
            self.assertFalse(app._mode_detection_diag["realOrdersAllowed"])
            self.assertTrue(app._mode_detection_diag["profileDiag"]["httpProfileChecked"])
            self.assertEqual(app._mode_detection_diag["profileDiag"]["httpProfileBalanceType"], 1)
            self.assertEqual(app._mode_detection_diag["profileDiag"]["httpProfileBalanceIdMode"], "REAL")
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_dynamic_switch_practice_to_real_zero_balance_and_back(self):
        """Switching Practice -> Real (with exact 0.0 balance) and Real -> Practice refreshes account ID, type, and balance without ever reusing stale balances."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=444004)
            # Set Real wallet (111001) to exact zero balance 0.0
            zero_balances = [
                {"id": 111001, "type": 1, "amount": 0.0, "currency": "USD"},
                {"id": 444004, "type": 4, "amount": 9850.5, "currency": "USD"},
            ]
            client.api.balances_raw = {"msg": list(zero_balances)}
            client.api.profile.msg["balances"] = list(zero_balances)
            client.api.get_balances = lambda: setattr(client.api, "balances_raw", {"msg": list(zero_balances)})
            app._client = client

            # 1. Initial verified PRACTICE state
            acc_prac = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acc_prac["mode"], "PRACTICE")
            self.assertEqual(acc_prac["accountType"], "PRACTICE")
            self.assertEqual(acc_prac["accountId"], "444004")
            self.assertEqual(acc_prac["balanceId"], 444004)
            self.assertEqual(acc_prac["balance"], 9850.5)
            self.assertEqual(m_gv.balance_id, 444004)

            # 2. User switches Practice -> Real inside IQ Option (via live balance-changed push + updated user-settings)
            client.api.settings_balance_id = 111001
            client.api._nt_balance_changed_id = 111001
            client.api._nt_balance_changed_type = 1
            client.api._nt_balance_changed_at = time.time() + 1.0

            h_real = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertTrue(h_real["connected"])
            self.assertEqual(h_real["mode"], "REAL")
            self.assertEqual(h_real["accountType"], "REAL")
            self.assertEqual(h_real["accountId"], "111001")
            self.assertEqual(h_real["balanceId"], 111001)
            self.assertFalse(h_real["realTradingEnabled"])
            self.assertFalse(h_real["orderExecutionSupported"])

            acc_real = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acc_real["mode"], "REAL")
            self.assertEqual(acc_real["accountId"], "111001")
            self.assertEqual(acc_real["balanceId"], 111001)
            self.assertEqual(acc_real["balance"], 0.0, "Zero balance on Real account must be returned accurately as 0.0")
            self.assertIsNotNone(acc_real["balance"])
            self.assertFalse(acc_real["realTradingEnabled"])
            self.assertEqual(m_gv.balance_id, 111001)

            # Real-money order remains unconditionally blocked HTTP 403
            with self.assertRaises(app.HTTPException) as ctx_real:
                app.place_order(
                    app.OrderRequest(
                        symbol="EURUSD",
                        direction="CALL",
                        amount=5.0,
                        expirySeconds=60,
                        expectedMode="REAL",
                        idempotencyKey="zero-real-verified-1",
                    ),
                    x_connector_token=None,
                )
            self.assertEqual(ctx_real.exception.status_code, 403)
            self.assertEqual(client.buy_calls, [])

            # 3. User switches Real -> Practice inside IQ Option
            client.api.settings_balance_id = 444004
            client.api._nt_user_settings_balance_id = 444004
            client.api._nt_user_settings_source = "user_settings_changed"
            client.api._nt_user_settings_at = time.time() + 2.0

            acc_back = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acc_back["mode"], "PRACTICE")
            self.assertEqual(acc_back["accountId"], "444004")
            self.assertEqual(acc_back["balance"], 9850.5)
            self.assertEqual(m_gv.balance_id, 444004)
            self.assertEqual(client.change_balance_calls, [])
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_stale_balance_never_reused_when_account_switches(self):
        """Cached balance from PRACTICE (9850.5) must NEVER be returned after switching to REAL (111001) even if REAL balance read fails."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=444004)
            app._client = client

            # Populate PRACTICE balance cache
            acc_prac = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acc_prac["balance"], 9850.5)
            self.assertIsNotNone(app._last_balance_cache)
            self.assertEqual(app._last_balance_cache.get("balanceId"), "444004")

            # Switch active wallet to REAL (111001), and corrupt REAL wallet amount so balance read fails
            client.api.settings_balance_id = 111001
            broken_balances = [
                {"id": 111001, "type": 1, "amount": None, "currency": "USD"},
                {"id": 444004, "type": 4, "amount": 9850.5, "currency": "USD"},
            ]
            client.api.balances_raw = {"msg": list(broken_balances)}
            client.api.profile.msg["balances"] = list(broken_balances)
            client.api.get_balances = lambda: setattr(client.api, "balances_raw", {"msg": list(broken_balances)})

            confirmed, verified = app._detect_balance_mode(client, refresh=True)
            self.assertEqual(confirmed, "REAL")
            self.assertTrue(verified)
            self.assertIsNone(app._last_balance_cache, "Switching accounts must invalidate prior account balance cache immediately")

            # Attempting to fetch REAL balance must raise rather than falling back to cached PRACTICE balance 9850.5
            with self.assertRaises(app.HTTPException) as ctx_bal:
                app.balance(fresh=False, x_connector_token=None)
            self.assertIn(ctx_bal.exception.status_code, (502, 504))
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_failed_verification_clears_previous_practice_account(self):
        """If account verification fails on refresh, connector must report Account Not Verified and NOT keep previous PRACTICE account active."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=444004)
            client.api.profile.msg["balance_type"] = 0
            app._client = client

            # Verified PRACTICE initially
            acc1 = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acc1["mode"], "PRACTICE")
            self.assertEqual(acc1["accountId"], "444004")
            self.assertEqual(acc1["balance"], 9850.5)

            # Now user-settings fails to return any active wallet on refresh
            client.api.settings_balance_id = None
            with self.assertRaises(app.HTTPException) as ctx_fail:
                app.account(fresh=True, x_connector_token=None)
            self.assertEqual(ctx_fail.exception.status_code, 409)
            self.assertIn("Account Not Verified", str(ctx_fail.exception.detail))

            # Connector must have cleared old active account and cache
            self.assertEqual(app._confirmed_mode, "UNVERIFIED")
            self.assertFalse(app._mode_verified)
            self.assertIsNone(app._active_balance_id)
            self.assertIsNone(app._last_balance_cache)

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertFalse(h["connected"])
            self.assertEqual(h["mode"], "UNVERIFIED")
            self.assertIsNone(h["accountId"])
            self.assertFalse(h["accountVerified"])
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_connector_reconnection_clears_old_account_and_detects_new_active_account(self):
        """After connector session drop and reconnect, old PRACTICE account cache is cleared and new active REAL (0.0 balance) account is dynamically detected."""
        saved_modules = {
            k: sys.modules.get(k)
            for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants", "iqoptionapi.stable_api")
        }
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        m_stable = ModuleType("iqoptionapi.stable_api")

        new_client = self._make_dual_wallet_protocol_client(settings_balance_id=111001)
        zero_balances = [
            {"id": 111001, "type": 1, "amount": 0.0, "currency": "USD"},
            {"id": 444004, "type": 4, "amount": 9850.5, "currency": "USD"},
        ]
        new_client.api.balances_raw = {"msg": list(zero_balances)}
        new_client.api.profile.msg["balances"] = list(zero_balances)
        new_client.api.get_balances = lambda: setattr(new_client.api, "balances_raw", {"msg": list(zero_balances)})
        new_client.connect = lambda: (True, None)

        def fake_iq_option_ctor(email, password):
            new_client.email = email
            new_client.password = password
            return new_client

        m_stable.IQ_Option = fake_iq_option_ctor
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const
        sys.modules["iqoptionapi.stable_api"] = m_stable

        orig_patch = app._patch_iqoptionapi
        try:
            app._patch_iqoptionapi = lambda: None
            # Start connected on PRACTICE (444004, 9850.5)
            old_client = self._make_dual_wallet_protocol_client(settings_balance_id=444004)
            old_client.email = "trader@example.com"
            old_client.password = "secret"
            app._client = old_client

            acc_before = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acc_before["mode"], "PRACTICE")
            self.assertEqual(acc_before["accountId"], "444004")
            self.assertEqual(acc_before["balance"], 9850.5)

            # Simulate socket drop and user switching to REAL (0.0 balance) before reconnect
            old_client.alive = False

            reconnected = app._try_reconnect_session(old_client)
            self.assertIs(reconnected, new_client)
            self.assertEqual(app._confirmed_mode, "REAL")
            self.assertTrue(app._mode_verified)
            self.assertEqual(app._active_balance_id, 111001)

            acc_after = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acc_after["mode"], "REAL")
            self.assertEqual(acc_after["accountId"], "111001")
            self.assertEqual(acc_after["balance"], 0.0)
            self.assertFalse(acc_after["realTradingEnabled"])
        finally:
            app._patch_iqoptionapi = orig_patch
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_late_async_user_settings_frame_after_step_timeout_verifies_wallet(self):
        """A late user-settings frame arriving for an earlier batch request_id must NOT be dropped and must verify the wallet."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            client.api.profile.msg["balance_type"] = 0
            zero_balances = [
                {"id": 111001, "type": 1, "amount": 0.0, "currency": "USD"},
                {"id": 444004, "type": 4, "amount": 9850.5, "currency": "USD"},
            ]
            client.api.balances_raw = {"msg": list(zero_balances)}
            client.api.profile.msg["balances"] = list(zero_balances)
            client.api.get_balances = lambda: setattr(client.api, "balances_raw", {"msg": list(zero_balances)})

            sent_reqs = []

            def delayed_send(name, msg, request_id=""):
                client.api.ws_sent.append((name, msg, request_id))
                if isinstance(msg, dict) and msg.get("name") == "get-user-settings":
                    sent_reqs.append(request_id)
                    if len(sent_reqs) == 1:
                        # First query gets ACK only; actual async response will arrive late during query #2
                        app._process_ws_frame(client.api, {
                            "name": "result",
                            "request_id": request_id,
                            "msg": {"success": True},
                        })
                    elif len(sent_reqs) == 2:
                        # Late response arrives carrying query #1's request_id!
                        first_rid = sent_reqs[0]
                        app._process_ws_frame(client.api, {
                            "name": "user-settings",
                            "request_id": first_rid,
                            "status": 2000,
                            "msg": {
                                "result": {
                                    "configs": [
                                        {
                                            "name": "traderoom_gl_common",
                                            "version": 3,
                                            "config": json.dumps({"balanceId": 111001}),
                                        }
                                    ]
                                }
                            },
                        })

            client.api.send_websocket_request = delayed_send
            app._client = client

            confirmed, verified = app._detect_balance_mode(client, refresh=True, timeout_seconds=3.5)
            self.assertEqual(confirmed, "REAL")
            self.assertTrue(verified)
            self.assertEqual(app._active_balance_id, 111001)
            self.assertEqual(m_gv.balance_id, 111001)

            acc = app.account(fresh=False, x_connector_token=None)
            self.assertEqual(acc["mode"], "REAL")
            self.assertEqual(acc["accountId"], "111001")
            self.assertEqual(acc["balance"], 0.0)
            self.assertFalse(acc["realTradingEnabled"])
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_expanded_user_settings_fallback_queries_verify_wallet_when_v1_to_v4_return_4004(self):
        """When traderoom_gl_common v1-v4 return 4004, fallback get-settings / body:{} queries must verify active wallet."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            client.api.profile.msg["balance_type"] = 0

            def send_4004_then_get_settings(name, msg, request_id=""):
                client.api.ws_sent.append((name, msg, request_id))
                if not isinstance(msg, dict) or not request_id:
                    return
                if msg.get("name") == "get-settings" and msg.get("body") == {"name": "traderoom_gl_common"}:
                    app._process_ws_frame(client.api, {
                        "name": "settings",
                        "request_id": request_id,
                        "status": 2000,
                        "msg": {"config": {"defaultBalanceId": 444004}},
                    })
                else:
                    app._process_ws_frame(client.api, {
                        "name": "user-settings",
                        "request_id": request_id,
                        "status": 4004,
                        "msg": {"code": "not_found"},
                    })

            client.api.send_websocket_request = send_4004_then_get_settings
            app._client = client

            confirmed, verified = app._detect_balance_mode(client, refresh=True, timeout_seconds=4.5)
            self.assertEqual(confirmed, "PRACTICE")
            self.assertTrue(verified)
            self.assertEqual(app._active_balance_id, 444004)
            self.assertEqual(app._mode_detection_diag.get("userSettingsMatchedQuery"), "get_settings_traderoom")
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_internal_billing_get_balances_truthy_active_flag_verifies_real_zero_balance(self):
        """When user-settings returns 4004 on all attempts, internal-billing.get-balances with is_active=1 verifies REAL (0.0) while keeping real orders blocked."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            client.api.profile.msg["balance_type"] = 0
            zero_balances = [
                {"id": 111001, "type": 1, "amount": 0.0, "currency": "USD"},
                {"id": 444004, "type": 4, "amount": 9850.5, "currency": "USD"},
            ]
            client.api.balances_raw = {"msg": list(zero_balances)}
            client.api.profile.msg["balances"] = list(zero_balances)
            client.api.get_balances = lambda: setattr(client.api, "balances_raw", {"msg": list(zero_balances)})

            def send_4004_and_internal_billing(name, msg, request_id=""):
                client.api.ws_sent.append((name, msg, request_id))
                if not isinstance(msg, dict) or not request_id:
                    return
                if msg.get("name") == "internal-billing.get-balances":
                    app._process_ws_frame(client.api, {
                        "name": "internal-billing.balances",
                        "request_id": request_id,
                        "status": 2000,
                        "msg": [
                            {"id": 111001, "type": 1, "amount": 0.0, "currency": "USD", "is_active": 1},
                            {"id": 444004, "type": 4, "amount": 9850.5, "currency": "USD", "is_active": 0},
                        ],
                    })
                else:
                    app._process_ws_frame(client.api, {
                        "name": "user-settings",
                        "request_id": request_id,
                        "status": 4004,
                        "msg": {"code": "not_found"},
                    })

            client.api.send_websocket_request = send_4004_and_internal_billing
            app._client = client

            confirmed, verified = app._detect_balance_mode(client, refresh=True, timeout_seconds=4.5)
            self.assertEqual(confirmed, "REAL")
            self.assertTrue(verified)
            self.assertEqual(app._active_balance_id, 111001)
            self.assertEqual(app._mode_detection_diag.get("source"), "internal_billing_balances_explicit")
            self.assertTrue(app._mode_detection_diag["profileDiag"]["internalBillingChecked"])

            acc = app.account(fresh=False, x_connector_token=None)
            self.assertEqual(acc["mode"], "REAL")
            self.assertEqual(acc["balance"], 0.0)
            self.assertFalse(acc["realTradingEnabled"])
            self.assertFalse(acc["orderExecutionSupported"])

            # Verified REAL order remains unconditionally blocked HTTP 403
            with self.assertRaises(app.HTTPException) as ctx_ib_real:
                app.place_order(
                    app.OrderRequest(
                        symbol="EURUSD",
                        direction="CALL",
                        amount=5.0,
                        expirySeconds=60,
                        expectedMode="REAL",
                        idempotencyKey="ib-real-verified-1",
                    ),
                    x_connector_token=None,
                )
            self.assertEqual(ctx_ib_real.exception.status_code, 403)
            self.assertEqual(client.buy_calls, [])
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_ws_frame_parsing_internal_billing_balance_changed_and_profile_changed(self):
        """_process_ws_frame must handle internal-billing.balance-changed, auth-balance-changed, and profile-changed live switches."""
        client = self._make_dual_wallet_protocol_client(settings_balance_id=444004)
        zero_balances = [
            {"id": 111001, "type": 1, "amount": 0.0, "currency": "USD"},
            {"id": 444004, "type": 4, "amount": 9850.5, "currency": "USD"},
        ]
        client.api.balances_raw = {"msg": list(zero_balances)}
        client.api.profile.msg["balances"] = list(zero_balances)
        client.api.get_balances = lambda: setattr(client.api, "balances_raw", {"msg": list(zero_balances)})
        app._client = client

        # Start on PRACTICE
        mode1, ok1 = app._detect_balance_mode(client, refresh=True)
        self.assertEqual((mode1, ok1), ("PRACTICE", True))

        # Live internal-billing.balance-changed switches to REAL (balance shape)
        time.sleep(0.01)
        app._process_ws_frame(client.api, {
            "name": "internal-billing.balance-changed",
            "msg": {"balance": {"id": 111001, "type": 1, "amount": 0.0, "currency": "USD"}},
        })
        h_real = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
        self.assertTrue(h_real["connected"])
        self.assertEqual(h_real["mode"], "REAL")
        self.assertEqual(h_real["accountId"], "111001")

        # Live profile-changed with explicit active wallet switches back to PRACTICE
        time.sleep(0.01)
        app._process_ws_frame(client.api, {
            "name": "profile-changed",
            "msg": {
                "balances": [
                    {"id": 111001, "type": 1, "amount": 0.0, "currency": "USD", "is_active": False},
                    {"id": 444004, "type": 4, "amount": 9850.5, "currency": "USD", "is_active": True},
                ]
            },
        })
        h_prac = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
        self.assertTrue(h_prac["connected"])
        self.assertEqual(h_prac["mode"], "PRACTICE")
        self.assertEqual(h_prac["accountId"], "444004")

        telemetry = app._collect_ws_telemetry(client.api)
        self.assertIn("internal-billing.balance-changed", telemetry["eventsReceived"])
        self.assertIn("profile-changed", telemetry["eventsReceived"])

    def test_unverified_diagnostics_and_safe_logging_never_leak_secrets_or_balance_ids(self):
        """When wallet verification fails closed, safe diagnostics and logs report exact event/field names with ZERO secrets or raw balance IDs."""
        client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
        client.api.profile.msg["balance_type"] = 0
        client.api.profile.msg["email"] = "secret-user@example.com"
        client.api.profile.msg["ssid"] = "super-secret-ssid-token"

        # Simulate received WS events with sensitive values inside payload
        app._process_ws_frame(client.api, {
            "name": "profile",
            "status": 2000,
            "msg": dict(client.api.profile.msg),
        })

        def send_always_4004(name, msg, request_id=""):
            client.api.ws_sent.append((name, msg, request_id))
            if isinstance(msg, dict) and request_id:
                app._process_ws_frame(client.api, {
                    "name": "user-settings",
                    "request_id": request_id,
                    "status": 4004,
                    "msg": {"code": "not_found"},
                })

        client.api.send_websocket_request = send_always_4004
        app._client = client

        captured_logs: list = []

        class _ListHandler(logging.Handler):
            def emit(self, record):
                captured_logs.append(self.format(record))

        handler = _ListHandler()
        app._diag_logger.addHandler(handler)
        try:
            confirmed, verified = app._detect_balance_mode(client, refresh=True, timeout_seconds=4.5)
            self.assertEqual(confirmed, "UNVERIFIED")
            self.assertFalse(verified)
            self.assertIsNone(app._active_balance_id)

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertTrue(h["authenticated"])
            self.assertFalse(h["connected"])
            self.assertEqual(h["mode"], "UNVERIFIED")
            self.assertFalse(h["modeVerified"])
            self.assertIsNone(h["accountId"])

            md = h["modeDetection"]
            self.assertIsInstance(md, dict)
            self.assertEqual(
                md["verificationFailureReason"],
                "dual_wallet_selection_required",
            )
            self.assertIn("profile", md["wsTelemetry"]["eventsReceived"])
            self.assertIn("user-settings", md["wsTelemetry"]["eventsReceived"])
            self.assertIn("balance_type", md["profileDiag"]["profileKeys"])
            self.assertIn("type", md["profileDiag"]["balanceItemKeys"])

            # Strict redaction check on BOTH modeDetection AND emitted diagnostic logs
            md_json = json.dumps(md)
            logs_joined = "\n".join(captured_logs)
            self.assertTrue(len(captured_logs) > 0, "Expected structured diagnostic logs to be emitted")
            self.assertIn("wallet_verification_failed", logs_joined)
            for forbidden in ("111001", "444004", "secret-user@example.com", "super-secret-ssid-token"):
                self.assertNotIn(forbidden, md_json)
                self.assertNotIn(forbidden, logs_joined)
        finally:
            app._diag_logger.removeHandler(handler)

    def test_v2_user_settings_tried_before_v1_and_configs_dict_and_list_verify_active_wallet(self):
        """get-user-settings v2.0 formats must be sent before legacy v1.0, parse both dict and list configs cleanly, and keep real orders disabled."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            # Case 1: v2.0 body:{} returns dict-shaped msg.configs -> PRACTICE verified immediately before any v1.0 query
            client_dict = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            client_dict.api.profile.msg["balance_type"] = 0
            client_dict.api.profile.msg["balance_id"] = 111001

            def send_v2_dict(name, msg, request_id=""):
                client_dict.api.ws_sent.append((name, msg, request_id))
                if not isinstance(msg, dict) or not request_id:
                    return
                if msg.get("name") == "get-user-settings" and msg.get("version") == "2.0" and msg.get("body") == {}:
                    app._process_ws_frame(client_dict.api, {
                        "name": "user-settings",
                        "status": 2000,
                        "request_id": request_id,
                        "msg": {
                            "configs": {
                                "traderoom_gl_common": {
                                    "version": 3,
                                    "config": {"balanceId": 444004},
                                }
                            }
                        },
                    })
                else:
                    app._process_ws_frame(client_dict.api, {
                        "name": "user-settings",
                        "status": 4004,
                        "request_id": request_id,
                        "msg": {"code": "not_found"},
                    })

            client_dict.api.send_websocket_request = send_v2_dict
            app._client = client_dict

            confirmed, verified = app._detect_balance_mode(client_dict, refresh=True, timeout_seconds=4.5)
            self.assertEqual(confirmed, "PRACTICE")
            self.assertTrue(verified)
            self.assertEqual(m_gv.balance_id, 444004)
            self.assertEqual(len(client_dict.api.ws_sent), 1)
            self.assertEqual(client_dict.api.ws_sent[0][1].get("version"), "2.0")
            self.assertEqual(client_dict.api.ws_sent[0][1].get("body"), {})
            self.assertEqual(client_dict.change_balance_calls, [])
            self.assertFalse(any(m[1].get("name") in ("set-user-settings", "change_balance") for m in client_dict.api.ws_sent))

            h1 = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertFalse(h1["realTradingEnabled"])
            self.assertEqual(h1["modeDetection"]["userSettingsMatchedQuery"], "all_user_settings_v2")
            self.assertEqual(h1["modeDetection"]["userSettingsConfigsType"], "dict")
            self.assertEqual(h1["modeDetection"]["userSettingsConfigsLen"], 1)
            self.assertEqual(h1["modeDetection"]["userSettingsAttempts"][0]["configsType"], "dict")
            self.assertEqual(h1["modeDetection"]["userSettingsAttempts"][0]["configsLen"], 1)

            # Case 2: v2.0 body:{} returns empty configs, then v2.0 body:{configs:[...]} returns list with unrelated bucket + traderoom_gl_common -> REAL verified (and real orders still disabled)
            client_list = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            client_list.api.profile.msg["balance_type"] = 0
            client_list.api.profile.msg["balance_id"] = 444004
            m_gv.balance_id = None

            def send_v2_list(name, msg, request_id=""):
                client_list.api.ws_sent.append((name, msg, request_id))
                if not isinstance(msg, dict) or not request_id:
                    return
                if msg.get("name") == "get-user-settings" and msg.get("version") == "2.0":
                    body = msg.get("body") or {}
                    if body == {}:
                        app._process_ws_frame(client_list.api, {
                            "name": "user-settings",
                            "status": 2000,
                            "request_id": request_id,
                            "msg": {"configs": {}},
                        })
                        return
                    if isinstance(body.get("configs"), list):
                        app._process_ws_frame(client_list.api, {
                            "name": "user-settings",
                            "status": 2000,
                            "request_id": request_id,
                            "msg": {
                                "configs": [
                                    {"name": "unrelated_panel", "version": 1, "config": {"balanceId": 444004}},
                                    {"name": "traderoom_gl_common", "version": 3, "config": json.dumps({"balanceId": 111001})},
                                ]
                            },
                        })
                        return
                app._process_ws_frame(client_list.api, {
                    "name": "user-settings",
                    "status": 4004,
                    "request_id": request_id,
                    "msg": {"code": "user settings not found"},
                })

            client_list.api.send_websocket_request = send_v2_list
            app._client = client_list

            confirmed2, verified2 = app._detect_balance_mode(client_list, refresh=True, timeout_seconds=4.5)
            self.assertEqual(confirmed2, "REAL")
            self.assertTrue(verified2)
            self.assertEqual(m_gv.balance_id, 111001)
            self.assertTrue(all(m[1].get("version") == "2.0" for m in client_list.api.ws_sent))
            self.assertEqual(client_list.change_balance_calls, [])

            h2 = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertFalse(h2["realTradingEnabled"])
            self.assertFalse(h2["orderExecutionSupported"])
            self.assertEqual(h2["modeDetection"]["userSettingsMatchedQuery"], "traderoom_gl_common_configs_v2")
            self.assertEqual(h2["modeDetection"]["userSettingsConfigsType"], "list")
            self.assertEqual(h2["modeDetection"]["userSettingsConfigsLen"], 2)

            with self.assertRaises(app.HTTPException) as ctx_v2_real:
                app.place_order(
                    app.OrderRequest(
                        symbol="EURUSD",
                        direction="CALL",
                        amount=10.0,
                        expirySeconds=60,
                        expectedMode="REAL",
                        idempotencyKey="v2-real-verified-1",
                    ),
                    x_connector_token=None,
                )
            self.assertEqual(ctx_v2_real.exception.status_code, 403)
            self.assertEqual(client_list.buy_calls, [])
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_v2_user_settings_empty_configs_fails_closed_with_sanitized_diag_and_sorted_profile_keys(self):
        """Empty v2.0 configs on a dual-wallet account must fail closed as UNVERIFIED, report configsType/configsLen, query v2.0 before v1.0, and report all profile keys sorted."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = 111001
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            # Populate >30 unsorted keys on profile.msg to ensure sorting happens over ALL keys without truncation
            rich_profile = {f"attr_{i:02d}": i for i in range(32)}
            rich_profile.update({
                "z_tail_flag": False,
                "balance_type": 0,
                "balance_id": 111001,
                "currency": "USD",
                "balances": list(client.api.balances_raw["msg"]),
            })
            client.api.profile.msg = rich_profile

            def send_v2_empty_v1_4004(name, msg, request_id=""):
                client.api.ws_sent.append((name, msg, request_id))
                if not isinstance(msg, dict) or not request_id:
                    return
                if msg.get("name") == "get-user-settings" and msg.get("version") == "2.0":
                    app._process_ws_frame(client.api, {
                        "name": "user-settings",
                        "status": 2000,
                        "request_id": request_id,
                        "msg": {"configs": {}},
                    })
                else:
                    app._process_ws_frame(client.api, {
                        "name": "user-settings",
                        "status": 4004,
                        "request_id": request_id,
                        "msg": {"code": "user settings not found"},
                    })

            client.api.send_websocket_request = send_v2_empty_v1_4004
            app._client = client

            confirmed, verified = app._detect_balance_mode(client, refresh=True, timeout_seconds=5.5)
            self.assertEqual(confirmed, "UNVERIFIED")
            self.assertFalse(verified)
            self.assertIsNone(app._active_balance_id)
            self.assertIsNone(m_gv.balance_id)
            self.assertEqual(client.change_balance_calls, [])

            # Verify every v2.0 request was sent before any v1.0 request
            versions_sent = [
                m[1].get("version")
                for m in client.api.ws_sent
                if isinstance(m[1], dict) and m[1].get("name") in ("get-user-settings", "get-settings", "user-settings.get-user-settings")
            ]
            self.assertIn("2.0", versions_sent)
            self.assertIn("1.0", versions_sent)
            last_v2_idx = max(i for i, v in enumerate(versions_sent) if v == "2.0")
            first_v1_idx = min(i for i, v in enumerate(versions_sent) if v == "1.0")
            self.assertLess(last_v2_idx, first_v1_idx)

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertEqual(h["mode"], "UNVERIFIED")
            self.assertFalse(h["modeVerified"])
            self.assertFalse(h["realTradingEnabled"])
            md = h["modeDetection"]
            self.assertEqual(
                md["verificationFailureReason"],
                "dual_wallet_selection_required",
            )
            v2_attempts = [a for a in md["userSettingsAttempts"] if a.get("configsType") is not None]
            self.assertTrue(len(v2_attempts) >= 1)
            self.assertEqual(v2_attempts[0]["configsType"], "dict")
            self.assertEqual(v2_attempts[0]["configsLen"], 0)
            self.assertEqual(md["userSettingsConfigsType"], "dict")
            self.assertEqual(md["userSettingsConfigsLen"], 0)

            prof_keys = md["profileDiag"]["profileKeys"]
            self.assertEqual(prof_keys, sorted(prof_keys))
            self.assertIn("z_tail_flag", prof_keys)
            self.assertIn("balance_id", prof_keys)
            self.assertIn("balance_type", prof_keys)
            self.assertEqual(len(prof_keys), len(rich_profile))

            diag_json = json.dumps(md)
            self.assertNotIn("111001", diag_json)
            self.assertNotIn("444004", diag_json)

            with self.assertRaises(app.HTTPException) as ctx_acc:
                app.account(fresh=True, x_connector_token=None)
            self.assertEqual(ctx_acc.exception.status_code, 409)

            with self.assertRaises(app.HTTPException) as ctx_ord:
                app.place_order(
                    app.OrderRequest(
                        symbol="EURUSD",
                        direction="CALL",
                        amount=10.0,
                        expirySeconds=60,
                        expectedMode="PRACTICE",
                        idempotencyKey="empty-configs-block-1",
                    ),
                    x_connector_token=None,
                )
            self.assertEqual(ctx_ord.exception.status_code, 409)
            self.assertEqual(client.buy_calls, [])
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_user_settings_rejected_malformed_and_unrelated_configs_fail_closed(self):
        """Rejected, malformed, empty, unrelated-bucket, or unknown-wallet responses must never verify an active wallet on dual-wallet accounts."""
        known = {"111001", "444004"}
        unreliable_payloads = [
            # Rejected requests
            {"name": "user-settings", "status": 4004, "msg": {"configs": {"traderoom_gl_common": {"config": {"balanceId": 444004}}}}},
            {"name": "result", "status": 4000, "msg": {"success": False, "balanceId": 444004}},
            {"name": "user-settings", "isSuccessful": False, "msg": {"configs": [{"name": "traderoom_gl_common", "config": {"balanceId": 444004}}]}},
            # Empty configs
            {"name": "user-settings", "status": 2000, "msg": {"configs": {}}},
            {"name": "user-settings", "status": 2000, "msg": {"configs": []}},
            {"name": "user-settings", "status": 2000, "msg": {"configs": None}},
            # Malformed configs / values
            {"name": "user-settings", "status": 2000, "msg": {"configs": 12345}},
            {"name": "user-settings", "status": 2000, "msg": {"configs": "{corrupted-json"}},
            {"name": "user-settings", "status": 2000, "msg": {"configs": ["bad-item", 444004]}},
            {"name": "user-settings", "status": 2000, "msg": {"configs": {"traderoom_gl_common": {"config": {"balanceId": {"nested": 444004}}}}}},
            {"name": "user-settings", "status": 2000, "msg": {"configs": {"traderoom_gl_common": {"config": {"balanceId": 0}}}}},
            {"name": "user-settings", "status": 2000, "msg": {"configs": {"traderoom_gl_common": {"config": {"balanceId": -444004}}}}},
            {"name": "user-settings", "status": 2000, "msg": {"configs": {"traderoom_gl_common": {"config": {"balanceId": True}}}}},
            # Unrelated config bucket when traderoom configs are missing/empty
            {"name": "user-settings", "status": 2000, "msg": {"configs": {"promo_banner": {"balanceId": 444004}}}},
            {"name": "user-settings", "status": 2000, "msg": {"configs": [{"name": "promo_banner", "config": {"balanceId": 444004}}]}},
            # Unknown balance ID not belonging to any account balance
            {"name": "user-settings", "status": 2000, "msg": {"configs": {"traderoom_gl_common": {"config": {"balanceId": 999999}}}}},
        ]
        for payload in unreliable_payloads:
            self.assertIsNone(
                app._extract_balance_id_from_user_settings(payload, known_balance_ids=known),
                f"Expected None for unreliable payload: {payload!r}",
            )

        # End-to-end verification check with malformed & rejected responses on dual-wallet account
        client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
        client.api.profile.msg["balance_type"] = 0
        client.api.profile.msg["balance_id"] = 111001

        def send_malformed_and_rejected(name, msg, request_id=""):
            client.api.ws_sent.append((name, msg, request_id))
            if not isinstance(msg, dict) or not request_id:
                return
            if msg.get("version") == "2.0" and msg.get("body") == {}:
                app._process_ws_frame(client.api, {
                    "name": "user-settings",
                    "status": 2000,
                    "request_id": request_id,
                    "msg": {"configs": "{corrupted-json"},
                })
            elif msg.get("version") == "2.0":
                app._process_ws_frame(client.api, {
                    "name": "user-settings",
                    "status": 2000,
                    "request_id": request_id,
                    "msg": {"configs": []},
                })
            else:
                app._process_ws_frame(client.api, {
                    "name": "user-settings",
                    "status": 4004,
                    "request_id": request_id,
                    "msg": {"code": "rejected"},
                })

        client.api.send_websocket_request = send_malformed_and_rejected
        app._client = client

        confirmed, verified = app._detect_balance_mode(client, refresh=True, timeout_seconds=5.5)
        self.assertEqual(confirmed, "UNVERIFIED")
        self.assertFalse(verified)
        self.assertIsNone(app._active_balance_id)
        self.assertFalse(app._mode_verified)
        self.assertEqual(client.change_balance_calls, [])

        h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
        self.assertFalse(h["realTradingEnabled"])
        self.assertEqual(h["mode"], "UNVERIFIED")
        self.assertEqual(h["modeDetection"]["userSettingsAttempts"][0]["configsType"], "str")
        self.assertEqual(h["modeDetection"]["userSettingsAttempts"][1]["configsType"], "list")
        self.assertEqual(h["modeDetection"]["userSettingsAttempts"][1]["configsLen"], 0)

    def test_sanitized_config_entries_probes_and_front_frame_telemetry_never_leak_values(self):
        """All 7 configs entries, v6-10/alt-namespace probes, and front frames record strictly structural key metadata with zero sensitive value leakage."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            client.api.profile.msg["balance_type"] = 0
            client.api.profile.msg["balance_id"] = 111001

            # Push a front WS frame containing both structural keys and sensitive values (including numeric balance ID as key)
            app._process_ws_frame(client.api, {
                "name": "front",
                "status": 2000,
                "msg": {
                    "email": "secret-user@example.com",
                    "ssid": "secret-ssid-xyz",
                    "token": "secret-token-abc",
                    "111001": {"enabled": True},
                    "platformMode": "candles-secret-val",
                },
            })

            def send_seven_entries_and_probe(name, msg, request_id=""):
                client.api.ws_sent.append((name, msg, request_id))
                if not isinstance(msg, dict) or not request_id:
                    return
                body = msg.get("body") or {}
                cfgs_req = body.get("configs")
                if msg.get("version") == "2.0" and isinstance(cfgs_req, list) and len(cfgs_req) == 7:
                    app._process_ws_frame(client.api, {
                        "name": "user-settings",
                        "status": 2000,
                        "request_id": request_id,
                        "msg": {
                            "configs": [
                                {"name": "mobile_common", "version": 1, "config": {"pushToken": "secret-token-abc"}},
                                {"name": "traderoom_common", "version": 1, "config": json.dumps({"layout": {"theme": "dark-secret-val"}})},
                                {"name": "traderoom_gl_common", "version": 1, "config": {}},
                                {"name": "traderoom_gl_common", "version": 2, "config": {"chart": {"type": "candles-secret-val"}}},
                                {"name": "traderoom_gl_common", "version": 3, "config": json.dumps({"ui": {"panel": "open-secret"}, "walletHint": "444004"})},
                                {"name": "traderoom_gl_common", "version": 4, "error": "secret-ssid-xyz"},
                                {"name": "traderoom_gl_common", "version": 5, "data": {"email": "secret-user@example.com"}},
                            ]
                        },
                    })
                elif msg.get("version") == "2.0" and isinstance(cfgs_req, list):
                    app._process_ws_frame(client.api, {
                        "name": "user-settings",
                        "status": 2000,
                        "request_id": request_id,
                        "msg": {"configs": []},
                    })
                else:
                    app._process_ws_frame(client.api, {
                        "name": "user-settings",
                        "status": 4004,
                        "request_id": request_id,
                        "msg": {"code": "not_found"},
                    })

            client.api.send_websocket_request = send_seven_entries_and_probe
            app._client = client

            captured_logs: list = []

            class _CaptureHandler(logging.Handler):
                def emit(self, record):
                    captured_logs.append(self.format(record))

            handler = _CaptureHandler()
            app._diag_logger.addHandler(handler)
            try:
                confirmed, verified = app._detect_balance_mode(client, refresh=True, timeout_seconds=5.5)
                self.assertEqual(confirmed, "UNVERIFIED")
                self.assertFalse(verified)
                self.assertEqual(client.change_balance_calls, [])

                h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
                self.assertFalse(h["realTradingEnabled"])
                self.assertEqual(h["mode"], "UNVERIFIED")
                md = h["modeDetection"]

                # Ensure v6-10 and alt-namespace probes were dispatched read-only in v2.0 before v1.0
                v2_bodies = [m[1].get("body") for m in client.api.ws_sent if m[1].get("version") == "2.0"]
                self.assertTrue(any(
                    isinstance(b.get("configs"), list) and any(c.get("version") == 10 for c in b["configs"])
                    for b in v2_bodies if isinstance(b, dict)
                ))
                self.assertTrue(any(
                    isinstance(b.get("configs"), list) and any(c.get("name") == "traderoom_gl" for c in b["configs"])
                    for b in v2_bodies if isinstance(b, dict)
                ))

                # Per-entry diagnostics cover all 7 distinct entries
                entries = md["userSettingsConfigEntries"]
                self.assertEqual(len(entries), 7)
                entry_pairs = {(e["name"], e["version"]) for e in entries}
                for expected_pair in (
                    ("mobile_common", 1),
                    ("traderoom_common", 1),
                    ("traderoom_gl_common", 1),
                    ("traderoom_gl_common", 2),
                    ("traderoom_gl_common", 3),
                    ("traderoom_gl_common", 4),
                    ("traderoom_gl_common", 5),
                ):
                    self.assertIn(expected_pair, entry_pairs)

                v3_entry = next(e for e in entries if e["name"] == "traderoom_gl_common" and e["version"] == 3)
                self.assertEqual(v3_entry["configType"], "str")
                self.assertEqual(v3_entry["parsedType"], "dict")
                self.assertIn("ui.panel", v3_entry["nestedKeys"])
                self.assertIn("walletHint", v3_entry["nestedKeys"])
                self.assertEqual(v3_entry["entryKeys"], ["config", "name", "version"])

                # Front-frame key telemetry recorded safely with numeric ID masking
                ws_tel = md["wsTelemetry"]
                self.assertTrue(ws_tel["hasFrontFrame"])
                self.assertEqual(ws_tel["frontMsgType"], "dict")
                self.assertIn("platformMode", ws_tel["frontKeys"])
                self.assertIn("<numeric_id>", ws_tel["frontKeys"])

                # Strict redaction across health, modeDetection, and logs
                health_json = json.dumps(h)
                logs_joined = "\n".join(captured_logs)
                for forbidden in (
                    "111001",
                    "444004",
                    "secret-user@example.com",
                    "secret-ssid-xyz",
                    "secret-token-abc",
                    "dark-secret-val",
                    "candles-secret-val",
                    "open-secret",
                ):
                    self.assertNotIn(forbidden, health_json)
                    self.assertNotIn(forbidden, logs_joined)
            finally:
                app._diag_logger.removeHandler(handler)
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_alternate_wallet_id_and_unique_explicit_mode_signals(self):
        """Alternate wallet IDs must match known balances; explicit REAL/PRACTICE modes verify ONLY when unique and conflict-free."""
        balances = [
            {"id": 111001, "type": 1, "currency": "USD", "amount": 250.0},
            {"id": 444004, "type": 4, "currency": "USD", "amount": 10000.0},
        ]
        known = {"111001", "444004"}

        # Valid alternate wallet ID keys
        for key_name in ("walletId", "activeAccountId", "selectedWalletId"):
            payload = {
                "name": "user-settings",
                "status": 2000,
                "msg": {"configs": [{"name": "traderoom_gl_common", "version": 3, "config": {key_name: 444004}}]},
            }
            bid, src, conflict = app._extract_wallet_signal_from_user_settings(payload, balances=balances, known_balance_ids=known)
            self.assertEqual(bid, 444004)
            self.assertEqual(src, "wallet_id")
            self.assertIsNone(conflict)

        # Nested activeWallet object matching known balance ID
        nested_wallet_payload = {
            "name": "user-settings",
            "status": 2000,
            "msg": {"configs": {"traderoom_gl_common": {"config": {"activeWallet": {"id": 111001}}}}},
        }
        bid, src, conflict = app._extract_wallet_signal_from_user_settings(nested_wallet_payload, balances=balances, known_balance_ids=known)
        self.assertEqual(bid, 111001)
        self.assertEqual(src, "wallet_id")
        self.assertIsNone(conflict)

        # Unknown wallet ID is rejected even when no other signal is present
        unknown_payload = {
            "name": "user-settings",
            "status": 2000,
            "msg": {"configs": [{"name": "traderoom_gl_common", "version": 3, "config": {"walletId": 999999}}]},
        }
        bid, src, conflict = app._extract_wallet_signal_from_user_settings(unknown_payload, balances=balances, known_balance_ids=known)
        self.assertIsNone(bid)
        self.assertEqual(conflict, "unknown_wallet_id")

        # Unique explicit REAL/PRACTICE mode fields resolve cleanly when unambiguous
        for mode_payload, expected_id in [
            ({"name": "user-settings", "status": 2000, "msg": {"configs": [{"name": "traderoom_gl_common", "version": 3, "config": {"accountType": "PRACTICE"}}]}}, 444004),
            ({"name": "user-settings", "status": 2000, "msg": {"configs": [{"name": "traderoom_common", "version": 1, "config": {"walletType": 1}}]}}, 111001),
            ({"name": "user-settings", "status": 2000, "msg": {"configs": [{"name": "traderoom_gl_common", "version": 5, "config": {"balanceMode": "demo"}}]}}, 444004),
        ]:
            bid, src, conflict = app._extract_wallet_signal_from_user_settings(mode_payload, balances=balances, known_balance_ids=known)
            self.assertEqual(bid, expected_id)
            self.assertEqual(src, "explicit_mode")
            self.assertIsNone(conflict)

        # When TWO PRACTICE wallets exist, explicit PRACTICE mode does NOT uniquely identify one wallet -> fail closed
        multi_practice_balances = [
            {"id": 111001, "type": 1, "currency": "USD", "amount": 250.0},
            {"id": 444004, "type": 4, "currency": "USD", "amount": 10000.0},
            {"id": 444005, "type": 4, "currency": "EUR", "amount": 10000.0},
        ]
        ambiguous_mode_payload = {
            "name": "user-settings",
            "status": 2000,
            "msg": {"configs": [{"name": "traderoom_gl_common", "version": 3, "config": {"accountType": "PRACTICE"}}]},
        }
        bid, src, conflict = app._extract_wallet_signal_from_user_settings(
            ambiguous_mode_payload,
            balances=multi_practice_balances,
            known_balance_ids={"111001", "444004", "444005"},
        )
        self.assertIsNone(bid)
        self.assertEqual(conflict, "mode_ambiguous_multiple_wallets")

        # Non-wallet UI mode strings / balance_type:0 / False never match as wallet mode
        for non_signal in ({"balanceType": 0}, {"mode": "dark"}, {"accountMode": "0"}, {"mode": False}):
            p = {"name": "user-settings", "status": 2000, "msg": {"configs": [{"name": "traderoom_gl_common", "version": 3, "config": non_signal}]}}
            bid, src, conflict = app._extract_wallet_signal_from_user_settings(p, balances=balances, known_balance_ids=known)
            self.assertIsNone(bid)
            self.assertIsNone(src)
            self.assertIsNone(conflict)

    def test_conflicting_wallet_signals_fail_closed_unverified_with_real_trading_disabled(self):
        """Conflicting wallet IDs, conflicting modes, or ID/mode mismatches fail closed as UNVERIFIED with realTradingEnabled=False."""
        balances = [
            {"id": 111001, "type": 1, "currency": "USD", "amount": 250.0},
            {"id": 444004, "type": 4, "currency": "USD", "amount": 10000.0},
        ]
        known = {"111001", "444004"}

        conflict_cases = [
            (
                {
                    "name": "user-settings",
                    "status": 2000,
                    "msg": {
                        "configs": [
                            {"name": "traderoom_gl_common", "version": 3, "config": {"balanceId": 111001}},
                            {"name": "traderoom_common", "version": 1, "config": {"balanceId": 444004}},
                        ]
                    },
                },
                "conflicting_wallet_ids",
            ),
            (
                {
                    "name": "user-settings",
                    "status": 2000,
                    "msg": {"configs": [{"name": "traderoom_gl_common", "version": 3, "config": {"balanceId": 111001, "accountType": "PRACTICE"}}]},
                },
                "conflicting_id_and_mode",
            ),
            (
                {
                    "name": "user-settings",
                    "status": 2000,
                    "msg": {"configs": [{"name": "traderoom_gl_common", "version": 3, "config": {"accountType": "REAL", "walletType": "PRACTICE"}}]},
                },
                "conflicting_account_modes",
            ),
            (
                {
                    "name": "user-settings",
                    "status": 2000,
                    "msg": {"configs": [{"name": "traderoom_gl_common", "version": 3, "config": {"balanceId": 999999, "accountType": "PRACTICE"}}]},
                },
                "unknown_wallet_id",
            ),
        ]
        for payload, expected_conflict in conflict_cases:
            bid, src, conflict = app._extract_wallet_signal_from_user_settings(payload, balances=balances, known_balance_ids=known)
            self.assertIsNone(bid)
            self.assertIsNone(src)
            self.assertEqual(conflict, expected_conflict)

        # End-to-end check on _detect_balance_mode with conflicting signals
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = 111001
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            client.api.profile.msg["balance_type"] = 0
            client.api.profile.msg["balance_id"] = 111001

            def send_conflicting(name, msg, request_id=""):
                client.api.ws_sent.append((name, msg, request_id))
                if not isinstance(msg, dict) or not request_id:
                    return
                app._process_ws_frame(client.api, {
                    "name": "user-settings",
                    "status": 2000,
                    "request_id": request_id,
                    "msg": {
                        "configs": [
                            {"name": "traderoom_gl_common", "version": 3, "config": {"balanceId": 111001, "accountType": "PRACTICE"}},
                        ]
                    },
                })

            client.api.send_websocket_request = send_conflicting
            app._client = client

            confirmed, verified = app._detect_balance_mode(client, refresh=True, timeout_seconds=4.5)
            self.assertEqual(confirmed, "UNVERIFIED")
            self.assertFalse(verified)
            self.assertIsNone(app._active_balance_id)
            self.assertIsNone(m_gv.balance_id)
            self.assertEqual(client.change_balance_calls, [])
            self.assertFalse(any(m[1].get("name") in ("set-user-settings", "change_balance") for m in client.api.ws_sent))

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertFalse(h["realTradingEnabled"])
            self.assertEqual(h["mode"], "UNVERIFIED")
            self.assertEqual(h["modeDetection"]["verificationFailureReason"], "user_settings_conflicting_wallet_signals")
            self.assertEqual(h["modeDetection"]["userSettingsConflictReason"], "conflicting_id_and_mode")
            h_json = json.dumps(h)
            self.assertNotIn("111001", h_json)
            self.assertNotIn("444004", h_json)
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_companion_observation_verifies_dual_wallet_expires_and_yields_to_broker_ws(self):
        """Paired companion observation binds PRACTICE or REAL strictly against broker balances without guessing, expires fail-closed, clears on non-IQ or disconnect, and yields immediately to broker WS."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            client.api.profile.msg["balance_type"] = 0
            client.api.profile.msg["balance_id"] = 111001
            app._client = client

            # Without explicit selection or broker user-settings, dual-wallet session fails closed as UNVERIFIED
            mode0, ok0 = app._detect_balance_mode(client, refresh=True)
            self.assertEqual(mode0, "UNVERIFIED")
            self.assertFalse(ok0)

            # Companion observation is strictly optional telemetry and NEVER verifies dual-wallet mode or overrides selection
            obs_prac = app.companion_observation_route(
                app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="PRACTICE",
                    detectedBalance=9850.5,
                    detectedCurrency="USD",
                    ttlSeconds=45.0,
                ),
                x_connector_token=None,
            )
            self.assertTrue(obs_prac["accepted"])
            self.assertTrue(obs_prac["optionalTelemetryOnly"])
            h_still_unverified = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertFalse(h_still_unverified["connected"])
            self.assertEqual(h_still_unverified["mode"], "UNVERIFIED")
            self.assertFalse(h_still_unverified["modeVerified"])
            self.assertFalse(h_still_unverified["companionVerified"])
            self.assertTrue(h_still_unverified["walletSelectionRequired"])

            # GET /wallets lists available wallets so user can explicitly choose PRACTICE
            wallets_res = app.list_wallets_route(x_connector_token=None)
            self.assertTrue(wallets_res["walletSelectionRequired"])
            self.assertEqual(len(wallets_res["availableWallets"]), 2)

            # Explicit PRACTICE selection via POST /select-wallet verifies PRACTICE without Companion and without change_balance()
            sel_prac = app.select_wallet_route(
                app.SelectWalletBody(balanceId="444004", mode="PRACTICE"),
                x_connector_token=None,
            )
            self.assertTrue(sel_prac["connected"])
            self.assertEqual(sel_prac["mode"], "PRACTICE")
            self.assertEqual(sel_prac["accountId"], "444004")
            self.assertFalse(sel_prac["realTradingEnabled"])
            self.assertTrue(sel_prac["orderExecutionSupported"])
            self.assertEqual(m_gv.balance_id, 444004)
            self.assertEqual(client.change_balance_calls, [])

            # Order executes against explicitly selected PRACTICE wallet 444004
            ord_prac = app.place_order(
                app.OrderRequest(
                    symbol="EURUSD",
                    direction="CALL",
                    amount=10.0,
                    expirySeconds=60,
                    expectedMode="PRACTICE",
                    idempotencyKey="direct-prac-1",
                ),
                x_connector_token=None,
            )
            self.assertTrue(ord_prac["accepted"])
            self.assertEqual(client.buy_calls[-1][4], 444004)

            # Selecting REAL wallet via /select-wallet is blocked HTTP 403 unconditionally
            with self.assertRaises(app.HTTPException) as ctx_real_sel:
                app.select_wallet_route(
                    app.SelectWalletBody(balanceId="111001", mode="REAL"),
                    x_connector_token=None,
                )
            self.assertEqual(ctx_real_sel.exception.status_code, 403)
        finally:
            app._user_selected_balance_id = None
            app._user_selected_mode = None
            app._user_selected_at = 0.0
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_multi_practice_selection_ambiguity_and_disconnect_clears_wallet_selection(self):
        """Multi-PRACTICE accounts require explicit balanceId, block REAL selection even with env var, and clear state on disconnect."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        prev_real_enabled = os.environ.get("IQ_REAL_TRADING_ENABLED")
        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=None)
            multi_balances = [
                {"id": 111001, "type": 1, "amount": 250.0, "currency": "USD"},
                {"id": 444004, "type": 4, "amount": 10000.0, "currency": "USD"},
                {"id": 444005, "type": 4, "amount": 2500.0, "currency": "EUR"},
            ]
            client.api.balances_raw = {"msg": list(multi_balances)}
            client.api.profile.msg["balances"] = list(multi_balances)
            client.api.get_balances = lambda: setattr(client.api, "balances_raw", {"msg": list(multi_balances)})
            app._client = client

            # Selecting REAL via connect body returns HTTP 403 unconditionally
            os.environ["IQ_REAL_TRADING_ENABLED"] = "true"
            with self.assertRaises(app.HTTPException) as ctx_connect_real:
                app.connect_route(
                    body=app.ConnectBody(selectedMode="REAL", selectedWalletId="111001"),
                    x_connector_token=None,
                )
            self.assertEqual(ctx_connect_real.exception.status_code, 403)

            # Calling /select-wallet without balanceId when multiple PRACTICE wallets exist returns HTTP 409
            with self.assertRaises(app.HTTPException) as ctx_ambig:
                app.select_wallet_route(
                    body=app.SelectWalletBody(mode="PRACTICE", balanceId=None),
                    x_connector_token=None,
                )
            self.assertEqual(ctx_ambig.exception.status_code, 409)

            # Calling /select-wallet with exact second PRACTICE wallet 444005 verifies EUR 2500.0 cleanly
            sel2 = app.select_wallet_route(
                body=app.SelectWalletBody(mode="PRACTICE", balanceId="444005"),
                x_connector_token=None,
            )
            self.assertTrue(sel2["connected"])
            self.assertEqual(sel2["accountId"], "444005")
            self.assertEqual(sel2["currency"], "EUR")
            self.assertEqual(sel2["balance"], 2500.0)
            self.assertFalse(sel2["realTradingEnabled"])

            # Disconnect clears user-selected wallet fields
            app.disconnect(x_connector_token=None)
            self.assertIsNone(app._user_selected_balance_id)
            self.assertIsNone(app._user_selected_mode)
        finally:
            if prev_real_enabled is None:
                os.environ.pop("IQ_REAL_TRADING_ENABLED", None)
            else:
                os.environ["IQ_REAL_TRADING_ENABLED"] = prev_real_enabled
            app._user_selected_balance_id = None
            app._user_selected_mode = None
            app._user_selected_at = 0.0
            app._client = None
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_positions_and_history_strictly_isolated_by_active_wallet_and_balance_id(self):
        """Open positions and trade history from PRACTICE must NEVER leak into REAL (and vice versa)."""
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        try:
            client = self._make_dual_wallet_protocol_client(settings_balance_id=444004)
            client.get_positions = lambda opt_type: (True, {
                "positions": [
                    {"id": "prac-pos-1", "active": "EURUSD", "balance_id": 444004, "balance_type": 4, "invest": 20.0},
                    {"id": "real-pos-1", "active": "GBPUSD", "balance_id": 111001, "balance_type": 1, "invest": 10.0},
                ]
            })
            client.get_optioninfo_v2 = lambda limit=25: (True, {
                "msg": {
                    "closed_options": [
                        {"id": 9001, "active": "EURUSD", "balance_id": 444004, "balance_type": 4, "amount": 20.0, "win_amount": 36.0, "close_time": 1700000100},
                        {"id": 9002, "active": "GBPUSD", "balance_id": 111001, "balance_type": 1, "amount": 10.0, "win_amount": 18.0, "close_time": 1700000200},
                    ]
                }
            })
            app._client = client

            # Verified PRACTICE tracks an order in PRACTICE wallet 444004
            app._detect_balance_mode(client, refresh=True)
            app.place_order(
                app.OrderRequest(
                    symbol="EURUSD",
                    direction="CALL",
                    amount=15.0,
                    expirySeconds=60,
                    expectedMode="PRACTICE",
                    idempotencyKey="iso-prac-1",
                ),
                x_connector_token=None,
            )

            pos_prac = app.positions(x_connector_token=None)
            prac_tickets = {str(p.get("ticket")) for p in pos_prac["positions"]}
            self.assertIn("prac-pos-1", prac_tickets)
            self.assertIn("88001", prac_tickets)
            self.assertNotIn("real-pos-1", prac_tickets)

            hist_prac = app.history(x_connector_token=None)
            prac_hist_ids = {str(t.get("id")) for t in hist_prac["trades"]}
            self.assertIn("9001", prac_hist_ids)
            self.assertNotIn("9002", prac_hist_ids)

            # Switch active wallet to REAL (111001) -> PRACTICE tracked order and PRACTICE broker history MUST NOT appear
            client.api.settings_balance_id = 111001
            client.api._nt_user_settings_balance_id = 111001
            client.api._nt_user_settings_source = "user-settings-changed"
            client.api._nt_user_settings_at = time.time() + 1.0

            pos_real = app.positions(x_connector_token=None)
            real_tickets = {str(p.get("ticket")) for p in pos_real["positions"]}
            self.assertEqual(pos_real["mode"], "REAL")
            self.assertIn("real-pos-1", real_tickets)
            self.assertNotIn("prac-pos-1", real_tickets)
            self.assertNotIn("88001", real_tickets)

            hist_real = app.history(x_connector_token=None)
            real_hist_ids = {str(t.get("id")) for t in hist_real["trades"]}
            self.assertEqual(hist_real["mode"], "REAL")
            self.assertIn("9002", real_hist_ids)
            self.assertNotIn("9001", real_hist_ids)
            self.assertNotIn("88001", real_hist_ids)
        finally:
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v


class TestConnectAttemptDiagnostics(unittest.TestCase):
    def setUp(self):
        app._client = None
        app._session_generation = 0
        app._inflight_connect = None
        app._busy_operation = None
        app._last_connect_stage = None
        app._last_connect_duration_ms = None
        app._requested_mode = "AUTO"
        app._confirmed_mode = "UNVERIFIED"
        app._mode_verified = False
        app._broker_wallet_confirmed = False
        app._active_balance_id = None
        app._mode_detection_diag = None
        app._last_error = None
        app._connected_at = None
        app._active_ws_url = None
        app._active_ws_via_proxy = False
        app._last_ws_diagnostics = None
        app._reset_connect_attempt_state()
        self._prev_env = {
            k: os.environ.get(k)
            for k in ("IQ_EMAIL", "IQ_PASSWORD", "IQ_CONNECTOR_TOKEN")
        }

    def tearDown(self):
        for k, v in self._prev_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        app._client = None
        app._inflight_connect = None
        app._reset_connect_attempt_state()

    def _capture_diag_logs(self):
        captured: list = []

        class _CaptureHandler(logging.Handler):
            def emit(self, record):
                captured.append(self.format(record))

        h = _CaptureHandler()
        app._diag_logger.addHandler(h)
        return captured, h

    def test_health_before_any_connect_reports_never_attempted(self):
        h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
        self.assertFalse(h["authenticated"])
        self.assertFalse(h["connected"])
        self.assertEqual(h["connectRequestCount"], 0)
        attempt = h["lastConnectAttempt"]
        self.assertIsInstance(attempt, dict)
        self.assertEqual(attempt["outcome"], "never_attempted")
        self.assertEqual(attempt["attemptId"], 0)
        self.assertIsNone(attempt["failureReason"])
        self.assertEqual(attempt["stageHistory"], [])

    def test_connect_route_token_rejection_recorded_in_health_and_logs_without_leaking_token(self):
        os.environ["IQ_CONNECTOR_TOKEN"] = "real-secret-token-xyz"
        logs, handler = self._capture_diag_logs()
        try:
            body = app.ConnectBody(email="trader@example.com", password="super-secret-password")
            with self.assertRaises(app.HTTPException) as ctx:
                app.connect_route(
                    body=body,
                    mode=None,
                    x_iq_mode="AUTO",
                    x_connector_token="wrong-secret-token-abc",
                )
            self.assertEqual(ctx.exception.status_code, 401)

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertFalse(h["authenticated"])
            self.assertFalse(h["connected"])
            self.assertEqual(h["connectRequestCount"], 1)
            attempt = h["lastConnectAttempt"]
            self.assertEqual(attempt["outcome"], "token_rejected")
            self.assertEqual(attempt["stage"], "token_check")
            self.assertIn("401", attempt["failureReason"])
            self.assertIsNotNone(attempt["attemptedAt"])
            self.assertIsNotNone(attempt["completedAt"])

            logs_joined = "\n".join(logs)
            health_json = json.dumps(h)
            self.assertIn("connect_request_received", logs_joined)
            self.assertIn("connect_token_rejected", logs_joined)
            for secret in (
                "real-secret-token-xyz",
                "wrong-secret-token-abc",
                "trader@example.com",
                "super-secret-password",
            ):
                self.assertNotIn(secret, logs_joined)
                self.assertNotIn(secret, health_json)
        finally:
            app._diag_logger.removeHandler(handler)

    def test_connect_route_missing_credentials_recorded_in_health_and_logs(self):
        os.environ.pop("IQ_EMAIL", None)
        os.environ.pop("IQ_PASSWORD", None)
        os.environ.pop("IQ_CONNECTOR_TOKEN", None)
        logs, handler = self._capture_diag_logs()
        try:
            with self.assertRaises(app.HTTPException) as ctx:
                app.connect_route(body=app.ConnectBody(), mode=None, x_iq_mode="AUTO", x_connector_token=None)
            self.assertEqual(ctx.exception.status_code, 503)

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertFalse(h["authenticated"])
            self.assertFalse(h["connected"])
            self.assertEqual(h["connectRequestCount"], 1)
            attempt = h["lastConnectAttempt"]
            self.assertEqual(attempt["outcome"], "missing_credentials")
            self.assertEqual(attempt["stage"], "credential_check")
            self.assertEqual(attempt["credentialSource"], "missing")
            self.assertIn("email and password are required", attempt["failureReason"])

            logs_joined = "\n".join(logs)
            self.assertIn("connect_request_received", logs_joined)
            self.assertIn("connect_missing_credentials", logs_joined)
            self.assertIn("connect_result", logs_joined)
        finally:
            app._diag_logger.removeHandler(handler)

    def test_connect_route_auth_rejection_records_sanitized_failure_on_health_without_secrets(self):
        os.environ.pop("IQ_CONNECTOR_TOKEN", None)
        os.environ["IQ_EMAIL"] = "env-user@example.com"
        os.environ["IQ_PASSWORD"] = "env-password-999"

        fake_stable_mod = ModuleType("iqoptionapi.stable_api")

        class _FailingAuthClient:
            def __init__(self, email, password):
                self.email = email
                self.password = password

            def connect(self):
                app._set_connect_stage("ws_open")
                app._update_connect_attempt(wsOpened=True, wsUrl="wss://iqoption.com/echo/websocket")
                app._set_connect_stage("auth")
                app._update_connect_attempt(authHttpStatus=403, authSucceeded=False)
                return (
                    False,
                    "IQ Option authentication rejected by auth.iqoption.com (HTTP 403) for env-user@example.com ssid=leaked-ssid-123",
                )

        fake_stable_mod.IQ_Option = _FailingAuthClient
        prev_iq = sys.modules.get("iqoptionapi")
        prev_stable = sys.modules.get("iqoptionapi.stable_api")
        prev_patch = app._patch_iqoptionapi
        prev_reset = app._reset_iq_global_locks
        logs, handler = self._capture_diag_logs()
        try:
            sys.modules["iqoptionapi"] = ModuleType("iqoptionapi")
            sys.modules["iqoptionapi.stable_api"] = fake_stable_mod
            app._patch_iqoptionapi = lambda: None
            app._reset_iq_global_locks = lambda: None

            with self.assertRaises(app.HTTPException) as ctx:
                app.connect_route(
                    body=app.ConnectBody(email="body-user@example.com", password="body-secret-pass"),
                    mode=None,
                    x_iq_mode="AUTO",
                    x_connector_token=None,
                )
            self.assertEqual(ctx.exception.status_code, 502)

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertFalse(h["authenticated"])
            self.assertFalse(h["connected"])
            self.assertEqual(h["connectRequestCount"], 1)
            attempt = h["lastConnectAttempt"]
            self.assertEqual(attempt["outcome"], "auth_rejected")
            self.assertEqual(attempt["stage"], "auth")
            self.assertEqual(attempt["credentialSource"], "request_body")
            self.assertTrue(attempt["wsOpened"])
            self.assertEqual(attempt["wsUrl"], "wss://iqoption.com/echo/websocket")
            self.assertEqual(attempt["authHttpStatus"], 403)
            self.assertFalse(attempt["authSucceeded"])
            self.assertIn("HTTP 403", attempt["failureReason"])
            stages = [s["stage"] for s in attempt["stageHistory"]]
            self.assertIn("request_received", stages)
            self.assertIn("ws_open", stages)
            self.assertIn("auth", stages)

            health_json = json.dumps(h)
            logs_joined = "\n".join(logs)
            self.assertIn("connect_request_received", logs_joined)
            self.assertIn("connect_started", logs_joined)
            self.assertIn("connect_failed", logs_joined)
            self.assertIn("connect_result", logs_joined)
            for forbidden in (
                "env-user@example.com",
                "env-password-999",
                "body-user@example.com",
                "body-secret-pass",
                "leaked-ssid-123",
            ):
                self.assertNotIn(forbidden, health_json)
                self.assertNotIn(forbidden, logs_joined)
        finally:
            app._diag_logger.removeHandler(handler)
            app._patch_iqoptionapi = prev_patch
            app._reset_iq_global_locks = prev_reset
            if prev_iq is None:
                sys.modules.pop("iqoptionapi", None)
            else:
                sys.modules["iqoptionapi"] = prev_iq
            if prev_stable is None:
                sys.modules.pop("iqoptionapi.stable_api", None)
            else:
                sys.modules["iqoptionapi.stable_api"] = prev_stable

    def test_connect_route_authenticated_unverified_preserves_fail_closed_and_updates_health_attempt(self):
        os.environ.pop("IQ_CONNECTOR_TOKEN", None)
        fake_stable_mod = ModuleType("iqoptionapi.stable_api")

        class _UnverifiedConnectedClient:
            def __init__(self, email, password):
                self.email = email
                self.password = password

            def connect(self):
                app._set_connect_stage("ws_open")
                app._update_connect_attempt(wsOpened=True, wsUrl="wss://iqoption.com/echo/websocket")
                app._set_connect_stage("auth")
                app._update_connect_attempt(authHttpStatus=200, authSucceeded=True)
                app._set_connect_stage("send_ssid")
                app._update_connect_attempt(ssidAccepted=True)
                return True, None

            def check_connect(self):
                return True

        fake_stable_mod.IQ_Option = _UnverifiedConnectedClient
        prev_iq = sys.modules.get("iqoptionapi")
        prev_stable = sys.modules.get("iqoptionapi.stable_api")
        prev_patch = app._patch_iqoptionapi
        prev_reset = app._reset_iq_global_locks
        logs, handler = self._capture_diag_logs()
        try:
            sys.modules["iqoptionapi"] = ModuleType("iqoptionapi")
            sys.modules["iqoptionapi.stable_api"] = fake_stable_mod
            app._patch_iqoptionapi = lambda: None
            app._reset_iq_global_locks = lambda: None

            resp = app.connect_route(
                body=app.ConnectBody(email="trader@example.com", password="secret-password"),
                mode=None,
                x_iq_mode="AUTO",
                x_connector_token=None,
            )
            # Fail-closed invariant preserved: no Practice fallback!
            self.assertTrue(resp["authenticated"])
            self.assertFalse(resp["connected"])
            self.assertEqual(resp["mode"], "UNVERIFIED")
            self.assertFalse(resp["modeVerified"])
            self.assertFalse(resp["realTradingEnabled"])
            self.assertIsNone(resp["accountId"])

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            attempt = h["lastConnectAttempt"]
            self.assertEqual(attempt["outcome"], "authenticated_unverified")
            self.assertTrue(attempt["authenticated"])
            self.assertFalse(attempt["connected"])
            self.assertTrue(attempt["wsOpened"])
            self.assertTrue(attempt["authSucceeded"])
            self.assertTrue(attempt["ssidAccepted"])
            self.assertEqual(attempt["mode"], "UNVERIFIED")
            self.assertFalse(attempt["modeVerified"])
            self.assertIn("Account Not Verified", attempt["failureReason"])

            attempt_json = json.dumps(attempt)
            logs_joined = "\n".join(logs)
            for forbidden in ("trader@example.com", "secret-password"):
                self.assertNotIn(forbidden, attempt_json)
                self.assertNotIn(forbidden, logs_joined)
        finally:
            app._diag_logger.removeHandler(handler)
            app._patch_iqoptionapi = prev_patch
            app._reset_iq_global_locks = prev_reset
            if prev_iq is None:
                sys.modules.pop("iqoptionapi", None)
            else:
                sys.modules["iqoptionapi"] = prev_iq
            if prev_stable is None:
                sys.modules.pop("iqoptionapi.stable_api", None)
            else:
                sys.modules["iqoptionapi.stable_api"] = prev_stable

    def test_companion_observation_verifies_dual_wallet_practice_and_real_without_switching_broker_balance(self):
        os.environ.pop("IQ_CONNECTOR_TOKEN", None)
        prev_real_enabled = os.environ.get("IQ_REAL_TRADING_ENABLED")
        os.environ["IQ_REAL_TRADING_ENABLED"] = "false"
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        balances = [
            {"id": 111001, "type": 1, "amount": 250.0, "currency": "USD"},
            {"id": 444004, "type": 4, "amount": 10000.0, "currency": "USD"},
        ]

        class _DualWalletApi:
            def __init__(self):
                self.profile = type(
                    "Profile",
                    (),
                    {
                        "msg": {
                            "id": 998877,
                            "currency": "USD",
                            "balance_type": 0,
                            "balance_id": None,
                            "balances": list(balances),
                        }
                    },
                )()
                self.balances_raw = {"msg": list(balances)}
                self.websocket_thread = type("T", (), {"is_alive": staticmethod(lambda: True)})()
                self._nt_pending_req_ids = set()
                self._nt_ws_responses = {}
                self._nt_user_settings_balance_id = None
                self._nt_user_settings_source = None
                self._nt_user_settings_at = 0.0

            def get_balances(self):
                self.balances_raw = {"msg": list(balances)}

            def send_websocket_request(self, name, msg, request_id=""):
                if isinstance(msg, dict) and msg.get("name") == "get-user-settings" and request_id:
                    self._nt_ws_responses[request_id] = {
                        "name": "user-settings",
                        "request_id": request_id,
                        "msg": {"result": {"configs": []}},
                    }

        class _DualWalletClient:
            def __init__(self):
                self.api = _DualWalletApi()
                self.change_balance_calls = []

            def check_connect(self):
                return True

            def get_balances(self):
                return list(balances)

            def get_profile_ansyc(self):
                return {"result": dict(self.api.profile.msg)}

            def change_balance(self, mode):
                self.change_balance_calls.append(mode)

            def get_balance(self):
                bid = m_gv.balance_id
                for b in balances:
                    if b["id"] == bid:
                        return b["amount"]
                return None

            def get_currency(self):
                return "USD"

        try:
            client = _DualWalletClient()
            app._client = client
            app._companion_observation = None
            app._companion_match_diag = None

            # 1. Initially UNVERIFIED with dual_wallet_selection_required (no silent choice)
            confirmed, verified = app._detect_balance_mode(client, refresh=True)
            self.assertEqual(confirmed, "UNVERIFIED")
            self.assertFalse(verified)
            h_init = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertTrue(h_init["authenticated"])
            self.assertFalse(h_init["connected"])
            self.assertEqual(h_init["mode"], "UNVERIFIED")
            self.assertTrue(h_init["walletSelectionRequired"])
            self.assertEqual(h_init["verificationFailureReason"], "dual_wallet_selection_required")

            # 2. Optional Companion observation stays optionalTelemetryOnly and does NOT auto-select PRACTICE or REAL
            obs_practice = app.companion_observation_route(
                body=app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="PRACTICE",
                    source="android_companion_accessibility",
                    ttlSeconds=45,
                ),
                x_connector_token=None,
            )
            self.assertTrue(obs_practice["accepted"])
            self.assertTrue(obs_practice["optionalTelemetryOnly"])
            h_after_obs = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertFalse(h_after_obs["connected"])
            self.assertEqual(h_after_obs["mode"], "UNVERIFIED")

            # 3. Explicit /select-wallet PRACTICE resolves PRACTICE balance (10000.0) cleanly
            sel = app.select_wallet_route(
                body=app.SelectWalletBody(balanceId="444004", mode="PRACTICE"),
                x_connector_token=None,
            )
            self.assertTrue(sel["connected"])
            self.assertEqual(sel["mode"], "PRACTICE")
            self.assertFalse(sel["realTradingEnabled"])
            acct_practice = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acct_practice["mode"], "PRACTICE")
            self.assertEqual(acct_practice["balance"], 10000.0)
            self.assertEqual(client.change_balance_calls, [])

            # 4. Selecting REAL wallet is rejected unconditionally (even if IQ_REAL_TRADING_ENABLED=true)
            os.environ["IQ_REAL_TRADING_ENABLED"] = "true"
            with self.assertRaises(app.HTTPException) as ctx_real:
                app.select_wallet_route(
                    body=app.SelectWalletBody(balanceId="111001", mode="REAL"),
                    x_connector_token=None,
                )
            self.assertEqual(ctx_real.exception.status_code, 403)
        finally:
            app._user_selected_balance_id = None
            app._user_selected_mode = None
            app._user_selected_at = 0.0
            if prev_real_enabled is None:
                os.environ.pop("IQ_REAL_TRADING_ENABLED", None)
            else:
                os.environ["IQ_REAL_TRADING_ENABLED"] = prev_real_enabled
            app._companion_observation = None
            app._companion_match_diag = None
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_upstream_auth_429_enforces_cooldown_and_returns_http_429_with_retry_after(self):
        os.environ.pop("IQ_CONNECTOR_TOKEN", None)
        app._reset_upstream_auth_cooldown()
        orig_probe = app._probe_ws_endpoint
        app._probe_ws_endpoint = lambda ws_url, timeout_seconds=None, include_upgrade=False, verify_tls=False: {
            "url": ws_url,
            "host": "iqoption.com",
            "port": 443,
            "ok": True,
            "stage": "ok",
            "resolvedIps": ["45.88.36.129"],
            "dnsMs": 5.0,
            "tcpMs": 5.0,
            "tlsMs": 8.0,
            "upgradeMs": None,
            "tlsVersion": "TLSv1.3",
            "httpStatus": None,
            "error": None,
        }
        api_cls, _gv, records, cleanup = TestIqConnectorModes._with_patched_http_auth_stubs(
            self,
            get_ssid_behavior=lambda _api: type(
                "RateLimitResp",
                (),
                {
                    "status_code": 429,
                    "headers": {"Retry-After": "12"},
                    "cookies": {},
                    "text": "Too Many Requests",
                    "json": staticmethod(lambda: {"code": "too_many_requests"}),
                },
            )()
        )
        logs, handler = self._capture_diag_logs()
        try:
            class _RateLimitedIQOption:
                def __init__(self, email, password):
                    self.email = email
                    self.password = password
                    self.api = api_cls(username=email, password=password)

                def connect(self):
                    return self.api.connect()

                def check_connect(self):
                    return False

            sys.modules["iqoptionapi.stable_api"].IQ_Option = _RateLimitedIQOption

            with self.assertRaises(app.HTTPException) as ctx1:
                app.connect_route(
                    body=app.ConnectBody(email="rate429@example.com", password="secret-password-429"),
                    mode=None,
                    x_iq_mode="AUTO",
                    x_connector_token=None,
                )
            self.assertEqual(ctx1.exception.status_code, 429)
            self.assertEqual((ctx1.exception.headers or {}).get("Retry-After"), "12")
            self.assertEqual(records["get_ssid_calls"], 1)

            # Subsequent connect attempt during active upstream cooldown must fail fast with HTTP 429 WITHOUT hitting auth.iqoption.com
            with self.assertRaises(app.HTTPException) as ctx2:
                app.connect_route(
                    body=app.ConnectBody(email="rate429@example.com", password="secret-password-429"),
                    mode=None,
                    x_iq_mode="AUTO",
                    x_connector_token=None,
                )
            self.assertEqual(ctx2.exception.status_code, 429)
            self.assertEqual(records["get_ssid_calls"], 1, "Must not hit auth.iqoption.com while upstream 429 cooldown is active")

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertEqual(h["lastConnectAttempt"]["outcome"], "rate_limited")
            logs_joined = "\n".join(logs)
            self.assertIn("upstream_auth_rate_limited", logs_joined)
            self.assertIn("connect_rate_limited", logs_joined)
            self.assertNotIn("rate429@example.com", logs_joined)
            self.assertNotIn("secret-password-429", logs_joined)
        finally:
            app._reset_upstream_auth_cooldown()
            app._diag_logger.removeHandler(handler)
            app._probe_ws_endpoint = orig_probe
            cleanup()

    def test_unchanged_companion_keepalive_preserves_balance_cache_and_avoids_ws_settings_storm(self):
        os.environ.pop("IQ_CONNECTOR_TOKEN", None)
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = None
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        balances = [
            {"id": 111001, "type": 1, "amount": 250.0, "currency": "USD"},
            {"id": 444004, "type": 4, "amount": 10000.0, "currency": "USD"},
        ]

        class _CountingApi:
            def __init__(self):
                self.profile = type(
                    "Profile",
                    (),
                    {"msg": {"id": 998877, "currency": "USD", "balance_type": 0, "balance_id": None, "balances": list(balances)}},
                )()
                self.balances_raw = {"msg": list(balances)}
                self.websocket_thread = type("T", (), {"is_alive": staticmethod(lambda: True)})()
                self._nt_pending_req_ids = set()
                self._nt_ws_responses = {}
                self._nt_user_settings_balance_id = None
                self._nt_user_settings_source = None
                self._nt_user_settings_at = 0.0
                self.ws_settings_queries = 0
                self.get_balances_calls = 0

            def get_balances(self):
                self.get_balances_calls += 1
                self.balances_raw = {"msg": list(balances)}

            def send_websocket_request(self, name, msg, request_id=""):
                if isinstance(msg, dict) and "user-settings" in str(msg.get("name") or ""):
                    self.ws_settings_queries += 1
                    if request_id:
                        self._nt_ws_responses[request_id] = {
                            "name": "user-settings",
                            "request_id": request_id,
                            "msg": {"result": {"configs": []}},
                        }

        class _CountingClient:
            def __init__(self):
                self.api = _CountingApi()

            def check_connect(self):
                return True

        try:
            client = _CountingClient()
            app._client = client
            app._companion_observation = None
            app._companion_match_diag = None
            app._invalidate_balance_cache()

            # Explicit PRACTICE selection verifies PRACTICE and warms balance cache
            app.select_wallet_route(
                body=app.SelectWalletBody(balanceId="444004", mode="PRACTICE"),
                x_connector_token=None,
            )
            acct1 = app.account(fresh=True, x_connector_token=None)
            self.assertEqual(acct1["mode"], "PRACTICE")
            self.assertEqual(acct1["balance"], 10000.0)
            cached_ref = app._last_balance_cache
            self.assertIsNotNone(cached_ref)
            ws_queries_before_keepalive = client.api.ws_settings_queries
            bal_calls_before_keepalive = client.api.get_balances_calls

            # Optional Companion keepalive must NOT wipe _last_balance_cache or override explicit PRACTICE selection
            obs_keep = app.companion_observation_route(
                body=app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="PRACTICE",
                    detectedBalance=10000.0,
                    detectedCurrency="USD",
                    source="android_companion_heartbeat",
                    ttlSeconds=60,
                ),
                x_connector_token=None,
            )
            self.assertTrue(obs_keep["optionalTelemetryOnly"])
            self.assertIs(app._last_balance_cache, cached_ref, "Companion heartbeat must preserve balance cache")

            # Routine /account reads with explicit PRACTICE wallet must not fire WS queries or re-poll get_balances
            for _ in range(3):
                acct_cached = app.account(fresh=False, x_connector_token=None)
                self.assertEqual(acct_cached["mode"], "PRACTICE")
                self.assertEqual(acct_cached["balance"], 10000.0)

            self.assertEqual(client.api.ws_settings_queries, ws_queries_before_keepalive)
            self.assertEqual(client.api.get_balances_calls, bal_calls_before_keepalive)
        finally:
            app._user_selected_balance_id = None
            app._user_selected_mode = None
            app._user_selected_at = 0.0
            app._companion_observation = None
            app._companion_match_diag = None
            app._invalidate_balance_cache()
            for k, v in saved_modules.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_companion_observation_rejects_unauthenticated_session_and_reports_zero_connects(self):
        os.environ.pop("IQ_CONNECTOR_TOKEN", None)
        orig_client = app._client
        orig_connect_count = app._connect_request_count
        try:
            app._client = None
            app._connect_request_count = 0
            app._companion_observation = None
            app._companion_match_diag = None
            app._invalidate_balance_cache()

            h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertEqual(h["authenticated"], False)
            self.assertEqual(h["authenticatedSession"], False)
            self.assertEqual(h["connected"], False)
            self.assertEqual(h["neverConnectedSinceBoot"], True)
            self.assertEqual(h["connectRequestCount"], 0)
            self.assertEqual(h["verificationFailureReason"], "no_authenticated_broker_session")

            obs_res = app.companion_observation_route(
                body=app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="PRACTICE",
                    detectedBalance=10000.0,
                    detectedCurrency="USD",
                    userId="user-a",
                    deviceId="dev-1",
                    accountId="acct-1",
                    ttlSeconds=60,
                ),
                x_connector_token=None,
            )
            self.assertEqual(obs_res["accepted"], False)
            self.assertEqual(obs_res["authenticatedSession"], False)
            self.assertEqual(obs_res["reason"], "broker_session_not_authenticated")
            self.assertIsNone(app._companion_observation)

            h_after = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
            self.assertEqual(h_after["connected"], False)
            self.assertEqual(h_after["companionObservationActive"], False)
            self.assertEqual(h_after["companionMatchDiag"]["rejectionReason"], "broker_session_not_authenticated")
        finally:
            app._client = orig_client
            app._connect_request_count = orig_connect_count
            app._companion_observation = None
            app._companion_match_diag = None
            app._invalidate_balance_cache()

    def test_companion_null_balance_overwrite_protection_and_scope_isolation(self):
        os.environ.pop("IQ_CONNECTOR_TOKEN", None)
        orig_client = app._client
        orig_gen = app._session_generation

        class _AliveClient:
            class _Api:
                websocket_thread = type("T", (), {"is_alive": staticmethod(lambda: True)})()
            api = _Api()
            def check_connect(self):
                return True

        try:
            app._client = _AliveClient()
            app._session_generation = 77
            app._companion_observation = None
            app._companion_match_diag = None

            # 1. Initial valid PRACTICE observation with OCR balance 9850.50
            r1 = app.companion_observation_route(
                body=app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="PRACTICE",
                    detectedBalance=9850.50,
                    detectedCurrency="USD",
                    userId="user-1",
                    deviceId="dev-1",
                    accountId="acct-1",
                    ttlSeconds=60,
                ),
                x_connector_token=None,
            )
            self.assertTrue(r1["accepted"])
            self.assertEqual(r1["detectedBalance"], 9850.50)

            # 2. Null balance within same scope/mode/unexpired window preserves prior OCR balance
            r2 = app.companion_observation_route(
                body=app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="PRACTICE",
                    detectedBalance=None,
                    detectedCurrency=None,
                    userId="user-1",
                    deviceId="dev-1",
                    accountId="acct-1",
                    ttlSeconds=60,
                ),
                x_connector_token=None,
            )
            self.assertTrue(r2["accepted"])
            self.assertEqual(r2["detectedBalance"], 9850.50)
            self.assertEqual(r2["detectedCurrency"], "USD")

            # 3. Mode switch PRACTICE -> REAL with null balance MUST NOT reuse PRACTICE balance
            r3 = app.companion_observation_route(
                body=app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="REAL",
                    detectedBalance=None,
                    detectedCurrency=None,
                    userId="user-1",
                    deviceId="dev-1",
                    accountId="acct-1",
                    ttlSeconds=60,
                ),
                x_connector_token=None,
            )
            self.assertTrue(r3["accepted"])
            self.assertIsNone(r3["detectedBalance"])

            # 4. Different user/device/account scope with null balance MUST NOT reuse another scope's balance
            app.companion_observation_route(
                body=app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="REAL",
                    detectedBalance=420.0,
                    detectedCurrency="USD",
                    userId="user-1",
                    deviceId="dev-1",
                    accountId="acct-1",
                    ttlSeconds=60,
                ),
                x_connector_token=None,
            )
            r4 = app.companion_observation_route(
                body=app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="REAL",
                    detectedBalance=None,
                    detectedCurrency=None,
                    userId="user-2",
                    deviceId="dev-2",
                    accountId="acct-2",
                    ttlSeconds=60,
                ),
                x_connector_token=None,
            )
            self.assertTrue(r4["accepted"])
            self.assertIsNone(r4["detectedBalance"])

            # 5. Expired observation MUST NOT have its balance reused
            app.companion_observation_route(
                body=app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="PRACTICE",
                    detectedBalance=5000.0,
                    detectedCurrency="USD",
                    userId="user-1",
                    deviceId="dev-1",
                    accountId="acct-1",
                    ttlSeconds=60,
                ),
                x_connector_token=None,
            )
            with app._state_lock:
                app._companion_observation["expiresAt"] = time.time() - 5.0
            r5 = app.companion_observation_route(
                body=app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="PRACTICE",
                    detectedBalance=None,
                    detectedCurrency=None,
                    userId="user-1",
                    deviceId="dev-1",
                    accountId="acct-1",
                    ttlSeconds=60,
                ),
                x_connector_token=None,
            )
            self.assertTrue(r5["accepted"])
            self.assertIsNone(r5["detectedBalance"])
        finally:
            app._client = orig_client
            app._session_generation = orig_gen
            app._companion_observation = None
            app._companion_match_diag = None
            app._invalidate_balance_cache()

    def test_companion_observation_multiple_wallets_same_mode_balance_match_and_mismatch(self):
        orig_gen = app._session_generation
        try:
            app._session_generation = 88
            bal_list = [
                {"id": 10001, "type": 1, "amount": 250.0, "currency": "USD"},
                {"id": 10002, "type": 1, "amount": 1200.0, "currency": "EUR"},
                {"id": 40001, "type": 4, "amount": 10000.0, "currency": "USD"},
            ]

            # Multiple REAL wallets without detectedBalance -> fail closed
            app._set_companion_observation_state(
                app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="REAL",
                    detectedBalance=None,
                    ttlSeconds=60,
                )
            )
            mode, bid, curr, _ = app._match_companion_observation_to_balances(bal_list)
            self.assertIsNone(mode)
            self.assertIsNone(bid)
            self.assertEqual(app._companion_match_diag["rejectionReason"], "multiple_matching_wallets_without_detected_balance")

            # Mismatched detectedBalance across multiple REAL wallets -> fail closed
            app._set_companion_observation_state(
                app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="REAL",
                    detectedBalance=999.0,
                    ttlSeconds=60,
                )
            )
            mode, bid, curr, _ = app._match_companion_observation_to_balances(bal_list)
            self.assertIsNone(mode)
            self.assertIsNone(bid)
            self.assertEqual(app._companion_match_diag["rejectionReason"], "detected_balance_ambiguous_or_mismatch")

            # Exact detectedBalance disambiguates uniquely to wallet 10002
            app._set_companion_observation_state(
                app.CompanionObservationBody(
                    active=True,
                    appPackage="com.iqoption",
                    mode="REAL",
                    detectedBalance=1200.0,
                    detectedCurrency="EUR",
                    ttlSeconds=60,
                )
            )
            mode, bid, curr, _ = app._match_companion_observation_to_balances(bal_list)
            self.assertEqual(mode, "REAL")
            self.assertEqual(bid, 10002)
            self.assertEqual(curr, "EUR")
        finally:
            app._session_generation = orig_gen
            app._companion_observation = None
            app._companion_match_diag = None

    def test_order_placement_timeout_reconciliation_success(self):
        class TimeoutClient(FakeIqClient):
            def buy(self, amount, symbol, direction, duration_min):
                raise TimeoutError("IQ Option websocket send timeout")

            def buy_digital_spot(self, symbol, amount, direction, duration_min):
                raise TimeoutError("IQ Option digital websocket send timeout")

            def get_positions(self, instrument_type):
                return True, {
                    "positions": [{
                        "id": 99991,
                        "active": "EURUSD",
                        "direction": "call",
                        "amount": 25.0,
                        "open_time": int(time.time()),
                    }]
                }

        client = TimeoutClient(initial_mode="PRACTICE")
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2

        req = app.OrderRequest(
            symbol="EURUSD",
            direction="CALL",
            amount=25.0,
            expirySeconds=60,
            expectedMode="PRACTICE",
            idempotencyKey="idem-timeout-1",
        )
        res = app.place_order(req, x_connector_token=None)
        self.assertTrue(res["accepted"])
        self.assertTrue(res.get("reconciledAfterTimeout"))
        self.assertEqual(res["brokerOrderId"], "99991")
        self.assertEqual(res["status"], "FILLED")

        # Second call with same idempotencyKey returns cached order
        dup = app.place_order(req, x_connector_token=None)
        self.assertTrue(dup["duplicatePrevented"])
        self.assertEqual(dup["brokerOrderId"], "99991")

    def test_order_placement_timeout_pending_reconciliation_when_unconfirmed(self):
        class TimeoutClient(FakeIqClient):
            def buy(self, amount, symbol, direction, duration_min):
                raise TimeoutError("IQ Option websocket send timeout")

            def buy_digital_spot(self, symbol, amount, direction, duration_min):
                raise TimeoutError("IQ Option digital websocket send timeout")

            def get_positions(self, instrument_type):
                return True, {"positions": []}

            def get_optioninfo_v2(self, count):
                return {"msg": {"closed_options": []}}

        client = TimeoutClient(initial_mode="PRACTICE")
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2

        req = app.OrderRequest(
            symbol="EURUSD",
            direction="CALL",
            amount=25.0,
            expirySeconds=60,
            expectedMode="PRACTICE",
        )
        res = app.place_order(req, x_connector_token=None)
        self.assertFalse(res["accepted"])
        self.assertEqual(res["status"], "PENDING_RECONCILIATION")
        self.assertIsNone(res["brokerOrderId"])

    def test_order_placement_timeout_ambiguous_match_pending_reconciliation(self):
        class TimeoutClient(FakeIqClient):
            def buy(self, amount, symbol, direction, duration_min):
                raise TimeoutError("IQ Option websocket send timeout")

            def buy_digital_spot(self, symbol, amount, direction, duration_min):
                raise TimeoutError("IQ Option digital websocket send timeout")

            def get_positions(self, instrument_type):
                return True, {
                    "positions": [
                        {"id": 88881, "active": "EURUSD", "direction": "call", "amount": 25.0, "open_time": int(time.time())},
                        {"id": 88882, "active": "EURUSD", "direction": "call", "amount": 25.0, "open_time": int(time.time())},
                    ]
                }

        client = TimeoutClient(initial_mode="PRACTICE")
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2

        req = app.OrderRequest(
            symbol="EURUSD",
            direction="CALL",
            amount=25.0,
            expirySeconds=60,
            expectedMode="PRACTICE",
        )
        res = app.place_order(req, x_connector_token=None)
        self.assertFalse(res["accepted"])
        self.assertEqual(res["status"], "PENDING_RECONCILIATION")
        self.assertIsNone(res["brokerOrderId"])

    def test_order_buy_none_timeout_does_not_fire_duplicate_digital_and_recovers_ms_active_id(self):
        class SplitTimeoutClient(FakeIqClient):
            def __init__(self):
                super().__init__(initial_mode="PRACTICE")
                self.buy_calls = 0
                self.digital_calls = 0

            def buy(self, amount, symbol, direction, duration_min):
                self.buy_calls += 1
                return False, None  # Upstream iqoptionapi 5s WS timeout shape

            def buy_digital_spot(self, symbol, amount, direction, duration_min):
                self.digital_calls += 1
                return False, None

            def get_positions(self, instrument_type):
                if instrument_type != "binary-option":
                    return True, {"positions": []}
                return True, {
                    "positions": [{
                        "active_id": 1,  # EURUSD without text 'active' field
                        "open_time_millisecond": int(time.time() * 1000),
                        "user_balance_id": 2,
                        "raw_event": {
                            "order_ids": [777123],
                            "dir": "call",
                            "buy_amount": 25.0,
                            "value": 1.0842,
                        },
                    }]
                }

        client = SplitTimeoutClient()
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2

        req = app.OrderRequest(
            symbol="EURUSD",
            direction="CALL",
            amount=25.0,
            expirySeconds=60,
            expectedMode="PRACTICE",
            idempotencyKey="idem-ms-active-id",
        )
        res = app.place_order(req, x_connector_token=None)
        self.assertEqual(client.buy_calls, 1)
        self.assertEqual(client.digital_calls, 0, "Must NEVER fall back to buy_digital_spot() when buy() timed out with (False, None)")
        self.assertTrue(res["accepted"])
        self.assertTrue(res.get("reconciledAfterTimeout"))
        self.assertEqual(res["brokerOrderId"], "777123")
        self.assertEqual(res["filledPrice"], 1.0842)

    def test_order_timeout_recovers_from_captured_ws_order_events(self):
        saved_modules = {k: sys.modules.get(k) for k in ("iqoptionapi", "iqoptionapi.global_value", "iqoptionapi.constants")}
        m_iq = ModuleType("iqoptionapi")
        m_gv = ModuleType("iqoptionapi.global_value")
        m_gv.balance_id = 2
        m_gv.check_websocket_if_connect = 1
        m_gv.ssl_Mutual_exclusion = False
        m_gv.ssl_Mutual_exclusion_write = False
        m_const = ModuleType("iqoptionapi.constants")
        m_const.ACTIVES = {"EURUSD": 1}
        sys.modules["iqoptionapi"] = m_iq
        sys.modules["iqoptionapi.global_value"] = m_gv
        sys.modules["iqoptionapi.constants"] = m_const

        practice_balances = [{"id": 2, "type": 4, "amount": 10000.0, "currency": "USD"}]

        class WsEventTimeoutClient(FakeIqClient):
            def __init__(self):
                super().__init__(initial_mode="PRACTICE")
                self.api = SimpleNamespace(
                    timesync=SimpleNamespace(server_timestamp=time.time()),
                    buy_multi_option={},
                    socket_option_opened={},
                    order_async={},
                    buy_id=None,
                    digital_option_placed_id=None,
                    balances_raw={"msg": list(practice_balances)},
                    profile=SimpleNamespace(
                        msg={
                            "balance_id": 2,
                            "balance_type": 4,
                            "currency": "USD",
                            "balances": list(practice_balances),
                        }
                    ),
                    get_balances=lambda: None,
                    _nt_profile_active_id=2,
                    _nt_profile_active_source="profile",
                    _nt_profile_active_at=time.time(),
                )

            def get_profile_answert(self):
                return self.api.profile.msg

            def buy(self, amount, symbol, direction, duration_min):
                app._process_ws_frame(self.api, {
                    "name": "option",
                    "request_id": "buy",
                    "status": 2000,
                    "msg": {
                        "id": 665544,
                        "active_id": 1,
                        "direction": "call",
                        "amount": 25.0,
                        "created_millisecond": int(time.time() * 1000),
                        "value": 1.0851,
                        "user_balance_id": 2,
                    },
                })
                return False, None

            def get_positions(self, instrument_type):
                return True, {"positions": []}

            def get_optioninfo_v2(self, count):
                return {"msg": {"open_options": [], "closed_options": []}}

        try:
            client = WsEventTimeoutClient()
            app._client = client
            app._broker_wallet_confirmed = True
            app._active_balance_id = 2

            req = app.OrderRequest(
                symbol="EURUSD",
                direction="CALL",
                amount=25.0,
                expirySeconds=60,
                expectedMode="PRACTICE",
                idempotencyKey="idem-ws-frame-recovery",
            )
            res = app.place_order(req, x_connector_token=None)
            self.assertTrue(res["accepted"])
            self.assertTrue(res.get("reconciledAfterTimeout"))
            self.assertEqual(res["brokerOrderId"], "665544")
            self.assertEqual(res["filledPrice"], 1.0851)
        finally:
            for k, orig in saved_modules.items():
                if orig is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = orig

    def test_order_timeout_recovers_open_options_from_get_optioninfo_v2(self):
        class OpenOptionHistoryClient(FakeIqClient):
            def buy(self, amount, symbol, direction, duration_min):
                raise TimeoutError("WS timeout")

            def get_positions(self, instrument_type):
                return True, {"positions": []}

            def get_optioninfo_v2(self, count):
                return {
                    "msg": {
                        "open_options": [{
                            "id": 554433,
                            "active_id": 1,
                            "direction": "call",
                            "amount": 25.0,
                            "created_millisecond": int(time.time() * 1000),
                            "value": 1.0861,
                        }],
                        "closed_options": [],
                    }
                }

        client = OpenOptionHistoryClient(initial_mode="PRACTICE")
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2

        req = app.OrderRequest(
            symbol="EURUSD",
            direction="CALL",
            amount=25.0,
            expirySeconds=60,
            expectedMode="PRACTICE",
            idempotencyKey="idem-open-options-v2",
        )
        res = app.place_order(req, x_connector_token=None)
        self.assertTrue(res["accepted"])
        self.assertEqual(res["brokerOrderId"], "554433")

    def test_pending_reconciliation_blocks_duplicate_retry_and_recovers_delayed_settlement(self):
        class DelayedSettlementClient(FakeIqClient):
            def __init__(self):
                super().__init__(initial_mode="PRACTICE")
                self.buy_calls = 0
                self.settled_visible = False

            def buy(self, amount, symbol, direction, duration_min):
                self.buy_calls += 1
                return False, None

            def get_positions(self, instrument_type):
                return True, {"positions": []}

            def get_optioninfo_v2(self, count):
                if not self.settled_visible:
                    return {"msg": {"open_options": [], "closed_options": []}}
                return {
                    "msg": {
                        "open_options": [],
                        "closed_options": [{
                            "id": 443322,
                            "active_id": 1,
                            "direction": "call",
                            "amount": 25.0,
                            "win_amount": 46.25,
                            "win": "win",
                            "value": 1.0871,
                            "created": int(time.time()),
                        }],
                    }
                }

        client = DelayedSettlementClient()
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2

        req = app.OrderRequest(
            symbol="EURUSD",
            direction="CALL",
            amount=25.0,
            expirySeconds=60,
            expectedMode="PRACTICE",
            idempotencyKey="idem-delayed-pending-1",
        )
        first = app.place_order(req, x_connector_token=None)
        self.assertFalse(first["accepted"])
        self.assertEqual(first["status"], "PENDING_RECONCILIATION")
        self.assertIn("idem-delayed-pending-1", app._pending_reconciliations)

        # Replay with same idempotencyKey must NEVER re-submit buy() while unconfirmed
        replay = app.place_order(req, x_connector_token=None)
        self.assertEqual(client.buy_calls, 1)
        self.assertTrue(replay["duplicatePrevented"])
        self.assertFalse(replay["accepted"])
        self.assertEqual(replay["status"], "PENDING_RECONCILIATION")

        # Now broker confirms delayed trade in closed_options; read-only reconcile endpoint recovers it cleanly
        client.settled_visible = True
        rec = app.reconcile_pending_order(
            app.ReconcilePendingOrderRequest(
                symbol="EURUSD",
                direction="CALL",
                amount=25.0,
                submittedAt=first["submittedAt"],
                idempotencyKey="idem-delayed-pending-1",
                expectedMode="PRACTICE",
            ),
            x_connector_token=None,
        )
        self.assertTrue(rec["found"])
        self.assertEqual(rec["brokerOrderId"], "443322")
        self.assertEqual(rec["status"], "CLOSED")
        self.assertAlmostEqual(rec["realizedPnl"], 21.25)
        self.assertNotIn("idem-delayed-pending-1", app._pending_reconciliations)
        self.assertEqual(app._idempotency_index.get("idem-delayed-pending-1"), "443322")

    def test_reconciliation_does_not_block_health_busy_state(self):
        """Read-only reconciliation must not set busyOperation or flag health busy: true."""
        class SlowReconcileClient(FakeIqClient):
            def get_positions(self, instrument_type):
                time.sleep(0.05)
                return True, {"positions": []}
            def get_optioninfo_v2(self, count):
                return {"msg": {"open_options": [], "closed_options": []}}

        client = SlowReconcileClient(initial_mode="PRACTICE")
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2

        h = asyncio.run(app.health(mode=None, x_iq_mode="AUTO"))
        self.assertFalse(h["busy"])
        self.assertIsNone(h["busyOperation"])

    def _with_patched_iqoptionapi(self, fn):
        module_names = [
            "requests",
            "iqoptionapi",
            "iqoptionapi.global_value",
            "iqoptionapi.constants",
            "iqoptionapi.api",
            "iqoptionapi.stable_api",
            "iqoptionapi.ws",
            "iqoptionapi.ws.client",
        ]
        saved_modules = {name: sys.modules.get(name) for name in module_names}
        orig_patched = app._iqoptionapi_patched
        app._iqoptionapi_patched = False
        try:
            m_req = ModuleType("requests")
            m_req.utils = type("U", (), {"add_dict_to_cookiejar": staticmethod(lambda *a, **k: None)})()
            m_iq = ModuleType("iqoptionapi")
            m_gv = ModuleType("iqoptionapi.global_value")
            m_gv.ssl_Mutual_exclusion = False
            m_gv.ssl_Mutual_exclusion_write = False
            m_gv.check_websocket_if_connect = 1
            m_gv.check_websocket_if_error = False
            m_gv.websocket_error_reason = None
            m_gv.SSID = None
            m_gv.balance_id = 2

            m_const = ModuleType("iqoptionapi.constants")
            m_const.ACTIVES = {"EURUSD": 1, "GBPUSD": 2}

            class StubWebsocketClient:
                def __init__(self, api=None):
                    self.api = api

                def on_message(self, message):
                    # Simulate upstream iqoptionapi bug: stores buy_multi_option but NEVER sets self.api.result!
                    data = json.loads(message)
                    if data.get("name") == "option":
                        self.api.buy_multi_option[str(data.get("request_id"))] = data.get("msg")

            class StubIQOptionAPI:
                def __init__(self, *args, **kwargs):
                    self.session = type("S", (), {"request": lambda *_a, **_k: None})()
                    self.buy_multi_option = {}
                    self.buy_successful = None
                    self.buy_id = None
                    self.result = None

            class StubIQOption:
                def connect(self):
                    return True, None

            m_api = ModuleType("iqoptionapi.api")
            m_api.IQOptionAPI = StubIQOptionAPI
            m_stable = ModuleType("iqoptionapi.stable_api")
            m_stable.IQ_Option = StubIQOption
            m_ws = ModuleType("iqoptionapi.ws")
            m_ws_client = ModuleType("iqoptionapi.ws.client")
            m_ws_client.WebsocketClient = StubWebsocketClient

            sys.modules["requests"] = m_req
            sys.modules["iqoptionapi"] = m_iq
            sys.modules["iqoptionapi.global_value"] = m_gv
            sys.modules["iqoptionapi.constants"] = m_const
            sys.modules["iqoptionapi.api"] = m_api
            sys.modules["iqoptionapi.stable_api"] = m_stable
            sys.modules["iqoptionapi.ws"] = m_ws
            sys.modules["iqoptionapi.ws.client"] = m_ws_client

            app._patch_iqoptionapi()
            fn(StubIQOption, StubWebsocketClient, StubIQOptionAPI)
        finally:
            app._iqoptionapi_patched = orig_patched
            for name, mod in saved_modules.items():
                if mod is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = mod

    def test_safe_stable_buy_immediate_ws_confirmation(self):
        """_safe_stable_buy and patched on_message must resolve (True, id) immediately when option frame arrives without 5s timeout."""
        def _run(StubIQOption, StubWebsocketClient, StubIQOptionAPI):
            api = StubIQOptionAPI()
            ws = StubWebsocketClient(api)

            def _buyv3(price, active, direction, duration, request_id):
                assert active == 1
                ws.on_message(json.dumps({
                    "name": "option",
                    "request_id": str(request_id),
                    "msg": {
                        "id": 887766,
                        "active_id": active,
                        "user_balance_id": 2,
                    },
                }))

            api.buyv3 = _buyv3

            class MockStable:
                def __init__(self, api_obj):
                    self.api = api_obj

            stable = MockStable(api)
            t0 = time.monotonic()
            ok, oid = StubIQOption.buy(stable, 25.0, "EURUSD", "call", 1)
            elapsed = time.monotonic() - t0
            self.assertTrue(ok)
            self.assertEqual(oid, 887766)
            self.assertTrue(api.result)
            self.assertEqual(api.buy_id, 887766)
            self.assertLess(elapsed, 1.0, f"Expected instant resolution, took {elapsed:.2f}s")

        self._with_patched_iqoptionapi(_run)

    def test_safe_stable_buy_immediate_broker_rejection(self):
        """_safe_stable_buy must return (False, msg) immediately when broker sends rejection message."""
        def _run(StubIQOption, StubWebsocketClient, StubIQOptionAPI):
            api = StubIQOptionAPI()
            ws = StubWebsocketClient(api)

            def _buyv3(price, active, direction, duration, request_id):
                ws.on_message(json.dumps({
                    "name": "option",
                    "request_id": str(request_id),
                    "msg": {
                        "message": "Asset is currently closed for trading",
                    },
                }))

            api.buyv3 = _buyv3

            class MockStable:
                def __init__(self, api_obj):
                    self.api = api_obj

            stable = MockStable(api)
            t0 = time.monotonic()
            ok, reason = StubIQOption.buy(stable, 25.0, "EURUSD", "call", 1)
            elapsed = time.monotonic() - t0
            self.assertFalse(ok)
            self.assertIn("Asset is currently closed", reason)
            self.assertLess(elapsed, 1.0)

        self._with_patched_iqoptionapi(_run)

    def test_pending_order_older_than_240s_reconciles_to_rejected(self):
        """Pending orders older than 240s with no broker record must resolve to REJECTED with verifiable evidence."""
        class AbsentClient(FakeIqClient):
            def get_positions(self, instrument_type):
                return True, {"positions": []}
            def get_optioninfo_v2(self, count):
                return {"msg": {"open_options": [], "closed_options": []}}

        client = AbsentClient(initial_mode="PRACTICE")
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2

        old_submit_ts = time.time() - 360.0  # 6 minutes ago
        old_submitted_iso = app._format_iso_utc(old_submit_ts)

        with app._state_lock:
            app._pending_reconciliations["stuck-order-1"] = {
                "idempotencyKey": "stuck-order-1",
                "symbol": "EURUSD",
                "direction": "CALL",
                "amount": 25.0,
                "expirySeconds": 60,
                "mode": "PRACTICE",
                "balanceId": "2",
                "submitTs": old_submit_ts,
                "submittedAt": old_submitted_iso,
            }

        rec = app.reconcile_pending_order(
            app.ReconcilePendingOrderRequest(
                symbol="EURUSD",
                direction="CALL",
                amount=25.0,
                submittedAt=old_submitted_iso,
                idempotencyKey="stuck-order-1",
                expectedMode="PRACTICE",
            ),
            x_connector_token=None,
        )

        self.assertTrue(rec["found"])
        self.assertEqual(rec["status"], "REJECTED")
        self.assertIsNone(rec["brokerOrderId"])
        self.assertIn("No order record found on IQ Option", rec["note"])
        self.assertNotIn("stuck-order-1", app._pending_reconciliations)
        self.assertEqual(app._idempotency_index.get("stuck-order-1"), "REJECTED")

        # Second reconciliation call immediately returns REJECTED from idempotency index
        rec2 = app.reconcile_pending_order(
            app.ReconcilePendingOrderRequest(
                symbol="EURUSD",
                direction="CALL",
                amount=25.0,
                submittedAt=old_submitted_iso,
                idempotencyKey="stuck-order-1",
                expectedMode="PRACTICE",
            ),
            x_connector_token=None,
        )
        self.assertTrue(rec2["found"])
        self.assertEqual(rec2["status"], "REJECTED")

    def test_ws_explicit_result_rejection_fails_409_not_pending_reconciliation(self):
        """When WS event buffer has an explicit rejection frame after submit, place_order must raise 409 rather than stay PENDING_RECONCILIATION."""
        class ExplicitRejectWsClient(FakeIqClient):
            def __init__(self, initial_mode="PRACTICE"):
                super().__init__(initial_mode=initial_mode)
                self.api = self._MakeApi()

            class _MakeApi:
                def __init__(self):
                    self.profile = type("P", (), {"msg": {"balance_id": 2, "balance_type": 4, "balances": [{"id": 2, "type": 4, "currency": "USD", "amount": 10000.0}]}})()
                    self.timesync = type("T", (), {"server_timestamp": time.time()})()
                    self.balances_raw = {"msg": self.profile.msg["balances"]}

            def get_profile_ansyc(self):
                return self.api.profile.msg

            def buy(self, amount, symbol, direction, duration_min):
                app._process_ws_frame(self.api, {
                    "name": "result",
                    "request_id": "buy",
                    "status": 4001,
                    "msg": {
                        "success": False,
                        "message": "Purchase time expired / asset closed",
                    },
                })
                return False, None

            def get_positions(self, instrument_type):
                return True, {"positions": []}

            def get_optioninfo_v2(self, count):
                return {"msg": {"open_options": [], "closed_options": []}}

        client = ExplicitRejectWsClient(initial_mode="PRACTICE")
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2

        req = app.OrderRequest(
            symbol="EURUSD",
            direction="CALL",
            amount=25.0,
            expirySeconds=60,
            expectedMode="PRACTICE",
            idempotencyKey="idem-explicit-ws-rej-1",
        )
        with self.assertRaises(app.HTTPException) as ctx:
            app.place_order(req, x_connector_token=None)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertIn("Purchase time expired / asset closed", str(ctx.exception.detail))
        self.assertNotIn("idem-explicit-ws-rej-1", app._pending_reconciliations)

    def test_safe_on_message_captures_buyComplete_nested_id(self):
        """Patched WebsocketClient.on_message must extract nested result.id from buyComplete frames immediately."""
        def _run(StubIQOption, StubWebsocketClient, StubIQOptionAPI):
            api = StubIQOptionAPI()
            ws = StubWebsocketClient(api)
            ws.on_message(json.dumps({
                "name": "buyComplete",
                "request_id": "buy",
                "msg": {
                    "isSuccessful": True,
                    "result": {"id": 994411},
                },
            }))
            self.assertTrue(api.result)
            self.assertEqual(api.buy_id, 994411)
            self.assertEqual(api.buy_multi_option["buy"]["result"]["id"], 994411)

        self._with_patched_iqoptionapi(_run)

    def test_assets_returns_complete_catalogue_and_order_validation_blocks_closed_or_absent_symbols(self):
        """GET /assets returns full >200-instrument catalogue across buckets; /order/validate and /order block closed/absent instruments."""
        class CatalogueClient(FakeIqClient):
            def __init__(self, initial_mode="PRACTICE"):
                super().__init__(initial_mode=initial_mode)
                self._catalogue = {
                    "binary": {f"FXPAIR{i:03d}": {"open": (i % 3 != 0)} for i in range(90)},
                    "turbo": {"EURUSD": {"open": True}, "GBPUSD": {"open": True}},
                    "digital": {"EURUSD-OTC": {"open": False, "suspended": True}, "USDJPY": {"open": True}},
                    "forex": {f"EXTFX{i:03d}": {"open": True} for i in range(60)},
                    "crypto": {"BTCUSD": {"open": True}, "ETHUSD": {"open": False}},
                    "cfd": {"US500": {"open": True}, "NAS100": {"open": True}},
                    "stocks": {f"STK{i:03d}": {"open": (i % 2 == 0)} for i in range(60)},
                    "commodities": {"XAUUSD": {"open": True}, "XAGUSD": {"open": False}},
                }
                self._catalogue["binary"]["EURUSD"] = {"open": True}
                self._catalogue["binary"]["AUDUSD"] = {"open": False}

            def get_all_open_time(self):
                return self._catalogue

        client = CatalogueClient(initial_mode="PRACTICE")
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2

        full_cat = app.assets(include_closed=True, x_connector_token=None)
        self.assertGreater(full_cat["count"], 200)
        self.assertGreater(full_cat["openCount"], 0)
        self.assertGreater(full_cat["closedCount"], 0)
        for expected_bucket in ("binary", "turbo", "digital", "forex", "crypto", "cfd", "stocks", "commodities"):
            self.assertIn(expected_bucket, full_cat["categories"])

        suspended_entry = next(
            (a for a in full_cat["assets"] if a["symbol"] == "EURUSD-OTC" and a["category"] == "digital"),
            None,
        )
        self.assertIsNotNone(suspended_entry)
        self.assertFalse(suspended_entry["open"])
        self.assertEqual(suspended_entry["status"], "SUSPENDED")

        # Validate OPEN symbol passes
        val_open = app.validate_order(
            app.OrderRequest(
                symbol="EURUSD",
                direction="CALL",
                amount=15.0,
                expirySeconds=60,
                expectedMode="PRACTICE",
                idempotencyKey="val-open-eurusd",
            ),
            x_connector_token=None,
        )
        self.assertTrue(val_open["valid"])
        self.assertEqual(val_open["mappedSymbol"], "EURUSD")

        # Validate CLOSED symbol fails without throwing and provides actual reason
        val_closed = app.validate_order(
            app.OrderRequest(
                symbol="AUDUSD",
                direction="CALL",
                amount=15.0,
                expirySeconds=60,
                expectedMode="PRACTICE",
                idempotencyKey="val-closed-audusd",
            ),
            x_connector_token=None,
        )
        self.assertFalse(val_closed["valid"])
        self.assertIn("CLOSED", val_closed["reason"])

        # Validate SUSPENDED symbol fails
        val_susp = app.validate_order(
            app.OrderRequest(
                symbol="EURUSD-OTC",
                direction="PUT",
                amount=15.0,
                expirySeconds=60,
                expectedMode="PRACTICE",
                idempotencyKey="val-susp-otc",
            ),
            x_connector_token=None,
        )
        self.assertFalse(val_susp["valid"])
        self.assertIn("suspended", val_susp["reason"].lower())

        # Validate absent symbol fails
        val_missing = app.validate_order(
            app.OrderRequest(
                symbol="NOSUCHASSET",
                direction="CALL",
                amount=15.0,
                expirySeconds=60,
                expectedMode="PRACTICE",
                idempotencyKey="val-absent-1",
            ),
            x_connector_token=None,
        )
        self.assertFalse(val_missing["valid"])
        self.assertIn("unavailable", val_missing["reason"].lower())

        # place_order on CLOSED or absent symbol raises 409 before ever calling client.buy
        with self.assertRaises(app.HTTPException) as ctx_closed:
            app.place_order(
                app.OrderRequest(
                    symbol="AUDUSD",
                    direction="CALL",
                    amount=15.0,
                    expirySeconds=60,
                    expectedMode="PRACTICE",
                    idempotencyKey="order-closed-audusd",
                ),
                x_connector_token=None,
            )
        self.assertEqual(ctx_closed.exception.status_code, 409)
        self.assertIn("CLOSED", str(ctx_closed.exception.detail))
        self.assertEqual(len(client.buy_calls), 0)

        with self.assertRaises(app.HTTPException) as ctx_missing:
            app.place_order(
                app.OrderRequest(
                    symbol="NOSUCHASSET",
                    direction="PUT",
                    amount=15.0,
                    expirySeconds=60,
                    expectedMode="PRACTICE",
                    idempotencyKey="order-absent-1",
                ),
                x_connector_token=None,
            )
        self.assertEqual(ctx_missing.exception.status_code, 409)
        self.assertIn("unavailable", str(ctx_missing.exception.detail).lower())
        self.assertEqual(len(client.buy_calls), 0)

    def test_assets_retries_transient_failure_and_caches_per_session(self):
        """GET /assets recovers from transient get_all_open_time failure/empty dict, caches per session unless fresh=True, and raises 504 on persistent timeout."""
        class FlakyAssetsClient(FakeIqClient):
            def __init__(self, initial_mode="PRACTICE"):
                super().__init__(initial_mode=initial_mode)
                self.open_time_calls = 0
                self.mode = "retry_then_succeed"  # retry_then_succeed | persistent_timeout

            def get_all_open_time(self):
                self.open_time_calls += 1
                if self.mode == "persistent_timeout":
                    raise TimeoutError("upstream open_time stalled")
                if self.open_time_calls == 1:
                    return {}
                return {
                    "binary": {"EURUSD": {"open": True}, "GBPUSD": {"open": False}},
                    "crypto": {"BTCUSD": {"open": True}},
                }

        client = FlakyAssetsClient(initial_mode="PRACTICE")
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2
        app._invalidate_assets_cache()

        # First call returns empty on attempt 1, recovers cleanly on attempt 2
        res1 = app.assets(include_closed=True, fresh=False, x_connector_token=None)
        self.assertEqual(client.open_time_calls, 2)
        self.assertGreaterEqual(res1["count"], 3)
        self.assertTrue(any(a["symbol"] == "EURUSD" and a["open"] is True for a in res1["assets"]))
        self.assertTrue(any(a["symbol"] == "BTCUSD" and a["assetClass"] == "CRYPTO" for a in res1["assets"]))

        # Second call within session cache TTL reuses cached payload without hitting get_all_open_time
        res2 = app.assets(include_closed=True, fresh=False, x_connector_token=None)
        self.assertEqual(client.open_time_calls, 2)
        self.assertEqual(res2["count"], res1["count"])

        # Explicit fresh=True bypasses session cache
        res3 = app.assets(include_closed=True, fresh=True, x_connector_token=None)
        self.assertEqual(client.open_time_calls, 3)
        self.assertEqual(res3["count"], res1["count"])

        # Persistent timeout across retries raises 504 rather than silent empty list
        client.mode = "persistent_timeout"
        app._invalidate_assets_cache()
        with self.assertRaises(app.HTTPException) as ctx_504:
            app.assets(include_closed=True, fresh=True, x_connector_token=None)
        self.assertEqual(ctx_504.exception.status_code, 504)

    def test_safe_get_all_open_time_isolates_malformed_or_timed_out_buckets_without_502(self):
        """Missing keys (None/'turbo'), dotless symbols, and partial bucket timeouts must return healthy buckets without crashing HTTP 502."""
        def _run(StubIQOption, StubWebsocketClient, StubIQOptionAPI):
            class PartialApi(StubIQOptionAPI):
                def __init__(self):
                    super().__init__()
                    self.api_option_init_all_result_v2 = None
                    self.underlying_list_data = None
                    self.instruments = None
                    self.ws_alive = True

                def websocket_alive(self):
                    return self.ws_alive

                def get_api_option_init_all_v2(self):
                    # No "turbo" key, None entries, and dotless active names (would crash unpatched iqoptionapi with KeyError/IndexError)
                    self.api_option_init_all_result_v2 = {
                        "result": {
                            "binary": {
                                "actives": {
                                    "1": {"name": "front.EURUSD", "enabled": True, "suspended": False},
                                    "2": {"name": "GBPUSD-OTC", "enabled": True, "suspended": False},
                                    "3": None,
                                }
                            }
                        }
                    }

                def get_digital_underlying(self):
                    # Upstream rejects underlying-list with WS error status 4001 -> must not spin until timeout
                    ws.on_message(json.dumps({
                        "name": "underlying-list",
                        "status": 4001,
                        "msg": {"isSuccessful": False},
                    }))

                def get_instruments(self, inst_type):
                    if inst_type == "cfd":
                        raise RuntimeError("malformed cfd schema")
                    if inst_type == "forex":
                        self.instruments = {
                            "instruments": [
                                {"id": "fx.AUDUSD", "name": "AUDUSD", "enabled": True, "is_suspended": False, "schedule": [{"open": 0, "close": int(time.time()) + 3600}]},
                            ]
                        }
                    elif inst_type == "crypto":
                        self.instruments = {
                            "instruments": [
                                {"id": "cry.BTCUSD", "name": "front.BTCUSD", "enabled": True, "is_suspended": False, "schedule": [{"open": 0, "close": int(time.time()) + 3600}]},
                            ]
                        }

            api = PartialApi()
            ws = StubWebsocketClient(api)
            stable = type("S", (), {"api": api, "suspend": 0})()
            # Bind patched methods onto stable instance
            stable.get_all_init_v2 = lambda *a, **k: StubIQOption.get_all_init_v2(stable, *a, **k)
            stable.get_digital_underlying_list_data = lambda *a, **k: StubIQOption.get_digital_underlying_list_data(stable, *a, **k)
            stable.get_instruments = lambda *a, **k: StubIQOption.get_instruments(stable, *a, **k)
            stable.get_all_open_time = lambda *a, **k: StubIQOption.get_all_open_time(stable, *a, **k)

            open_time = stable.get_all_open_time()
            self.assertIn("binary", open_time)
            self.assertIn("EURUSD", open_time["binary"])
            self.assertIn("GBPUSD-OTC", open_time["binary"])
            self.assertIn("forex", open_time)
            self.assertIn("AUDUSD", open_time["forex"])
            self.assertIn("crypto", open_time)
            self.assertIn("BTCUSD", open_time["crypto"])
            self.assertNotIn("digital", open_time)
            self.assertNotIn("cfd", open_time)

            # Verify GET /assets builds full catalogue from the resilient _safe_get_all_open_time_impl without 502
            client = FakeIqClient(initial_mode="PRACTICE")
            client.get_all_open_time = stable.get_all_open_time
            app._client = client
            app._broker_wallet_confirmed = True
            app._active_balance_id = 2
            app._invalidate_assets_cache()

            cat = app.assets(include_closed=True, fresh=True, x_connector_token=None)
            self.assertGreaterEqual(cat["count"], 4)
            syms = {item["symbol"]: item for item in cat["assets"]}
            self.assertTrue(syms["EURUSD"]["open"])
            self.assertTrue(syms["AUDUSD"]["open"])
            self.assertEqual(syms["BTCUSD"]["assetClass"], "CRYPTO")

        self._with_patched_iqoptionapi(_run)

    def test_assets_returns_503_when_all_buckets_fail_with_ws_disconnect(self):
        """When WebSocket drops cleanly during catalogue retrieval across all buckets, /assets returns HTTP 503 rather than an unhandled 502 crash."""
        class DisconnectedAssetsClient(FakeIqClient):
            def get_all_open_time(self):
                raise ConnectionError("IQ Option WebSocket disconnected while retrieving market catalogue.")

        client = DisconnectedAssetsClient(initial_mode="PRACTICE")
        app._client = client
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2
        app._invalidate_assets_cache()

        with self.assertRaises(app.HTTPException) as ctx:
            app.assets(include_closed=True, fresh=True, x_connector_token=None)
        self.assertEqual(ctx.exception.status_code, 503)

    def test_assets_does_not_block_on_unrelated_lock_operations_and_coalesces_concurrent_calls(self):
        """GET /assets must never fail with 503 busy while _lock is held by /candles or /account, and 4 concurrent /assets callers must coalesce into 1 upstream call."""
        open_time_calls = []
        open_time_started = threading.Event()
        release_open_time = threading.Event()

        class ConcurrentAssetsClient(FakeIqClient):
            def get_all_open_time(self):
                open_time_calls.append(time.monotonic())
                open_time_started.set()
                release_open_time.wait(timeout=2.0)
                return {
                    "binary": {"EURUSD": {"open": True}, "GBPUSD": {"open": True}},
                    "crypto": {"BTCUSD": {"open": True}},
                }

        orig_lock_timeout = app._LOCK_ACQUIRE_TIMEOUT
        app._LOCK_ACQUIRE_TIMEOUT = 0.05
        app._client = ConcurrentAssetsClient(initial_mode="PRACTICE")
        app._confirmed_mode = "PRACTICE"
        app._mode_verified = True
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2
        app._invalidate_assets_cache()

        lock_acquired = threading.Event()
        release_lock = threading.Event()

        def hold_unrelated_lock():
            app._lock.acquire()
            try:
                lock_acquired.set()
                release_lock.wait(timeout=2.0)
            finally:
                app._lock.release()

        holder = threading.Thread(target=hold_unrelated_lock, daemon=True)
        holder.start()
        self.assertTrue(lock_acquired.wait(timeout=1.0))

        results = []
        errors = []

        def fetch_assets_worker(fresh_flag: bool):
            try:
                results.append(app.assets(include_closed=True, fresh=fresh_flag, x_connector_token=None))
            except BaseException as exc:
                errors.append(exc)

        try:
            # 1. Confirm unrelated operations (/candles) succeed concurrently without lock contention
            candle_res = app.candles(app.CandlesQuery(symbol="EURUSD", interval=60, count=2), x_iq_mode="PRACTICE", x_connector_token=None)
            self.assertIsInstance(candle_res, dict)
            self.assertIn("candles", candle_res)

            # 2. Launch 4 concurrent /assets requests while _lock is STILL held by unrelated work
            workers = [
                threading.Thread(target=fetch_assets_worker, args=(False,), daemon=True),
                threading.Thread(target=fetch_assets_worker, args=(False,), daemon=True),
                threading.Thread(target=fetch_assets_worker, args=(True,), daemon=True),
                threading.Thread(target=fetch_assets_worker, args=(False,), daemon=True),
            ]
            for w in workers:
                w.start()

            self.assertTrue(open_time_started.wait(timeout=1.0))
            time.sleep(0.12)  # Exceed _LOCK_ACQUIRE_TIMEOUT (0.05s) while all 4 workers wait cleanly on _inflight_assets
            release_open_time.set()
            for w in workers:
                w.join(timeout=2.5)

            self.assertEqual(errors, [])
            self.assertEqual(len(results), 4)
            self.assertEqual(len(open_time_calls), 1, "Concurrent /assets callers must coalesce into a single upstream call")
            for res in results:
                self.assertGreaterEqual(res["count"], 3)
                self.assertTrue(any(a["symbol"] == "EURUSD" and a["open"] is True for a in res["assets"]))
        finally:
            release_open_time.set()
            release_lock.set()
            holder.join(timeout=1.0)
            app._LOCK_ACQUIRE_TIMEOUT = orig_lock_timeout

    def test_assets_timeout_stays_within_single_budget_without_double_blocking(self):
        """Slow get_all_open_time that exceeds _ASSETS_TIMEOUT fails cleanly with HTTP 504 within one budget window (not 2x) and leaves /assets clean afterward."""
        release_blocker = threading.Event()

        class HangingAssetsClient(FakeIqClient):
            def get_all_open_time(self):
                release_blocker.wait(timeout=3.0)
                return {"binary": {"EURUSD": {"open": True}}}

        orig_assets_timeout = app._ASSETS_TIMEOUT
        app._ASSETS_TIMEOUT = 0.12
        app._client = HangingAssetsClient(initial_mode="PRACTICE")
        app._confirmed_mode = "PRACTICE"
        app._mode_verified = True
        app._broker_wallet_confirmed = True
        app._active_balance_id = 2
        app._invalidate_assets_cache()

        try:
            t0 = time.monotonic()
            with self.assertRaises(app.HTTPException) as ctx:
                app.assets(include_closed=True, fresh=True, x_connector_token=None)
            elapsed = time.monotonic() - t0
            self.assertEqual(ctx.exception.status_code, 504)
            self.assertLess(elapsed, 0.5, f"Timeout must not double-wait across retries (took {elapsed:.2f}s)")
            self.assertIsNone(app._inflight_assets)
        finally:
            release_blocker.set()
            app._ASSETS_TIMEOUT = orig_assets_timeout


if __name__ == "__main__":
    unittest.main()


