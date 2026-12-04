import { defineConfig } from 'vite';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@lan-soccer/shared': path.resolve(__dirname, '../shared'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
      '/mcp': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
      '/skill': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
      '/SKILL.md': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
      '/llms.txt': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
      '/feedback-protocol.md': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://127.0.0.1:3001',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
