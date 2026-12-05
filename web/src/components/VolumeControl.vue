<script setup lang="ts">
import { computed, ref, watch } from "vue";
import Icon from "./Icon.vue";

const props = defineProps<{
  muted: boolean;
  /** Volume percentage in `0..100`. */
  volume: number;
}>();

const emit = defineEmits<{
  (e: "update:muted", value: boolean): void;
  (e: "update:volume", value: number): void;
}>();

const lastNonZero = ref(props.volume > 0 ? props.volume : 80);

watch(
  () => props.volume,
  val => {
    if (val > 0) lastNonZero.value = val;
  },
);

const effectiveVolume = computed(() => (props.muted ? 0 : Math.min(100, Math.max(0, Math.round(props.volume)))));
const isEffectivelyMuted = computed(() => props.muted || effectiveVolume.value === 0);

const trackStyle = computed(() => ({
  background: `linear-gradient(to right, var(--accent, #38bdf8) ${effectiveVolume.value}%, rgba(255, 255, 255, 0.22) ${effectiveVolume.value}%)`,
}));

function toggleMute(): void {
  if (isEffectivelyMuted.value) {
    const restored = lastNonZero.value > 0 ? lastNonZero.value : 80;
    if (props.volume <= 0) emit("update:volume", restored);
    emit("update:muted", false);
  } else {
    emit("update:muted", true);
  }
}

function onInput(event: Event): void {
  const input = event.target as HTMLInputElement;
  const next = Math.min(100, Math.max(0, Math.round(Number(input.value) || 0)));
  emit("update:volume", next);
  if (next === 0) {
    emit("update:muted", true);
  } else if (props.muted) {
    emit("update:muted", false);
  }
}
</script>

<template>
  <div class="vol" @dblclick.stop>
    <button
      class="vol__btn"
      type="button"
      :aria-label="isEffectivelyMuted ? '取消静音' : '静音'"
      :title="isEffectivelyMuted ? '取消静音' : '静音'"
      @click="toggleMute"
    >
      <Icon :name="isEffectivelyMuted ? 'volume-x' : 'volume'" :size="18" />
    </button>
    <input
      class="vol__range"
      type="range"
      min="0"
      max="100"
      step="1"
      :value="effectiveVolume"
      :style="trackStyle"
      aria-label="音量调节"
      :title="`音量 ${effectiveVolume}%`"
      @input="onInput"
    />
    <span class="vol__pct mono">{{ effectiveVolume }}%</span>
  </div>
</template>

<style scoped>
.vol {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 0 8px 0 0;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(15, 23, 34, 0.65);
}

.vol__btn {
  display: inline-grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: #fff;
  cursor: pointer;
}

.vol__btn:hover {
  background: rgba(56, 189, 248, 0.24);
}

.vol__range {
  -webkit-appearance: none;
  appearance: none;
  width: 76px;
  height: 4px;
  border-radius: 999px;
  outline: none;
  cursor: pointer;
}

.vol__range::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #fff;
  border: 2px solid var(--accent, #38bdf8);
  cursor: pointer;
}

.vol__range::-moz-range-thumb {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #fff;
  border: 2px solid var(--accent, #38bdf8);
  cursor: pointer;
}

.vol__pct {
  min-width: 32px;
  font-size: 11px;
  color: rgba(255, 255, 255, 0.82);
  text-align: right;
  user-select: none;
}

@media (max-width: 520px) {
  .vol__range {
    width: 56px;
  }
  .vol__pct {
    display: none;
  }
}
</style>
