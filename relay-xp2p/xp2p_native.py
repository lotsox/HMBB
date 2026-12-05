"""Raw ctypes bindings for the XP2P native library.

The prototypes here were verified by disassembling both the JNI bridge
(``libxnet-android.so``) and the real implementations
(``libiot_video_demo.so``).  See ``ABI.md`` next to this file for the evidence
and for the exact struct offsets / ownership rules.

This module never loads a library at import time.  Construct
:class:`NativeXp2pAdapter` only where the arm64 ``.so`` is available (the
``hmbb-bionic-python:arm64`` container), and use a fake adapter in host tests.

File downloads (``startAvRecvService`` / ``stopAvRecvService``) are
asynchronous at the C level: the body is streamed through the ``recv``
callback and completion is reported through the ``notify`` callback.
:class:`NativeXp2pAdapter` turns that into the synchronous
:meth:`NativeXp2pAdapter.download_file` call used by ``relay.py``.
"""

from __future__ import annotations

import ctypes
import logging
import os
import threading
from dataclasses import dataclass
from typing import Callable, Optional, Protocol, Sequence, runtime_checkable

log = logging.getLogger("relay.xp2p")

# ---------------------------------------------------------------------------
# Defaults / locations
# ---------------------------------------------------------------------------

SO_ENV = "XP2P_SO_PATH"
SO_CANDIDATES = (
    "/tmp/hmbb_xp2p_lib/libiot_video_demo.so",
    "/tmp/libiot_video_demo.so",
    "/tmp/hmbb_analysis/apk/lib/arm64-v8a/libiot_video_demo.so",
)

DEFAULT_STUN_PATH = "/tmp/stun.txt"
DEFAULT_STUN_PORT = 20002
DEFAULT_APP_PORT = 20002
DEFAULT_COMMAND_TIMEOUT_US = 5_000_000
DEFAULT_DOWNLOAD_TIMEOUT_S = 20.0
DEFAULT_DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024

# Completion marker reported through msg_handle when startAvRecvService has
# delivered the whole file (see ABI.md §11).
DOWNLOAD_FINISH_DETAIL = "download_finish"
# Session-level failure codes that abort an in-flight download.
DOWNLOAD_ABORT_EVENTS = frozenset({1003, 1005})


class Xp2pError(RuntimeError):
    """Base class for all native adapter failures."""


class Xp2pLoadError(Xp2pError):
    """The shared library could not be located or loaded."""


class Xp2pNativeError(Xp2pError):
    """A native function returned an error code or an unusable pointer."""

    def __init__(self, message: str, code: int | None = None):
        super().__init__(message)
        self.code = code


class Xp2pTimeoutError(Xp2pError):
    """A native synchronous command exceeded its timeout."""


class Xp2pNotReadyError(Xp2pError):
    """The session was not ready for the requested operation."""


# ---------------------------------------------------------------------------
# AppConfig (sizeof == 0x150, verified)
# ---------------------------------------------------------------------------


class AppConfig(ctypes.Structure):
    _fields_ = [
        ("server", ctypes.c_char * 256),  # +0x000
        ("ip", ctypes.c_char * 64),       # +0x100
        ("port", ctypes.c_int64),         # +0x140
        ("type", ctypes.c_int32),         # +0x148
        ("cross_stun_turn", ctypes.c_bool),  # +0x14c
        ("_pad", ctypes.c_ubyte * 3),     # +0x14d
    ]


# Fail loudly at import time if the layout ever drifts (it cannot: it is
# declared statically, but this catches accidental edits).
assert AppConfig.server.offset == 0x000
assert AppConfig.ip.offset == 0x100
assert AppConfig.port.offset == 0x140
assert AppConfig.type.offset == 0x148
assert AppConfig.cross_stun_turn.offset == 0x14C
assert ctypes.sizeof(AppConfig) == 0x150


# ---------------------------------------------------------------------------
# Callback types
# ---------------------------------------------------------------------------

