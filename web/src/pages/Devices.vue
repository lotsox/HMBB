<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { describeError, IS_MOCK, logout } from "../api";
import Icon from "../components/Icon.vue";
import { useToasts } from "../composables/useToast";
import { navigate, routes } from "../router";
import { clearSession, devices, devicesError, devicesState, loadDevices, session } from "../store";
import { PROTOCOL_LABEL, type DeviceItem, type OnlineStatus } from "../types";

const toast = useToasts();

const refreshing = ref(false);
const loggingOut = ref(false);

/** Gateway `onlineStatus` wins; TUTK devices without it must not be mislabelled offline. */
function deviceStatus(device: DeviceItem): OnlineStatus {
  return device.onlineStatus ?? (device.protocol === "tutk" ? "unknown" : device.online ? "online" : "offline");
}

function statusLabel(device: DeviceItem): string {
  const status = deviceStatus(device);
  if (status === "online") return "在线";
  if (status === "offline") return "离线";
  return "状态未知";
}

function statusBadgeClass(device: DeviceItem): string {
  const status = deviceStatus(device);
  if (status === "online") return "badge--success";
  if (status === "offline") return "badge--muted";
  return "badge--warning";
}

function statusDotClass(device: DeviceItem): string {
  const status = deviceStatus(device);
  if (status === "online") return "dot--on";
  if (status === "unknown") return "dot--unknown";
  return "";
}

const onlineCount = computed(() => devices.value.filter(device => deviceStatus(device) === "online").length);
const displayName = computed(() => session.value?.displayName?.trim() || "用户");
const initial = computed(() => displayName.value.slice(0, 1).toUpperCase());
const greeting = computed(() => {
  const hour = new Date().getHours();
  if (hour < 6) return "夜深了";
  if (hour < 12) return "早上好";
  if (hour < 18) return "下午好";
  return "晚上好";
});
const isLoading = computed(() => devicesState.value === "idle" || devicesState.value === "loading");

onMounted(() => {
  void refresh();
});

async function refresh(): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    await loadDevices(true);
  } catch {
    // `devicesState === "error"` renders the message with a retry button.
  } finally {
    refreshing.value = false;
  }
}

async function doLogout(): Promise<void> {
  if (loggingOut.value) return;
  loggingOut.value = true;
  try {
    await logout();
  } catch (err) {
    toast.error(describeError(err));
  } finally {
    loggingOut.value = false;
    clearSession();
    navigate(routes.login);
  }
}

async function copyId(id: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(id);
    toast.success("设备 ID 已复制");
  } catch {
    toast.warning("复制失败，请手动选择复制");
  }
}

function protocolBadge(protocol: keyof typeof PROTOCOL_LABEL): string {
  if (protocol === "tencent") return "badge--accent";
  if (protocol === "tutk") return "badge--warning";
  return "badge--muted";
}
</script>

