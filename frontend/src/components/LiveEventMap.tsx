import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Compass,
  Layers,
  Flame,
  Video,
  Users,
  ArrowDownLeft,
  ArrowUpRight,
  Maximize2,
  Minimize2,
  ShieldCheck,
  X,
  Play,
  RefreshCw,
  Eye,
  Radio,
  Sparkles,
  Box,
  CheckCircle2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import './LiveEventMap.css';

interface LiveEventMapProps {
  cameras: Array<{ id: string; name: string; location?: string; status?: string }>;
  stats: { totalEntries: number; totalExits: number; estimatedOccupancy: number };
  globalTracking: {
    unique_people: number;
    estimated_occupancy: number;
    duplicates_avoided?: number;
    events?: Array<{ global_id: string; camera_id: string; timestamp: number; type: string }>;
    people?: Array<{
      id: string;
      last_camera: string;
      last_seen: number;
      entered: boolean;
      visits: number;
      lastSnapshot?: string;
    }>;
  } | null;
  portalLive: Record<string, { running: boolean; people: number }>;
}

export type MapMode = 'blueprint' | 'heatmap' | 'flow';

interface CameraDetailMetrics {
  camera_id: string;
  running: boolean;
  status: string;
  error?: string | null;
  entries: number;
  exits: number;
  passages: number;
  people_visible: number;
  armed: number;
  crossed: number;
  fps: number;
  processed_frames: number;
  frame_age_ms?: number;
  model?: string;
}

interface SectorData {
  id: string;
  code: string;
  name: string;
  subtitle: string;
  capacity: number;
  camId?: string;
  camLabel?: string;
  baseWeight: number;
  color: string;
  accentBg: string;
  areaSqm: number;
  anchorPoints: Array<[number, number]>;
}

const SECTORS: SectorData[] = [
  {
    id: 'entrance',
    code: 'SETOR A1',
    name: 'Entrada Principal & Credenciamento',
    subtitle: 'Portaria, Catracas & Linha Virtual IA',
    capacity: 60,
    camId: 'cam-porta-1',
    camLabel: 'CAM-01',
    baseWeight: 0.20,
    color: '#38bdf8',
    accentBg: 'rgba(56, 189, 248, 0.12)',
    areaSqm: 210,
    anchorPoints: [
      [145, 455],
      [195, 445],
      [235, 468],
      [165, 490],
      [215, 502],
      [120, 475],
      [255, 440],
      [180, 420],
    ],
  },
  {
    id: 'stands',
    code: 'SETOR B1',
    name: 'Pavilhão de Estandes & Mostra Tech',
    subtitle: 'Feira Acadêmica, Robótica, IA & Startups',
    capacity: 180,
    camId: 'cam-porta-2',
    camLabel: 'CAM-02',
    baseWeight: 0.45,
    color: '#34d399',
    accentBg: 'rgba(52, 211, 153, 0.12)',
    areaSqm: 580,
    anchorPoints: [
      [435, 198],
      [535, 198],
      [635, 198],
      [485, 215],
      [585, 215],
      [435, 292],
      [535, 292],
      [635, 292],
      [495, 345],
      [590, 345],
    ],
  },
  {
    id: 'auditorium',
    code: 'SETOR C1',
    name: 'Auditório Principal & Keynotes',
    subtitle: 'Palco Central, Palestras & Painéis UESB',
    capacity: 140,
    camId: 'cam-porta-3',
    camLabel: 'CAM-03',
    baseWeight: 0.25,
    color: '#a78bfa',
    accentBg: 'rgba(167, 139, 250, 0.12)',
    areaSqm: 340,
    anchorPoints: [
      [838, 198],
      [882, 198],
      [926, 198],
      [860, 228],
      [904, 228],
      [838, 258],
      [882, 258],
      [926, 258],
      [860, 288],
      [904, 288],
    ],
  },
  {
    id: 'lounge',
    code: 'SETOR D1',
    name: 'Praça de Convivência & Networking',
    subtitle: 'Cafeteria, Mesas de Reunião & Descanso',
    capacity: 70,
    baseWeight: 0.10,
    color: '#fb923c',
    accentBg: 'rgba(251, 146, 60, 0.12)',
    areaSqm: 214,
    anchorPoints: [
      [640, 495],
      [715, 505],
      [790, 495],
      [865, 505],
      [565, 515],
      [680, 535],
    ],
  },
];

const BOOTHS = [
  { id: 'b1', title: 'Robótica & Automação', code: 'E-01', x: 385, y: 125, w: 92, h: 58 },
  { id: 'b2', title: 'IA & Ciência de Dados', code: 'E-02', x: 492, y: 125, w: 92, h: 58 },
  { id: 'b3', title: 'Startups & Inovação', code: 'E-03', x: 599, y: 125, w: 92, h: 58 },
  { id: 'b4', title: 'Engenharia & IoT', code: 'E-04', x: 385, y: 222, w: 92, h: 58 },
  { id: 'b5', title: 'Saúde Tech & Bio', code: 'E-05', x: 492, y: 222, w: 92, h: 58 },
  { id: 'b6', title: 'Agritech & Precisão', code: 'E-06', x: 599, y: 222, w: 92, h: 58 },
];

