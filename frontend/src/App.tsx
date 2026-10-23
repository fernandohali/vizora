import React, { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { ArrowDownLeft, ArrowUpRight, Users, Video, RefreshCw } from 'lucide-react';
import { Header } from './components/Header';
import { StatCard } from './components/StatCard';
import { RecentEventsTable } from './components/RecentEventsTable';
import { CameraFeedCard } from './components/CameraFeedCard';
import { AccessEvent, RealtimeStats, Camera } from './types';

const BACKEND_URL = 'http://localhost:4000';

export function App() {
  const [isConnected, setIsConnected] = useState(false);
  const [stats, setStats] = useState<RealtimeStats>({
    totalEntries: 1248,
    totalExits: 862,
    estimatedOccupancy: 386,
    onlineCameras: 4,
    totalCameras: 4,
    lastUpdated: new Date().toISOString(),
  });

  const [events, setEvents] = useState<AccessEvent[]>([
    {
      id: 1,
      cameraId: 'cam-portao-principal',
      eventType: 'ENTRY',
      timestamp: new Date().toISOString(),
      camera: { name: 'Portão Principal', location: 'Entrada Sul Feira' },
      snapshotPath: '/snapshots/demo_entry.jpg'
    },
    {
      id: 2,
      cameraId: 'cam-portao-principal',
      eventType: 'ENTRY',
      timestamp: new Date(Date.now() - 15000).toISOString(),
      camera: { name: 'Portão Principal', location: 'Entrada Sul Feira' }
    },
    {
      id: 3,
      cameraId: 'cam-auditorio',
      eventType: 'EXIT',
      timestamp: new Date(Date.now() - 45000).toISOString(),
      camera: { name: 'Pavilhão Central', location: 'Acesso Pavilhão' }
    }
  ]);

  const [cameras] = useState<Camera[]>([
    {
      id: 'cam-portao-principal',
      name: 'Portão Principal (Entrada Sul)',
      location: 'Acesso Principal Feira UESB',
      rtspUrl: 'rtsp://192.168.1.100:554/stream1',
      status: 'ONLINE'
    },
    {
      id: 'cam-pavilhao-central',
      name: 'Pavilhão de Exposições',
      location: 'Módulo de Estandes Acadêmicos',
      rtspUrl: 'rtsp://192.168.1.101:554/stream1',
      status: 'ONLINE'
    }
  ]);

  useEffect(() => {
    // 1. Conexão WebSocket em tempo real
    const socket = io(BACKEND_URL, {
      reconnectionAttempts: 5,
      timeout: 3000,
    });

    socket.on('connect', () => {
      setIsConnected(true);
      console.log('[Socket.io] Conectado ao UEFlux Backend');
    });

    socket.on('disconnect', () => {
      setIsConnected(false);
    });

    // 2. Novo evento disparado pelo motor de IA
    socket.on('ACCESS_EVENT', (newEvent: AccessEvent) => {
      setEvents((prev) => [newEvent, ...prev.slice(0, 49)]);

      setStats((prev) => {
        const isEntry = newEvent.eventType === 'ENTRY';
        const newEntries = isEntry ? prev.totalEntries + 1 : prev.totalEntries;
        const newExits = !isEntry ? prev.totalExits + 1 : prev.totalExits;
        return {
          ...prev,
          totalEntries: newEntries,
          totalExits: newExits,
          estimatedOccupancy: Math.max(0, newEntries - newExits),
          lastUpdated: new Date().toISOString(),
        };
      });
    });

    // 3. Busca inicial de estatísticas da API
    fetch(`${BACKEND_URL}/api/stats/realtime`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && data.totalEntries !== undefined) {
          setStats(data);
        }
      })
      .catch(() => console.log('Usando valores de exemplo enquanto a API inicializa.'));

    fetch(`${BACKEND_URL}/api/events?limit=20`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (Array.isArray(data) && data.length > 0) {
          setEvents(data);
        }
      })
      .catch(() => {});

    return () => {
      socket.disconnect();
    };
  }, []);

  return (
    <div className="min-h-screen flex flex-col bg-slate-950 text-slate-100">
      <Header isConnected={isConnected} />

      <main className="flex-1 max-w-7xl w-full mx-auto p-6 space-y-6">
        {/* Banner Informativo da Feira */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-2xl bg-gradient-to-r from-slate-900 via-slate-900/90 to-cyan-950/40 border border-slate-800">
          <div>
            <h2 className="text-lg font-bold text-white flex items-center gap-2">
              Painel de Lotação e Fluxo em Tempo Real
            </h2>
            <p className="text-xs text-slate-400">
              Câmeras IP PoE conectadas na rede local da UESB • Detecção YOLO26 + ByteTrack
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <RefreshCw className="w-3.5 h-3.5 text-cyan-400 animate-spin" />
            <span>Atualizado: {new Date(stats.lastUpdated).toLocaleTimeString('pt-BR')}</span>
          </div>
        </div>

        {/* 4 Cards de Métricas Principais conforme especificação */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard
            title="Entradas"
            value={stats.totalEntries.toLocaleString('pt-BR')}
            subtitle="Total acumulado no dia"
            icon={ArrowDownLeft}
            variant="emerald"
          />

          <StatCard
            title="Saídas"
            value={stats.totalExits.toLocaleString('pt-BR')}
            subtitle="Pessoas que deixaram o local"
            icon={ArrowUpRight}
            variant="amber"
          />

          <StatCard
            title="Saldo Estimado"
            value={stats.estimatedOccupancy.toLocaleString('pt-BR')}
            subtitle="Presentes no local agora"
            icon={Users}
            variant="cyan"
          />

          <StatCard
            title="Câmeras Online"
            value={`${stats.onlineCameras} / ${stats.totalCameras}`}
            subtitle="Monitoramento ativo nos acessos"
            icon={Video}
            variant="blue"
          />
        </div>

        {/* Grid de Vídeo e Histórico de Acessos */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Câmeras em Tempo Real */}
          <div className="lg:col-span-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">Transmissão das Câmeras (RTSP/WebRTC)</h2>
              <span className="text-xs text-slate-400">MediaMTX Server</span>
            </div>
            <div className="space-y-4">
              {cameras.map((camera) => (
                <CameraFeedCard key={camera.id} camera={camera} />
              ))}
            </div>
          </div>

          {/* Tabela de Eventos Recentes */}
          <div className="lg:col-span-7">
            <RecentEventsTable events={events} />
          </div>
        </div>
      </main>

      <footer className="border-t border-slate-900 bg-slate-950 py-4 px-6 text-center text-xs text-slate-500">
        UEFlux IA — Universidade Estadual do Sudoeste da Bahia (UESB) • Visão Computacional & Monitoramento Inteligente
      </footer>
    </div>
  );
}

export default App;
