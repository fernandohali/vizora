import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Polling keeps hot reload reliable when the source is bind-mounted into Docker on Windows.
  server: { watch: { usePolling: true } },
});
