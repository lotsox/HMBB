"""Comprehensive unit + integration tests for the loopback XP2P relay.

Run with::

    python3 -m unittest discover -s relay-xp2p -v

The tests never load the arm64 ``.so``: a fake adapter drives synchronous and
delayed callbacks, disconnects and errors.  The HTTP tests use a real loopback
HTTP server and a real (fake) FLV upstream over TCP.
"""

from __future__ import annotations

import http.client
import io
import json
import logging
import os
import select
import socket
import sys
import threading
import time
import unittest
from urllib.parse import urlencode

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from relay import (  # noqa: E402
    MAX_BODY,
    NullAdapter,
    RelayHandler,
    build_upstream_path,
    make_server,
    validate_loopback_prefix,
    validate_relay_host,
    validate_stream_path,
)
from session_manager import (  # noqa: E402
    ReadyTimeout,
    SessionFailed,
    SessionManager,
    ShuttingDown,
)
from xp2p_native import (  # noqa: E402
    Xp2pNativeError,
    Xp2pTimeoutError,
)

SECRET_TICKET = "SECRET_XP2P_TICKET_9f8e7d"
SECRET_CMD = "SECRET_CMD_PAYLOAD_=="
FLV_PATH = "ipc.flv?action=live&channel=0&quality=hd&user_args=demo"


# ---------------------------------------------------------------------------
# Fake adapter
# ---------------------------------------------------------------------------


class FakeAdapter:
    mode = "mock"

    def __init__(self) -> None:
        self.handler = None
        self.lock = threading.Lock()
        self.start_calls: list[dict] = []
        self.refresh_calls: list[tuple[str, str]] = []
        self.stop_calls: list[str] = []
        self.command_calls: list[tuple[str, bytes, int]] = []
        self.ready_mode = "sync"  # sync | delayed | never | fail
        self.delay = 0.15
        self.delegate_url = "http://127.0.0.1:1/"
        self.command_response = "ok"
        self.command_error: Exception | None = None
        self.command_delay = 0.0
        self.command_started = threading.Event()
        self.refresh_rc = 0
        self.start_rc = 0
        self.closed = False
        self.start_gate: threading.Event | None = None
        self.on_start = None

    # -- protocol ---------------------------------------------------------

    def set_notify_handler(self, handler):
        self.handler = handler

    def prepare(self, stun_path="/tmp/stun.txt", stun_port=20002):
        return None

    def start_service(
        self,
        dev_id,
        product_id,
        device_name,
        xp2p_info,
        *,
        app_type=0,
        cross_stun_turn=False,
        stun_port=20002,
    ):
        with self.lock:
            self.start_calls.append(
                {
                    "dev_id": dev_id,
                    "product_id": product_id,
                    "device_name": device_name,
                    "xp2p_info": xp2p_info,
                }
            )
        if self.start_gate is not None:
            self.start_gate.wait(5)
        if self.on_start is not None:
            self.on_start(dev_id)
        if self.start_rc != 0:
            return self.start_rc
        if self.ready_mode == "sync":
            self.emit(dev_id, 1004, "")
        elif self.ready_mode == "delayed":
            timer = threading.Timer(
                self.delay, self.emit, args=(dev_id, 1004, "")
            )
            timer.daemon = True
            timer.start()
        elif self.ready_mode == "fail":
            self.emit(dev_id, 1005, "failed")
        return 0

    def set_device_xp2p_info(self, dev_id, xp2p_info):
        with self.lock:
            self.refresh_calls.append((dev_id, xp2p_info))
        return self.refresh_rc

    def delegate_http_flv(self, dev_id):
        if self.closed:
            raise Xp2pNativeError("closed")
        return self.delegate_url

    def post_command_request_sync(self, dev_id, payload, timeout_us):
        with self.lock:
            self.command_calls.append((dev_id, payload, timeout_us))
        self.command_started.set()
        if self.command_delay:
            time.sleep(self.command_delay)
        if self.command_error is not None:
            raise self.command_error
        return self.command_response

    def stop_service(self, dev_id):
        with self.lock:
            self.stop_calls.append(dev_id)

    def close(self):
        self.closed = True
        self.handler = None

    def emit(self, dev_id, code, detail=""):
        handler = self.handler
        if handler is not None:
            handler(dev_id, code, detail)