RECV_CB = ctypes.CFUNCTYPE(
    None, ctypes.c_char_p, ctypes.POINTER(ctypes.c_ubyte), ctypes.c_int
)
NOTIFY_CB = ctypes.CFUNCTYPE(
    None, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p
)
DEVICE_CB = ctypes.CFUNCTYPE(
    ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_ubyte), ctypes.c_size_t
)

# The device-data callback is allowed to return a borrowed string.  Returning a
# pointer to this permanent NUL buffer is the safe "no data" answer.
_EMPTY_DEVICE_REPLY = ctypes.create_string_buffer(b"", 1)
_EMPTY_DEVICE_ADDR = ctypes.addressof(_EMPTY_DEVICE_REPLY)


def _decode_borrowed(ptr: int | None, *, what: str) -> str:
    """Copy a NUL-terminated native string immediately."""
    if not ptr:
        return ""
    try:
        raw = ctypes.string_at(ptr)
    except (ValueError, OSError) as exc:  # pragma: no cover - defensive
        raise Xp2pNativeError(f"{what}: unreadable native string") from exc
    return raw.decode("utf-8", errors="replace")


# ---------------------------------------------------------------------------
# Adapter protocol used by the session manager (fakeable in tests)
# ---------------------------------------------------------------------------


@runtime_checkable
class Xp2pAdapter(Protocol):
    mode: str

    def set_notify_handler(
        self, handler: Optional[Callable[[str, int, str], None]]
    ) -> None: ...

    def prepare(
        self, stun_path: str = DEFAULT_STUN_PATH, stun_port: int = DEFAULT_STUN_PORT
    ) -> None: ...

    def start_service(
        self,
        dev_id: str,
        product_id: str,
        device_name: str,
        xp2p_info: str,
        *,
        app_type: int = 0,
        cross_stun_turn: bool = False,
        stun_port: int = DEFAULT_APP_PORT,
    ) -> int: ...

    def set_device_xp2p_info(self, dev_id: str, xp2p_info: str) -> int: ...

    def delegate_http_flv(self, dev_id: str) -> str: ...

    def post_command_request_sync(
        self, dev_id: str, payload: bytes, timeout_us: int
    ) -> str: ...

    def download_file(
        self,
        dev_id: str,
        remote_path: str,
        timeout_s: float = DEFAULT_DOWNLOAD_TIMEOUT_S,
        max_bytes: int = DEFAULT_DOWNLOAD_MAX_BYTES,
    ) -> bytes: ...

    def stop_service(self, dev_id: str) -> None: ...

    def close(self) -> None: ...


class NullXp2pAdapter:
    """In-memory stand-in with no native transport.

    Satisfies :class:`Xp2pAdapter` so it can be used in host tests and as the
    explicit ``--mode mock`` adapter.  Every transport-backed operation raises
    :class:`Xp2pNativeError`; session readiness is reported synchronously so
    the session manager's lease lifecycle can still be exercised.
    """

    mode = "mock"

    def __init__(self) -> None:
        self._handler: Optional[Callable[[str, int, str], None]] = None
        self.prepared = False

    def set_notify_handler(
        self, handler: Optional[Callable[[str, int, str], None]]
    ) -> None:
        self._handler = handler

    def prepare(
        self, stun_path: str = DEFAULT_STUN_PATH, stun_port: int = DEFAULT_STUN_PORT
    ) -> None:
        self.prepared = True

    def start_service(
        self,
        dev_id: str,
        product_id: str,
        device_name: str,
        xp2p_info: str,
        *,
        app_type: int = 0,
        cross_stun_turn: bool = False,
        stun_port: int = DEFAULT_APP_PORT,
    ) -> int:
        handler = self._handler
        if handler is not None:
            handler(dev_id, 1004, "")
        return 0

    def set_device_xp2p_info(self, dev_id: str, xp2p_info: str) -> int:
        return 0

    def delegate_http_flv(self, dev_id: str) -> str:
        raise Xp2pNativeError("mock mode has no native FLV transport")

    def post_command_request_sync(
        self, dev_id: str, payload: bytes, timeout_us: int
    ) -> str:
        raise Xp2pNativeError("mock mode has no native command transport")

    def download_file(
        self,
        dev_id: str,
        remote_path: str,
        timeout_s: float = DEFAULT_DOWNLOAD_TIMEOUT_S,
        max_bytes: int = DEFAULT_DOWNLOAD_MAX_BYTES,
    ) -> bytes:
        raise Xp2pNativeError("download_file unavailable in mock mode")

    def stop_service(self, dev_id: str) -> None:
        return None

    def close(self) -> None:
        self._handler = None


