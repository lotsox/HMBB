<script setup lang="ts" generic="T extends string | number">
import Icon from "./Icon.vue";
import type { SegmentOption } from "../types";

withDefaults(
  defineProps<{
    options: ReadonlyArray<SegmentOption<T>>;
    modelValue: T;
    disabled?: boolean;
    ariaLabel?: string;
    size?: "sm" | "md";
  }>(),
  { disabled: false, ariaLabel: undefined, size: "md" },
);

const emit = defineEmits<{ "update:modelValue": [value: T] }>();
</script>

<template>
  <div class="seg" :class="`seg--${size}`" role="radiogroup" :aria-label="ariaLabel">
    <button
      v-for="opt in options"
      :key="String(opt.value)"
      type="button"
      role="radio"
      class="seg__btn"
      :class="{ 'is-active': opt.value === modelValue }"
      :aria-checked="opt.value === modelValue"
      :disabled="disabled"
      @click="emit('update:modelValue', opt.value)"
    >
      <Icon v-if="opt.icon" :name="opt.icon" :size="14" />
      <span>{{ opt.label }}</span>
    </button>
  </div>
</template>

<style scoped>
.seg {
  display: inline-flex;
  padding: 3px;
  gap: 2px;
  border-radius: 10px;
  background: var(--bg-soft);
  border: 1px solid var(--border);
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}

.seg::-webkit-scrollbar {
  display: none;
}

.seg__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-2);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 0.15s ease, color 0.15s ease;
}

.seg--sm .seg__btn {
  height: 26px;
  padding: 0 9px;
  font-size: 12px;
}

.seg__btn:hover:not(:disabled, .is-active) {
  color: var(--text);
  background: var(--panel-2);
}

.seg__btn.is-active {
  background: var(--panel-3);
  color: var(--text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.4), inset 0 0 0 1px var(--border-strong);
}

.seg__btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
</style>
