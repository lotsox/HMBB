#!/usr/bin/env python3
"""Phone-free loopback relay for the XP2P HTTP-FLV + command bridge.

The server is intentionally bound to loopback only.  It matches the contract
used by ``gateway/src/media.ts``:

* ``GET  /health``  -> ``{"ok": true, "mode": "native"|"mock", "activeDevices": [...]}``
* ``GET  /live?productId=&deviceName=&xp2pInfo=&streamPath=``
* ``POST /command`` with ``{productId, deviceName, xp2pInfo, cmdPayload, rawCommand?}``

``xp2pInfo`` and ``cmdPayload`` are credentials/payloads: they are never logged
and never echoed in an error response.
"""

from __future__ import annotations

import argparse
import http.client
import json
import logging
import os
import re
import socket
import socketserver
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

from session_manager import (
    ReadyTimeout,
    SessionFailed,
    SessionManager,
    ShuttingDown,
)
from xp2p_native import (
    DEFAULT_COMMAND_TIMEOUT_US,
    DEFAULT_STUN_PATH,
    DEFAULT_STUN_PORT,
    NativeXp2pAdapter,
    Xp2pError,
    Xp2pNativeError,
    Xp2pTimeoutError,
    Xp2pAdapter,
)

log = logging.getLogger("relay.http")

RELAY_HOST_DEFAULT = "127.0.0.1"
RELAY_PORT_DEFAULT = 19001
MAX_BODY = 64 * 1024
STREAM_CHUNK = 16 * 1024
UPSTREAM_TIMEOUT = 15.0
MAX_CONCURRENCY = 64

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1"})
STREAM_PATH_PREFIX = "ipc.flv?"

_SAFE_STREAM_PATH_RE = re.compile(r"^ipc\.flv\?[A-Za-z0-9_.~%&=+:@/,\-?!$'()*;]*$")


# ---------------------------------------------------------------------------
# Validation helpers
# ---------------------------------------------------------------------------


def validate_relay_host(host: str) -> str:
    """Only literal loopback addresses may be bound."""
    if host not in LOOPBACK_HOSTS:
        raise ValueError(
            "RELAY_HOST must be a loopback address (127.0.0.1 or ::1)"
        )
    return host


def validate_stream_path(value: str) -> str:
    """Reject absolute URLs, traversal, CR/LF and any non-relative path."""
    if not value:
        raise ValueError("streamPath is empty")
    if not value.startswith(STREAM_PATH_PREFIX):
        raise ValueError("streamPath must start with 'ipc.flv?'")
    if len(value) > 2048:
        raise ValueError("streamPath is too long")
    if any(ch in value for ch in ("\r", "\n", "\t", "\\", "#")):
        raise ValueError("streamPath contains forbidden characters")
    if value.startswith("/") or "//" in value or "://" in value:
        raise ValueError("streamPath must be strictly relative")
    if ".." in value:
        raise ValueError("streamPath must not contain '..'")
    if not _SAFE_STREAM_PATH_RE.match(value):
        raise ValueError("streamPath contains unsupported characters")
    split = urlsplit(value)
    if split.scheme or split.netloc:
        raise ValueError("streamPath must not contain a scheme or host")
    # urlsplit("ipc.flv?x") -> path="ipc.flv", query="x"
    if split.path != "ipc.flv" or not split.query:
        raise ValueError("streamPath is malformed")
    return value


def validate_loopback_prefix(prefix: str) -> tuple[str, int, str]:
    """Validate the URL prefix returned by ``delegateHttpFlv``.

    Returns ``(host, port, path_prefix)``.  Anything that is not a plain
    loopback HTTP origin (no credentials, no fragment, no proxying) is
    rejected.
    """
    if not prefix or len(prefix) > 512:
        raise ValueError("delegate URL is empty or too long")
    if any(ch in prefix for ch in ("\r", "\n", "\t")):
        raise ValueError("delegate URL contains control characters")
    split = urlsplit(prefix)
    if split.scheme != "http":
        raise ValueError("delegate URL must use http")
    if split.username is not None or split.password is not None:
        raise ValueError("delegate URL must not contain credentials")
    if split.fragment:
        raise ValueError("delegate URL must not contain a fragment")
    host = split.hostname
    if host not in LOOPBACK_HOSTS:
        raise ValueError("delegate URL must point at loopback")
    try:
        port = split.port
    except ValueError as exc:
        raise ValueError("delegate URL has an invalid port") from exc
    if port is None or not (1 <= port <= 65535):
        raise ValueError("delegate URL has no valid port")
    path = split.path or "/"
    if not path.startswith("/"):
        raise ValueError("delegate URL path is not absolute")
    return host, port, path