<template>
  <div class="devices">
    <header class="topbar">
      <div class="brand">
        <span class="brand__mark"><Icon name="video" :size="18" /></span>
        <span class="brand__text">海马爸比 <span class="brand__light">Web 控制台</span></span>
      </div>
      <div class="topbar__spacer" />
      <span v-if="IS_MOCK" class="badge badge--accent">演示模式</span>
      <div class="user-chip" :title="displayName">
        <span class="user-chip__avatar">{{ initial }}</span>
        <span class="user-chip__name">{{ displayName }}</span>
      </div>
      <button class="btn btn--ghost btn--sm" type="button" :disabled="loggingOut" @click="doLogout">
        <Icon name="logout" :size="16" />
        <span>{{ loggingOut ? "退出中…" : "退出登录" }}</span>
      </button>
    </header>

    <main class="devices__main">
      <div class="devices__head">
        <div>
          <h1>{{ greeting }}，{{ displayName }}</h1>
          <p class="devices__sub">
            共 {{ devices.length }} 台设备<template v-if="devices.length">
              · {{ onlineCount }} 台在线</template
            >
          </p>
        </div>
        <button
          class="btn btn--ghost"
          type="button"
          :disabled="refreshing || isLoading"
          @click="refresh"
        >
          <Icon name="refresh" :size="16" :class="{ spin: refreshing || isLoading }" />
          <span>刷新</span>
        </button>
      </div>

      <!-- loading skeleton -->
      <div v-if="isLoading" class="grid" aria-busy="true" aria-label="正在加载设备">
        <article v-for="i in 3" :key="i" class="card device device--skeleton">
          <div class="skeleton skeleton--avatar" />
          <div class="skeleton skeleton--title" />
          <div class="skeleton skeleton--line" />
          <div class="skeleton skeleton--line skeleton--short" />
          <div class="skeleton skeleton--button" />
        </article>
      </div>

      <!-- error -->
      <div v-else-if="devicesState === 'error'" class="card state state--error">
        <Icon name="warning" :size="36" />
        <h2>设备列表加载失败</h2>
        <p>{{ devicesError || "请确认本地网关已启动后重试" }}</p>
        <button class="btn btn--primary" type="button" @click="refresh">
          <Icon name="refresh" :size="16" />
          <span>重试</span>
        </button>
      </div>

      <!-- empty -->
      <div v-else-if="devices.length === 0" class="card state">
        <Icon name="baby" :size="36" />
        <h2>还没有绑定设备</h2>
        <p>请先在手机 App 中绑定摄像头，绑定后会自动同步到这里。</p>
        <button class="btn btn--ghost" type="button" @click="refresh">
          <Icon name="refresh" :size="16" />
          <span>刷新列表</span>
        </button>
      </div>

      <!-- list -->
      <div v-else class="grid">
        <article
          v-for="d in devices"
          :key="d.deviceId"
          class="card device"
          :class="{ 'is-offline': deviceStatus(d) === 'offline' }"
        >
          <div class="device__top">
            <span class="device__icon"><Icon name="video" :size="22" /></span>
            <div class="device__names">
              <h2 class="device__name">{{ d.deviceName || "未命名设备" }}</h2>
              <span class="device__type">
                {{ d.deviceType || "未知型号" }}<template v-if="d.productId"> · {{ d.productId }}</template>
              </span>
            </div>
            <span class="badge" :class="statusBadgeClass(d)">
              <span class="dot" :class="statusDotClass(d)" />
              {{ statusLabel(d) }}
            </span>
          </div>

          <dl class="device__meta">
            <div>
              <dt>协议</dt>
              <dd>
                <span class="badge badge--sm" :class="protocolBadge(d.protocol)">
                  {{ PROTOCOL_LABEL[d.protocol] ?? "未知协议" }}
                </span>
              </dd>
            </div>
            <div>
              <dt>P2P</dt>
              <dd class="mono">{{ d.p2pDeviceName || "—" }}</dd>
            </div>
            <div>
              <dt>设备 ID</dt>
              <dd class="device__id">
                <span class="mono">{{ d.deviceId }}</span>
                <button
                  class="icon-btn icon-btn--xs"
                  type="button"
                  aria-label="复制设备 ID"
                  title="复制设备 ID"
                  @click="copyId(d.deviceId)"
                >
                  <Icon name="copy" :size="14" />
                </button>
              </dd>
            </div>
          </dl>

          <p v-if="d.protocol === 'tutk'" class="device__hint">
            <Icon name="info" :size="14" />
            <span>TUTK 旧版协议 · 暂不支持网页直播</span>
          </p>

          <div class="device__actions">
            <button
              class="btn btn--primary"
              type="button"
              :disabled="deviceStatus(d) === 'offline'"
              @click="navigate(routes.live(d.deviceId))"
            >
              <Icon name="play" :size="16" />
              <span>{{ deviceStatus(d) === "offline" ? "设备离线" : "观看直播" }}</span>
            </button>
            <button
              v-if="d.protocol === 'tencent'"
              class="btn btn--ghost"
              type="button"
              :disabled="deviceStatus(d) === 'offline'"
              @click="navigate(routes.playback(d.deviceId))"
            >
              <Icon name="history" :size="16" />
              <span>录像回放</span>
            </button>
          </div>
        </article>
      </div>
    </main>
  </div>