# ---------------------------------------------------------------------------
# Fake FLV upstream
# ---------------------------------------------------------------------------


class FakeFlvUpstream:
    def __init__(
        self,
        chunks: list[bytes] | None = None,
        *,
        endless: bool = False,
        chunk_size: int = 16 * 1024,
    ):
        self.chunks = chunks or []
        self.endless = endless
        self.chunk_size = chunk_size
        self.requests: list[str] = []
        self.disconnected = threading.Event()
        self._stop = threading.Event()
        self._listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._listener.bind(("127.0.0.1", 0))
        self._listener.listen(8)
        self._listener.settimeout(0.2)
        self.port = self._listener.getsockname()[1]
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()

    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/"

    def _accept_loop(self):
        while not self._stop.is_set():
            try:
                conn, _ = self._listener.accept()
            except OSError:
                continue
            threading.Thread(
                target=self._handle, args=(conn,), daemon=True
            ).start()

    def _handle(self, conn: socket.socket):
        conn.settimeout(5.0)
        try:
            data = b""
            while b"\r\n\r\n" not in data and len(data) < 65536:
                part = conn.recv(4096)
                if not part:
                    return
                data += part
            first = data.split(b"\r\n", 1)[0].decode("latin-1")
            parts = first.split(" ")
            if len(parts) >= 2:
                self.requests.append(parts[1])
            conn.sendall(
                b"HTTP/1.0 200 OK\r\n"
                b"Content-Type: video/x-flv\r\n"
                b"Cache-Control: no-store\r\n"
                b"\r\n"
            )
            if self.endless:
                payload = b"FLV" + (b"Z" * (self.chunk_size - 3))
                while not self._stop.is_set():
                    try:
                        conn.sendall(payload)
                    except OSError:
                        self.disconnected.set()
                        return
                    readable, _, _ = select.select([conn], [], [], 0)
                    if readable:
                        try:
                            peek = conn.recv(1, socket.MSG_PEEK)
                        except OSError:
                            peek = b""
                        if not peek:
                            self.disconnected.set()
                            return
                    time.sleep(0.002)
            else:
                for chunk in self.chunks:
                    conn.sendall(chunk)
                    time.sleep(0.005)
        except OSError:
            self.disconnected.set()
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def close(self):
        self._stop.set()
        try:
            self._listener.close()
        except OSError:
            pass


# ---------------------------------------------------------------------------
# Session manager tests
# ---------------------------------------------------------------------------


