import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig(({ command }) => ({
  plugins: [vue()],
  define: {
    // The lib build inlines Vue, which reads process.env.NODE_ENV. The dev
    // server sets it itself (development, so Vue's devtools and warnings work).
    ...(command === 'build' ? { 'process.env.NODE_ENV': JSON.stringify('production') } : {}),
    __APP_VERSION__: JSON.stringify(process.env.npm_package_version),
  },
  // Dev only: `c11n serve --overlay-dev` proxies /__c11n/ here and injects
  // /__c11n/src/main.ts as a module. The base keeps
  // every module, dep and HMR websocket URL under /__c11n/, so they all go
  // through the proxy (same origin as the reviewed page, session-gated).
  base: command === 'serve' ? '/__c11n/' : '/',
  server: {
    host: '127.0.0.1',
    // Keep in sync with OverlayDevPort in internal/config/config.go.
    port: 5180,
    strictPort: true,
  },
  build: {
    lib: { entry: 'src/main.ts', formats: ['iife'], name: 'C11N', fileName: () => 'overlay.js' },
    cssCodeSplit: false,
    rollupOptions: { output: { assetFileNames: 'overlay.[ext]' } },
  },
}))
