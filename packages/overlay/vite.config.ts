import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue()],
  define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
      __APP_VERSION__: JSON.stringify(process.env.npm_package_version),
  },
  build: {
    lib: { entry: 'src/main.ts', formats: ['iife'], name: 'C11N', fileName: () => 'overlay.js' },
    cssCodeSplit: false,
    rollupOptions: { output: { assetFileNames: 'overlay.[ext]' } },
  },
})
