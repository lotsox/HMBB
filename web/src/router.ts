import { onUnmounted, ref, type Ref } from "vue";

export type Route =
  | { name: "login" }
  | { name: "devices" }
  | { name: "live"; deviceId: string }
  | { name: "playback"; deviceId: string }
  | { name: "not-found"; path: string };

export const routes = {
  login: "/login",
  devices: "/devices",
  live: (deviceId: string): string => `/live/${encodeURIComponent(deviceId)}`,
  playback: (deviceId: string): string => `/playback/${encodeURIComponent(deviceId)}`,
} as const;

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Parse a location hash such as `#/live/abc123` into a typed route. */
export function parseHash(hash: string = window.location.hash): Route {
  const raw = hash.replace(/^#/, "");
  const path = raw.split("?")[0] ?? "";
  const segments = path.split("/").filter(Boolean).map(safeDecode);

  if (segments.length === 0) return { name: "devices" };

  const [head, second] = segments;
  if (head === "login" && segments.length === 1) return { name: "login" };
  if (head === "devices" && segments.length === 1) return { name: "devices" };
  if (head === "live" && segments.length === 2 && second) return { name: "live", deviceId: second };
  if (head === "playback" && segments.length === 2 && second) return { name: "playback", deviceId: second };

  return { name: "not-found", path: `/${segments.join("/")}` };
}

/** Navigate to an in-app path (e.g. `/devices`). No-op when already there. */
export function navigate(path: string): void {
  const target = `#${path.startsWith("/") ? path : `/${path}`}`;
  if (window.location.hash !== target) window.location.hash = target;
}

/** Reactive view of the current hash route. */
export function useRoute(): Ref<Route> {
  const route = ref<Route>(parseHash());
  const onChange = (): void => {
    route.value = parseHash();
  };
  window.addEventListener("hashchange", onChange);
  onUnmounted(() => window.removeEventListener("hashchange", onChange));
  return route;
}
