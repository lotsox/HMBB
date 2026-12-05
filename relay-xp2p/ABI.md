# Verified native XP2P C ABI

Target: `libiot_video_demo.so` (arm64-v8a), loaded by `libxnet-android.so`'s JNI
bridge.  All prototypes below were verified by disassembling **both** layers:

* JNI wrappers in `libxnet-android.so` (the `Java_com_tencent_xnet_XP2P_*`
  functions) to see how Java values are converted and how return values are
  consumed.
* The exported implementations in `libiot_video_demo.so`, to see the real
  argument count, struct layout, ownership and return values.

Reproduction commands (radare2 5.x):

```sh
r2 -q -a arm -b 64 -e bin.relocs.apply=true \
   -c 's 0xb530; pd 400' /tmp/hmbb_analysis/apk/lib/arm64-v8a/libxnet-android.so
r2 -q -a arm -b 64 -e bin.relocs.apply=true \
   -c 's 0x1fceb8; pd 300' /tmp/hmbb_analysis/apk/lib/arm64-v8a/libiot_video_demo.so
readelf -r -W /tmp/hmbb_analysis/apk/lib/arm64-v8a/libiot_video_demo.so | grep sg_
```

The demo library exports the C symbols below directly (they are not hidden):

```text
setUserCallbackToXp2p  setCrossStunTurn  setStunServerToXp2p
startService           setDeviceXp2pInfo delegateHttpFlv
postCommandRequestSync stopService       setLogEnable
```

`_ZdaPv` (`operator delete[](void*)`) is also exported and is what the JNI
wrapper uses to release `postCommandRequestSync`'s output buffer.

## 1. Callbacks — `setUserCallbackToXp2p`

```c
typedef struct {
    /* ordinary streaming data (AV / FLV payload) */
    void (*recv_handle)(const char *dev_id,
                        const unsigned char *data,
                        int data_len);

    /* event / state notification; this is the one the relay needs */
    void (*msg_handle)(const char *dev_id,
                       int event_code,
                       const char *detail);

    /* synchronous device-data request; return value is copied by the lib */
    const char *(*device_data_handle)(const char *dev_id,
                                      const unsigned char *data,
                                      size_t data_len);
} Xp2pCallbacks;

void setUserCallbackToXp2p(void (*recv_handle)(...),
                           void (*msg_handle)(...),
                           const char *(*device_data_handle)(...));
```

Verified from the implementation (`0x1fc864` in `libiot_video_demo.so`).  It
stores the three pointers into three globals, in this exact order (relocation
names from `.rela.dyn`):

| argument | global slot | symbol |
|---|---|---|
| `x0` | `0x5407b8` | `sg_recv_handle` |
| `x1` | `0x540790` | `sg_msg_handle` |
| `x2` | `0x5407e0` | `sg_device_data_handle` |

Call sites (examples):

* `sg_msg_handle`: `0x1fc0c8` / `0x1f3adc` — loads `x0 = dev_id`,
  `w1 = event_code`, `x2 = detail` then `blr x8`.
* `sg_recv_handle`: `0x1f40b4` — `x0 = c_str(dev_id)`,
  `x1 = data`, `w2 = data_len` (signed 32-bit load `ldrsw`).
* `sg_device_data_handle`: `0x20f09c` — `x0 = dev_id`, `x1 = data`,
  `x2 = size_t len`, result `x0 = const char *`; the lib copies the returned
  characters into a `std::string` immediately.

Callback ownership notes:

* All three strings passed to a callback are **borrowed**, owned by the native
  library, and are only valid for the duration of the callback.  Copy them
  (`ctypes.string_at`) before returning.
* A callback may be invoked from an arbitrary native thread while
  `startService`/`stopService` is still on the stack.  A callback must never
  take a lock that the caller holds across a native call.
* The device-data callback's return pointer must stay valid until the callback
  returns; return a pointer to a permanent NUL buffer for "no data".
* The JNI layer wraps these callbacks through
  `_Z15setJavaCallbackP7_JNIEnvP8_jobject` (`Java_..._setCallbackNative` at
  `0xb528` is `mov x1,x2; b setJavaCallback`).  We deliberately use the pure-C
  three-callback entry point instead so no Java VM is required.

### Event codes

The APK's Java bridge maps the `event_code` integer straight through.  The
application layer uses:

