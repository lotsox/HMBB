# 海马爸比（Simshine）浏览器端控制台

基于对海马爸比 Android 客户端（`com.simshine.cn.aiothd` 3.4.2）的互操作协议分析，采用 **本地网关（Fastify + TypeScript）+ 浏览器前端（Vue 3 + Vite + mpegts.js）+ 本地 XP2P 中继** 架构，在浏览器中即可完成账号登录、设备查看、实时 HTTP-FLV 直播、云台与摄像头控制、SD 卡录像回放、云端事件/抓拍浏览，并支持将回放与云端视频保存到本地、WebDAV 或 Samba。

> 本项目仅用于个人账号与自有绑定设备的本地互操作研究；仓库不包含官方 APK 与 `.so` 二进制文件。

## 功能特性

- **登录与会话**
  - 手机号 + 密码登录；支持上游 `500616` 触发的短信验证码流程（`POST /api/auth/send-sms`）
  - `uniqueDevice` UUID 与活跃会话持久化到 `~/.hmbb-gateway`（可通过 `HMBB_STATE_DIR` 覆盖），重启网关后保持登录态并减少重复触发验证码
  - 浏览器仅持有 `HttpOnly` `sid` Cookie；上游 `token` / `USERUID` / `xp2pInfo` / `deviceSecrect` 均留在网关进程内
- **设备与实时直播**
  - 设备列表、在线/离线状态与协议类型展示
  - 实时 HTTP-FLV 播放（`mpegts.js`）、清晰度切换、全屏、音量滑块、断线提示与重连
  - 旧版 TUTK 协议设备会明确提示暂不支持网页直播与回放
- **摄像头控制**
  - 云台方向（`UYTKZ`）、自动追踪（`PTZ_TRACK`）、哭声灵敏度（`CRY_DETECT_SENSE`）、睡眠追踪（`SLEEP_TRACKING`）、水平/垂直翻转（`UISPC`）、夜视/强制彩色（`FORCE_RGB`）、画面水印、LED 等
  - 指令由网关使用设备密钥加密后经本地 XP2P 中继下发
- **SD 卡录像回放与保存**
  - 按日期读取摄像头录像索引并切片播放，支持倍速、全屏、宝宝状态事件叠加与时间线
  - FLV 帧边界无损直出保存（无需转码，可用 VLC / PotPlayer / IINA 等直接播放）
  - 保存时长支持预设 1 / 5 / 15 / 30 分钟、1 / 2 小时，以及自定义 1 分钟～2 小时（最短 `10s`，最长 `7200s`）
  - 支持勾选多个片段，按 15 分钟 / 30 分钟 / 1 小时 / 2 小时分段执行串行批量保存队列
- **云端记录与抓拍**
  - “云端记录 / 抓拍与视频”模式：精彩抓拍与视频、云端事件列表、预览与下载
  - 网关侧对 OSS 媒体做 HTTPS 域名白名单与 SSRF 防护、前缀解密与临时文件 LRU 缓存，浏览器只接触不透明 `mediaId`
  - 云端抓拍/视频同样支持本地批量下载、WebDAV 与 Samba 保存
- **保存目标**
  - **本地下载**：浏览器直接下载 `.flv` 或云端媒体文件
  - **WebDAV**：网关流式直传（`MKCOL` + `PUT`），兼容 Alist、群晖/威联通 NAS、Nextcloud 等
  - **Samba（SMB2/SMB3）**：通过 `smbclient` 流式上传，先写隐藏临时文件并在成功后原子重命名
  - 默认保存子目录均为 `/hmbb-playback`，可在页面或环境变量中调整

## 目录结构

- `gateway/`：本地网关（Fastify + TypeScript，默认监听 `127.0.0.1:19000`）
  - `src/server.ts`：入口、前端静态托管、状态恢复与 `buildApp()` 依赖注入
  - `src/routes.ts`：鉴权、设备、直播、回放、WebDAV、Samba、云端与指令路由
  - `src/crypto.ts`：复刻 `libImageDecrypt.so` 的 `postBody(params, mode)`（AES-128-CBC-PKCS7 + MD5 加盐签名 + 双层 Base64）
  - `src/commands.ts`：`baby2`/`baby3`/`baby4` 的腾讯 XP2P 控制指令与流地址构造器
  - `src/upstream.ts`：官方接口 `https://hmbaby.simshine.cn/` 客户端（登录、设备白名单、P2P 信息、状态查询、响应头 `token` 轮换）
  - `src/session.ts` & `src/state.ts`：会话与凭据隔离、`uniqueDevice` 及会话持久化
  - `src/media.ts`：本地中继对接与直播授权管理
  - `src/webdav.ts` / `src/samba.ts` / `src/cloudMedia.ts`：流式保存与云端媒体安全拉取