class SessionManagerTests(unittest.TestCase):
    def make_manager(self, adapter=None, **kwargs) -> tuple[FakeAdapter, SessionManager]:
        adapter = adapter or FakeAdapter()
        defaults = dict(start_timeout=2.0, idle_timeout=60.0, start_reaper=False)
        defaults.update(kwargs)
        manager = SessionManager(adapter, **defaults)
        return adapter, manager

    def tearDown(self):
        manager = getattr(self, "_manager", None)
        if manager is not None:
            manager.shutdown(drain_timeout=0.2, stop_timeout=2.0)

    def test_dev_id_keying(self):
        self.assertEqual(SessionManager.make_dev_id("prod", "cam"), "prod/cam")

    def test_synchronous_ready(self):
        adapter, manager = self.make_manager()
        self._manager = manager
        lease = manager.acquire_lease("prod", "cam", "info-A")
        try:
            self.assertEqual(lease.dev_id, "prod/cam")
            self.assertEqual(manager.session_state("prod/cam"), "ready")
            self.assertEqual(len(adapter.start_calls), 1)
            self.assertEqual(manager.active_lease_count(), 1)
        finally:
            lease.release()
        self.assertEqual(manager.active_lease_count(), 0)

    def test_delayed_ready(self):
        adapter, manager = self.make_manager(start_timeout=2.0)
        self._manager = manager
        adapter.ready_mode = "delayed"
        adapter.delay = 0.2
        result = {}

        def run():
            result["lease"] = manager.acquire_lease("prod", "cam", "info-A")

        thread = threading.Thread(target=run)
        thread.start()
        thread.join(1.0)
        self.assertFalse(thread.is_alive(), "acquire did not wait for delayed ready")
        lease = result["lease"]
        self.assertEqual(manager.session_state("prod/cam"), "ready")
        lease.release()

    def test_disconnect_race_fails_acquire(self):
        adapter, manager = self.make_manager(start_timeout=0.5)
        self._manager = manager
        adapter.ready_mode = "fail"
        with self.assertRaises(SessionFailed):
            manager.acquire_lease("prod", "cam", "info-A")

    def test_disconnect_after_ready_forces_restart(self):
        adapter, manager = self.make_manager()
        self._manager = manager
        lease = manager.acquire_lease("prod", "cam", "info-A")
        adapter.emit("prod/cam", 1003, "gone")
        self.assertEqual(manager.session_state("prod/cam"), "failed")
        lease.release()
        lease2 = manager.acquire_lease("prod", "cam", "info-A")
        self.assertEqual(len(adapter.start_calls), 2)
        lease2.release()

    def test_restart_after_disconnect_with_active_lease_stops_stale_session(self):
        adapter, manager = self.make_manager()
        self._manager = manager
        lease_old = manager.acquire_lease("prod", "cam", "info-A")
        adapter.emit("prod/cam", 1003, "gone")
        # A new request restarts cleanly; the dead native session is stopped
        # before startService is called again.
        lease_new = manager.acquire_lease("prod", "cam", "info-B")
        try:
            self.assertEqual(len(adapter.start_calls), 2)
            self.assertEqual(adapter.stop_calls, ["prod/cam"])
            self.assertEqual(manager.session_state("prod/cam"), "ready")
        finally:
            lease_new.release()
            lease_old.release()
        self.assertEqual(manager.active_lease_count(), 0)

    def test_concurrent_start_coalescing(self):
        adapter, manager = self.make_manager(start_timeout=3.0)
        self._manager = manager
        adapter.ready_mode = "delayed"
        adapter.delay = 0.25
        barrier = threading.Barrier(8)
        leases: list = []
        errors: list = []

        def run():
            try:
                barrier.wait(2)
                lease = manager.acquire_lease("prod", "cam", "info-A")
                leases.append(lease)
            except Exception as exc:  # pragma: no cover - failure path
                errors.append(exc)

        threads = [threading.Thread(target=run) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(5)
        self.assertEqual(errors, [])
        self.assertEqual(len(leases), 8)
        self.assertEqual(len(adapter.start_calls), 1, "startService was not coalesced")
        self.assertEqual(manager.active_lease_count(), 8)
        for lease in leases:
            lease.release()
        self.assertEqual(manager.active_lease_count(), 0)

    def test_lease_protects_from_reaper(self):
        adapter, manager = self.make_manager(idle_timeout=0.05)
        self._manager = manager
        lease = manager.acquire_lease("prod", "cam", "info-A")
        time.sleep(0.08)
        self.assertEqual(manager.reap_once(), [])
        self.assertEqual(adapter.stop_calls, [])
        lease.release()
        time.sleep(0.08)
        self.assertEqual(manager.reap_once(), ["prod/cam"])
        self.assertEqual(adapter.stop_calls, ["prod/cam"])
        self.assertEqual(manager.active_devices(), [])

    def test_idle_reaper_runs_in_background(self):
        adapter, manager = self.make_manager(
            idle_timeout=0.05, reap_interval=0.02, start_reaper=True
        )
        self._manager = manager
        lease = manager.acquire_lease("prod", "cam", "info-A")
        lease.release()
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and not adapter.stop_calls:
            time.sleep(0.02)
        self.assertEqual(adapter.stop_calls, ["prod/cam"])

    def test_xp2p_info_refresh_in_place(self):
        adapter, manager = self.make_manager()
        self._manager = manager
        lease1 = manager.acquire_lease("prod", "cam", "info-A")
        lease1.release()
        lease2 = manager.acquire_lease("prod", "cam", "info-B")
        try:
            self.assertEqual(adapter.refresh_calls, [("prod/cam", "info-B")])
            self.assertEqual(len(adapter.start_calls), 1, "refresh must not restart")
            self.assertEqual(manager.session_state("prod/cam"), "ready")
        finally:
            lease2.release()

    def test_xp2p_info_refresh_while_lease_active(self):
        adapter, manager = self.make_manager()
        self._manager = manager
        lease_a = manager.acquire_lease("prod", "cam", "info-A")
        lease_b = manager.acquire_lease("prod", "cam", "info-B")
        try:
            self.assertEqual(adapter.refresh_calls, [("prod/cam", "info-B")])
            self.assertEqual(manager.active_lease_count(), 2)
            self.assertEqual(manager.session_state("prod/cam"), "ready")
        finally:
            lease_a.release()
            lease_b.release()

    def test_refresh_failure_while_active_is_reported(self):
        adapter, manager = self.make_manager()
        self._manager = manager
        lease_a = manager.acquire_lease("prod", "cam", "info-A")
        adapter.refresh_rc = -1
        try:
            with self.assertRaises(SessionFailed):
                manager.acquire_lease("prod", "cam", "info-B")
        finally:
            lease_a.release()

    def test_no_manager_lock_across_start_service(self):
        """A second thread must be able to query the manager during native start."""
        adapter, manager = self.make_manager()
        self._manager = manager
        probe_ok = threading.Event()
        probe_blocked = threading.Event()

        def probe():
            if manager.active_devices() is not None:
                probe_ok.set()

        def on_start(dev_id):
            thread = threading.Thread(target=probe)
            thread.start()
            if not probe_ok.wait(1.0):
                probe_blocked.set()
            thread.join(1.0)

        adapter.on_start = on_start
        lease = manager.acquire_lease("prod", "cam", "info-A")
        try:
            self.assertFalse(
                probe_blocked.is_set(), "manager lock was held across startService"
            )
            self.assertTrue(probe_ok.is_set())
        finally:
            lease.release()

    def test_start_timeout(self):
        adapter, manager = self.make_manager(start_timeout=0.2)
        self._manager = manager
        adapter.ready_mode = "never"
        started = time.monotonic()
        with self.assertRaises(ReadyTimeout):
            manager.acquire_lease("prod", "cam", "info-A")
        self.assertLess(time.monotonic() - started, 2.0)

    def test_shutdown_stops_sessions_and_rejects_new_work(self):
        adapter, manager = self.make_manager()
        self._manager = None  # shut down explicitly in the test
        lease = manager.acquire_lease("prod", "cam", "info-A")
        manager.shutdown(drain_timeout=0.1, stop_timeout=2.0)
        self.assertEqual(adapter.stop_calls, ["prod/cam"])
        with self.assertRaises(ShuttingDown):
            manager.acquire_lease("prod", "cam", "info-A")
        lease.release()  # idempotent, must not raise
        lease.release()

    def test_unknown_event_and_stale_events_are_ignored(self):
        adapter, manager = self.make_manager()
        self._manager = manager
        adapter.emit("prod/unknown", 1004, "")
        lease = manager.acquire_lease("prod", "cam", "info-A")
        adapter.emit("prod/cam", 4242, "")
        self.assertEqual(manager.session_state("prod/cam"), "ready")
        lease.release()


# ---------------------------------------------------------------------------
# Validation unit tests
# ---------------------------------------------------------------------------


class ValidationTests(unittest.TestCase):
    def test_stream_path_accepts_relative_flv(self):
        self.assertEqual(validate_stream_path(FLV_PATH), FLV_PATH)
        self.assertEqual(
            validate_stream_path("ipc.flv?action=live&user_args=p%2Fd"),
            "ipc.flv?action=live&user_args=p%2Fd",
        )

    def test_stream_path_rejects_bad_values(self):
        bad = [
            "",
            "/ipc.flv?x=1",
            "http://evil.example/ipc.flv?x=1",
            "https://evil.example/ipc.flv?x=1",
            "//evil.example/ipc.flv?x=1",
            "ipc.flv?../../etc/passwd",
            "../ipc.flv?x=1",
            "ipc.flv?x=1\r\nHost: evil",
            "ipc.flv?x=1\\foo",
            "ipc.flv?x=1#frag",
            "other.flv?x=1",
        ]
        for value in bad:
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    validate_stream_path(value)

    def test_loopback_prefix(self):
        self.assertEqual(
            validate_loopback_prefix("http://127.0.0.1:34567/"),
            ("127.0.0.1", 34567, "/"),
        )
        self.assertEqual(
            validate_loopback_prefix("http://[::1]:9000/base"),
            ("::1", 9000, "/base"),
        )

    def test_loopback_prefix_rejects_non_loopback(self):
        bad = [
            "http://evil.example:1234/",
            "http://127.0.0.1.evil.example:1234/",
            "https://127.0.0.1:1234/",
            "http://127.0.0.1/",
            "http://user:pass@127.0.0.1:1234/",
            "http://127.0.0.1:1234/#frag",
            "ftp://127.0.0.1:1234/",
            "http://10.0.0.2:1234/",
        ]
        for value in bad:
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    validate_loopback_prefix(value)

    def test_relay_host_rejects_non_loopback(self):
        for host in ("0.0.0.0", "192.168.1.10", "localhost", "::"):
            with self.subTest(host=host):
                with self.assertRaises(ValueError):
                    validate_relay_host(host)
        self.assertEqual(validate_relay_host("127.0.0.1"), "127.0.0.1")
        self.assertEqual(validate_relay_host("::1"), "::1")

    def test_build_upstream_path(self):
        self.assertEqual(
            build_upstream_path("/", "ipc.flv?a=1"), "/ipc.flv?a=1"
        )
        self.assertEqual(
            build_upstream_path("/base/", "ipc.flv?a=1"), "/base/ipc.flv?a=1"
        )
        self.assertEqual(
            build_upstream_path("/base", "ipc.flv?a=1"), "/base/ipc.flv?a=1"
        )


# ---------------------------------------------------------------------------
# HTTP integration tests
# ---------------------------------------------------------------------------


class RelayHttpTests(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        self.adapter = FakeAdapter()
        self.manager = SessionManager(
            self.adapter,
            start_timeout=2.0,
            idle_timeout=60.0,
            start_reaper=False,
        )
        self.server = make_server(
            "127.0.0.1", 0, adapter=self.adapter, manager=self.manager
        )
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.01},
            daemon=True,
        )
        self.thread.start()
        self.upstreams: list[FakeFlvUpstream] = []

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.manager.shutdown(drain_timeout=0.2, stop_timeout=2.0)
        for upstream in self.upstreams:
            upstream.close()
        self.thread.join(2.0)

    # -- helpers -----------------------------------------------------------

    def _conn(self, timeout=5.0):
        return http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)

    def _request_on(self, port, method, path, body=None, headers=None, timeout=5.0):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            conn.close()

    def _request(self, method, path, body=None, headers=None, timeout=5.0):
        conn = self._conn(timeout)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            data = response.read()
            return response.status, dict(response.getheaders()), data
        finally:
            conn.close()

    def _live_path(self, **overrides):
        params = {
            "productId": "prod",
            "deviceName": "cam",
            "xp2pInfo": SECRET_TICKET,
            "streamPath": FLV_PATH,
        }
        params.update(overrides)
        return "/live?" + urlencode(params)

    def _command_body(self, **overrides):
        payload = {
            "productId": "prod",
            "deviceName": "cam",
            "xp2pInfo": SECRET_TICKET,
            "cmdPayload": '{"action":"ping"}',
            "rawCommand": "raw ping",
        }
        payload.update(overrides)
        return json.dumps(payload).encode("utf-8")

    def _new_upstream(self, **kwargs) -> FakeFlvUpstream:
        upstream = FakeFlvUpstream(**kwargs)
        self.upstreams.append(upstream)
        self.adapter.delegate_url = upstream.url()
        return upstream

    # -- /health -----------------------------------------------------------

    def test_health(self):
        status, headers, body = self._request("GET", "/health")
        self.assertEqual(status, 200)
        payload = json.loads(body)
        self.assertEqual(payload, {"ok": True, "mode": "mock", "activeDevices": []})
        self.assertEqual(headers.get("Cache-Control"), "no-store")

    def test_health_lists_active_devices(self):
        lease = self.manager.acquire_lease("prod", "cam", SECRET_TICKET)
        try:
            status, _, body = self._request("GET", "/health")
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["activeDevices"], ["prod/cam"])
        finally:
            lease.release()

    def test_unknown_route_404(self):
        status, _, body = self._request("GET", "/nope")
        self.assertEqual(status, 404)
        self.assertFalse(json.loads(body)["ok"])

    # -- /live validation --------------------------------------------------

    def test_live_missing_params(self):
        status, _, body = self._request("GET", "/live")
        self.assertEqual(status, 400)
        self.assertIn("missing", json.loads(body)["error"])

    def test_live_requires_each_param(self):
        for missing in ("productId", "deviceName", "xp2pInfo", "streamPath"):
            with self.subTest(missing=missing):
                status, _, body = self._request(
                    "GET", self._live_path(**{missing: ""})
                )
                self.assertEqual(status, 400)
                self.assertIn(missing, json.loads(body)["error"])

    def test_live_rejects_traversal_and_absolute_paths(self):
        bad_paths = [
            "/ipc.flv?x=1",
            "http://evil.example/ipc.flv?x=1",
            "ipc.flv?../../etc/passwd",
            "ipc.flv?x=1\r\nX-Injected: 1",
            "../ipc.flv?x=1",
        ]
        for value in bad_paths:
            with self.subTest(value=value):
                status, _, body = self._request(
                    "GET", self._live_path(streamPath=value)
                )
                self.assertEqual(status, 400)
                self.assertFalse(json.loads(body)["ok"])

    def test_live_rejects_non_loopback_delegate(self):
        self.adapter.delegate_url = "http://evil.example:9000/"
        status, _, body = self._request("GET", self._live_path())
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["code"], "bad_delegate_url")
        self.assertEqual(self.manager.active_lease_count(), 0)

    def test_live_ready_timeout_504(self):
        self.adapter.ready_mode = "never"
        status, _, body = self._request("GET", self._live_path())
        self.assertEqual(status, 504)
        self.assertEqual(json.loads(body)["code"], "ready_timeout")
        self.assertEqual(self.manager.active_lease_count(), 0)

    # -- /live streaming ---------------------------------------------------

    def test_live_streams_flv_chunks(self):
        chunks = [
            b"FLV\x01\x05\x00\x00\x00\x09" + b"A" * 1000,
            b"B" * 4096,
            b"C" * 2000,
        ]
        upstream = self._new_upstream(chunks=chunks)
        conn = self._conn()
        try:
            conn.request("GET", self._live_path())
            response = conn.getresponse()
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader("Content-Type"), "video/x-flv")
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            data = response.read()
        finally:
            conn.close()
        self.assertEqual(data, b"".join(chunks))
        self.assertEqual(len(upstream.requests), 1)
        # The relative path was appended to the validated loopback prefix.
        self.assertTrue(upstream.requests[0].startswith("/ipc.flv?"))
        self.assertEqual(self.adapter.start_calls[0]["dev_id"], "prod/cam")
        deadline = time.monotonic() + 2
        while self.manager.active_lease_count() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(self.manager.active_lease_count(), 0)

    def test_live_downstream_disconnect_closes_upstream_and_releases_lease(self):
        upstream = self._new_upstream(endless=True, chunk_size=32768)
        conn = self._conn()
        conn.request("GET", self._live_path())
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        # Read just enough to prove streaming started, then hang up abruptly.
        self.assertTrue(response.read(2048))
        response.close()
        conn.close()

        self.assertTrue(
            upstream.disconnected.wait(5.0),
            "upstream socket was not closed after downstream disconnect",
        )
        deadline = time.monotonic() + 5
        while self.manager.active_lease_count() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(
            self.manager.active_lease_count(),
            0,
            "lease leaked after downstream disconnect",
        )

    def test_live_upstream_error_is_502(self):
        # Point at a closed port: connection refused.
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        self.adapter.delegate_url = f"http://127.0.0.1:{port}/"
        status, _, body = self._request("GET", self._live_path())
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["code"], "upstream")
        self.assertEqual(self.manager.active_lease_count(), 0)

    # -- /command ----------------------------------------------------------

    def test_command_forwards_bytes_and_returns_response(self):
        self.adapter.command_response = "ack-温度"
        cmd = '{"action":"set","value":"温度=23°C"}'
        body = self._command_body(cmdPayload=cmd)
        status, _, raw = self._request(
            "POST",
            "/command",
            body=body,
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        payload = json.loads(raw)
        self.assertEqual(payload, {"ok": True, "response": "ack-温度"})
        self.assertEqual(len(self.adapter.command_calls), 1)
        dev_id, received, timeout_us = self.adapter.command_calls[0]
        self.assertEqual(dev_id, "prod/cam")
        self.assertEqual(received, cmd.encode("utf-8"))
        self.assertEqual(len(received), len(cmd.encode("utf-8")))
        self.assertNotEqual(len(received), len(cmd))
        self.assertEqual(timeout_us, self.manager.command_timeout_us)
        self.assertEqual(self.manager.active_lease_count(), 0)

    def test_command_preserves_embedded_nul_bytes(self):
        cmd = "a\x00b"
        status, _, raw = self._request(
            "POST",
            "/command",
            body=self._command_body(cmdPayload=cmd),
            headers={"Content-Type": "application/json; charset=utf-8"},
        )
        self.assertEqual(status, 200)
        received = self.adapter.command_calls[0][1]
        self.assertEqual(received, b"a\x00b")
        self.assertEqual(len(received), 3)

    def test_command_timeout_504(self):
        self.adapter.command_error = Xp2pTimeoutError("native timeout")
        status, _, raw = self._request(
            "POST",
            "/command",
            body=self._command_body(),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 504)
        self.assertEqual(json.loads(raw)["code"], "command_timeout")
        self.assertEqual(self.manager.active_lease_count(), 0)

    def test_command_native_error_502(self):
        self.adapter.command_error = Xp2pNativeError("boom", code=-1)
        status, _, raw = self._request(
            "POST",
            "/command",
            body=self._command_body(),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(raw)["code"], "command_error")

    def test_command_requires_json_content_type(self):
        status, _, raw = self._request(
            "POST",
            "/command",
            body=self._command_body(),
            headers={"Content-Type": "text/plain"},
        )
        self.assertEqual(status, 415)

    def test_command_missing_fields_400(self):
        for missing in ("productId", "deviceName", "xp2pInfo", "cmdPayload"):
            with self.subTest(missing=missing):
                payload = json.loads(self._command_body())
                payload.pop(missing)
                status, _, raw = self._request(
                    "POST",
                    "/command",
                    body=json.dumps(payload).encode(),
                    headers={"Content-Type": "application/json"},
                )
                self.assertEqual(status, 400)
                self.assertIn(missing, json.loads(raw)["error"])

    def test_command_invalid_json_400(self):
        status, _, raw = self._request(
            "POST",
            "/command",
            body=b"{not json",
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 400)

    def test_command_body_cap_413(self):
        # Send headers only; the server must reject on Content-Length alone.
        request = (
            b"POST /command HTTP/1.1\r\n"
            b"Host: 127.0.0.1\r\n"
            b"Content-Type: application/json\r\n"
            b"Content-Length: " + str(MAX_BODY + 1).encode() + b"\r\n"
            b"Connection: close\r\n\r\n"
        )
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        try:
            sock.sendall(request)
            data = b""
            while True:
                part = sock.recv(4096)
                if not part:
                    break
                data += part
        finally:
            sock.close()
        self.assertTrue(data.startswith(b"HTTP/1.1 413"), data[:120])
        self.assertIn(b"body_too_large", data)

    def test_concurrency_cap_returns_503(self):
        self.adapter.command_delay = 0.6
        limited = make_server(
            "127.0.0.1",
            0,
            adapter=self.adapter,
            manager=self.manager,
            max_workers=1,
        )
        thread = threading.Thread(
            target=limited.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        thread.start()
        port = limited.server_address[1]
        results = []
        try:
            def first():
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    conn.request(
                        "POST",
                        "/command",
                        body=self._command_body(),
                        headers={"Content-Type": "application/json"},
                    )
                    response = conn.getresponse()
                    results.append((response.status, response.read()))
                finally:
                    conn.close()

            worker = threading.Thread(target=first)
            worker.start()
            self.assertTrue(self.adapter.command_started.wait(2.0))
            status, _, body = self._request_on(port, "POST", "/command",
                                               self._command_body(),
                                               {"Content-Type": "application/json"})
            self.assertEqual(status, 503)
            self.assertEqual(json.loads(body)["error"], "busy")
            worker.join(3.0)
            self.assertEqual(results[0][0], 200)
        finally:
            limited.shutdown()
            limited.server_close()
            thread.join(2.0)

    def test_command_missing_content_length_411(self):
        request = (
            b"POST /command HTTP/1.1\r\n"
            b"Host: 127.0.0.1\r\n"
            b"Content-Type: application/json\r\n"
            b"Connection: close\r\n\r\n"
        )
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        try:
            sock.sendall(request)
            data = sock.recv(4096)
        finally:
            sock.close()
        self.assertTrue(data.startswith(b"HTTP/1.1 411"), data[:120])

    # -- redaction ---------------------------------------------------------

    def test_logs_and_errors_redact_xp2p_info_and_cmd_payload(self):
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        handler.setLevel(logging.DEBUG)
        logger = logging.getLogger("relay.http")
        old_level = logger.level
        logger.setLevel(logging.DEBUG)
        logger.addHandler(handler)
        try:
            # A real /live request puts the ticket in the query string.
            self._new_upstream(chunks=[b"FLV" + b"x" * 100])
            self._request("GET", self._live_path())
            # A command error must not echo the payload.
            self.adapter.command_error = Xp2pNativeError("boom")
            status, _, raw = self._request(
                "POST",
                "/command",
                body=self._command_body(
                    xp2pInfo=SECRET_TICKET, cmdPayload=SECRET_CMD
                ),
                headers={"Content-Type": "application/json"},
            )
            self.assertEqual(status, 502)
        finally:
            logger.removeHandler(handler)
            logger.setLevel(old_level)

        output = stream.getvalue()
        for secret in (SECRET_TICKET, SECRET_CMD):
            self.assertNotIn(secret, output)
            self.assertNotIn(secret.encode(), raw)
        # Normal operational logging still happened.
        self.assertIn("/live", output)
        self.assertIn("/command", output)

    def test_error_messages_do_not_echo_query(self):
        status, _, raw = self._request(
            "GET", self._live_path(streamPath="http://evil.example/ipc.flv?x=1")
        )
        self.assertEqual(status, 400)
        self.assertNotIn(SECRET_TICKET.encode(), raw)
        self.assertNotIn(b"evil.example", raw)


# ---------------------------------------------------------------------------
# Mock-mode surface
# ---------------------------------------------------------------------------


class MockModeTests(unittest.TestCase):
    def test_null_adapter_health_only(self):
        adapter = NullAdapter()
        manager = SessionManager(adapter, start_timeout=1.0, start_reaper=False)
        server = make_server("127.0.0.1", 0, adapter=adapter, manager=manager)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            conn = http.client.HTTPConnection(
                "127.0.0.1", server.server_address[1], timeout=5
            )
            conn.request("GET", "/health")
            response = conn.getresponse()
            payload = json.loads(response.read())
            conn.close()
            self.assertEqual(payload["ok"], True)
            self.assertEqual(payload["mode"], "mock")
        finally:
            server.shutdown()
            server.server_close()
            manager.shutdown(drain_timeout=0.1, stop_timeout=1.0)
            thread.join(1.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