| code | meaning |
|---|---|
| `1003` | disconnected |
| `1004` | connected / ready |
| `1005` | connect failed |

`detail` is an informational string (often empty); it must never be treated as
a credential or logged verbatim.

## 2. `setCrossStunTurn`

```c
void setCrossStunTurn(bool enable);
```

Verified `0xbebc` JNI wrapper: `tst w2,#0xff; cset w0,ne; b setCrossStunTurn`.
C++ `bool` is one byte, passed in `w0` as 0/1.

## 3. `setStunServerToXp2p`

```c
void setStunServerToXp2p(const char *server_path, int port);
```

JNI wrapper `0xa9a0` converts the Java `String` with `GetStringUTFChars` and
passes `(char*, int)`.  **The native function returns `void`**: the wrapper
ignores its return registers and synthesises `0` on success / `-1` on its own
validation failures.  The implementation (`0x1fc7dc`) stores the port with
`strh` (16-bit) and never writes `w0` before `ret`.  `server_path` is a
filesystem path to the STUN config file (`.../stun.txt`), not a host name.
`port` must be in `1..65535` (`20002` is the APK default).

## 4. `startService` — the exact `AppConfig`

```c
typedef struct {
    char     server[256];   /* offset 0x000, NUL terminated          */
    char     ip[64];        /* offset 0x100, NUL terminated          */
    int64_t  port;          /* offset 0x140                          */
    int32_t  type;          /* offset 0x148                          */
    bool     crossStunTurn; /* offset 0x14c                          */
    uint8_t  _pad[3];       /* offset 0x14d..0x14f                   */
} AppConfig;                /* sizeof == 0x150                       */

int startService(const char *dev_id,        /* "productId/deviceName" */
                 const char *product_id,
                 const char *device_name,
                 const char *xp2p_info,     /* may be NULL / ""       */
                 const AppConfig *config);
```

Argument order verified in the JNI wrapper `0x8d74`:

```text
x2 (Java arg 1) -> dev_id        (str + "/" + str2 at the Java call site)
x3 (Java arg 2) -> product_id
x4 (Java arg 3) -> device_name
x5 (Java arg 4) -> xp2p_info     (optional, NULL -> "")
x6 (Java arg 5) -> AppConfig*    (struct built on the JNI stack, 0x150 bytes)
```

The wrapper obtains the `AppConfig` values with
`GetFieldID`/`GetObjectField`/`GetLongField`/`GetIntField`/`GetBooleanField`
and writes:

* `server` with `strncpy(..., 0xff)` at struct `+0x000` (256-byte buffer),
* `ip` with `strncpy(..., 0x3f)` at `+0x100` (64-byte buffer),
* `port` with `str x28` at `+0x140`,
* `type` with `str w24` at `+0x148`,
* `crossStunTurn` with `strb w6` at `+0x14c`.

The wrapper copies the 0x150-byte struct and calls
`startService(x0=dev_id, x1=product_id, x2=device_name, x3=xp2p_info,
x4=config)`.  The implementation (`0x1fe2e0`) stores exactly those five
arguments.  Return type is a 32-bit `int`; `0` means the service was started.

Java-side defaults (`XP2P.startService`):

```text
server = ""
ip     = ""
port   = 20002
type   = 0
crossStunTurn = false
```

## 5. `setDeviceXp2pInfo`

```c
int setDeviceXp2pInfo(const char *dev_id, const char *xp2p_info);
```

JNI wrapper `0x8bc4` converts **two** strings (`x2`, `x3`), passes them to the
native function and returns the `int` result.  The Java declaration is
`setDeviceXp2pInfo(String, String)` and its caller passes
`(productId + "/" + deviceName, xp2pInfo)`.  Search for a third argument is a
dead end: the wrapper never touches `x4`.

## 6. `delegateHttpFlv`

```c
const char *delegateHttpFlv(const char *dev_id);
```

JNI wrapper `0x984c`:

1. `GetStringUTFChars(dev_id)`,
2. `delegateHttpFlv(utf8)`,
3. `NewStringUTF(result)` (immediately copies the characters),
4. `ReleaseStringUTFChars(dev_id)`.

There is **no `free()` / `operator delete[]` call on the result**.  The returned
pointer is owned by the native library (implementation returns a pointer from an
internal method at `0x500930`).  Treat it as borrowed: copy it immediately and
never free it.  On failure the pointer is `NULL`; the JNI wrapper turns that
into the empty string `""`.