# ---------------------------------------------------------------------------
# Native adapter
# ---------------------------------------------------------------------------


def locate_so(explicit: str | None = None) -> str:
    """Return the first existing candidate path, or raise :class:`Xp2pLoadError`."""
    candidates: Sequence[str]
    if explicit:
        candidates = (explicit,)
    else:
        env = os.environ.get(SO_ENV)
        candidates = ((env,) if env else ()) + SO_CANDIDATES
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    raise Xp2pLoadError(
        "libiot_video_demo.so not found (set XP2P_SO_PATH or mount it at "
        "/tmp/libiot_video_demo.so)"
    )


@dataclass
class _CallbackBundle:
    recv: RECV_CB
    notify: NOTIFY_CB
    device: DEVICE_CB


class _DownloadCollector:
    """Per-device sink for one in-flight ``startAvRecvService`` transfer.

    The native side feeds ``chunks`` from an arbitrary thread via
    ``sg_recv_handle`` and marks completion via ``sg_msg_handle``.  All state
    is guarded by ``lock``; ``done`` is set exactly once the transfer has
    either finished, failed or been torn down.
    """

    __slots__ = ("chunks", "total", "max_bytes", "done", "finished", "closed",
                 "error", "lock")

    def __init__(self, max_bytes: int) -> None:
        self.chunks: list[bytes] = []
        self.total = 0
        self.max_bytes = int(max_bytes)
        self.done = threading.Event()
        self.finished = False
        self.closed = False
        self.error: Exception | None = None
        self.lock = threading.Lock()