</template>

<style scoped>
.devices {
  min-height: 100dvh;
}

.device__actions {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 8px;
}

.devices__main {
  width: min(100%, 1200px);
  margin: 0 auto;
  padding: 32px 24px 64px;
}

.devices__head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 24px;
}

.devices__head h1 {
  font-size: 26px;
  font-weight: 700;
  letter-spacing: -0.01em;
}

.devices__sub {
  margin-top: 4px;
  color: var(--text-2);
  font-size: 14px;
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 20px;
}

/* ---- device card ---- */
.device {
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 22px;
  transition: border-color 0.15s ease, transform 0.15s ease;
}

.device:not(.is-offline, .device--skeleton):hover {
  border-color: var(--border-strong);
  transform: translateY(-2px);
}

.device.is-offline {
  opacity: 0.78;
}

.device__top {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.device__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 46px;
  border-radius: 12px;
  background: linear-gradient(135deg, var(--accent-soft), rgba(56, 189, 248, 0.12));
  color: var(--accent);
  border: 1px solid rgba(45, 212, 191, 0.2);
  flex-shrink: 0;
}

.is-offline .device__icon {
  color: var(--text-2);
  background: var(--panel-2);
  border-color: var(--border);
}

.device__names {
  flex: 1;
  min-width: 0;
  margin-top: 2px;
}

.device__name {
  font-size: 17px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.device__type {
  display: block;
  margin-top: 2px;
  font-size: 12px;
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.device__meta {
  margin: 0;
  display: grid;
  gap: 8px;
  padding: 14px 16px;
  border-radius: var(--radius-sm);
  background: var(--bg-soft);
  border: 1px solid var(--border);
}

.device__meta > div {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
}

.device__meta dt {
  font-size: 12px;
  color: var(--text-3);
}

.device__meta dd {
  margin: 0;
  min-width: 0;
  color: var(--text-2);
}

.device__id {
  display: flex;
  align-items: center;
  gap: 6px;
}

.device__id .mono {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.device__hint {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--warning-soft);
  color: #fde68a;
  font-size: 13px;
  line-height: 1.4;
}

.dot--unknown {
  background: var(--warning);
  box-shadow: 0 0 0 3px var(--warning-soft);
}

.device .btn--block {
  margin-top: auto;
}

/* ---- states ---- */
.state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 56px 24px;
  text-align: center;
  color: var(--text-2);
}

.state h2 {
  font-size: 18px;
  color: var(--text);
}

.state p {
  max-width: 420px;
  font-size: 14px;
}

.state .btn {
  margin-top: 10px;
}

.state--error .icon {
  color: var(--warning);
}

.state:not(.state--error) > .icon {
  color: var(--accent);
}

/* ---- skeleton ---- */
.device--skeleton {
  pointer-events: none;
}

.skeleton {
  border-radius: 8px;
  background: linear-gradient(90deg, var(--panel-2) 25%, var(--panel-3) 50%, var(--panel-2) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.4s linear infinite;
}

.skeleton--avatar {
  width: 46px;
  height: 46px;
  border-radius: 12px;
}

.skeleton--title {
  width: 50%;
  height: 18px;
}

.skeleton--line {
  width: 100%;
  height: 14px;
}

.skeleton--short {
  width: 65%;
}

.skeleton--button {
  width: 100%;
  height: 40px;
  border-radius: 10px;
  margin-top: auto;
}

@keyframes shimmer {
  from {
    background-position: 200% 0;
  }
  to {
    background-position: -200% 0;
  }
}

@media (max-width: 640px) {
  .devices__main {
    padding: 20px 14px 48px;
  }

  .devices__head {
    align-items: flex-start;
    flex-direction: column;
  }

  .devices__head h1 {
    font-size: 22px;
  }

  .grid {
    grid-template-columns: 1fr;
  }
}
</style>