- `web/`：Vue 3 + TypeScript + Vite + `mpegts.js` 前端
  - `src/pages/Login.vue`：手机号密码登录与短信验证码流程
  - `src/pages/Devices.vue`：设备列表与在线状态
  - `src/pages/Live.vue`：实时直播、全屏、音量、云台方向盘与控制面板
  - `src/pages/Playback.vue`：SD 卡回放、保存配置、批量队列、云端事件/抓拍
  - `src/utils/babyStatus.ts` & `src/utils/batchSave.ts`：宝宝状态事件映射与批量切片规划
- `relay-xp2p/`：免手机的本地 XP2P 中继
  - 在 `hmbb-bionic-python:arm64` 容器内运行 APK 中的 `libiot_video_demo.so`，仅绑定回环地址
  - 为网关提供 `GET /health`、`GET /live`、`POST /command`；`xp2pInfo` 与指令载荷不会写入日志或回显到错误响应
  - 详见 [`relay-xp2p/README.md`](relay-xp2p/README.md) 与 [`relay-xp2p/ABI.md`](relay-xp2p/ABI.md)
- `start.sh`：一键启动脚本（启动 XP2P 中继、必要时构建前端、启动网关）

## 快速启动

### 前置条件

- Node.js >= 24 与 npm（`gateway/package.json` 要求）
- Docker，以及 ARM64 镜像 `hmbb-bionic-python:arm64`（本地 XP2P 中继使用）
- 自有 APK 或提取出的 `libiot_video_demo.so`（不入库；中继启动时按以下顺序查找：`XP2P_SO_PATH` → `/tmp/hmbb_analysis/apk/lib/arm64-v8a/libiot_video_demo.so` → `/tmp/hmbb_xp2p_lib/libiot_video_demo.so` → 从 `海马爸比.apk` 自动解压）
- Samba 保存功能需要系统安装 `smbclient`（WebDAV 与本地下载不需要）

### 方式一：一键启动（推荐）

```bash
npm install --prefix gateway
npm install --prefix web
./start.sh
```

脚本会先检查 `http://127.0.0.1:19001/health`，若中继未运行则通过 Docker 启动；若 `web/dist/index.html` 不存在会自动构建前端；最后在 `http://127.0.0.1:19000` 启动网关。浏览器打开 `http://127.0.0.1:19000` 即可使用（前端由网关同源托管，`HttpOnly` Cookie 直接生效）。

### 方式二：手动分步启动

```bash
# 1) 启动本地 XP2P 中继（另开终端或后台运行）
./relay-xp2p/start-relay.sh

# 2) 构建前端
cd web && npm install && npm run build

# 3) 启动网关
cd ../gateway && npm install && npm run dev
```

### 方式三：开发模式（热重载）

终端 1：

```bash
cd gateway && npm run dev
```

终端 2：

```bash
cd web && npm run dev
```

打开 `http://127.0.0.1:5173`（Vite 自动代理 `/api` 与 `/live` 到 `127.0.0.1:19000`）。如需无网关预览 UI，可执行 `VITE_MOCK=1 npm run dev`。

### 环境变量

网关：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `19000` | 网关监听端口 |
| `HOST` | `127.0.0.1` | 网关监听地址 |
| `RELAY_ORIGIN` | `http://127.0.0.1:19001` | 本地 XP2P 中继地址 |
| `HMBB_STATE_DIR` | `~/.hmbb-gateway` | `uniqueDevice` 与会话持久化目录（`0700`/`0600` 权限） |
| `WEBDAV_URL` | 空 | 默认 WebDAV 服务器地址 |
| `WEBDAV_USER` / `WEBDAV_PASS` | 空 | 默认 WebDAV 账号密码 |
| `WEBDAV_BASE_PATH` | `/hmbb-playback` | WebDAV 保存子目录 |
| `SAMBA_SHARE` | 空 | 默认 Samba 共享路径（如 `//192.168.1.10/baby`） |
| `SAMBA_USER` / `SAMBA_PASS` / `SAMBA_DOMAIN` | 空 | 默认 Samba 凭据与域/工作组 |
| `SAMBA_PORT` | 空（`smbclient` 默认端口） | Samba 端口 |
| `SAMBA_BASE_PATH` | `/hmbb-playback` | Samba 保存子目录 |