Expected shape: an HTTP URL prefix on loopback, e.g.
`http://127.0.0.1:34567/`.  The application appends `ipc.flv?action=live&...`
to this prefix (`Stream.java` does `urlPrefix + StreamUtils.getStream(...)`).
The relay must reject anything that is not a loopback `http://` URL.

## 7. `postCommandRequestSync`

```c
int postCommandRequestSync(const char *dev_id,
                           const unsigned char *cmd,
                           size_t cmd_len,
                           unsigned char **out_buf,  /* out */
                           size_t *out_len,          /* out, 8 bytes! */
                           unsigned long timeout_us);

```

This is the key correction to the naive four-argument guess.  The JNI wrapper
`0xb530` actually calls:

```text
x0 = dev_id (GetStringUTFChars)
x1 = GetByteArrayElements(cmd)        (index 184)
x2 = cmd_len (Java long arg 3)
x3 = &out_buf   (stack slot, initialised to NULL)
x4 = &out_len   (64-bit stack slot, initialised to 0)
x5 = timeout    (Java long arg 4, passed unchanged)
```

and then:

* `out_buf != NULL && out_len > 0` -> `NewByteArray(out_len)` +
  `SetByteArrayRegion(out_buf, 0, out_len)`,
* `out_buf == NULL` or `out_len <= 0` -> empty Java `String`,
* after copying, always `operator delete[](out_buf)` (`_ZdaPv`, call at
  `0xb94c` in `libxnet-android.so`).

### Ownership / free rule

`postCommandRequestSync` allocates `*out_buf` on its own heap.  The allocation
is released with C++ **`operator delete[]`**, not `free()`.  The relay must do
exactly the same:

```python
lib._ZdaPv(out_buf)     # never libc.free()
```

Release the buffer even when the return code is non-zero (the JNI layer does).
`out_len` is a **`size_t` (8 bytes on arm64)**, not an `int`.  The JNI wrapper
allocates two 8-byte stack slots (`stp xzr, xzr, [sp]` at `0xb674`), passes
`&out_len`, and later reads it with `ldr x26, [sp]` (64-bit) before truncating
to a `jsize`.  A `ctypes.c_int` here would be a 4-byte buffer overrun.  Only
copy `out_len` bytes — the response is not necessarily NUL terminated.

### Timeout unit

**Microseconds.**  Evidence:

* `com.simshine.tencent_iot.TencentIOT.TIMEOUT_US = 2000000` and
  `Speech.java` passes it directly as the fourth Java argument.
* The JNI wrapper passes the Java `long` (arg 4) unchanged into `x5`.
* The implementation forwards `x5` unchanged.

`2000000` therefore means two seconds.  A millisecond value would make the
call return almost immediately.

### Return value

32-bit `int`, `0` on success, negative on error (`-1000` etc. are visible in
the implementation's error paths).  The relay maps non-zero to a 502.

## 8. `stopService`

```c
void stopService(const char *dev_id);
```

JNI wrapper `0xafd8` converts one Java string, calls the native function, and
returns `void`.  No output buffer, no callback is invoked synchronously for a
normal stop.  The implementation is at `0x1feef8`.

## 9. `setLogEnable`

```c
void setLogEnable(bool console, bool file);
```

JNI wrapper `0xbebc` normalises both Java booleans to `w0`/`w1` 0/1 and tail
calls the native function.  C++ `bool` = one byte; use `ctypes.c_bool`.

## 10. Threading and lifetime rules used by the relay

* `setUserCallbackToXp2p` is process-global.  Install the callbacks once before
  the first `startService`, and keep the `CFUNCTYPE` objects alive for the whole
  process (Python GC must never collect them while native threads may call).
* Native calls may block (network setup, command round trip).  The relay never
  holds its manager lock while calling `startService`, `stopService` or
  `postCommandRequestSync`.
* A callback can fire on the same thread *inside* `startService` (synchronous
  ready) or on a later native thread (delayed ready / disconnect).  Readiness is
  signalled with a `threading.Event` owned by the session, never by holding a
  manager mutex inside the callback.
* `delegateHttpFlv`'s string is borrowed and must be copied before the next
  native call.
* `postCommandRequestSync`'s `out_buf` is owned by the caller after return and
  must be released with `_ZdaPv`.
