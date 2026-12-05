<script setup lang="ts">
import { computed, watch } from "vue";
import { setUnauthorizedHandler } from "./api";
import Icon from "./components/Icon.vue";
import ToastHost from "./components/ToastHost.vue";
import Devices from "./pages/Devices.vue";
import Live from "./pages/Live.vue";
import Login from "./pages/Login.vue";
import Playback from "./pages/Playback.vue";
import { navigate, routes, useRoute } from "./router";
import { clearSession, refreshSession, session } from "./store";

const route = useRoute();

// Any 401 from the gateway → forget the client-side session and go to the login page.
setUnauthorizedHandler(() => {
  clearSession();
  navigate(routes.login);
});

void refreshSession();

const booting = computed(() => session.value === undefined);
const liveDeviceId = computed(() => (route.value.name === "live" ? route.value.deviceId : ""));
const playbackDeviceId = computed(() => (route.value.name === "playback" ? route.value.deviceId : ""));
const needsAuth = computed(() => route.value.name !== "login");
const showSplash = computed(() => booting.value || (session.value === null && needsAuth.value));

// Hash-route guard: login is public, everything else needs a session.
watch(
  [route, session],
  ([current, sess]) => {
    if (sess === undefined) return;
    if (sess === null && current.name !== "login") {
      navigate(routes.login);
      return;
    }
    if (sess && current.name === "login") {
      navigate(routes.devices);
      return;
    }
    if (current.name === "not-found") {
      navigate(sess ? routes.devices : routes.login);
    }
  },
  { immediate: true },
);
</script>

<template>
  <ToastHost />

  <div v-if="showSplash" class="boot" aria-busy="true">
    <span class="brand__mark brand__mark--lg"><Icon name="video" :size="26" /></span>
    <span class="spinner" />
    <p>正在连接本地网关…</p>
  </div>

  <Login v-else-if="route.name === 'login'" />
  <Devices v-else-if="route.name === 'devices'" />
  <Live v-else-if="route.name === 'live'" :device-id="liveDeviceId" />
  <Playback v-else-if="route.name === 'playback'" :device-id="playbackDeviceId" />

  <div v-else class="boot">
    <span class="brand__mark brand__mark--lg"><Icon name="video" :size="26" /></span>
    <h1>页面不存在</h1>
    <p>正在返回设备列表…</p>
  </div>
</template>
