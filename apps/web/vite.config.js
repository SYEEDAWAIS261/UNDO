import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const api = process.env.API_PROXY_TARGET || 'http://localhost:4000';

export default defineConfig({
  plugins: [react()],
  // The documentation in apps/docs is imported as text and rendered in the app.
  server: { port: 5173, strictPort: true, proxy: { '/api': api }, fs: { allow: ['../..'] } },
  preview: { port: 5173, strictPort: true, proxy: { '/api': api } },
  build: { chunkSizeWarningLimit: 700 },
});