def build_upstream_path(prefix_path: str, stream_path: str) -> str:
    """Join the delegate prefix path and the relative FLV path."""
    base = prefix_path or "/"
    if base.endswith("/"):
        return base + stream_path
    return base + "/" + stream_path


# ---------------------------------------------------------------------------
# Small mock adapter (health-only; explicit --mode mock)
# ---------------------------------------------------------------------------


class NullAdapter:
    """Explicit mock mode: starts sessions but has no native transport."""

    mode = "mock"

    def __init__(self) -> None:
        self._handler = None
        self.prepared = False

    def set_notify_handler(self, handler) -> None:
        self._handler = handler

    def prepare(self, stun_path=DEFAULT_STUN_PATH, stun_port=DEFAULT_STUN_PORT) -> None:
        self.prepared = True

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
    ) -> int:
        if self._handler is not None:
            self._handler(dev_id, 1004, "")
        return 0

    def set_device_xp2p_info(self, dev_id, xp2p_info) -> int:
        return 0

    def delegate_http_flv(self, dev_id: str) -> str:
        raise Xp2pNativeError("mock mode has no native FLV transport")

    def post_command_request_sync(self, dev_id: str, payload: bytes, timeout_us: int) -> str:
        raise Xp2pNativeError("mock mode has no native command transport")

    def stop_service(self, dev_id: str) -> None:
        return None

    def close(self) -> None:
        self._handler = None


# ---------------------------------------------------------------------------
# HTTP server
# ---------------------------------------------------------------------------


class BoundedThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def __init__(self, address, handler_cls, *, max_workers: int = MAX_CONCURRENCY):
        self._slots = threading.BoundedSemaphore(max_workers)
        self.stopping = threading.Event()
        self.manager: SessionManager | None = None
        self.adapter: Xp2pAdapter | None = None
        super().__init__(address, handler_cls)

    def process_request(self, request, client_address):
        if not self._slots.acquire(blocking=False):
            busy = b'{"ok":false,"error":"busy"}'
            try:
                request.sendall(
                    b"HTTP/1.1 503 Service Unavailable\r\n"
                    b"Content-Type: application/json\r\n"
                    b"Content-Length: " + str(len(busy)).encode() + b"\r\n"
                    b"Connection: close\r\n\r\n" + busy
                )
            except OSError:
                pass
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._slots.release()

    def server_close(self):
        self.stopping.set()
        super().server_close()


class RelayHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "hmbb-relay/1.0"
    sys_version = ""

    # -- logging / redaction ---------------------------------------------------

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
        # BaseHTTPRequestHandler folds the raw request line (including the
        # query string, which carries xp2pInfo) into this message.  Log only
        # the path instead.
        safe_path = urlsplit(self.path).path or "/"
        log.info("%s %s", self.command, safe_path)

    def log_request(self, code: Any = "-", size: Any = "-") -> None:
        safe_path = urlsplit(self.path).path or "/"
        log.info("%s %s %s", self.command, safe_path, code)

    # -- response helpers ------------------------------------------------------

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            self.close_connection = True

    def _error(self, status: int, message: str, code: str | None = None) -> None:
        payload: dict[str, Any] = {"ok": False, "error": message}
        if code:
            payload["code"] = code
        self._send_json(status, payload)

    # -- request parsing -------------------------------------------------------

    def _query_params(self) -> dict[str, str]:
        query = urlsplit(self.path).query
        parsed = parse_qs(query, keep_blank_values=True, strict_parsing=False)
        return {key: values[0] for key, values in parsed.items() if values}

    def _read_body(self) -> bytes | None:
        """Read a bounded JSON body, or return None after responding with an error."""
        transfer_encoding = self.headers.get("Transfer-Encoding")
        if transfer_encoding:
            self._error(
                HTTPStatus.LENGTH_REQUIRED,
                "Content-Length is required",
                "length_required",
            )
            return None
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            self._error(
                HTTPStatus.LENGTH_REQUIRED,
                "Content-Length is required",
                "length_required",
            )
            return None
        try:
            length = int(raw_length)
        except ValueError:
            self._error(HTTPStatus.BAD_REQUEST, "invalid Content-Length", "bad_request")
            return None
        if length < 0:
            self._error(HTTPStatus.BAD_REQUEST, "invalid Content-Length", "bad_request")
            return None
        if length > MAX_BODY:
            self._error(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                "request body too large",
                "body_too_large",
            )
            return None
        try:
            body = self.rfile.read(length)
        except (OSError, ValueError):
            self._error(HTTPStatus.BAD_REQUEST, "failed to read body", "bad_request")
            return None
        if len(body) != length:
            self._error(HTTPStatus.BAD_REQUEST, "truncated body", "bad_request")
            return None
        return body

    # -- dispatch --------------------------------------------------------------

    def do_GET(self) -> None:  # noqa: N802
        path = urlsplit(self.path).path
        if path == "/health":
            self._handle_health()
        elif path == "/live":
            self._handle_live()
        else:
            self._error(HTTPStatus.NOT_FOUND, "not found", "not_found")

    def do_POST(self) -> None:  # noqa: N802
        path = urlsplit(self.path).path
        if path == "/command":
            self._handle_command()
        else:
            self._error(HTTPStatus.NOT_FOUND, "not found", "not_found")

    def do_HEAD(self) -> None:  # noqa: N802
        self._error(HTTPStatus.METHOD_NOT_ALLOWED, "method not allowed", "method")

    # -- /health ---------------------------------------------------------------

    def _handle_health(self) -> None:
        manager = self.server.manager
        adapter = self.server.adapter
        if manager is None or adapter is None:  # pragma: no cover - wiring bug
            self._error(HTTPStatus.INTERNAL_SERVER_ERROR, "relay not initialised")
            return
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "mode": adapter.mode,
                "activeDevices": manager.active_devices(),
            },
        )

    # -- /live -----------------------------------------------------------------

    def _handle_live(self) -> None:
        params = self._query_params()
        required = ("productId", "deviceName", "xp2pInfo", "streamPath")
        missing = [name for name in required if not params.get(name)]
        if missing:
            self._error(
                HTTPStatus.BAD_REQUEST,
                "missing required query parameter(s): " + ", ".join(missing),
                "bad_request",
            )
            return
        try:
            stream_path = validate_stream_path(params["streamPath"])
        except ValueError as exc:
            # The message is static; never echo the submitted value.
            self._error(HTTPStatus.BAD_REQUEST, str(exc), "bad_stream_path")
            return

        manager: SessionManager = self.server.manager
        lease = None
        conn: http.client.HTTPConnection | None = None
        upstream = None
        headers_sent = False
        try:
            lease = manager.acquire_lease(
                params["productId"], params["deviceName"], params["xp2pInfo"]
            )
            prefix = self.server.adapter.delegate_http_flv(lease.dev_id)
            try:
                host, port, prefix_path = validate_loopback_prefix(prefix)
            except ValueError:
                self._error(
                    HTTPStatus.BAD_GATEWAY,
                    "P2P delegate returned a non-loopback or invalid URL",
                    "bad_delegate_url",
                )
                return

            upstream_path = build_upstream_path(prefix_path, stream_path)
            conn = http.client.HTTPConnection(host, port, timeout=UPSTREAM_TIMEOUT)
            conn.request(
                "GET",
                upstream_path,
                headers={"Accept": "video/x-flv,*/*", "User-Agent": "hmbb-relay/1.0"},
            )
            upstream = conn.getresponse()
            if upstream.status != 200:
                self._error(
                    HTTPStatus.BAD_GATEWAY,
                    "P2P FLV upstream returned an error",
                    "upstream_error",
                )
                return

            self.send_response(HTTPStatus.OK)
            headers_sent = True
            self.send_header("Content-Type", "video/x-flv")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            self.close_connection = True
            # A vanished downstream must not pin this thread forever.
            self.connection.settimeout(UPSTREAM_TIMEOUT)
            self.wfile.flush()

            stopping = self.server.stopping
            total_bytes = 0
            head_hex = ""
            end_reason = "eof"
            try:
                while not stopping.is_set():
                    chunk = upstream.read1(STREAM_CHUNK)
                    if not chunk:
                        break
                    if not head_hex:
                        head_hex = chunk[:32].hex()
                    total_bytes += len(chunk)
                    self.wfile.write(chunk)
                    self.wfile.flush()
                if stopping.is_set():
                    end_reason = "stopping"
            except (BrokenPipeError, ConnectionResetError):
                end_reason = "downstream_closed"
                raise
            except (OSError, http.client.HTTPException) as exc:
                end_reason = f"io_error:{type(exc).__name__}"
                raise
            finally:
                log.info(
                    "FLV stream finished: bytes=%d reason=%s head=%s",
                    total_bytes,
                    end_reason,
                    head_hex or "<empty>",
                )
        except ReadyTimeout:
            if not headers_sent:
                self._error(
                    HTTPStatus.GATEWAY_TIMEOUT,
                    "device session not ready",
                    "ready_timeout",
                )
        except ShuttingDown:
            if not headers_sent:
                self._error(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    "relay shutting down",
                    "shutting_down",
                )
        except (SessionFailed, Xp2pError):
            if not headers_sent:
                self._error(HTTPStatus.BAD_GATEWAY, "P2P failure", "p2p_failure")
        except (BrokenPipeError, ConnectionResetError):
            # Downstream went away; the finally block closes upstream at once.
            pass
        except (OSError, http.client.HTTPException):
            if not headers_sent:
                self._error(HTTPStatus.BAD_GATEWAY, "upstream unavailable", "upstream")
            else:
                log.debug("FLV stream ended after downstream/upstream reset")
        except Exception as exc:
            log.error("unhandled /live error (%s)", type(exc).__name__)
            if not headers_sent:
                self._error(
                    HTTPStatus.INTERNAL_SERVER_ERROR, "internal error", "internal"
                )
        finally:
            # Immediate cleanup on downstream disconnect or shutdown.
            if upstream is not None:
                try:
                    upstream.close()
                except Exception:
                    pass
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
            if lease is not None:
                lease.release()

    # -- /command --------------------------------------------------------------

    def _handle_command(self) -> None:
        content_type = (self.headers.get("Content-Type") or "").split(";", 1)[0]
        if content_type.strip().lower() != "application/json":
            self._error(
                HTTPStatus.UNSUPPORTED_MEDIA_TYPE,
                "Content-Type must be application/json",
                "bad_content_type",
            )
            return

        body = self._read_body()
        if body is None:
            return
        try:
            payload = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._error(HTTPStatus.BAD_REQUEST, "invalid JSON body", "bad_request")
            return
        if not isinstance(payload, dict):
            self._error(HTTPStatus.BAD_REQUEST, "JSON body must be an object", "bad_request")
            return

        required = ("productId", "deviceName", "xp2pInfo", "cmdPayload")
        missing = [name for name in required if not isinstance(payload.get(name), str)]
        if missing:
            self._error(
                HTTPStatus.BAD_REQUEST,
                "missing required field(s): " + ", ".join(missing),
                "bad_request",
            )
            return
        for name in required:
            if payload[name] == "":
                self._error(
                    HTTPStatus.BAD_REQUEST,
                    f"field '{name}' must not be empty",
                    "bad_request",
                )
                return

        timeout_us = payload.get("timeoutUs", self.server.manager.command_timeout_us)
        if not isinstance(timeout_us, int) or isinstance(timeout_us, bool):
            self._error(HTTPStatus.BAD_REQUEST, "timeoutUs must be an integer", "bad_request")
            return
        timeout_us = max(1_000, min(int(timeout_us), 120_000_000))

        cmd_payload = payload["cmdPayload"]
        # Encode once: byte length, not character length.
        payload_bytes = cmd_payload.encode("utf-8")
        if len(payload_bytes) > MAX_BODY:
            self._error(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                "cmdPayload too large",
                "body_too_large",
            )
            return

        manager: SessionManager = self.server.manager
        lease = None
        try:
            lease = manager.acquire_lease(
                payload["productId"], payload["deviceName"], payload["xp2pInfo"]
            )
            response = self.server.adapter.post_command_request_sync(
                lease.dev_id, payload_bytes, timeout_us
            )
            self._send_json(
                HTTPStatus.OK, {"ok": True, "response": response}
            )
        except Xp2pTimeoutError:
            self._error(
                HTTPStatus.GATEWAY_TIMEOUT, "command timed out", "command_timeout"
            )
        except Xp2pNativeError:
            self._error(HTTPStatus.BAD_GATEWAY, "native command failed", "command_error")
        except ReadyTimeout:
            self._error(
                HTTPStatus.GATEWAY_TIMEOUT,
                "device session not ready",
                "ready_timeout",
            )
        except ShuttingDown:
            self._error(
                HTTPStatus.SERVICE_UNAVAILABLE, "relay shutting down", "shutting_down"
            )
        except (SessionFailed, Xp2pError):
            self._error(HTTPStatus.BAD_GATEWAY, "P2P failure", "p2p_failure")
        except Exception as exc:
            log.error("unhandled /command error (%s)", type(exc).__name__)
            self._error(HTTPStatus.INTERNAL_SERVER_ERROR, "internal error", "internal")
        finally:
            if lease is not None:
                lease.release()


