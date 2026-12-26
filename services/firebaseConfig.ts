import staticFirebaseConfig from "../firebase-applet-config.json";

export interface FirebaseRuntimeConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  firestoreDatabaseId: string;
  storageBucket: string;
  messagingSenderId: string;
  measurementId: string;
  oAuthClientId: string;
  recaptchaSiteKey: string;
}

declare global {
  interface Window {
    __FIREBASE_CONFIG__?: Partial<FirebaseRuntimeConfig>;
  }
}

function pickValue(...values: Array<string | undefined | null>): string {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return "";
}

export function resolveFirebaseConfig(): FirebaseRuntimeConfig {
  const runtimeCfg: Partial<FirebaseRuntimeConfig> =
    typeof window !== "undefined" && window.__FIREBASE_CONFIG__
      ? window.__FIREBASE_CONFIG__
      : {};

  const viteEnv = (import.meta as any).env || {};
  const fileCfg = (staticFirebaseConfig || {}) as Partial<FirebaseRuntimeConfig>;

  return {
    projectId: pickValue(runtimeCfg.projectId, viteEnv.VITE_FIREBASE_PROJECT_ID, fileCfg.projectId),
    appId: pickValue(runtimeCfg.appId, viteEnv.VITE_FIREBASE_APP_ID, fileCfg.appId),
    apiKey: pickValue(runtimeCfg.apiKey, viteEnv.VITE_FIREBASE_API_KEY, fileCfg.apiKey),
    authDomain: pickValue(runtimeCfg.authDomain, viteEnv.VITE_FIREBASE_AUTH_DOMAIN, fileCfg.authDomain),
    firestoreDatabaseId: pickValue(
      runtimeCfg.firestoreDatabaseId,
      viteEnv.VITE_FIREBASE_FIRESTORE_DATABASE_ID,
      fileCfg.firestoreDatabaseId
    ),
    storageBucket: pickValue(runtimeCfg.storageBucket, viteEnv.VITE_FIREBASE_STORAGE_BUCKET, fileCfg.storageBucket),
    messagingSenderId: pickValue(
      runtimeCfg.messagingSenderId,
      viteEnv.VITE_FIREBASE_MESSAGING_SENDER_ID,
      fileCfg.messagingSenderId
    ),
    measurementId: pickValue(runtimeCfg.measurementId, viteEnv.VITE_FIREBASE_MEASUREMENT_ID, fileCfg.measurementId),
    oAuthClientId: pickValue(runtimeCfg.oAuthClientId, viteEnv.VITE_FIREBASE_OAUTH_CLIENT_ID, fileCfg.oAuthClientId),
    recaptchaSiteKey: pickValue(
      runtimeCfg.recaptchaSiteKey,
      viteEnv.VITE_FIREBASE_RECAPTCHA_SITE_KEY,
      fileCfg.recaptchaSiteKey
    ),
  };
}

export const resolvedFirebaseConfig: FirebaseRuntimeConfig = resolveFirebaseConfig();

export const isFirebaseConfigured: boolean = Boolean(
  resolvedFirebaseConfig.apiKey && resolvedFirebaseConfig.projectId
);