中继（`relay-xp2p/start-relay.sh`）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `RELAY_HOST` | `127.0.0.1` | 仅允许回环地址 |
| `RELAY_PORT` | `19001` | 中继监听端口 |
| `RELAY_MODE` | `native` | `mock` 仅用于健康检查，不启用原生传输 |
| `RELAY_IMAGE` | `hmbb-bionic-python:arm64` | 运行的 ARM64 镜像 |
| `RELAY_IDLE_TIMEOUT` | `300` | 无租约会话的空闲回收秒数 |
| `RELAY_START_TIMEOUT` | `15` | 原生会话启动就绪超时秒数 |
| `RELAY_COMMAND_TIMEOUT_US` | `5000000` | 默认指令超时（微秒） |
| `XP2P_SO_PATH` | 自动 | 显式指定 `libiot_video_demo.so` 路径 |
| `APK_PATH` | 自动 | 显式指定用于解压 `.so` 的 APK 路径 |
| `RELAY_CONTAINER_NAME` | 空 | 可选 Docker 容器名 |
| `XP2P_NATIVE_LOGS` | `0` | 设为 `1` 允许原生库输出日志（可能包含票据，谨慎开启） |

## 接口概览

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/api/auth/login` | 手机号密码登录（返回是否需短信验证） |
| `POST` | `/api/auth/send-sms` | 发送短信验证码 |
| `POST` | `/api/auth/logout` | 登出并断开该会话所有流 |
| `GET` | `/api/auth/me` | 当前会话信息 |
| `GET` | `/api/devices` | 设备列表与状态 |
| `GET` | `/api/devices/:id/live` | 申请直播授权（清晰度/流地址） |
| `GET` | `/live/:deviceId.flv` | 实时 FLV 代理流 |
| `GET` | `/api/devices/:id/playback/records` | 查询 SD 卡回放录像与事件 |
| `GET` | `/api/devices/:id/playback/stream` | 获取回放授权与分段流地址 |
| `GET` | `/playback/:deviceId.flv` | 回放 FLV 流 |
| `GET` | `/playback/:deviceId/download` | 下载回放 FLV 片段 |
| `POST` | `/api/devices/:id/playback/save-webdav` | 流式保存回放片段到 WebDAV |
| `POST` | `/api/devices/:id/playback/save-samba` | 流式保存回放片段到 Samba |
| `GET` | `/api/webdav/status` / `POST /api/webdav/test` | WebDAV 配置状态 / 连通性测试 |
| `GET` | `/api/samba/status` / `POST /api/samba/test` | Samba 配置状态 / 连通性测试 |
| `GET` | `/api/devices/:id/cloud/events` | 云端事件列表 |
| `GET` | `/api/devices/:id/cloud/moments` | 云端精彩抓拍与视频列表 |
| `GET` | `/api/devices/:id/cloud/media/:mediaId` | 云端媒体预览/下载（支持 Range，`?download=1`） |
| `POST` | `/api/devices/:id/cloud/save-webdav` | 保存云端媒体到 WebDAV |
| `POST` | `/api/devices/:id/cloud/save-samba` | 保存云端媒体到 Samba |
| `POST` | `/api/devices/:id/command` | 下发摄像头控制指令 |

## 安全与隐私设计

- 上游 `token`、`USERUID`、`xp2pInfo`、`deviceSecrect` 只存在于网关进程内存中，不返回给浏览器；浏览器仅持有 `HttpOnly` 会话 Cookie
- 直播/回放流的授权有效期为 60 秒，每次打开或重连都会校验会话与设备归属；登出或上游 `500713` 会立即销毁会话并断开流
- 本地状态目录权限为 `0700`、持久化文件为 `0600`；WebDAV / Samba 凭据不会写入日志或错误响应
- Samba 凭据通过 `0600` 临时认证文件传给 `smbclient`（不放在命令行参数中），上传先写隐藏临时文件并在成功后原子重命名
- 云端媒体代理仅允许白名单 HTTPS 域名、拒绝重定向并校验 DNS 防 SSRF；解密临时文件使用 `0600` 权限并按 LRU 清理
- XP2P 中继仅绑定 `127.0.0.1`，拒绝非回环地址启动

## 验证与测试

```bash
# 网关单元测试与类型检查
cd gateway && npm test && npm run typecheck

# 前端类型检查与构建
cd ../web && npm run build

# XP2P 中继测试（使用 fake adapter，无需 ARM64 .so）
cd .. && python3 -m unittest discover -s relay-xp2p -v
```
