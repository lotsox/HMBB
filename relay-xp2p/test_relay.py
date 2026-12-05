"""Comprehensive unit + integration tests for the loopback XP2P relay.

Run with::

    python3 -m unittest discover -s relay-xp2p -v

The tests never load the arm64 ``.so``: a fake adapter drives synchronous and
delayed callbacks, disconnects and errors.  The HTTP tests use a real loopback
HTTP server and a real (fake) FLV upstream over TCP.
"""

from __future__ import annotations

import ctypes
import http.client
import io
import json
import logging
import os
import select
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from urllib.parse import urlencode

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import relay as relay_module  # noqa: E402
from relay import (  # noqa: E402
    MAX_BODY,
    NullAdapter,
    RECORD_DB_REMOTE_PATH,
    RelayHandler,
    build_upstream_path,
    make_server,
    parse_record_db,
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
import xp2p_native  # noqa: E402
from xp2p_native import (  # noqa: E402
    NullXp2pAdapter,
    Xp2pNativeError,
    Xp2pTimeoutError,
)

SECRET_TICKET = "SECRET_XP2P_TICKET_9f8e7d"
SECRET_CMD = "SECRET_CMD_PAYLOAD_=="
FLV_PATH = "ipc.flv?action=live&channel=0&quality=hd&user_args=demo"
PLAYBACK_PATH = "ipc.flv?action=playback&channel=1&start_time=1700000000&end_time=2"
# 2023-11-14T22:13:20Z -> 2023-11-15 06:13:20 at UTC+8.
TS_BASE = 1700000000
TS_UTC_MIDNIGHT_BEFORE = 1700006400 - 8 * 3600  # 2023-11-15T00:00:00+08:00


# ---------------------------------------------------------------------------
# Synthetic record.db builder
# ---------------------------------------------------------------------------


def build_record_db(
    *,
    minute_rows=(),
    events=(),
    include_video_1min=True,
    include_video_event=True,
    extra_ddl=(),
) -> bytes:
    """Serialise a synthetic record.db matching the on-device schema."""
    conn = sqlite3.connect(":memory:")
    try:
        if include_video_1min:
            # No PRIMARY KEY: the device table allows duplicate/out-of-order
            # timestamps and the parser must cope with them.
            conn.execute(
                "CREATE TABLE video_1min ("
                " timestamp,"
                " gm_zone,"
                " file_path TEXT)"
            )
            # Values are stored verbatim (untyped column) so garbage, NULL,
            # negative and numeric-string timestamps can be exercised.
            conn.executemany(
                "INSERT INTO video_1min (timestamp, gm_zone, file_path) VALUES (?, ?, ?)",
                [(ts, zone, f"{ts}.mp4") for ts, zone in minute_rows],
            )
        if include_video_event:
            conn.execute(
                "CREATE TABLE video_event ("
                " id INTEGER PRIMARY KEY AUTOINCREMENT,"
                " timestamp INTEGER,"
                " event_type TEXT,"
                " duration INTEGER,"
                " details TEXT)"
            )
            conn.executemany(
                "INSERT INTO video_event (timestamp, event_type, duration, details) "
                "VALUES (?, ?, ?, ?)",
                [tuple(ev) for ev in events],
            )
        for statement in extra_ddl:
            conn.execute(statement)
        conn.commit()
        return conn.serialize()
    finally:
        conn.close()


def rows_from_offsets(offsets, zone=8.0):
    """Minute rows at ``TS_BASE + offset`` seconds (one row per 60 s)."""
    return [(TS_BASE + int(off), zone) for off in offsets]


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
        self.download_calls: list[tuple[str, str, float]] = []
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
        # Download behaviour: bytes to return, exception to raise, delay.
        self.download_bytes: bytes | None = None
        self.download_error: Exception | None = None
        self.download_delay = 0.0
        self.download_started = threading.Event()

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

    def download_file(self, dev_id, remote_path, timeout_s=20.0,
                      max_bytes=32 * 1024 * 1024):
        with self.lock:
            self.download_calls.append((dev_id, remote_path, float(timeout_s)))
        self.download_started.set()
        if self.download_delay:
            time.sleep(self.download_delay)
        if self.download_error is not None:
            raise self.download_error
        return self.download_bytes if self.download_bytes is not None else b""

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

    def test_stream_path_accepts_playback(self):
        # /live must accept the SD-card playback request unchanged.
        self.assertEqual(validate_stream_path(PLAYBACK_PATH), PLAYBACK_PATH)
        self.assertEqual(
            validate_stream_path(
                "ipc.flv?action=playback&channel=0&start_time=1700000000&end_time=1700000060"
            ),
            "ipc.flv?action=playback&channel=0&start_time=1700000000&end_time=1700000060",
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
# record.db parsing
# ---------------------------------------------------------------------------


class ParseRecordDbTests(unittest.TestCase):
    maxDiff = None

    EMPTY = {"gmZone": 0.0, "dates": [], "segments": [], "events": [], "empty": True}

    def test_zero_bytes_is_empty(self):
        self.assertEqual(parse_record_db(b""), self.EMPTY)

    def test_non_sqlite_bytes_raise_value_error(self):
        for payload in (b"not a database", b"SQLite format 3\x00" + b"\x00" * 64,
                        b"", b"\x00" * 4096):
            if not payload:
                continue
            with self.subTest(len=len(payload)):
                with self.assertRaises(ValueError) as ctx:
                    parse_record_db(payload)
                self.assertEqual(str(ctx.exception), "invalid record.db")

    def test_truncated_valid_header_raises_value_error(self):
        # A real DB cut in half: the header is fine but the pages are gone.
        whole = build_record_db(minute_rows=rows_from_offsets([0]))
        with self.assertRaises(ValueError):
            parse_record_db(whole[: len(whole) // 2])

    def test_missing_video_1min_table_is_empty(self):
        db = build_record_db(include_video_1min=False, include_video_event=False)
        self.assertEqual(parse_record_db(db), self.EMPTY)

    def test_adjacent_minutes_merge_and_gaps_split(self):
        # 0,60,120 are consecutive (gap 0 <= 5); 600 is 539s after 120's end.
        db = build_record_db(minute_rows=rows_from_offsets([0, 60, 120, 600]))
        result = parse_record_db(db)
        self.assertEqual(
            result["segments"],
            [
                {"startTime": TS_BASE, "endTime": TS_BASE + 120 + 61},
                {"startTime": TS_BASE + 600, "endTime": TS_BASE + 661},
            ],
        )
        self.assertFalse(result["empty"])
        self.assertEqual(result["gmZone"], 8.0)

    def test_gap_of_exactly_five_seconds_merges_and_six_splits(self):
        # Row end = ts + 61, so ts+66 is gap 5 (merge) and ts+67 is gap 6 (split).
        db = build_record_db(minute_rows=rows_from_offsets([0, 66, 133]))
        result = parse_record_db(db)
        self.assertEqual(
            result["segments"],
            [
                {"startTime": TS_BASE, "endTime": TS_BASE + 127},
                {"startTime": TS_BASE + 133, "endTime": TS_BASE + 194},
            ],
        )
        db = build_record_db(minute_rows=rows_from_offsets([0, 67]))
        result = parse_record_db(db)
        self.assertEqual(len(result["segments"]), 2)

    def test_unsorted_and_duplicate_rows(self):
        rows = [
            (TS_BASE + 60, 8.0),
            (TS_BASE, 8.0),
            (TS_BASE, 8.0),  # duplicate
            (TS_BASE + 120, 8.0),
            (TS_BASE + 60, 8.0),  # duplicate, out of order
        ]
        result = parse_record_db(build_record_db(minute_rows=rows))
        self.assertEqual(
            result["segments"],
            [{"startTime": TS_BASE, "endTime": TS_BASE + 181}],
        )

    def test_invalid_timestamps_are_ignored(self):
        rows = [(0, 8.0), (-5, 8.0), (TS_BASE, 8.0), ("garbage", 8.0), (None, 8.0)]
        result = parse_record_db(build_record_db(minute_rows=rows))
        self.assertEqual(
            result["segments"],
            [{"startTime": TS_BASE, "endTime": TS_BASE + 61}],
        )

    def test_numeric_string_timestamps_are_coerced(self):
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE TABLE video_1min (timestamp TEXT, gm_zone TEXT)")
        conn.executemany(
            "INSERT INTO video_1min VALUES (?, ?)",
            [(str(TS_BASE), "8"), (str(TS_BASE + 60), "8")],
        )
        conn.commit()
        result = parse_record_db(conn.serialize())
        conn.close()
        self.assertEqual(
            result["segments"],
            [{"startTime": TS_BASE, "endTime": TS_BASE + 121}],
        )
        self.assertEqual(result["gmZone"], 8.0)

    def test_per_row_gm_zone_and_response_gm_zone_is_latest_row(self):
        # Rows alternate offsets; the latest row (by timestamp) wins for gmZone.
        rows = [(TS_BASE, -5.0), (TS_BASE + 60, 0.0), (TS_BASE + 120, 8.0)]
        result = parse_record_db(build_record_db(minute_rows=rows))
        self.assertEqual(result["gmZone"], 8.0)
        # Each row is rendered with its own offset, so all three local dates
        # (2023-11-14 @ -5, 2023-11-14 @ UTC, 2023-11-15 @ +8) appear.
        self.assertEqual(result["dates"], ["2023-11-15", "2023-11-14"])

    def test_default_gm_zone_is_zero_when_missing_or_null(self):
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE TABLE video_1min (timestamp INTEGER, gm_zone REAL)")
        conn.execute("INSERT INTO video_1min VALUES (?, NULL)", (TS_BASE,))
        conn.commit()
        result = parse_record_db(conn.serialize())
        conn.close()
        self.assertEqual(result["gmZone"], 0.0)
        self.assertEqual(result["dates"], ["2023-11-14"])

    def test_segment_crossing_midnight_lists_both_dates(self):
        # 2023-11-15 00:00 +08:00 is 2023-11-14T16:00:00Z.  A row starting one
        # minute before (UTC+8) ends at 00:01:01 local and spans two dates.
        row_ts = TS_UTC_MIDNIGHT_BEFORE - 60
        result = parse_record_db(build_record_db(minute_rows=[(row_ts, 8.0)]))
        self.assertEqual(
            result["segments"],
            [{"startTime": row_ts, "endTime": row_ts + 61}],
        )
        self.assertEqual(result["dates"], ["2023-11-15", "2023-11-14"])

    def test_dates_sorted_descending(self):
        rows = [(TS_BASE, 8.0), (TS_BASE + 3 * 86400, 8.0), (TS_BASE + 86400, 8.0)]
        result = parse_record_db(build_record_db(minute_rows=rows))
        self.assertEqual(result["dates"], sorted(result["dates"], reverse=True))
        self.assertEqual(len(result["dates"]), 3)

    def test_events_parsed_newest_first_with_clamped_duration(self):
        events = [
            (TS_BASE + 10, "motion", 15, "living room"),
            (TS_BASE + 5, "sound", 99, ""),
            (TS_BASE, "cry", -3, None),
            (TS_BASE - 1, "motion", None, "x"),
        ]
        result = parse_record_db(build_record_db(events=events))
        self.assertEqual(
            result["events"],
            [
                {"timestamp": TS_BASE + 10, "endTime": TS_BASE + 25,
                 "eventType": "motion", "duration": 15, "details": "living room"},
                {"timestamp": TS_BASE + 5, "endTime": TS_BASE + 35,
                 "eventType": "sound", "duration": 99, "details": ""},
                {"timestamp": TS_BASE, "endTime": TS_BASE,
                 "eventType": "cry", "duration": 0, "details": ""},
                {"timestamp": TS_BASE - 1, "endTime": TS_BASE - 1,
                 "eventType": "motion", "duration": 0, "details": "x"},
            ],
        )

    def test_events_limit(self):
        events = [(TS_BASE + i, "motion", 1, "") for i in range(25)]
        result = parse_record_db(build_record_db(events=events), max_events=10)
        self.assertEqual(len(result["events"]), 10)
        self.assertEqual(result["events"][0]["timestamp"], TS_BASE + 24)
        self.assertEqual(result["events"][-1]["timestamp"], TS_BASE + 15)

    def test_segments_cap(self):
        rows = rows_from_offsets([i * 120 for i in range(50)])  # 50 disjoint rows
        result = parse_record_db(build_record_db(minute_rows=rows), max_segments=7)
        self.assertEqual(len(result["segments"]), 7)

    def test_missing_video_event_table_is_tolerated(self):
        db = build_record_db(
            minute_rows=rows_from_offsets([0]), include_video_event=False
        )
        result = parse_record_db(db)
        self.assertEqual(result["events"], [])
        self.assertFalse(result["empty"])

    def test_events_only_still_not_empty(self):
        db = build_record_db(minute_rows=[], events=[(TS_BASE, "motion", 1, "")])
        result = parse_record_db(db)
        self.assertEqual(result["segments"], [])
        self.assertEqual(len(result["events"]), 1)
        self.assertFalse(result["empty"])

    def test_temp_file_is_removed(self):
        db = build_record_db(minute_rows=rows_from_offsets([0]))
        before = set(os.listdir(tempfile.gettempdir()))
        parse_record_db(db)
        after = set(os.listdir(tempfile.gettempdir()))
        self.assertEqual(
            {name for name in after - before if name.startswith("record-")}, set()
        )

    def test_temp_file_removed_on_corrupt_db(self):
        before = set(os.listdir(tempfile.gettempdir()))
        with self.assertRaises(ValueError):
            parse_record_db(b"garbage" * 100)
        after = set(os.listdir(tempfile.gettempdir()))
        self.assertEqual(
            {name for name in after - before if name.startswith("record-")}, set()
        )


# ---------------------------------------------------------------------------
# Native adapter download collector (fake CDLL, host-runnable)
# ---------------------------------------------------------------------------


class _FakeNativeFn:
    """Stand-in for a single ctypes function pointer attribute."""

    def __init__(self, owner, name):
        self._owner = owner
        self._name = name
        self.argtypes = None
        self.restype = None

    def __call__(self, *args):
        return self._owner.invoke(self._name, args)


class FakeNativeLib:
    """Minimal libiot_video_demo.so replacement for the download path.

    Function attributes are memoised so the ``argtypes``/``restype`` that
    ``_declare_prototypes`` assigns are retained and can be asserted on.
    """

    def __init__(self):
        self.calls: list[tuple[str, tuple]] = []
        self.recv_cb = None
        self.notify_cb = None
        self.on_start_recv = None  # callable(dev_id, params)
        self.stop_error: Exception | None = None
        self._fns: dict[str, _FakeNativeFn] = {}

    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        fn = self._fns.get(name)
        if fn is None:
            fn = _FakeNativeFn(self, name)
            self._fns[name] = fn
        return fn

    def invoke(self, name, args):
        self.calls.append((name, args))
        if name == "setUserCallbackToXp2p":
            self.recv_cb, self.notify_cb = args[0], args[1]
            return None
        if name == "startAvRecvService" and self.on_start_recv is not None:
            self.on_start_recv(args[0].decode(), args[1].decode())
        if name == "stopAvRecvService" and self.stop_error is not None:
            raise self.stop_error
        return 0

    def names(self):
        return [name for name, _ in self.calls]

    # -- helpers to drive the installed callbacks ------------------------------

    def recv(self, dev_id: str, chunk: bytes):
        buf = ctypes.create_string_buffer(chunk, max(1, len(chunk)))
        self.recv_cb(
            dev_id.encode(),
            ctypes.cast(buf, ctypes.POINTER(ctypes.c_ubyte)),
            len(chunk),
        )

    def notify(self, dev_id: str, code: int, detail: bytes = b""):
        self.notify_cb(dev_id.encode(), code, detail)


class NativeDownloadTests(unittest.TestCase):
    """Exercise NativeXp2pAdapter.download_file with a fake shared library."""

    REMOTE = "ipc.flv?action=download&channel=0&file_name=record.db&offset=0"

    def setUp(self):
        self.lib = FakeNativeLib()
        self._orig_cdll = xp2p_native.ctypes.CDLL
        self._orig_locate = xp2p_native.locate_so
        xp2p_native.ctypes.CDLL = lambda *a, **k: self.lib
        xp2p_native.locate_so = lambda explicit=None: "/fake/libiot_video_demo.so"
        self.adapter = xp2p_native.NativeXp2pAdapter()
        xp2p_native.ctypes.CDLL = self._orig_cdll
        xp2p_native.locate_so = self._orig_locate

    def test_prototypes_declared(self):
        # Exact C ABI from ABI.md §11 / §12.
        start = self.lib.startAvRecvService
        self.assertEqual(
            start.argtypes, [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_bool]
        )
        self.assertIsNone(start.restype)
        stop = self.lib.stopAvRecvService
        self.assertEqual(stop.argtypes, [ctypes.c_char_p, ctypes.c_void_p])
        self.assertIs(stop.restype, ctypes.c_int)
        # The real adapter also still declares the existing entry points.
        self.assertEqual(
            self.lib.postCommandRequestSync.restype, ctypes.c_int
        )
        self.assertIsNone(self.lib.stopService.restype)

    def test_download_concatenates_chunks_and_stops(self):
        chunks = [b"SQLite format 3\x00", b"\x10\x00" * 8, b"tail"]

        def start(dev_id, params):
            self.assertEqual(params, self.REMOTE)
            for chunk in chunks:
                self.lib.recv(dev_id, chunk)
            self.lib.notify(dev_id, 0, b"download_finish")

        self.lib.on_start_recv = start
        out = self.adapter.download_file("prod/cam", self.REMOTE, timeout_s=2.0)
        self.assertEqual(out, b"".join(chunks))
        stops = [args for name, args in self.lib.calls if name == "stopAvRecvService"]
        self.assertEqual(stops, [(b"prod/cam", None)])
        self.assertEqual(self.adapter._active_downloads, {})
        self.assertNotIn("prod/cam", self.adapter._active_downloads)

    def test_download_timeout_raises_and_stops(self):
        out = {}

        def run():
            try:
                out["result"] = self.adapter.download_file(
                    "prod/cam", self.REMOTE, timeout_s=0.15
                )
            except Exception as exc:  # noqa: BLE001
                out["error"] = exc

        thread = threading.Thread(target=run)
        thread.start()
        thread.join(2.0)
        self.assertIsInstance(out.get("error"), Xp2pTimeoutError)
        self.assertEqual(str(out["error"]), "file download timed out")
        stops = [args for name, args in self.lib.calls if name == "stopAvRecvService"]
        self.assertEqual(stops, [(b"prod/cam", None)])
        self.assertEqual(self.adapter._active_downloads, {})

    def test_download_aborts_on_disconnect(self):
        def start(dev_id, params):
            self.lib.recv(dev_id, b"partial")
            self.lib.notify(dev_id, 1003, b"")

        self.lib.on_start_recv = start
        with self.assertRaises(Xp2pNativeError) as ctx:
            self.adapter.download_file("prod/cam", self.REMOTE, timeout_s=2.0)
        self.assertIn("session disconnected during download (1003)", str(ctx.exception))
        self.assertEqual(self.adapter._active_downloads, {})

    def test_download_aborts_on_connect_failed(self):
        def start(dev_id, params):
            self.lib.notify(dev_id, 1005, b"failed")

        self.lib.on_start_recv = start
        with self.assertRaises(Xp2pNativeError) as ctx:
            self.adapter.download_file("prod/cam", self.REMOTE, timeout_s=2.0)
        self.assertIn("(1005)", str(ctx.exception))

    def test_download_exceeding_size_limit(self):
        def start(dev_id, params):
            self.lib.recv(dev_id, b"x" * 70000)

        self.lib.on_start_recv = start
        with self.assertRaises(Xp2pNativeError) as ctx:
            self.adapter.download_file("prod/cam", self.REMOTE, timeout_s=2.0,
                                       max_bytes=65536)
        self.assertEqual(str(ctx.exception), "download exceeded size limit")
        self.assertEqual(self.adapter._active_downloads, {})

    def test_chunks_for_unknown_device_are_dropped(self):
        def start(dev_id, params):
            # Noise for another device must not pollute our collector.
            self.lib.recv("prod/other", b"garbage")
            self.lib.recv(dev_id, b"ok")
            self.lib.notify(dev_id, 0, b"download_finish")

        self.lib.on_start_recv = start
        self.assertEqual(
            self.adapter.download_file("prod/cam", self.REMOTE, timeout_s=2.0), b"ok"
        )

    def test_zero_len_and_null_recv_are_ignored(self):
        def start(dev_id, params):
            self.lib.recv_cb(None, None, 0)
            self.lib.recv_cb(b"prod/cam", None, 10)
            self.lib.recv(dev_id, b"")
            self.lib.recv(dev_id, b"data")
            self.lib.notify(dev_id, 0, b"download_finish")

        self.lib.on_start_recv = start
        self.assertEqual(
            self.adapter.download_file("prod/cam", self.REMOTE, timeout_s=2.0), b"data"
        )

    def test_late_chunks_after_finish_are_dropped(self):
        def start(dev_id, params):
            self.lib.recv(dev_id, b"first")
            self.lib.notify(dev_id, 0, b"download_finish")
            # Same native thread keeps delivering after completion: ignored.
            self.lib.recv(dev_id, b"late")

        self.lib.on_start_recv = start
        self.assertEqual(
            self.adapter.download_file("prod/cam", self.REMOTE, timeout_s=2.0), b"first"
        )

    def test_notify_handler_still_receives_download_events(self):
        seen: list[tuple[str, int, str]] = []
        self.adapter.set_notify_handler(lambda d, c, det: seen.append((d, c, det)))

        def start(dev_id, params):
            self.lib.recv(dev_id, b"x")
            self.lib.notify(dev_id, 1004, b"")
            self.lib.notify(dev_id, 0, b"download_finish")

        self.lib.on_start_recv = start
        self.adapter.download_file("prod/cam", self.REMOTE, timeout_s=2.0)
        self.assertEqual(seen, [("prod/cam", 1004, ""), ("prod/cam", 0, "download_finish")])

    def test_per_device_lock_serialises_downloads(self):
        order: list[str] = []
        started = threading.Event()

        def start(dev_id, params):
            order.append("start")
            started.set()
            # Simulate a slow native transfer: finish a little later.
            threading.Timer(0.2, self.lib.notify, args=(dev_id, 0, b"download_finish")).start()

        self.lib.on_start_recv = start
        results: dict[str, object] = {}

        def run(name):
            try:
                results[name] = self.adapter.download_file("prod/cam", self.REMOTE, timeout_s=3.0)
            except Exception as exc:  # noqa: BLE001
                results[name] = exc

        t1 = threading.Thread(target=run, args=("a",))
        t2 = threading.Thread(target=run, args=("b",))
        t1.start()
        self.assertTrue(started.wait(1.0))
        t2.start()
        t1.join(3.0)
        t2.join(3.0)
        self.assertEqual(order, ["start", "start"])
        self.assertEqual(results, {"a": b"", "b": b""})
        # The second download must not have started before the first finished:
        # both completed, and each had its own stop call.
        stops = [name for name, _ in self.lib.calls if name == "stopAvRecvService"]
        self.assertEqual(len(stops), 2)

    def test_stop_failure_does_not_mask_result(self):
        self.lib.stop_error = RuntimeError("stop boom")

        def start(dev_id, params):
            self.lib.recv(dev_id, b"payload")
            self.lib.notify(dev_id, 0, b"download_finish")

        self.lib.on_start_recv = start
        self.assertEqual(
            self.adapter.download_file("prod/cam", self.REMOTE, timeout_s=2.0), b"payload"
        )

    def test_invalid_arguments(self):
        with self.assertRaises(ValueError):
            self.adapter.download_file("", self.REMOTE)
        with self.assertRaises(ValueError):
            self.adapter.download_file("prod/cam", "")
        with self.assertRaises(ValueError):
            self.adapter.download_file("prod/cam", self.REMOTE, timeout_s=0)
        with self.assertRaises(ValueError):
            self.adapter.download_file("prod/cam", self.REMOTE, max_bytes=0)

    def test_closed_adapter_rejects_download(self):
        self.adapter.close()
        with self.assertRaises(Xp2pNativeError):
            self.adapter.download_file("prod/cam", self.REMOTE)


class NullAdapterDownloadTests(unittest.TestCase):
    def test_null_adapters_raise_in_mock_mode(self):
        for adapter in (NullAdapter(), NullXp2pAdapter()):
            with self.subTest(adapter=type(adapter).__name__):
                with self.assertRaises(Xp2pNativeError) as ctx:
                    adapter.download_file("prod/cam", "ipc.flv?action=download")
                self.assertEqual(str(ctx.exception), "download_file unavailable in mock mode")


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

    def _records_path(self, **overrides):
        params = {
            "productId": "prod",
            "deviceName": "cam",
            "xp2pInfo": SECRET_TICKET,
        }
        params.update(overrides)
        return "/records?" + urlencode(params)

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

    # -- /records ----------------------------------------------------------

    def test_records_missing_params_400(self):
        status, _, body = self._request("GET", "/records")
        self.assertEqual(status, 400)
        self.assertIn("missing", json.loads(body)["error"])
        self.assertEqual(self.adapter.download_calls, [])

    def test_records_requires_each_param(self):
        for missing in ("productId", "deviceName", "xp2pInfo"):
            with self.subTest(missing=missing):
                status, _, body = self._request(
                    "GET", self._records_path(**{missing: ""})
                )
                self.assertEqual(status, 400)
                self.assertIn(missing, json.loads(body)["error"])
        self.assertEqual(self.adapter.download_calls, [])

    def test_records_downloads_with_lease_and_exact_remote_path(self):
        self.adapter.download_bytes = build_record_db(
            minute_rows=rows_from_offsets([0, 60, 600]),
            events=[(TS_BASE + 10, "motion", 15, "living room")],
        )
        status, headers, body = self._request("GET", self._records_path())
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "application/json; charset=utf-8")
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        payload = json.loads(body)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["segments"], [
            {"startTime": TS_BASE, "endTime": TS_BASE + 121},
            {"startTime": TS_BASE + 600, "endTime": TS_BASE + 661},
        ])
        self.assertEqual(payload["events"], [{
            "timestamp": TS_BASE + 10, "endTime": TS_BASE + 25,
            "eventType": "motion", "duration": 15, "details": "living room",
        }])
        self.assertEqual(payload["dates"], ["2023-11-15"])
        self.assertEqual(payload["gmZone"], 8.0)
        self.assertFalse(payload["empty"])
        self.assertEqual(set(payload), {"ok", "gmZone", "dates", "segments", "events", "empty"})
        # Exactly one download on the leased dev_id with the fixed record.db
        # request and the 20 s timeout.
        self.assertEqual(self.adapter.download_calls, [
            ("prod/cam", RECORD_DB_REMOTE_PATH, 20.0)
        ])
        self.assertEqual(RECORD_DB_REMOTE_PATH,
                         "ipc.flv?action=download&channel=0&file_name=record.db&offset=0")
        self.assertEqual(len(self.adapter.start_calls), 1)
        self.assertEqual(self.manager.active_lease_count(), 0)

    def test_records_empty_download_200(self):
        self.adapter.download_bytes = b""
        status, _, body = self._request("GET", self._records_path())
        self.assertEqual(status, 200)
        self.assertEqual(
            json.loads(body),
            {"ok": True, "empty": True, "dates": [], "segments": [], "events": [], "gmZone": 0.0},
        )
        self.assertEqual(self.manager.active_lease_count(), 0)

    def test_records_corrupt_bytes_502(self):
        self.adapter.download_bytes = b"this is definitely not a sqlite file" * 20
        status, _, body = self._request("GET", self._records_path())
        self.assertEqual(status, 502)
        payload = json.loads(body)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["code"], "invalid_record_db")
        self.assertEqual(payload["error"], "invalid record.db")
        self.assertEqual(self.manager.active_lease_count(), 0)

    def test_records_timeout_504(self):
        self.adapter.download_error = Xp2pTimeoutError("file download timed out")
        status, _, body = self._request("GET", self._records_path())
        self.assertEqual(status, 504)
        self.assertEqual(json.loads(body)["code"], "record_timeout")
        self.assertEqual(self.manager.active_lease_count(), 0)

    def test_records_ready_timeout_504(self):
        self.adapter.ready_mode = "never"
        status, _, body = self._request("GET", self._records_path())
        self.assertEqual(status, 504)
        self.assertEqual(json.loads(body)["code"], "ready_timeout")
        self.assertEqual(self.adapter.download_calls, [])
        self.assertEqual(self.manager.active_lease_count(), 0)

    def test_records_native_error_502(self):
        self.adapter.download_error = Xp2pNativeError("session disconnected during download (1003)")
        status, _, body = self._request("GET", self._records_path())
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["code"], "record_error")
        self.assertEqual(self.manager.active_lease_count(), 0)

    def test_records_size_limit_error_502(self):
        self.adapter.download_error = Xp2pNativeError("download exceeded size limit")
        status, _, body = self._request("GET", self._records_path())
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["code"], "record_error")

    def test_records_session_failed_502(self):
        self.adapter.ready_mode = "fail"
        status, _, body = self._request("GET", self._records_path())
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["code"], "p2p_failure")

    def test_records_shutting_down_503(self):
        # Mark closing without waiting for drains so the request is rejected.
        with self.manager._lock:
            self.manager._closing = True
        try:
            status, _, body = self._request("GET", self._records_path())
            self.assertEqual(status, 503)
            self.assertEqual(json.loads(body)["code"], "shutting_down")
        finally:
            with self.manager._lock:
                self.manager._closing = False

    def test_records_unexpected_exception_500(self):
        self.adapter.download_error = RuntimeError("kaboom")
        status, _, body = self._request("GET", self._records_path())
        self.assertEqual(status, 500)
        self.assertEqual(json.loads(body)["code"], "internal")
        self.assertNotIn(b"kaboom", body)
        self.assertEqual(self.manager.active_lease_count(), 0)

    def test_records_null_adapter_mock_mode_502(self):
        adapter = NullAdapter()
        manager = SessionManager(adapter, start_timeout=1.0, start_reaper=False)
        server = make_server("127.0.0.1", 0, adapter=adapter, manager=manager)
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        thread.start()
        try:
            status, _, body = self._request_on(
                server.server_address[1], "GET", self._records_path()
            )
            self.assertEqual(status, 502)
            self.assertEqual(json.loads(body)["code"], "record_error")
        finally:
            server.shutdown()
            server.server_close()
            manager.shutdown(drain_timeout=0.1, stop_timeout=1.0)
            thread.join(1.0)

    def test_records_reuses_ready_session_without_restart(self):
        self.adapter.download_bytes = b""
        self._request("GET", self._records_path())
        self._request("GET", self._records_path())
        self.assertEqual(len(self.adapter.start_calls), 1)
        self.assertEqual(len(self.adapter.download_calls), 2)

    def test_records_redacts_xp2p_info(self):
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        handler.setLevel(logging.DEBUG)
        logger = logging.getLogger("relay.http")
        old_level = logger.level
        logger.setLevel(logging.DEBUG)
        logger.addHandler(handler)
        try:
            # Success, a corrupt payload and a native failure: none may leak
            # the ticket into logs or response bodies.
            self.adapter.download_bytes = b""
            self._request("GET", self._records_path())
            self.adapter.download_bytes = b"not sqlite" * 50
            status, _, body = self._request("GET", self._records_path())
            self.assertEqual(status, 502)
            self.adapter.download_error = Xp2pTimeoutError("file download timed out")
            status, _, body2 = self._request("GET", self._records_path())
            self.assertEqual(status, 504)
            # A validation error must not echo the query string either.
            status, _, body3 = self._request("GET", self._records_path(deviceName=""))
            self.assertEqual(status, 400)
        finally:
            logger.removeHandler(handler)
            logger.setLevel(old_level)
        output = stream.getvalue()
        self.assertNotIn(SECRET_TICKET, output)
        for raw in (body, body2, body3):
            self.assertNotIn(SECRET_TICKET.encode(), raw)
        # Operational logging for the route still happened.
        self.assertIn("/records", output)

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