export function LiveEventMap({ cameras, stats, globalTracking, portalLive }: LiveEventMapProps) {
  const [mapMode, setMapMode] = useState<MapMode>('blueprint');
  const [is3DView, setIs3DView] = useState(false);
  const [showCameraDock, setShowCameraDock] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [selectedSector, setSelectedSector] = useState<string | null>(null);
  const [pipCamera, setPipCamera] = useState<string | null>(null);
  const [camMetrics, setCamMetrics] = useState<Record<string, CameraDetailMetrics>>({});
  const [localTracking, setLocalTracking] = useState<LiveEventMapProps['globalTracking']>(globalTracking);
  const [startingCams, setStartingCams] = useState<Record<string, boolean>>({});
  const [streamNonce, setStreamNonce] = useState<Record<string, number>>({});
  const [streamFailed, setStreamFailed] = useState<Record<string, boolean>>({});

  const AI_URL = import.meta.env.VITE_AI_URL ?? `http://${window.location.hostname}:8000`;

  useEffect(() => {
    if (globalTracking) {
      setLocalTracking(globalTracking);
    }
  }, [globalTracking]);

  // Escuta tecla ESC para sair da tela cheia ou fechar PiP
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (pipCamera) setPipCamera(null);
        else if (isFullscreen) setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isFullscreen, pipCamera]);

  const fetchLiveCameras = useCallback(async () => {
    try {
      const [camsRes, trackRes] = await Promise.allSettled([
        fetch(`${AI_URL}/cameras`, { signal: AbortSignal.timeout(3500) }),
        fetch(`${AI_URL}/tracking`, { signal: AbortSignal.timeout(3500) }),
      ]);
      if (camsRes.status === 'fulfilled' && camsRes.value.ok) {
        const list: CameraDetailMetrics[] = await camsRes.value.json();
        const next: Record<string, CameraDetailMetrics> = {};
        for (const item of list) {
          next[item.camera_id] = item;
        }
        setCamMetrics(next);
        setStreamFailed((prev) => {
          const copy = { ...prev };
          for (const item of list) {
            if (item.running && item.status === 'processing') {
              delete copy[item.camera_id];
            }
          }
          return copy;
        });
      }
      if (trackRes.status === 'fulfilled' && trackRes.value.ok) {
        setLocalTracking(await trackRes.value.json());
      }
    } catch {
      // Silencioso em caso de oscilação momentânea
    }
  }, [AI_URL]);

  const startCameraWorker = useCallback(
    async (camId: string) => {
      setStartingCams((prev) => ({ ...prev, [camId]: true }));
      try {
        await fetch(`${AI_URL}/portal/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ camera_id: camId }),
        });
        setStreamFailed((prev) => ({ ...prev, [camId]: false }));
        setStreamNonce((prev) => ({ ...prev, [camId]: (prev[camId] || 0) + 1 }));
        await fetchLiveCameras();
      } catch {
        // Ignora erro se servidor indisponível
      } finally {
        setStartingCams((prev) => ({ ...prev, [camId]: false }));
      }
    },
    [AI_URL, fetchLiveCameras]
  );

  const startAllCameras = useCallback(async () => {
    const camIds = ['cam-porta-1', 'cam-porta-2', 'cam-porta-3'];
    await Promise.allSettled(camIds.map((id) => startCameraWorker(id)));
  }, [startCameraWorker]);

  // Poll contínuo das câmeras e auto-start se alguma estiver parada na inicialização
  useEffect(() => {
    let mounted = true;
    const init = async () => {
      await fetchLiveCameras();
      try {
        const res = await fetch(`${AI_URL}/cameras`);
        if (!mounted || !res.ok) return;
        const current: CameraDetailMetrics[] = await res.json();
        const runningIds = new Set(current.filter((c) => c.running).map((c) => c.camera_id));
        for (const id of ['cam-porta-1', 'cam-porta-2', 'cam-porta-3']) {
          if (!runningIds.has(id)) {
            void startCameraWorker(id);
          }
        }
      } catch {
        // Silencioso
      }
    };
    void init();
    const timer = window.setInterval(() => {
      void fetchLiveCameras();
    }, 2500);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [AI_URL, fetchLiveCameras, startCameraWorker]);

  // Estado consolidado de cada câmera (combinando camMetrics diretos + portalLive do App)
  const getCameraState = useCallback(
    (camId: string) => {
      const detail = camMetrics[camId];
      const fallback = portalLive[camId];
      const running = Boolean(detail ? detail.running && detail.status === 'processing' : fallback?.running);
      const connecting = Boolean(detail && detail.running && detail.status !== 'processing');
      const people = detail ? Number(detail.people_visible ?? 0) : Number(fallback?.people ?? 0);
      const fps = detail?.fps ?? 0;
      const entries = detail?.entries ?? 0;
      const exits = detail?.exits ?? 0;
      const passages = detail?.passages ?? entries + exits;
      return { running, connecting, people, fps, entries, exits, passages, status: detail?.status ?? 'offline' };
    },
    [camMetrics, portalLive]
  );

  const activeTracking = localTracking ?? globalTracking;

  const totalVisible = useMemo(() => {
    return ['cam-porta-1', 'cam-porta-2', 'cam-porta-3'].reduce((acc, id) => {
      const st = getCameraState(id);
      return acc + (st.running ? st.people : 0);
    }, 0);
  }, [getCameraState]);

  const onlineCamerasCount = useMemo(() => {
    return ['cam-porta-1', 'cam-porta-2', 'cam-porta-3'].filter((id) => getCameraState(id).running).length;
  }, [getCameraState]);

  const totalEntriesCount = useMemo(() => {
    const camSum = ['cam-porta-1', 'cam-porta-2', 'cam-porta-3'].reduce(
      (acc, id) => acc + getCameraState(id).entries,
      0
    );
    return Math.max(stats.totalEntries, camSum);
  }, [stats.totalEntries, getCameraState]);

  const totalExitsCount = useMemo(() => {
    const camSum = ['cam-porta-1', 'cam-porta-2', 'cam-porta-3'].reduce(
      (acc, id) => acc + getCameraState(id).exits,
      0
    );
    return Math.max(stats.totalExits, camSum);
  }, [stats.totalExits, getCameraState]);

  // Ocupação real sem forçar número falso quando 0
  const currentOccupancy = useMemo(() => {
    return Math.max(
      totalVisible,
      stats.estimatedOccupancy,
      activeTracking?.estimated_occupancy ?? 0
    );
  }, [totalVisible, stats.estimatedOccupancy, activeTracking]);

  // Distribuição de pessoas por setor baseado nas câmeras reais + ocupação medida
  const sectorOccupancies = useMemo(() => {
    const result: Record<
      string,
      {
        count: number;
        directVisible: number;
        percentage: number;
        status: 'low' | 'moderate' | 'high' | 'critical';
        trackedIds: string[];
      }
    > = {};

    let unassigned = currentOccupancy;
    const directCounts: Record<string, number> = {};

    SECTORS.forEach((sec) => {
      if (sec.camId) {
        const st = getCameraState(sec.camId);
        if (st.running) {
          directCounts[sec.id] = st.people;
          unassigned -= st.people;
        }
      }
    });

    unassigned = Math.max(0, unassigned);

    const trackedPeople = activeTracking?.people ?? [];

    SECTORS.forEach((sec) => {
      const direct = directCounts[sec.id] || 0;
      const estimatedExtra = unassigned > 0 ? Math.round(unassigned * sec.baseWeight) : 0;
      const count = direct + estimatedExtra;
      const percentage = Math.min(100, Math.round((count / sec.capacity) * 100));
      let status: 'low' | 'moderate' | 'high' | 'critical' = 'low';
      if (percentage >= 85) status = 'critical';
      else if (percentage >= 65) status = 'high';
      else if (percentage >= 35) status = 'moderate';

      const trackedIds = trackedPeople
        .filter((p) => sec.camId && p.last_camera === sec.camId)
        .slice(0, 6)
        .map((p) => p.id);

      result[sec.id] = { count, directVisible: direct, percentage, status, trackedIds };
    });

    return result;
  }, [currentOccupancy, getCameraState, activeTracking]);

  const handleOpenCamera = (camId: string) => {
    setPipCamera(camId);
    const st = getCameraState(camId);
    if (!st.running && !st.connecting) {
      void startCameraWorker(camId);
    }
  };

  const recentTransitions = useMemo(() => {
    return (activeTracking?.events ?? [])
      .filter((ev) => ['associated', 'first_detection', 'entry', 'exit'].includes(ev.type))
      .slice(0, 5);
  }, [activeTracking]);

  return (
    <div className={`live-map-container ${isFullscreen ? 'fullscreen-mode' : ''}`}>
      {/* TOPO EXECUTIVO DO CENTRO DE INTELIGÊNCIA */}
      <header className="live-map-header">
        <div className="header-left">
          <div className="intelligence-kicker">
            <span className="live-dot-pulse" />
            <span>GÊMEO DIGITAL ESPACIAL · VISÃO COMPUTACIONAL MULTICÂMERA UESB</span>
            <span className="kicker-cam-pill">
              <Wifi size={11} />
              {onlineCamerasCount}/3 CÂMERAS EM PROCESSAMENTO
            </span>
          </div>
          <h1 className="live-map-title">Mapa Vivo do Evento</h1>
          <p className="live-map-sub">
            Planta arquitetônica interativa sincronizada em tempo real com os sensores ópticos YOLO11-seg e rastreamento ReID.
          </p>
        </div>

        <div className="header-controls">
          {/* Alternador de Modo de Visualização */}
          <div className="map-mode-pill" role="tablist" aria-label="Modos do mapa">
            <button
              className={`mode-btn ${mapMode === 'blueprint' ? 'active' : ''}`}
              onClick={() => setMapMode('blueprint')}
              title="Planta arquitetônica CAD com setores, câmeras e ocupação"
            >
              <Layers size={14} />
              <span>Planta CAD</span>
            </button>
            <button
              className={`mode-btn ${mapMode === 'heatmap' ? 'active' : ''}`}
              onClick={() => setMapMode('heatmap')}
              title="Mapa de calor térmico de densidade de público"
            >
              <Flame size={14} />
              <span>Densidade Térmica</span>
            </button>
            <button
              className={`mode-btn ${mapMode === 'flow' ? 'active' : ''}`}
              onClick={() => setMapMode('flow')}
              title="Corredores de fluxo e transições ReID entre câmeras"
            >
              <Compass size={14} />
              <span>Fluxo & Rotas IA</span>
            </button>
          </div>

          <button
            className={`action-btn-secondary ${is3DView ? 'active-toggle' : ''}`}
            onClick={() => setIs3DView((v) => !v)}
            title="Alternar entre Vista Superior 2D e Perspectiva Isométrica 3D"
          >
            <Box size={15} />
            <span>{is3DView ? 'Vista 2D' : 'Perspectiva 3D'}</span>
          </button>

          <button
            className={`action-btn-secondary ${showCameraDock ? 'active-toggle' : ''}`}
            onClick={() => setShowCameraDock((v) => !v)}
            title="Mostrar/ocultar mosaico de câmeras ao vivo"
          >
            <Video size={15} />
            <span>Câmeras ao Vivo</span>
          </button>

          <button
            className="action-btn-secondary"
            onClick={() => setIsFullscreen((f) => !f)}
            title={isFullscreen ? 'Sair do Modo Telão' : 'Expandir para Modo Telão / TV'}
          >
            {isFullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            <span>{isFullscreen ? 'Janela' : 'Modo Telão'}</span>
          </button>
        </div>
      </header>

      {/* BARRA DE INDICADORES EM TEMPO REAL */}
      <div className="live-kpi-bar">
        <div className="kpi-card">
          <div className="kpi-top-line">
            <span className="kpi-label">PESSOAS VISÍVEIS AGORA</span>
            <span className="kpi-live-badge"><i /> TEMPO REAL</span>
          </div>
          <div className="kpi-value-row">
            <span className="kpi-icon blue"><Eye size={18} /></span>
            <strong className="kpi-value blue">{totalVisible}</strong>
          </div>
          <small className="kpi-sub">Detectadas simultaneamente nas {onlineCamerasCount} câmeras ativas</small>
        </div>

        <div className="kpi-card active-pulse">
          <div className="kpi-top-line">
            <span className="kpi-label">OCUPAÇÃO NO EVENTO</span>
            <span className="kpi-live-badge mint"><i /> CONSOLIDADO</span>
          </div>
          <div className="kpi-value-row">
            <span className="kpi-icon mint"><Users size={18} /></span>
            <strong className="kpi-value">{currentOccupancy}</strong>
          </div>
          <small className="kpi-sub">Pessoas presentes estimadas no pavilhão</small>
        </div>

        <div className="kpi-card">
          <div className="kpi-top-line">
            <span className="kpi-label">FLUXO ACUMULADO (E / S)</span>
            <span className="kpi-tag-neutral">PORTAL IA</span>
          </div>
          <div className="kpi-value-row dual-metrics">
            <div className="dual-item">
              <ArrowDownLeft size={16} className="mint-text" />
              <strong>{totalEntriesCount}</strong>
              <small>entradas</small>
            </div>
            <span className="dual-sep">/</span>
            <div className="dual-item">
              <ArrowUpRight size={16} className="orange-text" />
              <strong>{totalExitsCount}</strong>
              <small>saídas</small>
            </div>
          </div>
          <small className="kpi-sub">Cruzamentos validados nas linhas virtuais</small>
        </div>

        <div className="kpi-card">
          <div className="kpi-top-line">
            <span className="kpi-label">VISITANTES ÚNICOS (RE-ID)</span>
            <span className="kpi-tag-purple">SEM DUPLICIDADE</span>
          </div>
          <div className="kpi-value-row">
            <span className="kpi-icon purple"><Sparkles size={18} /></span>
            <strong className="kpi-value">{activeTracking?.unique_people ?? currentOccupancy}</strong>
          </div>
          <small className="kpi-sub">
            {activeTracking?.duplicates_avoided
              ? `${activeTracking.duplicates_avoided} reentradas duplicadas filtradas`
              : 'Associação multicâmera ResNet-18 + HSV'}
          </small>
        </div>
      </div>

      {/* GRID PRINCIPAL: PLANTA ARQUITETÔNICA + PAINEL DE TELEMETRIA */}
      <div className="live-map-grid">
        <div className="map-main-column">
          {/* CARD DA PLANTA ARQUITETÔNICA */}
          <div className="map-canvas-card">
            <div className="canvas-header-strip">
              <div className="strip-title">
                <Compass size={15} className="strip-compass-icon" />
                <span>PLANTA ESPACIAL DO PAVILHÃO · ESCALA CAD 1:125 (48.0m × 28.0m)</span>
              </div>
              <div className="strip-badges">
                <span className="badge-chip mode-indicator">
                  {mapMode === 'blueprint' && 'PLANTA ARQUITETÔNICA CAD'}
                  {mapMode === 'heatmap' && 'MAPA DE CALOR TÉRMICO'}
                  {mapMode === 'flow' && 'VETORES DE FLUXO & RE-ID'}
                </span>
                {onlineCamerasCount < 3 && (
                  <button className="badge-chip btn-start-all" onClick={() => void startAllCameras()}>
                    <Play size={10} /> Reconectar Câmeras ({onlineCamerasCount}/3)
                  </button>
                )}
                <span className={`badge-chip ai-status ${onlineCamerasCount > 0 ? 'online' : 'offline'}`}>
                  <i /> {onlineCamerasCount > 0 ? `VARREDURA ÓPTICA ATIVA (${onlineCamerasCount}/3)` : 'AGUARDANDO CÂMERAS'}
                </span>
              </div>
            </div>

            <div className={`svg-map-wrapper ${is3DView ? 'isometric-3d' : ''}`}>
              <svg
                className={`event-blueprint-svg mode-${mapMode}`}
                viewBox="0 0 1080 620"
                preserveAspectRatio="xMidYMid meet"
              >
                <defs>
                  {/* Fundo Arquitetônico Profundo */}
                  <linearGradient id="blueprintBg" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="#07101c" />
                    <stop offset="50%" stopColor="#091524" />
                    <stop offset="100%" stopColor="#050b14" />
                  </linearGradient>

                  {/* Grade Técnica Milimetrada CAD */}
                  <pattern id="cadMinorGrid" width="20" height="20" patternUnits="userSpaceOnUse">
                    <path d="M 20 0 L 0 0 0 20" fill="none" stroke="rgba(56, 189, 248, 0.045)" strokeWidth="0.6" />
                  </pattern>
                  <pattern id="cadMajorGrid" width="100" height="100" patternUnits="userSpaceOnUse">
                    <rect width="100" height="100" fill="url(#cadMinorGrid)" />
                    <path d="M 100 0 L 0 0 0 100" fill="none" stroke="rgba(56, 189, 248, 0.11)" strokeWidth="0.9" />
                  </pattern>

                  {/* Filtro de Desfoque para Mapa de Calor */}
                  <filter id="thermalBlur" x="-40%" y="-40%" width="180%" height="180%">
                    <feGaussianBlur stdDeviation="36" result="blur" />
                  </filter>

                  {/* Brilho Neon Suave */}
                  <filter id="neonGlow" x="-25%" y="-25%" width="150%" height="150%">
                    <feGaussianBlur stdDeviation="3.5" result="coloredBlur" />
                    <feMerge>
                      <feMergeNode in="coloredBlur" />
                      <feMergeNode in="SourceGraphic" />
                    </feMerge>
                  </filter>

                  {/* Gradientes dos Cones de Visão das 3 Câmeras (ancorados em 0,0) */}
                  <radialGradient id="coneGradBlue" cx="0" cy="0" r="175" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stopColor="rgba(56, 189, 248, 0.55)" />
                    <stop offset="55%" stopColor="rgba(56, 189, 248, 0.18)" />
                    <stop offset="100%" stopColor="rgba(56, 189, 248, 0)" />
                  </radialGradient>

                  <radialGradient id="coneGradMint" cx="0" cy="0" r="195" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stopColor="rgba(52, 211, 153, 0.52)" />
                    <stop offset="55%" stopColor="rgba(52, 211, 153, 0.16)" />
                    <stop offset="100%" stopColor="rgba(52, 211, 153, 0)" />
                  </radialGradient>

                  <radialGradient id="coneGradPurple" cx="0" cy="0" r="175" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stopColor="rgba(167, 139, 250, 0.52)" />
                    <stop offset="55%" stopColor="rgba(167, 139, 250, 0.16)" />
                    <stop offset="100%" stopColor="rgba(167, 139, 250, 0)" />
                  </radialGradient>
                </defs>

                {/* 1. FUNDO E GRADE TÉCNICA CAD */}
                <rect x="0" y="0" width="1080" height="620" fill="url(#blueprintBg)" rx="12" />
                <rect x="0" y="0" width="1080" height="620" fill="url(#cadMajorGrid)" rx="12" />

                {/* Coordenadas de Referência Arquitetônica (Topo e Esquerda) */}
                {['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'].map((col, idx) => (
                  <g key={col} transform={`translate(${110 + idx * 110}, 18)`}>
                    <text x="0" y="0" fill="#47627d" fontSize="9" fontWeight="700" textAnchor="middle">
                      {col}
                    </text>
                    <line x1="0" y1="4" x2="0" y2="12" stroke="#23384f" strokeWidth="1" />
                  </g>
                ))}
                {['01', '02', '03', '04', '05'].map((row, idx) => (
                  <g key={row} transform={`translate(20, ${105 + idx * 110})`}>
                    <text x="0" y="3" fill="#47627d" fontSize="9" fontWeight="700" textAnchor="middle">
                      {row}
                    </text>
                  </g>
                ))}

                {/* 2. PERÍMETRO ESTRUTURAL DO PAVILHÃO (PAREDES DUPLAS E PILARES) */}
                <rect
                  x="42"
                  y="32"
                  width="996"
                  height="556"
                  fill="rgba(7, 16, 29, 0.65)"
                  stroke="#243b55"
                  strokeWidth="4"
                  rx="10"
                />
                <rect
                  x="48"
                  y="38"
                  width="984"
                  height="544"
                  fill="none"
                  stroke="#16293d"
                  strokeWidth="1.2"
                  rx="7"
                />

                {/* Pilares Estruturais nos Cantos e Eixos */}
                {[
                  [42, 32], [355, 32], [755, 32], [1038, 32],
                  [42, 588], [355, 588], [755, 588], [1038, 588],
                ].map(([px, py], i) => (
                  <rect
                    key={i}
                    x={px - 5}
                    y={py - 5}
                    width="10"
                    height="10"
                    fill="#1e354d"
                    stroke="#38bdf8"
                    strokeWidth="0.8"
                  />
                ))}

                {/* Corredor Central de Circulação (Eixo Pedonal) */}
                <path
                  d="M 210 340 L 210 210 L 365 210 M 540 398 L 540 432 M 738 210 L 775 210"
                  fill="none"
                  stroke="rgba(148, 163, 184, 0.08)"
                  strokeWidth="34"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <text x="200" y="195" fill="#496580" fontSize="8.5" fontWeight="700" letterSpacing="1.5">
                  CORREDOR DE ACESSO OESTE
                </text>

                {/* Rosa dos Ventos & Cota Escalar no Canto Superior Esquerdo */}
                <g transform="translate(80, 65)">
                  <circle cx="0" cy="0" r="18" fill="rgba(12, 25, 42, 0.85)" stroke="#233b54" strokeWidth="1" />
                  <polygon points="0,-13 4,3 0,-1 -4,3" fill="#38bdf8" />
                  <polygon points="0,13 4,-3 0,1 -4,-3" fill="#334e68" />
                  <text x="0" y="-21" fill="#627d98" fontSize="8" fontWeight="700" textAnchor="middle">N</text>
                  <text x="28" y="-3" fill="#829ab1" fontSize="9" fontWeight="700">PAVILHÃO CENTRAL UESB</text>
                  <text x="28" y="9" fill="#526d85" fontSize="8">Área Monitorada: 1.344 m² · 4 Zonas</text>
                </g>

                {/* Indicador de Saída de Emergência */}
                <g transform="translate(42, 260)">
                  <rect x="-4" y="0" width="8" height="44" fill="#10b981" rx="2" />
                  <text x="12" y="20" fill="#34d399" fontSize="8" fontWeight="700" letterSpacing="0.8">
                    SAÍDA DE EMERGÊNCIA
                  </text>
                  <text x="12" y="31" fill="#52718a" fontSize="7.5">Acesso Livre Externa</text>
                </g>

                {/* ========================================================
                    SETOR 1: ENTRADA PRINCIPAL & RECEPÇÃO (CAM-01)
                    ======================================================== */}
                <g
                  className={`sector-group ${selectedSector === 'entrance' ? 'selected' : ''}`}
                  onClick={() => setSelectedSector(selectedSector === 'entrance' ? null : 'entrance')}
                >
                  <rect
                    x="62"
                    y="336"
                    width="272"
                    height="232"
                    fill="rgba(12, 34, 58, 0.55)"
                    stroke="#38bdf8"
                    strokeWidth="1.8"
                    rx="8"
                  />
                  {/* Cabeçalho Interno do Setor */}
                  <rect x="62" y="336" width="272" height="48" fill="rgba(56, 189, 248, 0.08)" rx="8" />
                  <text x="78" y="356" fill="#38bdf8" fontSize="9" fontWeight="800" letterSpacing="1.1">
                    SETOR A1 · PORTARIA & ACESSO
                  </text>
                  <text x="78" y="373" fill="#f0f6fc" fontSize="13.5" fontWeight="800">
                    Entrada Principal & Recepção
                  </text>

                  {/* Balcão de Credenciamento */}
                  <rect x="78" y="396" width="86" height="32" fill="#0d233a" stroke="#1e4976" strokeWidth="1.2" rx="4" />
                  <text x="121" y="411" fill="#7cc4fa" fontSize="8" fontWeight="700" textAnchor="middle">
                    CREDENCIAMENTO
                  </text>
                  <text x="121" y="422" fill="#527699" fontSize="7" textAnchor="middle">
                    Balcão Atendimento
                  </text>

                  {/* Catracas / Portais Físicos */}
                  {[105, 165, 225].map((cx, idx) => (
                    <g key={idx} transform={`translate(${cx}, 510)`}>
                      <rect x="-16" y="-6" width="32" height="12" fill="#102a45" stroke="#2b6cb0" strokeWidth="1.2" rx="3" />
                      <line x1="-8" y1="-6" x2="8" y2="-6" stroke="#38bdf8" strokeWidth="2" />
                    </g>
                  ))}
                  <text x="165" y="500" fill="#6388ad" fontSize="7.5" fontWeight="700" textAnchor="middle" letterSpacing="1">
                    PORTAIS DE ACESSO
                  </text>

                  {/* LINHA VIRTUAL DIRECIONAL IA (Entrada + Confirmação) */}
                  <rect
                    x="84"
                    y="526"
                    width="162"
                    height="22"
                    fill="rgba(52, 211, 153, 0.08)"
                    stroke="none"
                  />
                  {/* Linha de Confirmação (Laranja) */}
                  <line
                    x1="84"
                    y1="526"
                    x2="246"
                    y2="526"
                    stroke="#fb923c"
                    strokeWidth="2.2"
                    strokeDasharray="6 3"
                  />
                  {/* Linha de Entrada (Verde/Azul Brilhante) */}
                  <line
                    x1="80"
                    y1="548"
                    x2="250"
                    y2="548"
                    stroke="#34d399"
                    strokeWidth="3.2"
                    strokeLinecap="round"
                    filter="url(#neonGlow)"
                  />
                  <text x="165" y="562" fill="#34d399" fontSize="8.5" textAnchor="middle" fontWeight="800" letterSpacing="0.8">
                    ▲ PORTAL DIRECIONAL IA (ENTRADA / SAÍDA) ▲
                  </text>

                  {/* Badge de Lotação do Setor A1 */}
                  <g transform="translate(178, 396)">
                    <rect x="0" y="0" width="140" height="32" fill="#081525" stroke="#2563eb" strokeWidth="1.2" rx="6" />
                    <circle cx="14" cy="16" r="4" fill="#38bdf8" />
                    <text x="25" y="15" fill="#e2e8f0" fontSize="11" fontWeight="800">
                      {sectorOccupancies.entrance?.count ?? 0} pessoas
                    </text>
                    <text x="25" y="26" fill="#64748b" fontSize="8" fontWeight="600">
                      Visíveis cam: {getCameraState('cam-porta-1').people}
                    </text>
                    <text x="130" y="20" fill="#38bdf8" fontSize="10" fontWeight="800" textAnchor="end">
                      {sectorOccupancies.entrance?.percentage ?? 0}%
                    </text>
                  </g>

                  {/* CÂMERA 01 (Com Cone de Varredura Rotativo) */}
                  <g
                    className="camera-station"
                    transform="translate(298, 456)"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleOpenCamera('cam-porta-1');
                    }}
                  >
                    {/* Grupo Interno de Rotação do Cone de Visão (ancorado em 0,0) */}
                    <g className={`cam-fov-rotator ${getCameraState('cam-porta-1').running ? 'sweeping' : 'idle'}`}>
                      <path
                        d="M 0 0 L -155 -58 A 165 165 0 0 0 -155 58 Z"
                        fill="url(#coneGradBlue)"
                      />
                      <line x1="0" y1="0" x2="-155" y2="-58" stroke="rgba(56, 189, 248, 0.45)" strokeWidth="1" strokeDasharray="3 3" />
                      <line x1="0" y1="0" x2="-155" y2="58" stroke="rgba(56, 189, 248, 0.45)" strokeWidth="1" strokeDasharray="3 3" />
                      <path
                        d="M -115 -43 A 122 122 0 0 0 -115 43"
                        fill="none"
                        stroke="rgba(56, 189, 248, 0.35)"
                        strokeWidth="1.2"
                        className="fov-arc-pulse"
                      />
                    </g>
                    {/* Corpo da Câmera */}
                    <g className="camera-node-body">
                      <circle
                        cx="0"
                        cy="0"
                        r="16"
                        fill="#091e36"
                        stroke={getCameraState('cam-porta-1').running ? '#38bdf8' : '#64748b'}
                        strokeWidth="2"
                      />
                      <path d="M -6 -4 L 2 -4 L 6 -1 L 6 4 L -6 4 Z" fill="#38bdf8" />
                      <circle
                        cx="11"
                        cy="-11"
                        r="4"
                        fill={getCameraState('cam-porta-1').running ? '#10b981' : '#f59e0b'}
                      />
                      <rect x="-28" y="20" width="56" height="16" fill="#071322" stroke="#1e3a5f" rx="4" />
                      <text x="0" y="31" fill="#7dd3fc" fontSize="8.5" textAnchor="middle" fontWeight="800">
                        CAM-01
                      </text>
                    </g>
                  </g>
                </g>

                {/* ========================================================
                    SETOR 2: PAVILHÃO DE ESTANDES & FEIRA (CAM-02)
                    ======================================================== */}
                <g
                  className={`sector-group ${selectedSector === 'stands' ? 'selected' : ''}`}
                  onClick={() => setSelectedSector(selectedSector === 'stands' ? null : 'stands')}
                >
                  <rect
                    x="362"
                    y="52"
                    width="382"
                    height="350"
                    fill="rgba(10, 39, 34, 0.5)"
                    stroke="#10b981"
                    strokeWidth="1.8"
                    rx="8"
                  />
                  <rect x="362" y="52" width="382" height="48" fill="rgba(16, 185, 129, 0.08)" rx="8" />
                  <text x="380" y="72" fill="#34d399" fontSize="9" fontWeight="800" letterSpacing="1.1">
                    SETOR B1 · ÁREA CENTRAL DE EXPOSIÇÃO
                  </text>
                  <text x="380" y="89" fill="#f0f6fc" fontSize="14" fontWeight="800">
                    Pavilhão de Estandes & Mostra Tecnológica
                  </text>

                  {/* Ilhas de Estandes Arquitetônicos */}
                  {BOOTHS.map((b) => (
                    <g key={b.id} transform={`translate(${b.x}, ${b.y})`} className="booth-unit">
                      <rect
                        x="0"
                        y="0"
                        width={b.w}
                        height={b.h}
                        fill="#0c2924"
                        stroke="#1e6b58"
                        strokeWidth="1.3"
                        rx="5"
                      />
                      {/* Balcão Interno do Estande */}
                      <rect x="8" y="8" width="24" height="8" fill="#15493d" rx="2" />
                      <text x={b.w - 8} y="15" fill="#34d399" fontSize="7.5" fontWeight="800" textAnchor="end">
                        {b.code}
                      </text>
                      <text x={b.w / 2} y="38" fill="#d1fae5" fontSize="8.5" fontWeight="700" textAnchor="middle">
                        {b.title}
                      </text>
                      {/* Tapete de Acesso do Estande */}
                      <line x1="20" y1={b.h} x2={b.w - 20} y2={b.h} stroke="#34d399" strokeWidth="2" />
                    </g>
                  ))}

                  {/* Corredor Interno da Feira */}
                  <line
                    x1="385"
                    y1="202"
                    x2="690"
                    y2="202"
                    stroke="rgba(52, 211, 153, 0.18)"
                    strokeWidth="1.2"
                    strokeDasharray="5 5"
                  />
                  <text x="538" y="205" fill="#4f8a78" fontSize="7.5" fontWeight="700" textAnchor="middle" letterSpacing="1.2">
                    GALERIA DE INOVAÇÃO
                  </text>

                  {/* Badge de Lotação do Setor B1 */}
                  <g transform="translate(385, 348)">
                    <rect x="0" y="0" width="165" height="34" fill="#081525" stroke="#10b981" strokeWidth="1.2" rx="6" />
                    <circle cx="14" cy="17" r="4" fill="#34d399" />
                    <text x="26" y="15" fill="#e2e8f0" fontSize="11" fontWeight="800">
                      {sectorOccupancies.stands?.count ?? 0} pessoas
                    </text>
                    <text x="26" y="27" fill="#64748b" fontSize="8" fontWeight="600">
                      Visíveis cam: {getCameraState('cam-porta-2').people}
                    </text>
                    <text x="154" y="21" fill="#34d399" fontSize="10.5" fontWeight="800" textAnchor="end">
                      {sectorOccupancies.stands?.percentage ?? 0}%
                    </text>
                  </g>

                  {/* Indicador de Status de Densidade nos Estandes */}
                  <g transform="translate(562, 348)">
                    <rect x="0" y="0" width="155" height="34" fill="rgba(12, 33, 29, 0.85)" stroke="#1b4d3e" rx="6" />
                    <text x="12" y="15" fill="#6ee7b7" fontSize="8.5" fontWeight="700">
                      6 BANCADAS ATIVAS
                    </text>
                    <text x="12" y="26" fill="#829ab1" fontSize="8">
                      Capacidade: 180 visitantes
                    </text>
                  </g>

                  {/* CÂMERA 02 (Com Cone de Varredura Rotativo) */}
                  <g
                    className="camera-station"
                    transform="translate(712, 108)"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleOpenCamera('cam-porta-2');
                    }}
                  >
                    <g className={`cam-fov-rotator ${getCameraState('cam-porta-2').running ? 'sweeping-wide' : 'idle'}`}>
                      <path
                        d="M 0 0 L -180 45 A 188 188 0 0 0 -95 165 Z"
                        fill="url(#coneGradMint)"
                      />
                      <line x1="0" y1="0" x2="-180" y2="45" stroke="rgba(52, 211, 153, 0.45)" strokeWidth="1" strokeDasharray="3 3" />
                      <line x1="0" y1="0" x2="-95" y2="165" stroke="rgba(52, 211, 153, 0.45)" strokeWidth="1" strokeDasharray="3 3" />
                      <path
                        d="M -130 32 A 135 135 0 0 0 -68 118"
                        fill="none"
                        stroke="rgba(52, 211, 153, 0.35)"
                        strokeWidth="1.2"
                        className="fov-arc-pulse"
                      />
                    </g>
                    <g className="camera-node-body">
                      <circle
                        cx="0"
                        cy="0"
                        r="16"
                        fill="#0a2921"
                        stroke={getCameraState('cam-porta-2').running ? '#34d399' : '#64748b'}
                        strokeWidth="2"
                      />
                      <path d="M -6 -4 L 2 -4 L 6 -1 L 6 4 L -6 4 Z" fill="#34d399" />
                      <circle
                        cx="11"
                        cy="-11"
                        r="4"
                        fill={getCameraState('cam-porta-2').running ? '#10b981' : '#f59e0b'}
                      />
                      <rect x="-28" y="20" width="56" height="16" fill="#071322" stroke="#1b4d3e" rx="4" />
                      <text x="0" y="31" fill="#6ee7b7" fontSize="8.5" textAnchor="middle" fontWeight="800">
                        CAM-02
                      </text>
                    </g>
                  </g>
                </g>

                {/* ========================================================
                    SETOR 3: AUDITÓRIO & APRESENTAÇÕES (CAM-03)
                    ======================================================== */}
                <g
                  className={`sector-group ${selectedSector === 'auditorium' ? 'selected' : ''}`}
                  onClick={() => setSelectedSector(selectedSector === 'auditorium' ? null : 'auditorium')}
                >
                  <rect
                    x="768"
                    y="52"
                    width="250"
                    height="350"
                    fill="rgba(31, 21, 58, 0.52)"
                    stroke="#8b5cf6"
                    strokeWidth="1.8"
                    rx="8"
                  />
                  <rect x="768" y="52" width="250" height="48" fill="rgba(139, 92, 246, 0.09)" rx="8" />
                  <text x="786" y="72" fill="#c4b5fd" fontSize="9" fontWeight="800" letterSpacing="1.1">
                    SETOR C1 · PLENÁRIA & KEYNOTES
                  </text>
                  <text x="786" y="89" fill="#f0f6fc" fontSize="14" fontWeight="800">
                    Auditório Principal
                  </text>

                  {/* Palco Principal Curvo + Púlpito */}
                  <path
                    d="M 790 120 L 996 120 L 996 156 Q 893 168 790 156 Z"
                    fill="#26184a"
                    stroke="#6d28d9"
                    strokeWidth="1.5"
                  />
                  <rect x="835" y="124" width="116" height="6" fill="#a78bfa" rx="3" opacity="0.6" />
                  <text x="893" y="146" fill="#ddd6fe" fontSize="9" textAnchor="middle" fontWeight="800" letterSpacing="1">
                    PALCO PRINCIPAL · UESB
                  </text>

                  {/* Fileiras Individuais de Assentos Contornados */}
                  {[190, 222, 254, 286, 318].map((rowY, rIdx) => (
                    <g key={rowY} transform={`translate(794, ${rowY})`}>
                      <text x="-6" y="8" fill="#6d5cae" fontSize="7.5" fontWeight="700">
                        {String.fromCharCode(65 + rIdx)}
                      </text>
                      {Array.from({ length: 9 }, (_, cIdx) => {
                        const seatIndex = rIdx * 9 + cIdx;
                        const isOccupied = seatIndex < (sectorOccupancies.auditorium?.count ?? 0);
                        const xOffset = cIdx * 21 + (cIdx >= 4 ? 10 : 0);
                        return (
                          <rect
                            key={cIdx}
                            x={xOffset}
                            y="0"
                            width="15"
                            height="11"
                            rx="3"
                            fill={isOccupied ? '#7c3aed' : '#231742'}
                            stroke={isOccupied ? '#c4b5fd' : '#4c3585'}
                            strokeWidth="0.9"
                          />
                        );
                      })}
                    </g>
                  ))}

                  {/* Badge de Lotação do Setor C1 */}
                  <g transform="translate(788, 348)">
                    <rect x="0" y="0" width="210" height="34" fill="#081525" stroke="#8b5cf6" strokeWidth="1.2" rx="6" />
                    <circle cx="14" cy="17" r="4" fill="#a78bfa" />
                    <text x="26" y="15" fill="#e2e8f0" fontSize="11" fontWeight="800">
                      {sectorOccupancies.auditorium?.count ?? 0} pessoas
                    </text>
                    <text x="26" y="27" fill="#64748b" fontSize="8" fontWeight="600">
                      Visíveis cam: {getCameraState('cam-porta-3').people} · Cap. 140
                    </text>
                    <text x="198" y="21" fill="#c4b5fd" fontSize="10.5" fontWeight="800" textAnchor="end">
                      {sectorOccupancies.auditorium?.percentage ?? 0}%
                    </text>
                  </g>

                  {/* CÂMERA 03 (Com Cone de Varredura Rotativo) */}
                  <g
                    className="camera-station"
                    transform="translate(982, 108)"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleOpenCamera('cam-porta-3');
                    }}
                  >
                    <g className={`cam-fov-rotator ${getCameraState('cam-porta-3').running ? 'sweeping' : 'idle'}`}>
                      <path
                        d="M 0 0 L -150 65 A 162 162 0 0 0 -55 160 Z"
                        fill="url(#coneGradPurple)"
                      />
                      <line x1="0" y1="0" x2="-150" y2="65" stroke="rgba(167, 139, 250, 0.45)" strokeWidth="1" strokeDasharray="3 3" />
                      <line x1="0" y1="0" x2="-55" y2="160" stroke="rgba(167, 139, 250, 0.45)" strokeWidth="1" strokeDasharray="3 3" />
                      <path
                        d="M -110 48 A 120 120 0 0 0 -40 118"
                        fill="none"
                        stroke="rgba(167, 139, 250, 0.35)"
                        strokeWidth="1.2"
                        className="fov-arc-pulse"
                      />
                    </g>
                    <g className="camera-node-body">
                      <circle
                        cx="0"
                        cy="0"
                        r="16"
                        fill="#22153d"
                        stroke={getCameraState('cam-porta-3').running ? '#a78bfa' : '#64748b'}
                        strokeWidth="2"
                      />
                      <path d="M -6 -4 L 2 -4 L 6 -1 L 6 4 L -6 4 Z" fill="#a78bfa" />
                      <circle
                        cx="11"
                        cy="-11"
                        r="4"
                        fill={getCameraState('cam-porta-3').running ? '#10b981' : '#f59e0b'}
                      />
                      <rect x="-28" y="20" width="56" height="16" fill="#071322" stroke="#4c1d95" rx="4" />
                      <text x="0" y="31" fill="#ddd6fe" fontSize="8.5" textAnchor="middle" fontWeight="800">
                        CAM-03
                      </text>
                    </g>
                  </g>
                </g>

                {/* ========================================================
                    SETOR 4: PRAÇA DE CONVIVÊNCIA, CAFÉ & NETWORKING
                    ======================================================== */}
                <g
                  className={`sector-group ${selectedSector === 'lounge' ? 'selected' : ''}`}
                  onClick={() => setSelectedSector(selectedSector === 'lounge' ? null : 'lounge')}
                >
                  <rect
                    x="362"
                    y="428"
                    width="656"
                    height="140"
                    fill="rgba(48, 28, 14, 0.48)"
                    stroke="#f97316"
                    strokeWidth="1.8"
                    rx="8"
                  />
                  <rect x="362" y="428" width="656" height="44" fill="rgba(249, 115, 22, 0.08)" rx="8" />
                  <text x="380" y="446" fill="#fb923c" fontSize="9" fontWeight="800" letterSpacing="1.1">
                    SETOR D1 · CONFORTO, ALIMENTAÇÃO & CONEXÕES
                  </text>
                  <text x="380" y="463" fill="#f0f6fc" fontSize="13.5" fontWeight="800">
                    Praça de Convivência, Café & Networking
                  </text>

                  {/* Mesas Bistrô com Cadeiras */}
                  {[635, 725, 815, 905].map((mx, idx) => (
                    <g key={idx} transform={`translate(${mx}, 512)`}>
                      <circle cx="0" cy="-20" r="4" fill="#5c3415" stroke="#9a5b25" strokeWidth="0.8" />
                      <circle cx="0" cy="20" r="4" fill="#5c3415" stroke="#9a5b25" strokeWidth="0.8" />
                      <circle cx="-20" cy="0" r="4" fill="#5c3415" stroke="#9a5b25" strokeWidth="0.8" />
                      <circle cx="20" cy="0" r="4" fill="#5c3415" stroke="#9a5b25" strokeWidth="0.8" />
                      <circle cx="0" cy="0" r="13" fill="#361e0c" stroke="#c26d27" strokeWidth="1.3" />
                      <circle cx="0" cy="0" r="3" fill="#fb923c" opacity="0.5" />
                    </g>
                  ))}

                  {/* Balcão Café */}
                  <rect x="955" y="482" width="44" height="68" fill="#2b180a" stroke="#9a5b25" rx="4" />
                  <text x="977" y="520" fill="#fdba74" fontSize="7.5" fontWeight="700" textAnchor="middle" transform="rotate(-90 977 520)">
                    CAFETERIA
                  </text>

                  {/* Badge de Lotação do Setor D1 */}
                  <g transform="translate(380, 496)">
                    <rect x="0" y="0" width="185" height="34" fill="#081525" stroke="#ea580c" strokeWidth="1.2" rx="6" />
                    <circle cx="14" cy="17" r="4" fill="#fb923c" />
                    <text x="26" y="15" fill="#e2e8f0" fontSize="11" fontWeight="800">
                      {sectorOccupancies.lounge?.count ?? 0} pessoas
                    </text>
                    <text x="26" y="27" fill="#64748b" fontSize="8" fontWeight="600">
                      Estimativa proporcional de fluxo
                    </text>
                    <text x="174" y="21" fill="#fb923c" fontSize="10.5" fontWeight="800" textAnchor="end">
                      {sectorOccupancies.lounge?.percentage ?? 0}%
                    </text>
                  </g>
                </g>

                {/* ========================================================
                    MODO FLUXO IA: VETORES E ROTAS DE TRANSIÇÃO MULTICÂMERA
                    ======================================================== */}
                {(mapMode === 'flow' || selectedSector !== null) && (
                  <g className="flow-arrows-layer">
                    {/* Rota 1: Entrada (CAM-01) -> Pavilhão de Estandes (CAM-02) */}
                    <path
                      d="M 230 336 Q 230 210 362 210"
                      fill="none"
                      stroke="#38bdf8"
                      strokeWidth="3.5"
                      strokeDasharray="10 6"
                      className="animated-dash-line"
                    />
                    <polygon points="356,204 370,210 356,216" fill="#38bdf8" />
                    <rect x="195" y="242" width="126" height="22" fill="#071526" stroke="#38bdf8" strokeWidth="1" rx="4" />
                    <text x="258" y="256" fill="#7dd3fc" fontSize="8.5" fontWeight="700" textAnchor="middle">
                      ROTA CAM-01 ➔ CAM-02
                    </text>

                    {/* Rota 2: Pavilhão de Estandes (CAM-02) -> Auditório (CAM-03) */}
                    <path
                      d="M 744 210 L 768 210"
                      fill="none"
                      stroke="#34d399"
                      strokeWidth="3.5"
                      strokeDasharray="7 5"
                      className="animated-dash-line"
                    />
                    <polygon points="762,204 775,210 762,216" fill="#34d399" />

                    {/* Rota 3: Pavilhão de Estandes -> Convivência */}
                    <path
                      d="M 540 402 L 540 428"
                      fill="none"
                      stroke="#fb923c"
                      strokeWidth="3"
                      strokeDasharray="6 4"
                      className="animated-dash-line"
                    />
                    <polygon points="534,422 540,434 546,422" fill="#fb923c" />
                  </g>
                )}

                {/* ========================================================
                    MODO HEATMAP: MANCHAS TÉRMICAS DINÂMICAS
                    ======================================================== */}
                {mapMode === 'heatmap' && (
                  <g className="heatmap-glow-layer" style={{ pointerEvents: 'none' }}>
                    {SECTORS.map((sec) => {
                      const occ = sectorOccupancies[sec.id];
                      const count = occ?.count ?? 0;
                      const intensity = Math.max(0.18, Math.min(0.85, count / Math.max(10, sec.capacity * 0.4)));
                      const center = sec.anchorPoints[0] || [500, 300];
                      const rx = Math.min(180, Math.max(55, 50 + count * 4.5));
                      const ry = Math.min(140, Math.max(45, 40 + count * 3.5));
                      return (
                        <g key={sec.id}>
                          <ellipse
                            cx={center[0] + 35}
                            cy={center[1]}
                            rx={rx}
                            ry={ry}
                            fill={count >= 8 ? '#ef4444' : count >= 3 ? '#f59e0b' : sec.color}
                            opacity={intensity}
                            filter="url(#thermalBlur)"
                          />
                          {count > 0 && (
                            <ellipse
                              cx={center[0] + 35}
                              cy={center[1]}
                              rx={rx * 0.55}
                              ry={ry * 0.55}
                              fill={count >= 5 ? '#fef08a' : '#34d399'}
                              opacity={Math.min(0.75, intensity + 0.15)}
                              filter="url(#thermalBlur)"
                            />
                          )}
                        </g>
                      );
                    })}
                  </g>
                )}

                {/* ========================================================
                    MARCADORES DINÂMICOS DE VISITANTES (SOMENTE QUANDO HÁ PESSOAS!)
                    ======================================================== */}
                <g className="dynamic-people-nodes">
                  {SECTORS.map((sec) => {
                    const occ = sectorOccupancies[sec.id];
                    const nodeCount = Math.min(sec.anchorPoints.length, occ?.count ?? 0);
                    if (nodeCount <= 0) return null;
                    return Array.from({ length: nodeCount }, (_, idx) => {
                      const [px, py] = sec.anchorPoints[idx];
                      const globalId = occ?.trackedIds[idx];
                      return (
                        <g key={`${sec.id}-person-${idx}`} transform={`translate(${px}, ${py})`}>
                          <circle
                            cx="0"
                            cy="0"
                            r="10"
                            fill="none"
                            stroke={sec.color}
                            strokeWidth="1.2"
                            className="person-ping-ring"
                          />
                          <circle
                            cx="0"
                            cy="0"
                            r="4.5"
                            fill={sec.color}
                            stroke="#06101e"
                            strokeWidth="1.5"
                          />
                          {globalId && (
                            <g transform="translate(0, -11)">
                              <rect x="-28" y="-11" width="56" height="12" fill="rgba(7, 16, 29, 0.9)" stroke={sec.color} strokeWidth="0.7" rx="3" />
                              <text x="0" y="-2.5" fill="#f8fafc" fontSize="6.8" fontWeight="700" textAnchor="middle">
                                {globalId.slice(-6)}
                              </text>
                            </g>
                          )}
                        </g>
                      );
                    });
                  })}
                </g>
              </svg>
            </div>

            {/* RODAPÉ TÉCNICO E LEGENDA DO MAPA */}
            <div className="canvas-footer-legend">
              <div className="legend-left-group">
                <span className="legend-label">ESCALA DE DENSIDADE:</span>
                <div className="legend-gradient-bar">
                  <span>Livre (0%)</span>
                  <div className="gradient-stripe" />
                  <span>Crítico (&gt;85%)</span>
                </div>
              </div>
              <div className="legend-items">
                {SECTORS.map((s) => (
                  <span key={s.id} className="legend-item">
                    <i style={{ background: s.color }} />
                    {s.name.split('&')[0].trim()}
                  </span>
                ))}
              </div>
            </div>
          </div>

          {/* ========================================================
              DOCK DE CÂMERAS AO VIVO (MOSAICO DE STREAMING DIRETO NO MAPA)
              ======================================================== */}
          {showCameraDock && (
            <section className="live-cameras-dock" aria-label="Câmeras ao vivo no mapa">
              <div className="dock-header">
                <div className="dock-title-row">
                  <Radio size={15} className="dock-radio-icon" />
                  <h3>CÂMERAS MONITORADAS EM TEMPO REAL (SINAL ÓPTICO DIRETO)</h3>
                  <span className="dock-subtitle">Clique em qualquer câmera para ampliar ou recalibrar</span>
                </div>
                <button
                  className="dock-refresh-btn"
                  onClick={() => void startAllCameras()}
                  title="Garantir que todas as 3 câmeras estejam rodando"
                >
                  <RefreshCw size={13} />
                  <span>Sincronizar 3 Câmeras</span>
                </button>
              </div>

              <div className="dock-cameras-grid">
                {SECTORS.filter((s) => Boolean(s.camId)).map((sec) => {
                  const camId = sec.camId!;
                  const camInfo = cameras.find((c) => c.id === camId);
                  const st = getCameraState(camId);
                  const isStarting = Boolean(startingCams[camId]);
                  const hasStreamError = Boolean(streamFailed[camId]);
                  const nonce = streamNonce[camId] || 0;

                  return (
                    <article
                      key={camId}
                      className={`dock-cam-card ${st.running ? 'is-running' : 'is-offline'}`}
                      style={{ '--cam-accent': sec.color } as React.CSSProperties}
                    >
                      <div className="dock-cam-top">
                        <div className="dock-cam-id">
                          <span className="dock-cam-badge" style={{ borderColor: sec.color, color: sec.color }}>
                            {sec.camLabel}
                          </span>
                          <div>
                            <strong>{camInfo?.name || sec.name.split('&')[0]}</strong>
                            <small>{sec.name}</small>
                          </div>
                        </div>
                        <div className="dock-cam-status">
                          <span className={`status-pill-mini ${st.running ? 'online' : st.connecting || isStarting ? 'connecting' : 'offline'}`}>
                            <i />
                            {st.running ? `${st.fps || 5.0} FPS` : st.connecting || isStarting ? 'CONECTANDO' : 'PARADA'}
                          </span>
                        </div>
                      </div>

                      <div className="dock-cam-viewport" onClick={() => handleOpenCamera(camId)}>
                        {st.running && !hasStreamError ? (
                          <>
                            <img
                              src={`${AI_URL}/portal/${encodeURIComponent(camId)}/stream?v=${nonce}`}
                              alt={`Stream ao vivo ${camId}`}
                              className="dock-cam-img"
                              onError={() => {
                                setStreamFailed((prev) => ({ ...prev, [camId]: true }));
                              }}
                            />
                            <div className="dock-cam-hud-top">
                              <span className="hud-live-tag"><i /> AO VIVO · YOLO11-SEG</span>
                            </div>
                            <div className="dock-cam-hud-bottom">
                              <span><Users size={11} /> <b>{st.people}</b> visíveis</span>
                              <span><ArrowDownLeft size={11} /> <b>{st.entries}</b> entr.</span>
                              <span><ArrowUpRight size={11} /> <b>{st.exits}</b> saídas</span>
                            </div>
                          </>
                        ) : (
                          <div className="dock-cam-placeholder">
                            {st.connecting || isStarting ? (
                              <>
                                <RefreshCw size={22} className="spin" />
                                <strong>Inicializando stream RTSP...</strong>
                                <small>Aguardando quadros da câmera {sec.camLabel}</small>
                              </>
                            ) : (
                              <>
                                <WifiOff size={22} />
                                <strong>Sinal de vídeo em espera</strong>
                                <button
                                  type="button"
                                  className="dock-start-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void startCameraWorker(camId);
                                  }}
                                >
                                  <Play size={12} /> Iniciar {sec.camLabel}
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          )}
        </div>

        {/* PAINEL LATERAL: TELEMETRIA POR SETOR & RASTREAMENTO RE-ID */}
        <aside className="map-sidebar-panel">
          <div className="panel-box-header">
            <h3>OCUPAÇÃO & TELEMETRIA POR ZONA</h3>
            <span className="badge-live-mini"><i /> TEMPO REAL</span>
          </div>

          <div className="sector-cards-list">
            {SECTORS.map((sec) => {
              const occ = sectorOccupancies[sec.id] || {
                count: 0,
                directVisible: 0,
                percentage: 0,
                status: 'low',
                trackedIds: [],
              };
              const isSelected = selectedSector === sec.id;
              const camState = sec.camId ? getCameraState(sec.camId) : null;

              return (
                <div
                  key={sec.id}
                  className={`sector-info-card ${isSelected ? 'active-card' : ''} status-${occ.status}`}
                  onClick={() => setSelectedSector(isSelected ? null : sec.id)}
                >
                  <div className="card-top-row">
                    <span className="sector-code-pill" style={{ color: sec.color, borderColor: sec.color, background: sec.accentBg }}>
                      {sec.code}
                    </span>
                    <div className="sector-name-col">
                      <strong>{sec.name}</strong>
                      <small>{sec.subtitle}</small>
                    </div>
                    <div className="sector-num-badge">
                      <span className="count-bold" style={{ color: occ.count > 0 ? sec.color : undefined }}>
                        {occ.count}
                      </span>
                      <small className="cap-sub">/ {sec.capacity}</small>
                    </div>
                  </div>

                  {/* Barra de Progresso de Capacidade */}
                  <div className="sector-progress-track">
                    <div
                      className="progress-fill"
                      style={{
                        width: `${Math.max(occ.count > 0 ? 4 : 0, occ.percentage)}%`,
                        backgroundColor: sec.color,
                      }}
                    />
                  </div>

                  <div className="card-bottom-row">
                    <span className="percentage-tag">
                      {occ.percentage}% lotação · {sec.areaSqm}m²
                    </span>
                    {sec.camId && camState && (
                      <button
                        type="button"
                        className={`cam-tag-btn ${camState.running ? 'online' : 'offline'}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenCamera(sec.camId!);
                        }}
                        title="Clique para abrir o vídeo ao vivo desta câmera"
                      >
                        <Video size={11} />
                        <span>{sec.camLabel} · {camState.running ? `${camState.fps || 5} FPS` : 'Iniciar'}</span>
                        <i />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* FEED DE TRANSIÇÕES RE-ID EM TEMPO REAL */}
          <div className="reid-live-feed-box">
            <div className="feed-box-header">
              <Sparkles size={14} className="feed-icon" />
              <strong>Rastreamento Global (ReID)</strong>
              <span className="feed-count">{activeTracking?.unique_people ?? 0} IDs</span>
            </div>
            {recentTransitions.length > 0 ? (
              <div className="reid-events-mini-list">
                {recentTransitions.map((ev, i) => (
                  <div key={`${ev.global_id}-${ev.timestamp}-${i}`} className="reid-event-item">
                    <CheckCircle2 size={12} className="reid-ev-icon" />
                    <div className="reid-ev-text">
                      <strong>{ev.global_id}</strong>
                      <small>
                        {ev.camera_id === 'cam-porta-1'
                          ? 'CAM-01 · Entrada'
                          : ev.camera_id === 'cam-porta-2'
                          ? 'CAM-02 · Estandes'
                          : 'CAM-03 · Auditório'}
                      </small>
                    </div>
                    <time>{new Date(ev.timestamp * 1000).toLocaleTimeString('pt-BR')}</time>
                  </div>
                ))}
              </div>
            ) : (
              <p className="reid-empty-copy">
                Câmeras monitorando as passagens. Assim que visitantes cruzarem os setores, seus IDs anônimos aparecerão aqui.
              </p>
            )}
          </div>

          {/* Destaque de Arquitetura IA */}
          <div className="ai-insight-box">
            <div className="insight-header">
              <ShieldCheck size={16} className="insight-icon" />
              <strong>Privacidade & Precisão (LGPD)</strong>
            </div>
            <p>
              Os cones ópticos no mapa refletem as 3 câmeras Intelbras em operação. A contagem utiliza contato de base dos pés
              (stance footpoint) e ReID sem armazenamento biométrico facial.
            </p>
          </div>
        </aside>
      </div>

      {/* ========================================================
          MODAL PICTURE-IN-PICTURE (INSPEÇÃO DE CÂMERA AO VIVO)
          ======================================================== */}
      {pipCamera && (
        <div className="pip-video-overlay">
          <div className="pip-header">
            <div className="pip-title">
              <span className={`pip-live-dot ${getCameraState(pipCamera).running ? 'online' : ''}`} />
              <Video size={14} />
              <span>
                {cameras.find((c) => c.id === pipCamera)?.name || pipCamera} ·{' '}
                {getCameraState(pipCamera).running ? `${getCameraState(pipCamera).fps} FPS` : 'Conectando...'}
              </span>
            </div>
            <div className="pip-actions">
              <button
                className="pip-retry-btn"
                onClick={() => void startCameraWorker(pipCamera)}
                title="Reiniciar / Sincronizar stream"
              >
                <RefreshCw size={13} />
              </button>
              <button className="pip-close-btn" onClick={() => setPipCamera(null)} title="Fechar (Esc)">
                <X size={15} />
              </button>
            </div>
          </div>
          <div className="pip-body">
            {getCameraState(pipCamera).running ? (
              <img
                src={`${AI_URL}/portal/${encodeURIComponent(pipCamera)}/stream?v=${streamNonce[pipCamera] || 0}`}
                alt="Câmera ao vivo"
                className="pip-stream-image"
              />
            ) : (
              <div className="pip-placeholder">
                <RefreshCw size={22} className="spin" />
                <span>Conectando ao stream da câmera...</span>
                <button className="dock-start-btn" onClick={() => void startCameraWorker(pipCamera)}>
                  <Play size={12} /> Forçar Início
                </button>
              </div>
            )}
          </div>
          <div className="pip-footer">
            <span>Visíveis: <b>{getCameraState(pipCamera).people}</b></span>
            <span>Entradas: <b>{getCameraState(pipCamera).entries}</b></span>
            <span>Saídas: <b>{getCameraState(pipCamera).exits}</b></span>
          </div>
        </div>
      )}
    </div>
  );
}
