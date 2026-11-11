import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import { hasValidSession, panelAuth } from './auth/panelAuth';

// Alvos do proxy (rede do host por padrão; ajuste via env no Compose).
const API_TARGET = process.env.UEFLUX_PROXY_API ?? 'http://127.0.0.1:4000';
const AI_TARGET = process.env.UEFLUX_PROXY_AI ?? 'http://127.0.0.1:8000';

// WebSocket (tempo real) só com sessão válida quando o login está ativo.
const guardWebSocket: ProxyOptions['configure'] = (proxy) => {
  proxy.on('proxyReqWs', (_proxyReq, req, socket) => {
    if (!hasValidSession(req)) socket.destroy();
  });
};

export default defineConfig({
  plugins: [react(), panelAuth()],
  server: {
    // Polling keeps hot reload reliable when the source is bind-mounted into Docker on Windows.
    watch: { usePolling: true },
    allowedHosts: ['.trycloudflare.com'],
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: true },
      '/snapshots': { target: API_TARGET, changeOrigin: true },
      '/socket.io': { target: API_TARGET, changeOrigin: true, ws: true, configure: guardWebSocket },
      '^/ai/': { target: AI_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/ai/, '') },
    },
  },
});
