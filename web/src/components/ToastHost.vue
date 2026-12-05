<script setup lang="ts">
import Icon from "./Icon.vue";
import type { IconName } from "../icons";
import { useToasts, type ToastType } from "../composables/useToast";

const { toasts, dismiss } = useToasts();

const ICON: Record<ToastType, IconName> = {
  success: "check",
  error: "error",
  warning: "warning",
  info: "info",
};
</script>

<template>
  <TransitionGroup name="toast" tag="div" class="toast-host" aria-live="polite">
    <div
      v-for="t in toasts"
      :key="t.id"
      class="toast"
      :class="[`toast--${t.type}`]"
      role="status"
    >
      <span class="toast__icon"><Icon :name="ICON[t.type]" :size="16" /></span>
      <span class="toast__text">{{ t.text }}</span>
      <button class="toast__close" type="button" aria-label="关闭提示" @click="dismiss(t.id)">
        <Icon name="x" :size="14" />
      </button>
    </div>
  </TransitionGroup>
</template>

<style scoped>
.toast-host {
  position: fixed;
  top: 72px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 1000;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(92vw, 420px);
  pointer-events: none;
}

.toast {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 10px 10px 12px;
  border-radius: 12px;
  background: rgba(18, 25, 35, 0.96);
  border: 1px solid var(--border-strong);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
  color: var(--text);
  font-size: 13px;
  line-height: 1.4;
  pointer-events: auto;
  backdrop-filter: blur(10px);
}

.toast__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 8px;
  flex-shrink: 0;
}

.toast--success .toast__icon {
  background: var(--success-soft);
  color: var(--success);
}

.toast--error .toast__icon {
  background: var(--danger-soft);
  color: var(--danger);
}

.toast--warning .toast__icon {
  background: var(--warning-soft);
  color: var(--warning);
}

.toast--info .toast__icon {
  background: var(--info-soft, rgba(56, 189, 248, 0.14));
  color: var(--info, #7dd3fc);
}

.toast__text {
  flex: 1;
  min-width: 0;
}

.toast__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-3);
  flex-shrink: 0;
}

.toast__close:hover {
  background: var(--panel-3);
  color: var(--text);
}

.toast-enter-active,
.toast-leave-active,
.toast-move {
  transition: opacity 0.22s ease, transform 0.22s ease;
}

.toast-enter-from {
  opacity: 0;
  transform: translateY(-8px) scale(0.98);
}

.toast-leave-to {
  opacity: 0;
  transform: translateX(16px);
}
</style>