# ---------------------------------------------------------------------------
# Wiring
# ---------------------------------------------------------------------------


def make_server(
    host: str = RELAY_HOST_DEFAULT,
    port: int = RELAY_PORT_DEFAULT,
    *,
    adapter: Xp2pAdapter,
    manager: SessionManager,
    max_workers: int = MAX_CONCURRENCY,
) -> BoundedThreadingHTTPServer:
    validate_relay_host(host)
    if not (0 <= int(port) <= 65535):
        raise ValueError("RELAY_PORT out of range")

    if ":" in host:
        class _V6Server(BoundedThreadingHTTPServer):
            address_family = socket.AF_INET6

        server_cls = _V6Server
    else:
        server_cls = BoundedThreadingHTTPServer

    server = server_cls((host, int(port)), RelayHandler, max_workers=max_workers)
    server.manager = manager
    server.adapter = adapter
    return server


def build_native_adapter() -> NativeXp2pAdapter:
    adapter = NativeXp2pAdapter()
    try:
        # Native logs can contain the ticket; keep them off by default.
        if os.environ.get("XP2P_NATIVE_LOGS", "0") not in ("1", "true", "yes"):
            adapter.set_log_enable(False, False)
    except Exception:  # pragma: no cover - optional
        log.debug("setLogEnable failed", exc_info=True)
    return adapter


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="loopback XP2P relay")
    parser.add_argument(
        "--host",
        default=os.environ.get("RELAY_HOST", RELAY_HOST_DEFAULT),
        help="loopback bind address (127.0.0.1 or ::1)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("RELAY_PORT", RELAY_PORT_DEFAULT)),
    )
    parser.add_argument(
        "--mode",
        choices=("native", "mock"),
        default=os.environ.get("RELAY_MODE", "native"),
    )
    parser.add_argument(
        "--idle-timeout",
        type=float,
        default=float(os.environ.get("RELAY_IDLE_TIMEOUT", "300")),
    )
    parser.add_argument(
        "--start-timeout",
        type=float,
        default=float(os.environ.get("RELAY_START_TIMEOUT", "15")),
    )
    parser.add_argument(
        "--command-timeout-us",
        type=int,
        default=int(
            os.environ.get("RELAY_COMMAND_TIMEOUT_US", str(DEFAULT_COMMAND_TIMEOUT_US))
        ),
    )
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=os.environ.get("RELAY_LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stderr,
    )

    try:
        host = validate_relay_host(args.host)
    except ValueError as exc:
        print(f"relay: {exc}", file=sys.stderr)
        return 2

    if args.mode == "native":
        try:
            adapter: Xp2pAdapter = build_native_adapter()
        except Xp2pError as exc:
            print(f"relay: cannot load native XP2P library: {exc}", file=sys.stderr)
            return 3
    else:
        adapter = NullAdapter()

    manager = SessionManager(
        adapter,
        start_timeout=args.start_timeout,
        idle_timeout=args.idle_timeout,
        command_timeout_us=args.command_timeout_us,
        stun_path=os.environ.get("RELAY_STUN_PATH", DEFAULT_STUN_PATH),
        stun_port=int(os.environ.get("RELAY_STUN_PORT", str(DEFAULT_STUN_PORT))),
    )
    server = make_server(host, args.port, adapter=adapter, manager=manager)

    stop_event = threading.Event()

    def _request_stop(signum=None, frame=None):
        if stop_event.is_set():
            return
        stop_event.set()
        threading.Thread(target=server.shutdown, name="relay-shutdown", daemon=True).start()

    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(__import__("signal"), sig_name, None)
        if sig is not None:
            try:
                __import__("signal").signal(sig, _request_stop)
            except (ValueError, OSError):  # pragma: no cover - non-main thread
                pass

    bound = server.server_address
    log.info(
        "relay listening on http://%s:%s (mode=%s)",
        bound[0],
        bound[1],
        adapter.mode,
    )
    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        server.server_close()
        manager.shutdown()
        log.info("relay stopped")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
