<script setup lang="ts">
import Icon from "./Icon.vue";

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    disabled?: boolean;
    busy?: boolean;
    label?: string;
  }>(),
  { disabled: false, busy: false, label: undefined },
);

const emit = defineEmits<{ "update:modelValue": [value: boolean] }>();

function toggle(): void {
  if (props.disabled || props.busy) return;
  emit("update:modelValue", !props.modelValue);
}
</script>

<template>
  <button
    type="button"
    role="switch"
    class="switch"
    :class="{ 'switch--on': modelValue, 'switch--busy': busy }"
    :aria-checked="modelValue"
    :aria-label="label"
    :aria-busy="busy"
    :disabled="disabled"
    @click="toggle"
  >
    <span class="switch__track">
      <span v-if="busy" class="switch__spinner" />
      <span v-else class="switch__knob" />
    </span>
  </button>
</template>

<style scoped>
.switch {
  display: inline-flex;
  align-items: center;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  flex-shrink: 0;
}

.switch__track {
  position: relative;
  width: 42px;
  height: 24px;
  border-radius: 999px;
  background: var(--panel-3);
  border: 1px solid var(--border-strong);
  transition: background-color 0.18s ease, border-color 0.18s ease;
}

.switch--on .switch__track {
  background: linear-gradient(135deg, var(--accent), var(--accent-2));
  border-color: transparent;
}

.switch__knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.4);
  transition: transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
}

.switch--on .switch__knob {
  transform: translateX(18px);
}

.switch__spinner {
  position: absolute;
  inset: 6px 13px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #fff;
  animation: spin 0.8s linear infinite;
}

.switch--busy .switch__track {
  background: var(--accent-strong, var(--accent));
}

.switch:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.switch:not(:disabled):hover .switch__track {
  border-color: var(--accent);
}

.switch:not(:disabled) {
  cursor: pointer;
}
</style>
