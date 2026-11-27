import type { CapacitorConfig } from '@capacitor/cli';

// The APK bundles the built web app locally (webDir: 'dist'), so it works
// without a PC. The backend address is configured inside the app
// (Settings → «Адрес сервера») and can be changed without rebuilding.
//
// Optional build-time override for development against a live dev server:
//   CAPACITOR_SERVER_URL=http://192.168.1.10:5000 npx cap sync android
const rawUrl = process.env.CAPACITOR_SERVER_URL;
const serverUrl = rawUrl === undefined ? '' : rawUrl.trim();

const config: CapacitorConfig = {
  appId: 'com.openmusic.app',
  appName: 'OpenMusic',
  webDir: 'dist',
  server: {
    // http origin lets the WebView call local http://192.168.x.x backends
    // without mixed-content blocking. Cleartext is enabled in the manifest.
    androidScheme: 'http',
    cleartext: true,
    ...(serverUrl ? { url: serverUrl } : {}),
  },
  android: {
    allowMixedContent: true,
  },
};

export default config;
