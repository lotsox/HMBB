import { ref } from "vue";

export type ToastType = "success" | "error" | "warning" | "info";

export interface Toast {
  id: number;
  type: ToastType;
  text: string;
}

const toasts = ref<Toast[]>([]);
const timers = new Map<number, number>();
let seq = 0;
const MAX_VISIBLE = 4;

function dismiss(id: number): void {
  toasts.value = toasts.value.filter(t => t.id !== id);
  const timer = timers.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timers.delete(id);
  }
}

function push(type: ToastType, text: string, duration = 2600): number {
  const id = ++seq;
  toasts.value = [...toasts.value, { id, type, text }].slice(-MAX_VISIBLE);
  timers.set(
    id,
    window.setTimeout(() => dismiss(id), duration),
  );
  return id;
}

export function useToasts() {
  return {
    toasts,
    push,
    dismiss,
    success: (text: string) => push("success", text),
    error: (text: string) => push("error", text, 4000),
    warning: (text: string) => push("warning", text, 3400),
    info: (text: string) => push("info", text),
  };
}
