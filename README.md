# 海马爸比（Simshine）浏览器端控制台

基于对海马爸比 Android 客户端（`com.simshine.cn.aiothd` 3.4.2）的互操作协议分析，采用**本地网关（Fastify + TypeScript）+ 浏览器前端（Vue 3 + Vite + flv.js）**架构，在浏览器中实现账号密码登录、设备列表查看、实时 FLV 直播播放与摄像头控制。

## 目录结构

- `gateway/`：本地网关（默认监听 `127.0.0.1:19000`）
  - `src/crypto.ts`：复刻 `libImageDecrypt.so` 的 `postBody(params, mode)`（AES-128-CBC-PKCS7 + MD5 加盐签名 + 双层 Base64，支持 `mode=1` 登录与 `mode=2` 业务请求）
  - `src/commands.ts`：`baby2`/`baby3`/`baby4`（腾讯 XP2P 协议）摄像头控制指令与流地址构造器（PTZ 方向控制 `UYTKZ`、自动追踪 `PTZ_TRACK`、夜视/强制彩色 `FORCE_RGB`、哭声灵敏度 `CRY_DETECT_SENSE`、睡眠追踪 `SLEEP_TRACKING`、画面翻转 `UISPC`、LED、水印）
  - `src/upstream.ts`：官方接口 `https://hmbaby.simshine.cn/` 客户端（登录、`getDeviceByUserId` 白名单过滤、`getScP2pInfo`、`getTencentDeviceStatus`、响应头 `token` 自动轮换）
  - `src/session.ts`：内存会话与凭据隔离（上游 `token`/`USERUID`/`xp2pInfo`/`deviceSecrect` 不出网关，浏览器仅持 `HttpOnly` `sid` Cookie）
  - `src/media.ts` & `src/routes.ts`：`/api/auth/*`、`/api/devices`、`/api/devices/:id/live`、`/live/:deviceId.flv`（每次打开/重连校验会话+归属+60s 有效期，登出主动断流）与 `/api/devices/:id/command`
- `web/`：Vue 3 + TypeScript + flv.js 前端
  - `#/login`：账号密码登录（识别 `500616` 短信验证提示）
  - `#/devices`：已绑定设备列表与协议/在线状态
  - `#/live/:deviceId`：FLV 实时播放、清晰度切换、云台方向盘与常用开关控制面板

## 快速启动

### 1. 构建前端并启动同源网关（推荐）

```bash
cd web && npm run build
cd ../gateway && npm run dev
```

浏览器打开 `http://127.0.0.1:19000` 即可使用（网关自动同源托管 `web/dist`）。

### 2. 开发模式（热重载）

终端 1：
```bash
cd gateway && npm run dev
```

终端 2：
```bash
cd web && npm run dev
```

打开 `http://127.0.0.1:5173`（Vite 自动代理 `/api` 与 `/live` 到 `127.0.0.1:19000`）。
如需无网关预览 UI，可用 `VITE_MOCK=1 npm run dev`。

## 验证与测试

```bash
cd gateway && npm test && npm run typecheck
cd ../web && npm run build
```

## 实时视频与控制中继（路径 B，T0b 真机联调）

由于腾讯云 IoT Video XP2P 未提供公开的桌面浏览器原生 SDK，网关通过回环地址 `RELAY_ORIGIN`（默认 `http://127.0.0.1:8788`）对接本地 ARM Android 中继（候选版本 `com.tencent.iot.video:video-link-android:2.4.54` / `xp2p-sdk:2.4.72`）：

- **拉流代理**：网关向 `${RELAY_ORIGIN}/live` 发起请求（携带 `productId`、`deviceName`、`xp2pInfo`、`streamPath`），将 FLV 字节流透传给浏览器 `/live/:deviceId.flv`。
- **控制指令**：网关向 `${RELAY_ORIGIN}/command` 发送 JSON `{ productId, deviceName, xp2pInfo, cmdPayload }`，中继通过 XP2P `action=user_define` 通道下发给摄像头。

### 真机联调验收矩阵（待填写）

| 设备型号 | 固件版本 | 视频编码 | 浏览器 | SDK 凭据来源 | 首帧/60s 连续播放/断线重连 | PTZ & 开关控制 |
|---|---|---|---|---|---|---|
| 待测 | 待测 | H.264 / H.265 | Chrome | 验证轨 / 厂商签发 | 待测 | 待测 |
