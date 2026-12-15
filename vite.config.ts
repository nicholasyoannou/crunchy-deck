import { sveltekit } from '@sveltejs/kit/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [sveltekit()],
  optimizeDeps: {
    include: ['shaka-player/dist/shaka-player.compiled.js', 'trystero', 'qrcode']
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'electron/**/*.test.ts']
  }
})