class NativeXp2pAdapter:
    """Thin, strictly-typed wrapper around ``libiot_video_demo.so``."""

    mode = "native"

    def __init__(self, so_path: str | None = None, *, install_callbacks: bool = True):
        self.so_path = locate_so(so_path)
        try:
            self._lib = ctypes.CDLL(self.so_path, use_errno=True)
        except OSError as exc:
            raise Xp2pLoadError(f"cannot load {self.so_path}: {exc}") from exc

        self._notify_handler: Optional[Callable[[str, int, str], None]] = None
        self._callbacks: Optional[_CallbackBundle] = None
        self._lock = threading.Lock()
        self._closed = False
        self._prepare_once = False

        # One in-flight download per dev_id.  ``_download_guard`` only ever
        # protects the two dicts below (never held across a native call);
        # each collector has its own lock for its byte buffer.
        self._download_guard = threading.Lock()
        self._download_locks: dict[str, threading.Lock] = {}
        self._active_downloads: dict[str, _DownloadCollector] = {}

        self._declare_prototypes()
        if install_callbacks:
            self._install_callbacks()

    # -- prototype declaration -------------------------------------------------

    def _declare_prototypes(self) -> None:
        lib = self._lib

        lib.setUserCallbackToXp2p.argtypes = [RECV_CB, NOTIFY_CB, DEVICE_CB]
        lib.setUserCallbackToXp2p.restype = None

        lib.setCrossStunTurn.argtypes = [ctypes.c_bool]
        lib.setCrossStunTurn.restype = None

        # The implementation returns void (the JNI wrapper synthesises 0/-1).
        lib.setStunServerToXp2p.argtypes = [ctypes.c_char_p, ctypes.c_int]
        lib.setStunServerToXp2p.restype = None

        lib.startService.argtypes = [
            ctypes.c_char_p,
            ctypes.c_char_p,
            ctypes.c_char_p,
            ctypes.c_char_p,
            ctypes.POINTER(AppConfig),
        ]
        lib.startService.restype = ctypes.c_int

        lib.setDeviceXp2pInfo.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
        lib.setDeviceXp2pInfo.restype = ctypes.c_int

        lib.delegateHttpFlv.argtypes = [ctypes.c_char_p]
        lib.delegateHttpFlv.restype = ctypes.c_void_p

        # Six arguments: the JNI wrapper passes out_buf/out_len through.
        lib.postCommandRequestSync.argtypes = [
            ctypes.c_char_p,
            ctypes.c_void_p,
            ctypes.c_size_t,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(ctypes.c_size_t),
            ctypes.c_uint64,
        ]
        lib.postCommandRequestSync.restype = ctypes.c_int

        lib.stopService.argtypes = [ctypes.c_char_p]
        lib.stopService.restype = None

        lib.setLogEnable.argtypes = [ctypes.c_bool, ctypes.c_bool]
        lib.setLogEnable.restype = None

        # File download (ABI.md §11 / §12).  The JNI wrapper at 0xba68 passes
        # (dev_id, params, bool crypto) and ignores the return registers, so
        # the implementation is void.  Bytes arrive via sg_recv_handle and
        # completion via sg_msg_handle(detail == "download_finish").
        lib.startAvRecvService.argtypes = [
            ctypes.c_char_p,
            ctypes.c_char_p,
            ctypes.c_bool,
        ]
        lib.startAvRecvService.restype = None

        # The wrapper at 0xbbac passes (dev_id, long req_id) and returns the
        # native int.  The APK always passes null; so do we (ABI.md §12).
        lib.stopAvRecvService.argtypes = [ctypes.c_char_p, ctypes.c_void_p]
        lib.stopAvRecvService.restype = ctypes.c_int

        # C++ operator delete[]; the JNI layer uses exactly this to free the
        # postCommandRequestSync output buffer.
        delete_arr = getattr(lib, "_ZdaPv", None)
        if delete_arr is None:  # pragma: no cover - exported in the APK .so
            raise Xp2pLoadError("required symbol _ZdaPv (operator delete[]) missing")
        delete_arr.argtypes = [ctypes.c_void_p]
        delete_arr.restype = None
        self._free = delete_arr

    # -- callbacks -------------------------------------------------------------

    def _install_callbacks(self) -> None:
        # Bound methods kept on self so the CFUNCTYPE objects can never be
        # collected while native threads are still running.
        recv = RECV_CB(self._on_recv)
        notify = NOTIFY_CB(self._on_notify)
        device = DEVICE_CB(self._on_device_data)
        self._callbacks = _CallbackBundle(recv=recv, notify=notify, device=device)
        self._lib.setUserCallbackToXp2p(recv, notify, device)

    def set_notify_handler(
        self, handler: Optional[Callable[[str, int, str], None]]
    ) -> None:
        # Plain attribute assignment; the callback reads it without any lock
        # that could be held across a native call.
        self._notify_handler = handler

    def _on_recv(
        self,
        dev_id: bytes | None,
        data: ctypes.POINTER(ctypes.c_ubyte) | None,
        data_len: int,
    ) -> None:
        # Streaming (FLV) payloads are pulled over HTTP; the relay does not
        # need them.  Only an active per-device download collector consumes
        # recv chunks (startAvRecvService, ABI.md §11).
        if not data or data_len is None or int(data_len) <= 0 or not dev_id:
            return
        dev = dev_id.decode("utf-8", errors="replace") if isinstance(dev_id, bytes) else str(dev_id)
        with self._download_guard:
            collector = self._active_downloads.get(dev)
        if collector is None:
            return
        # Borrowed native memory: copy before doing anything else.
        chunk = ctypes.string_at(data, int(data_len))
        with collector.lock:
            if collector.closed:
                return
            if collector.total + len(chunk) > collector.max_bytes:
                collector.error = Xp2pNativeError("download exceeded size limit")
                collector.closed = True
                collector.done.set()
                return
            collector.chunks.append(chunk)
            collector.total += len(chunk)

    def _on_notify(
        self, dev_id: bytes | None, event_code: int, detail: bytes | None
    ) -> None:
        dev = (dev_id or b"").decode("utf-8", errors="replace")
        det = (detail or b"").decode("utf-8", errors="replace")
        code = int(event_code)
        # Feed any in-flight download collector first: "download_finish" is
        # the end-of-file marker; a disconnect kills the transfer.
        with self._download_guard:
            collector = self._active_downloads.get(dev)
        if collector is not None:
            with collector.lock:
                if not collector.closed:
                    if det == DOWNLOAD_FINISH_DETAIL:
                        collector.finished = True
                        collector.closed = True
                        collector.done.set()
                    elif code in DOWNLOAD_ABORT_EVENTS:
                        collector.error = Xp2pNativeError(
                            f"session disconnected during download ({code})"
                        )
                        collector.closed = True
                        collector.done.set()
        handler = self._notify_handler
        if handler is None:
            return
        try:
            handler(dev, code, det)
        except Exception:  # never let a Python error unwind into native code
            log.debug("notify handler raised", exc_info=True)

    def _on_device_data(
        self,
        dev_id: bytes | None,
        data: ctypes.POINTER(ctypes.c_ubyte) | None,
        data_len: int,
    ) -> int:
        return _EMPTY_DEVICE_ADDR

    # -- native operations -----------------------------------------------------

    def prepare(
        self, stun_path: str = DEFAULT_STUN_PATH, stun_port: int = DEFAULT_STUN_PORT
    ) -> None:
        with self._lock:
            if self._prepare_once:
                return
            self._prepare_once = True
        # Do not crash the relay if the optional STUN file is absent; the
        # service has its own defaults and startService reports the truth.
        try:
            self._lib.setStunServerToXp2p(os.fsencode(stun_path), int(stun_port))
        except Exception:
            log.warning("setStunServerToXp2p failed (continuing)", exc_info=True)

    def set_cross_stun_turn(self, enabled: bool) -> None:
        self._lib.setCrossStunTurn(bool(enabled))

    def set_log_enable(self, console: bool, file: bool) -> None:
        self._lib.setLogEnable(bool(console), bool(file))

    def start_service(
        self,
        dev_id: str,
        product_id: str,
        device_name: str,
        xp2p_info: str,
        *,
        app_type: int = 0,
        cross_stun_turn: bool = False,
        stun_port: int = DEFAULT_APP_PORT,
    ) -> int:
        if self._closed:
            raise Xp2pNativeError("adapter is closed")
        cfg = AppConfig()
        cfg.server = b""
        cfg.ip = b""
        cfg.port = int(stun_port)
        cfg.type = int(app_type)
        cfg.cross_stun_turn = bool(cross_stun_turn)
        # Mirror XP2P.startServiceWithResolvedConfig: the flag is pushed before
        # startService, then the config is passed as a 0x150-byte struct.
        self._lib.setCrossStunTurn(bool(cross_stun_turn))
        rc = self._lib.startService(
            dev_id.encode("utf-8"),
            product_id.encode("utf-8"),
            device_name.encode("utf-8"),
            (xp2p_info or "").encode("utf-8"),
            ctypes.byref(cfg),
        )
        return int(rc)

    def set_device_xp2p_info(self, dev_id: str, xp2p_info: str) -> int:
        if self._closed:
            raise Xp2pNativeError("adapter is closed")
        return int(
            self._lib.setDeviceXp2pInfo(
                dev_id.encode("utf-8"), (xp2p_info or "").encode("utf-8")
            )
        )

    def delegate_http_flv(self, dev_id: str) -> str:
        if self._closed:
            raise Xp2pNativeError("adapter is closed")
        ptr = self._lib.delegateHttpFlv(dev_id.encode("utf-8"))
        if not ptr:
            raise Xp2pNativeError("delegateHttpFlv returned NULL")
        # Borrowed native memory: copy now, never free.
        return _decode_borrowed(ptr, what="delegateHttpFlv")

    def post_command_request_sync(
        self, dev_id: str, payload: bytes, timeout_us: int
    ) -> str:
        if self._closed:
            raise Xp2pNativeError("adapter is closed")
        if timeout_us <= 0:
            raise ValueError("timeout_us must be positive")
        if len(payload) > 64 * 1024:
            raise ValueError("payload too large")

        buf = (ctypes.c_ubyte * max(1, len(payload))).from_buffer_copy(
            payload or b"\x00"
        )
        out_buf = ctypes.c_void_p()
        # The real method takes ``size_t *out_len`` (8 bytes), not ``int *``.
        # The JNI wrapper reads it as a 64-bit load before truncating to jsize.
        out_len = ctypes.c_size_t(0)
        rc = int(
            self._lib.postCommandRequestSync(
                dev_id.encode("utf-8"),
                ctypes.cast(buf, ctypes.c_void_p),
                ctypes.c_size_t(len(payload)),
                ctypes.byref(out_buf),
                ctypes.byref(out_len),
                ctypes.c_uint64(int(timeout_us)),
            )
        )
        raw = b""
        try:
            if out_buf.value and out_len.value > 0:
                raw = ctypes.string_at(out_buf.value, int(out_len.value))
        finally:
            # The JNI wrapper frees with operator delete[] even on error paths.
            if out_buf.value:
                self._free(out_buf)
        if rc != 0:
            raise Xp2pNativeError(
                f"postCommandRequestSync failed (rc={rc})", code=rc
            )
        # Preserve non-ASCII UTF-8 and embedded NULs; JSON escapes them.
        return raw.decode("utf-8", errors="replace")

    def _download_lock_for(self, dev_id: str) -> threading.Lock:
        """Return the per-device download lock, creating it on first use."""
        with self._download_guard:
            lock = self._download_locks.get(dev_id)
            if lock is None:
                lock = threading.Lock()
                self._download_locks[dev_id] = lock
            return lock

    def download_file(
        self,
        dev_id: str,
        remote_path: str,
        timeout_s: float = DEFAULT_DOWNLOAD_TIMEOUT_S,
        max_bytes: int = DEFAULT_DOWNLOAD_MAX_BYTES,
    ) -> bytes:
        """Fetch a file from the device via ``startAvRecvService``.

        Chunks are gathered by :meth:`_on_recv` and completion is signalled
        by :meth:`_on_notify` (``detail == "download_finish"``).  Only one
        download runs per ``dev_id`` at a time; ``stopAvRecvService`` is
        always called afterwards so a stalled native receive never leaks.
        """
        if self._closed:
            raise Xp2pNativeError("adapter is closed")
        if not dev_id:
            raise ValueError("dev_id is required")
        if not remote_path:
            raise ValueError("remote_path is required")
        timeout_s = float(timeout_s)
        if not timeout_s > 0:
            raise ValueError("timeout_s must be positive")
        max_bytes = int(max_bytes)
        if max_bytes <= 0:
            raise ValueError("max_bytes must be positive")

        dev_key = dev_id
        per_device_lock = self._download_lock_for(dev_key)
        with per_device_lock:
            if self._closed:
                raise Xp2pNativeError("adapter is closed")
            collector = _DownloadCollector(max_bytes)
            with self._download_guard:
                self._active_downloads[dev_key] = collector
            try:
                self._lib.startAvRecvService(
                    dev_id.encode("utf-8"), remote_path.encode("utf-8"), True
                )
                collector.done.wait(timeout_s)
            finally:
                with collector.lock:
                    collector.closed = True
                with self._download_guard:
                    # Only drop our own registration: a (theoretically)
                    # superseding collector must not be yanked out from
                    # under its owner.
                    if self._active_downloads.get(dev_key) is collector:
                        del self._active_downloads[dev_key]
                try:
                    self._lib.stopAvRecvService(dev_id.encode("utf-8"), None)
                except Exception:  # never mask the original outcome
                    log.debug("stopAvRecvService failed", exc_info=True)
            if collector.error is not None:
                raise collector.error
            if not collector.finished:
                raise Xp2pTimeoutError("file download timed out")
            return b"".join(collector.chunks)

    def stop_service(self, dev_id: str) -> None:
        if self._closed:
            return
        self._lib.stopService(dev_id.encode("utf-8"))

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._notify_handler = None
        # Keep the CFUNCTYPE objects referenced for the process lifetime; the
        # native library may still have worker threads that call them.
        self._callbacks = self._callbacks
