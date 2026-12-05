# relay-xp2p — phone-free local XP2P HTTP-FLV & command relay

Runs the APK's `libiot_video_demo.so` inside the pre-built
`hmbb-bionic-python:arm64` container and exposes the exact loopback contract
used by `gateway/src/media.ts`:

| method | path | purpose |
|---|---|---|
| `GET` | `/health` | `200 {"ok": true, "mode": "native"\|"mock", "activeDevices": [...]}` |
| `GET` | `/live?productId=&deviceName=&xp2pInfo=&streamPath=` | streams `video/x-flv` from `delegateHttpFlv` |
| `POST` | `/command` | forwards `{productId, deviceName, xp2pInfo, cmdPayload, rawCommand?}` |

The server binds **only** to loopback (`127.0.0.1`, optionally `::1`).  The
launcher further restricts `RELAY_HOST` to `127.0.0.1`.  `xp2pInfo` and
`cmdPayload` are credentials/payloads: they are never logged and never echoed
in an error response.

## Quick start (WSL2 host)

```bash
# One command: locates the .so (or extracts it from 海马爸比.apk into
# /tmp/hmbb_xp2p_lib), starts the arm64 container, unsets all proxies.
./relay-xp2p/start-relay.sh

# In another terminal:
curl -fsS http://127.0.0.1:19001/health
# {"ok": true, "mode": "native", "activeDevices": []}
```

The script mounts `relay-xp2p/` and the `.so` read-only, uses
`--platform linux/arm64 --user 1000:1000 --network host`, and runs
`env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy
-u all_proxy ...` inside the container so XP2P connects directly.

Useful environment variables:

| variable | default | meaning |
|---|---|---|
| `RELAY_PORT` | `19001` | bind port |
| `RELAY_HOST` | `127.0.0.1` | must stay loopback |
| `RELAY_MODE` | `native` | `mock` is health-only, no native transport |
| `RELAY_IDLE_TIMEOUT` | `300` | seconds before an unleased session is stopped |
| `RELAY_START_TIMEOUT` | `15` | readiness deadline |
| `RELAY_COMMAND_TIMEOUT_US` | `5000000` | default command timeout (microseconds) |
| `XP2P_SO_PATH` | auto | explicit `.so` path |
| `APK_PATH` | auto | explicit APK to extract from |
| `RELAY_CONTAINER_NAME` | unset | optional `docker run --name` |
| `XP2P_NATIVE_LOGS` | `0` | `1` lets the native library log (may include tickets) |

## Tests

```bash
python3 -m unittest discover -s relay-xp2p -v
```

The suite uses a fake adapter and a real loopback HTTP upstream, so it runs on
the x86_64 host without the arm64 `.so`.  It covers synchronous/delayed ready,
disconnect races, concurrent start coalescing, lease protection against the
reaper, `xp2pInfo` refresh, chunked FLV streaming, downstream-disconnect socket
cleanup, non-ASCII byte lengths, `400/413/415/502/504` paths, loopback-only
binding, and log/error redaction.

The live acceptance check is a real host-to-container request:

```bash
curl -fsS http://127.0.0.1:19001/health
```

## Design notes

* **ABI.** All prototypes, the `AppConfig` layout (`server[256]`, `ip[64]`,
  `port` at `0x140`, `type` at `0x148`, `crossStunTurn` at `0x14c`, size
  `0x150`) and ownership rules were verified by disassembly.  See
  [`ABI.md`](./ABI.md).
* **Command response ownership.** `postCommandRequestSync` fills
  `unsigned char **out_buf` / `size_t *out_len` and allocates on its own heap.  The caller
  must release it with C++ `operator delete[]` (`_ZdaPv`), never `free()`.
* **Timeout unit.** `postCommandRequestSync`'s timeout is **microseconds**
  (the APK passes `TencentIOT.TIMEOUT_US = 2000000` for two seconds).
* **Leases.** `SessionManager.acquire_lease()` returns a refcounted lease that
  must be held through readiness, command execution and the entire FLV stream.
  The idle reaper only stops sessions with `active_leases == 0`.
* **No deadlock.** The manager lock is never held across native
  `startService` / `stopService` / `postCommandRequestSync`.  Concurrent
  callers for the same `dev_id` share one `threading.Event`; callbacks only
  update state and set that event.
* **Streaming.** The relay connects directly with
  `http.client.HTTPConnection("127.0.0.1", port, timeout=15)` after validating
  the `delegateHttpFlv` prefix, copies 16 KB chunks with `read1`, and closes the
  upstream socket and releases the lease in `finally` on `BrokenPipeError`,
  `ConnectionResetError` or shutdown.

## Files

| file | role |
|---|---|
| `ABI.md` | verified C ABI, struct offsets, callbacks, ownership, timeout units |
| `xp2p_native.py` | raw `ctypes` binding + strong callback references |
| `session_manager.py` | lease-based, coalesced session lifecycle |
| `relay.py` | loopback `ThreadingHTTPServer` with `/health`, `/live`, `/command` |
| `start-relay.sh` | locates/extracts the `.so` and launches the arm64 container |
| `test_relay.py` | 44 unit/integration tests |
