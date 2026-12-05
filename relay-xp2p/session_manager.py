"""Lease-based XP2P session manager.

Design goals (all covered by ``test_relay.py``):

* One session per ``dev_id = f"{product_id}/{device_name}"``.
* A session is started at most once for a group of concurrent callers; they
  all wait on the same ``threading.Event`` with a bounded timeout.
* The manager lock is **never** held across ``startService``,
  ``stopService`` or ``postCommandRequestSync``.  Native callbacks can
  therefore take the same lock safely, even when they fire synchronously
  inside ``startService``.
* Leases are refcounted and protect a session (and its FLV stream) from the
  idle reaper.
* Changing ``xp2pInfo`` refreshes an existing session in place while keeping
  its leases; failed/disconnected sessions are restarted cleanly.
* Shutdown stops admitting new work, drains leases up to a deadline, then
  stops every live session with a bounded deadline.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass, field
from typing import Optional

from xp2p_native import (
    DEFAULT_COMMAND_TIMEOUT_US,
    DEFAULT_STUN_PATH,
    DEFAULT_STUN_PORT,
    Xp2pAdapter,
    Xp2pError,
    Xp2pNotReadyError,
)

log = logging.getLogger("relay.session")

EVENT_DISCONNECTED = 1003
EVENT_CONNECTED = 1004
EVENT_CONNECT_FAILED = 1005

READY_EVENTS = frozenset({EVENT_CONNECTED})
FAILURE_EVENTS = frozenset({EVENT_DISCONNECTED, EVENT_CONNECT_FAILED})

STATE_STARTING = "starting"
STATE_READY = "ready"
STATE_FAILED = "failed"
STATE_STOPPING = "stopping"
STATE_STOPPED = "stopped"


class SessionError(Xp2pError):
    """Base class for session-layer errors."""


class ReadyTimeout(SessionError):
    """The P2P session did not become ready before the deadline."""


class SessionFailed(SessionError):
    """The P2P session reported a failure/disconnect."""


class ShuttingDown(SessionError):
    """The manager is no longer admitting new requests."""


@dataclass
class _Session:
    dev_id: str
    product_id: str
    device_name: str
    xp2p_info: str
    state: str = STATE_STARTING
    ready_event: threading.Event = field(default_factory=threading.Event)
    active_leases: int = 0
    last_used: float = field(default_factory=time.monotonic)
    error: Optional[str] = None
    started: bool = False
    refresh_lock: threading.Lock = field(default_factory=threading.Lock)


class _StartAttempt:
    """Shared startup attempt for one dev_id."""

    __slots__ = ("session", "done", "error")

    def __init__(self, session: _Session):
        self.session = session
        self.done = threading.Event()
        self.error: Optional[BaseException] = None


@dataclass
class Lease:
    """A refcounted hold on a ready session."""

    manager: "SessionManager"
    session: _Session
    _released: bool = False

    @property
    def dev_id(self) -> str:
        return self.session.dev_id

    def release(self) -> None:
        if self._released:
            return
        self._released = True
        self.manager._release(self)

    def __enter__(self) -> "Lease":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.release()


class SessionManager:
    def __init__(
        self,
        adapter: Xp2pAdapter,
        *,
        start_timeout: float = 15.0,
        idle_timeout: float = 300.0,
        command_timeout_us: int = DEFAULT_COMMAND_TIMEOUT_US,
        reap_interval: float = 5.0,
        stun_path: str = DEFAULT_STUN_PATH,
        stun_port: int = DEFAULT_STUN_PORT,
        app_port: int = DEFAULT_STUN_PORT,
        app_type: int = 0,
        cross_stun_turn: bool = False,
        start_reaper: bool = True,
    ):
        self.adapter = adapter
        self.start_timeout = float(start_timeout)
        self.idle_timeout = float(idle_timeout)
        self.command_timeout_us = int(command_timeout_us)
        self.reap_interval = float(reap_interval)
        self.stun_path = stun_path
        self.stun_port = int(stun_port)
        self.app_port = int(app_port)
        self.app_type = int(app_type)
        self.cross_stun_turn = bool(cross_stun_turn)

        self._lock = threading.RLock()
        self._sessions: dict[str, _Session] = {}
        self._attempts: dict[str, _StartAttempt] = {}
        self._closing = False
        self._shutdown_done = False
        self._reaper_stop = threading.Event()
        self._reaper: Optional[threading.Thread] = None

        adapter.set_notify_handler(self._handle_event)
        try:
            adapter.prepare(self.stun_path, self.stun_port)
        except Exception:  # pragma: no cover - adapter-specific
            log.warning("adapter.prepare failed (continuing)", exc_info=True)

        if start_reaper:
            self._reaper = threading.Thread(
                target=self._reaper_loop, name="relay-reaper", daemon=True
            )
            self._reaper.start()

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    @staticmethod
    def make_dev_id(product_id: str, device_name: str) -> str:
        return f"{product_id}/{device_name}"

    def acquire_lease(
        self,
        product_id: str,
        device_name: str,
        xp2p_info: str,
        *,
        timeout: Optional[float] = None,
    ) -> Lease:
        """Return a ready lease, starting/refreshing the session if needed."""
        timeout = self.start_timeout if timeout is None else float(timeout)
        deadline = time.monotonic() + max(0.0, timeout)
        dev_id = self.make_dev_id(product_id, device_name)

        with self._lock:
            if self._closing:
                raise ShuttingDown("relay is shutting down")
            session = self._sessions.get(dev_id)
            if (
                session is not None
                and session.state == STATE_READY
                and session.xp2p_info == xp2p_info
            ):
                return self._grant_locked(session)
            refresh_session = (
                session is not None
                and session.state == STATE_READY
                and session.xp2p_info != xp2p_info
            )

        if refresh_session:
            assert session is not None
            if self._refresh(session, xp2p_info):
                with self._lock:
                    if session.state == STATE_READY:
                        return self._grant_locked(session)
                # Lost readiness during refresh; fall through to a clean start.
            elif session.active_leases > 0:
                raise SessionFailed("xp2pInfo refresh failed while stream is active")
            # No leases: replace the failed session with a fresh attempt.
            with self._lock:
                if self._sessions.get(dev_id) is session:
                    self._sessions.pop(dev_id, None)

        leader = False
        stale_sessions: list[_Session] = []
        with self._lock:
            if self._closing:
                raise ShuttingDown("relay is shutting down")
            attempt = self._attempts.get(dev_id)
            if attempt is None:
                session = self._sessions.get(dev_id)
                if session is not None and session.state in (
                    STATE_FAILED,
                    STATE_STOPPED,
                ):
                    # A disconnected/failed session may still have leases (the
                    # old FLV response is unwinding).  Stop its native side
                    # before starting a fresh one, so startService is not
                    # called twice for the same dev_id.
                    self._sessions.pop(dev_id, None)
                    if session.started:
                        session.state = STATE_STOPPING
                        stale_sessions.append(session)
                    session = None
                elif session is not None and session.state == STATE_STARTING:
                    # A previous attempt vanished without completing; retry.
                    session.state = STATE_FAILED
                    self._sessions.pop(dev_id, None)
                    session = None
                if session is None:
                    session = _Session(
                        dev_id=dev_id,
                        product_id=product_id,
                        device_name=device_name,
                        xp2p_info=xp2p_info,
                    )
                    self._sessions[dev_id] = session
                attempt = _StartAttempt(session)
                self._attempts[dev_id] = attempt
                leader = True
            else:
                session = attempt.session

        if leader:
            # Native calls happen outside the manager lock.  Stopping a stale
            # session before the new start keeps one native session per dev_id.
            for stale in stale_sessions:
                self._stop_session(stale)
            try:
                self._perform_start(attempt)
            finally:
                with self._lock:
                    if self._attempts.get(dev_id) is attempt:
                        self._attempts.pop(dev_id, None)
                attempt.done.set()

        remaining = max(0.0, deadline - time.monotonic())
        if not attempt.done.wait(remaining):
            self._fail_session(attempt.session, "readiness timeout")
            raise ReadyTimeout(
                f"device session did not become ready within {timeout:.1f}s"
            )

        if attempt.error is not None or attempt.session.state != STATE_READY:
            if isinstance(attempt.error, (ReadyTimeout, ShuttingDown)):
                raise attempt.error
            raise SessionFailed(
                attempt.session.error or "P2P session failed to become ready"
            )

        with self._lock:
            if attempt.session.state != STATE_READY:
                raise SessionFailed("session disconnected while acquiring lease")
            return self._grant_locked(attempt.session)

    def release_lease(self, lease: Lease) -> None:
        lease.release()

    def _release(self, lease: Lease) -> None:
        with self._lock:
            session = lease.session
            if session.active_leases > 0:
                session.active_leases -= 1
            session.last_used = time.monotonic()

    def active_devices(self) -> list[str]:
        with self._lock:
            return sorted(
                dev
                for dev, session in self._sessions.items()
                if session.state in (STATE_STARTING, STATE_READY)
            )

    def active_lease_count(self) -> int:
        with self._lock:
            return sum(s.active_leases for s in self._sessions.values())

    def session_state(self, dev_id: str) -> Optional[str]:
        with self._lock:
            session = self._sessions.get(dev_id)
            return session.state if session else None

    # ------------------------------------------------------------------
    # Startup
    # ------------------------------------------------------------------

    def _perform_start(self, attempt: _StartAttempt) -> None:
        session = attempt.session
        try:
            with self._lock:
                if self._closing:
                    raise ShuttingDown("relay is shutting down")
                session.state = STATE_STARTING
            # Native call: manager lock is NOT held.
            session.started = True
            rc = self.adapter.start_service(
                session.dev_id,
                session.product_id,
                session.device_name,
                session.xp2p_info,
                app_type=self.app_type,
                cross_stun_turn=self.cross_stun_turn,
                stun_port=self.app_port,
            )
            if rc != 0:
                raise SessionFailed(f"startService failed (rc={rc})")
            # Wait for the connection event.  A synchronous callback may have
            # already signalled ready_event, in which case this returns at once.
            if not session.ready_event.wait(self.start_timeout):
                raise ReadyTimeout("no connection event from P2P stack")
            if session.state != STATE_READY:
                raise SessionFailed(session.error or "P2P connection failed")
        except BaseException as exc:  # propagate after recording the reason
            attempt.error = exc
            with self._lock:
                if session.state != STATE_READY:
                    session.state = STATE_FAILED
                    session.error = _safe_reason(exc)
            session.ready_event.set()

    def _fail_session(self, session: _Session, reason: str) -> None:
        with self._lock:
            if session.state == STATE_READY:
                return
            session.state = STATE_FAILED
            session.error = reason
        session.ready_event.set()

    # ------------------------------------------------------------------
    # Credential refresh
    # ------------------------------------------------------------------

    def _refresh(self, session: _Session, xp2p_info: str) -> bool:
        with session.refresh_lock:
            with self._lock:
                if session.state != STATE_READY:
                    return False
                if session.xp2p_info == xp2p_info:
                    return True
            # Native call outside the manager lock.
            try:
                rc = self.adapter.set_device_xp2p_info(session.dev_id, xp2p_info)
            except Exception:
                log.warning("setDeviceXp2pInfo raised for %s", session.dev_id)
                rc = -1
            with self._lock:
                if rc != 0:
                    if session.active_leases == 0:
                        session.state = STATE_FAILED
                        session.error = f"setDeviceXp2pInfo rc={rc}"
                    return False
                session.xp2p_info = xp2p_info
                session.last_used = time.monotonic()
                return True

    # ------------------------------------------------------------------
    # Events
    # ------------------------------------------------------------------

    def _grant_locked(self, session: _Session) -> Lease:
        session.active_leases += 1
        session.last_used = time.monotonic()
        return Lease(manager=self, session=session)

    def _handle_event(self, dev_id: str, event_code: int, detail: str) -> None:
        """Native callback entry point.

        Deliberately does not hold a lock across anything that can call back
        into native code: it only updates state and sets an Event.
        """
        with self._lock:
            session = self._sessions.get(dev_id)
            if session is None or session.state in (STATE_STOPPED, STATE_STOPPING):
                return
            now = time.monotonic()
            if event_code in READY_EVENTS:
                if session.state in (STATE_STARTING, STATE_READY):
                    session.state = STATE_READY
                    session.error = None
                    session.last_used = now
                session.ready_event.set()
            elif event_code in FAILURE_EVENTS:
                if session.state in (STATE_STARTING, STATE_READY):
                    session.state = STATE_FAILED
                    session.error = (
                        "P2P connection failed"
                        if event_code == EVENT_CONNECT_FAILED
                        else "P2P disconnected"
                    )
                session.ready_event.set()
        # No locks held here.

    # ------------------------------------------------------------------
    # Idle reaper
    # ------------------------------------------------------------------

    def _reaper_loop(self) -> None:
        while not self._reaper_stop.wait(self.reap_interval):
            try:
                self.reap_once()
            except Exception:  # pragma: no cover - defensive
                log.warning("reaper iteration failed", exc_info=True)

    def reap_once(self) -> list[str]:
        now = time.monotonic()
        victims: list[_Session] = []
        with self._lock:
            if self._closing:
                return []
            for dev_id, session in list(self._sessions.items()):
                if session.active_leases > 0:
                    continue
                if session.state not in (STATE_READY, STATE_FAILED):
                    continue
                if now - session.last_used < self.idle_timeout:
                    continue
                self._sessions.pop(dev_id, None)
                session.state = STATE_STOPPING
                victims.append(session)
        for session in victims:
            self._stop_session(session)
        return [s.dev_id for s in victims]

    def _stop_session(self, session: _Session) -> None:
        if session.started:
            try:
                # Native call: manager lock is NOT held.
                self.adapter.stop_service(session.dev_id)
            except Exception:
                log.warning("stopService failed for %s", session.dev_id)
        with self._lock:
            session.state = STATE_STOPPED
            session.ready_event.set()

    # ------------------------------------------------------------------
    # Shutdown
    # ------------------------------------------------------------------

    def shutdown(self, drain_timeout: float = 5.0, stop_timeout: float = 10.0) -> None:
        with self._lock:
            if self._shutdown_done:
                return
            self._closing = True
            sessions = list(self._sessions.values())
            attempts = list(self._attempts.values())
            self._sessions.clear()
            self._attempts.clear()
            for session in sessions:
                session.state = STATE_STOPPING
                session.ready_event.set()
            # Unblock callers that are waiting for an in-flight start.
            for attempt in attempts:
                attempt.error = ShuttingDown("relay is shutting down")
                attempt.done.set()

        self._reaper_stop.set()

        # Drain leases up to the deadline.
        deadline = time.monotonic() + max(0.0, drain_timeout)
        while time.monotonic() < deadline:
            with self._lock:
                if sum(s.active_leases for s in sessions) <= 0:
                    break
            time.sleep(0.02)

        # Stop every session concurrently, bounded by stop_timeout.
        threads: list[threading.Thread] = []
        for session in sessions:
            thread = threading.Thread(
                target=self._stop_session,
                args=(session,),
                name=f"relay-stop-{session.dev_id}",
                daemon=True,
            )
            thread.start()
            threads.append(thread)

        end = time.monotonic() + max(0.0, stop_timeout)
        for thread in threads:
            thread.join(max(0.0, end - time.monotonic()))

        with self._lock:
            for session in sessions:
                session.state = STATE_STOPPED
            self._shutdown_done = True
        try:
            self.adapter.close()
        except Exception:  # pragma: no cover
            log.debug("adapter.close failed", exc_info=True)


def _safe_reason(exc: BaseException) -> str:
    """Return a log-safe error reason; never echo request payloads."""
    name = type(exc).__name__
    text = str(exc)
    # Session errors are constructed from static text + rc/state only.
    if isinstance(exc, (ReadyTimeout, SessionFailed, ShuttingDown)):
        return f"{name}: {text}"[:200]
    return name
