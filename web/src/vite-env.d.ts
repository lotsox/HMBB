/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Set to "1" to run the UI against built-in mock data (no gateway needed). */
  readonly VITE_MOCK?: string;
}
