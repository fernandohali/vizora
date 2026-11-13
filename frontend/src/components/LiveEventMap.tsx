import { useState, useEffect, useMemo, useCallback } from 'react';
import { LiveFrame } from './LiveFrame';
import type { HeatmapPayload } from './Fentec3DScene';
import {
  Flame,
  Video,
  Users,
  Maximize2,
  Minimize2,
  ShieldCheck,
  X,
  Play,
  Eye,
  Radio,
  Box,
  Wifi,
  WifiOff,
  RotateCcw,
  Move,
  MousePointer,
  MapPin,
  Activity,
  Focus,
  Camera,
  Sun,
  Moon,
  Sliders,
  Save,
  CheckCircle2,
  Layers,
  ChevronRight,
  ChevronLeft,
  Navigation,
} from 'lucide-react';
import {
  Fentec3DScene,
  MonitoringCameraConfig,
  CameraLiveTelemetry,
  CameraViewTarget,
} from './Fentec3DScene';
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

export type MapMode = 'fentec-dark' | 'fentec-light' | 'render-3d' | 'heatmap' | 'flow';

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
  inference_provider?: string;
}

interface SectorDefinition {
  id: string;
  code: string;
  name: string;
  subtitle: string;
  color: string;
  centerX: number;
  centerY: number;
  zoomDistance: number;
  azimuthDeg: number;
  polarDeg: number;
  highlights: string[];
}

const STORAGE_KEY_CAMERAS = 'ueflux_fentec2026_cameras_v6';
const EXCLUDED_LIVE_MAP_CAMERA_IDS = new Set(['cam-porta-1', 'cam-porta-2', 'cam-porta-3']);

function isExcludedLiveMapCamera(camera: { id: string; name: string; location?: string }) {
  const label = `${camera.name} ${camera.location ?? ''}`;
  return EXCLUDED_LIVE_MAP_CAMERA_IDS.has(camera.id)
    || /NVR\s*10\.8\.113\.210\s*-\s*Canal\s*[1-3]\b/i.test(label);
}

// Fontes de vídeo padrão para inicialização das câmeras físicas de IA
const DEFAULT_PHYSICAL_SOURCES: Record<string, { label: string; sourceUrl: string }> = {
  'cam-porta-1': {
    label: 'Worker IA #1 (cam-porta-1)',
    sourceUrl: '', // fonte definida no servidor (.env: PORTA_N_RTSP_URL),
  },
  'cam-porta-2': {
    label: 'Worker IA #2 (cam-porta-2)',
    sourceUrl: '', // fonte definida no servidor (.env: PORTA_N_RTSP_URL),
  },
  'cam-porta-3': {
    label: 'Worker IA #3 (cam-porta-3)',
    sourceUrl: '', // fonte definida no servidor (.env: PORTA_N_RTSP_URL),
  },
};

// Posições iniciais das câmeras ativas no mapa. As três câmeras NVR dos canais 1-3
// permanecem fora desta configuração.
const INITIAL_MAP_CAMERAS: MonitoringCameraConfig[] = [
  {
    id: 'cam-01',
    code: 'CAM-01',
    name: 'Câmera 01 — Portão 2 (Esquerda)',
    locationLabel: 'Portão 2 (Região Esquerda) · Entrada Principal',
    sectorId: 'sec-portal-oeste',
    x: 295,
    y: 1170,
    height: 6.0,
    yaw: 10,
    pitch: -22,
    fov: 62,
    range: 410,
    color: '#38bdf8',
    physicalCamId: 'cam-porta-1',
  },
  {
    id: 'cam-02',
    code: 'CAM-02',
    name: 'Câmera 02 — Portão da Direita (Leste)',
    locationLabel: 'Portão da Direita · Direcionada para a Direita',
    sectorId: 'sec-exposicao-leste',
    x: 2435,
    y: 1465,
    height: 6.0,
    yaw: 10,
    pitch: -22,
    fov: 60,
    range: 380,
    color: '#a855f7',
    physicalCamId: 'cam-porta-2',
  },
  {
    id: 'cam-03',
    code: 'CAM-03',
    name: 'Câmera 03 — Portão da Direita (Oeste)',
    locationLabel: 'Portão da Direita · Direcionada para a Esquerda',
    sectorId: 'sec-exposicao-leste',
    x: 2325,
    y: 1505,
    height: 6.0,
    yaw: 190,
    pitch: -22,
    fov: 64,
    range: 430,
    color: '#f59e0b',
    physicalCamId: 'cam-porta-3',
  },
  {
    id: 'cam-04',
    code: 'CAM-04',
    name: 'Sala de jogos',
    locationLabel: 'VLAN CPDS - 10.8.113.183',
    sectorId: 'sec-games-agro',
    x: 965,
    y: 575,
    height: 5.5,
    yaw: 348,
    pitch: -24,
    fov: 62,
    range: 340,
    color: '#10b981',
    physicalCamId: 'cam-extra-70d7',
  },
  {
    id: 'cam-05',
    code: 'CAM-05',
    name: 'Corredor',
    locationLabel: 'VLAN CPDS - 10.8.113.181',
    sectorId: 'sec-expositores',
    x: 1215,
    y: 1275,
    height: 5.5,
    yaw: 278,
    pitch: -24,
    fov: 58,
    range: 320,
    color: '#ec4899',
    physicalCamId: 'cam-extra-5d59',
  },
  {
    id: 'cam-06',
    code: 'CAM-06',
    name: 'CAMERA 6 \u00B7 Giga',
    locationLabel: 'VLAN CPDS - 10.8.113.186 - posi\u00E7\u00E3o inicial (localiza\u00E7\u00E3o a confirmar)',
    sectorId: 'sec-geral',
    x: 1380,
    y: 1040,
    height: 6.5,
    yaw: 305,
    pitch: -22,
    fov: 64,
    range: 360,
    color: '#06b6d4',
    physicalCamId: 'cam-extra-8d56',
  },
  {
    id: 'cam-07',
    code: 'CAM-07',
    name: 'CAMERA 7 \u00B7 Giga',
    locationLabel: 'VLAN CPDS - 10.8.113.187 - posi\u00E7\u00E3o inicial (localiza\u00E7\u00E3o a confirmar)',
    sectorId: 'sec-geral',
    x: 1630,
    y: 1270,
    height: 6.0,
    yaw: 180,
    pitch: -22,
    fov: 62,
    range: 380,
    color: '#a855f7',
    physicalCamId: 'cam-extra-8cc4',
  },
  {
    id: 'cam-08',
    code: 'CAM-08',
    name: 'CAMERA 8 \u00B7 Giga',
    locationLabel: 'VLAN CPDS - 10.8.113.188 - posi\u00E7\u00E3o inicial (localiza\u00E7\u00E3o a confirmar)',
    sectorId: 'sec-geral',
    x: 1850,
    y: 960,
    height: 6.0,
    yaw: 270,
    pitch: -22,
    fov: 62,
    range: 380,
    color: '#f59e0b',
    physicalCamId: 'cam-extra-8cd9',
  },
].filter((camera) => !EXCLUDED_LIVE_MAP_CAMERA_IDS.has(camera.physicalCamId));

// Setores oficiais do evento FENTEC 2026 para navegação rápida 3D
const EVENT_SECTORS: SectorDefinition[] = [
  {
    id: 'sec-geral',
    code: 'VISÃO GERAL 3D',
    name: 'Campus Completo FENTEC 2026',
    subtitle: 'Visualização panorâmica tridimensional de todo o espaço do evento',
    color: '#38bdf8',
    centerX: 1485,
    centerY: 1145,
    zoomDistance: 1120,
    azimuthDeg: 0,
    polarDeg: 42,
    highlights: [
      'Pavilhão Salas 5/6 & Auditório UESB em 3D',
      '25 Expositores 3×3 + 2× Pavilhões 8×8',
      'Praça de Alimentação & Palco 9×9',
      'Câmeras físicas vinculadas ao mapa 3D',
    ],
  },
  {
    id: 'sec-portal-oeste',
    code: 'PORTÃO 2 · ESQUERDA',
    name: 'Portão 2 (Esquerda), Ambulância & Exposição 8×8',
    subtitle: 'Entrada esquerda monitorada pela Câmera 01, base de Ambulância e Exposição 8×8 Oeste',
    color: '#3b82f6',
    centerX: 420,
    centerY: 1150,
    zoomDistance: 720,
    azimuthDeg: -18,
    polarDeg: 42,
    highlights: [
      'Câmera 01 instalada no Portão 2 (Esquerda)',
      'Ambulância 3D na via oeste',
      'Pórtico Portal 02 & Tenda Exposição 8×8',
      'Estande Especial 4×4',
    ],
  },
  {
    id: 'sec-expositores',
    code: 'ALAMEDA 25× 3×3',
    name: 'Alameda Central · 25 Expositores 3×3',
    subtitle: 'Corredor central elevado com fileira dupla de barracas piramidais 3×3 e árvores',
    color: '#8b5cf6',
    centerX: 1215,
    centerY: 1275,
    zoomDistance: 780,
    azimuthDeg: 8,
    polarDeg: 40,
    highlights: [
      '25 Estandes 3×3 volumétricos em corredor duplo',
      'Calçada intertravada com desnível e meio-fio',
      'Cobertura cruzada entre Portão Esquerdo e Direito',
    ],
  },
  {
    id: 'sec-games-agro',
    code: 'SALA 5 / GAMES & AGRO',
    name: 'Região da Sala 5, Games Final & Feira Agrícola',
    subtitle: 'Pavilhão de Salas 5 e 6, Arena de Games e 4 tendas da Feira Agrícola (Câmera 04)',
    color: '#10b981',
    centerX: 1020,
    centerY: 660,
    zoomDistance: 720,
    azimuthDeg: 14,
    polarDeg: 40,
    highlights: [
      'Câmera 04 direcionada para a área de Games',
      'Edificação 3D das Salas 5 e 6',
      '4 Tendas 3×3 da Feira Agrícola',
    ],
  },
  {
    id: 'sec-auditorio-artes',
    code: 'ARTES & AUDITÓRIO',
    name: 'Artes e Memórias & Auditório UESB',
    subtitle: 'Acesso cultural e entrada do Auditório em Leque monitorados pelas Câmeras 05 e 06',
    color: '#ec4899',
    centerX: 1960,
    centerY: 960,
    zoomDistance: 760,
    azimuthDeg: -22,
    polarDeg: 42,
    highlights: [
      'Câmera 05 na entrada de Arte e Memórias',
      'Câmera 06 na entrada do Auditório UESB',
      'Auditório 3D com arquibancada escalonada em leque',
    ],
  },
  {
    id: 'sec-exposicao-leste',
    code: 'PORTÃO DA DIREITA',
    name: 'Portão da Direita & Exposição 8×8 Leste',
    subtitle: 'Região do Portão da Direita com Câmera 02 (olhando p/ direita) e Câmera 03 (olhando p/ esquerda)',
    color: '#f59e0b',
    centerX: 2280,
    centerY: 1450,
    zoomDistance: 720,
    azimuthDeg: 12,
    polarDeg: 42,
    highlights: [
      'Câmera 02 direcionada para o lado direito',
      'Câmera 03 direcionada para o lado esquerdo',
      'Pavilhão Exposição 8×8 Leste & Estandes 3×3',
    ],
  },
  {
    id: 'sec-alimentacao-palco',
    code: 'ALIMENTAÇÃO & PALCO 9×9',
    name: 'Praça de Alimentação, Público & Palco 9×9',
    subtitle: '5 barracas gastronômicas 3D, cadeiras em arco e Palco Principal 9×9',
    color: '#ef4444',
    centerX: 2220,
    centerY: 1765,
    zoomDistance: 720,
    azimuthDeg: -10,
    polarDeg: 40,
    highlights: [
      'Crepe, Doces, Tapioca, Pastel e Cachorro Quente',
      'Setor Público com fileiras curvas em 3D',
      'Palco 9×9 elevado (Músicas, Danças, Academia, Teatro)',
    ],
  },
];

function createAutomaticMapCamera(
  camera: { id: string; name: string; location?: string },
  index: number
): MonitoringCameraConfig {
  const label = camera.name.toLocaleLowerCase();
  let position = {
    sectorId: 'sec-geral',
    x: 1100 + (index % 3) * 420,
    y: 900 + Math.floor(index / 3) * 260,
  };

  if (label.includes('sala de jogos')) {
    position = { sectorId: 'sec-games-agro', x: 965, y: 575 };
  } else if (label.includes('corredor')) {
    position = { sectorId: 'sec-expositores', x: 1215, y: 1275 };
  } else if (label.includes('camera 6')) {
    position = { sectorId: 'sec-geral', x: 1380, y: 1040 };
  } else if (label.includes('camera 7')) {
    position = { sectorId: 'sec-geral', x: 1630, y: 1270 };
  } else if (label.includes('camera 8')) {
    position = { sectorId: 'sec-geral', x: 1850, y: 960 };
  }

  const cameraNumber = camera.name.match(/camera\s*(\d+)/i)?.[1];
  const color = ['#38bdf8', '#a855f7', '#f59e0b', '#10b981', '#ec4899', '#06b6d4'][index % 6];

  return {
    id: `live-${camera.id}`,
    code: cameraNumber ? `CAM-${cameraNumber.padStart(2, '0')}` : `LIVE-${camera.id.slice(-4).toUpperCase()}`,
    name: camera.name,
    locationLabel: camera.location || 'Localização a confirmar',
    sectorId: position.sectorId,
    x: position.x,
    y: position.y,
    height: 6,
    yaw: 180,
    pitch: -22,
    fov: 62,
    range: 380,
    color,
    physicalCamId: camera.id,
  };
}

export function LiveEventMap({ cameras, stats, globalTracking, portalLive }: LiveEventMapProps) {
  const [mapMode, setMapMode] = useState<MapMode>('fentec-dark');
  // Zonas de calor: janela em minutos (0 = desde a meia-noite) e dados vindos da IA.
  const [heatWindow, setHeatWindow] = useState<number>(60);
  const [heatmapData, setHeatmapData] = useState<HeatmapPayload | null>(null);
  const physicalCameraOptions = cameras.filter((camera) => !isExcludedLiveMapCamera(camera));
  const onlinePhysicalCamerasKey = JSON.stringify(
    physicalCameraOptions
      .filter((camera) => camera.status?.toUpperCase() === 'ONLINE')
      .map(({ id, name, location }) => ({ id, name, location }))
      .sort((left, right) => left.id.localeCompare(right.id))
  );
  const onlinePhysicalCameras = useMemo(
    () => JSON.parse(onlinePhysicalCamerasKey) as Array<{ id: string; name: string; location?: string }>,
    [onlinePhysicalCamerasKey]
  );
  const onlinePhysicalCameraIds = useMemo(
    () => new Set(onlinePhysicalCameras.map((camera) => camera.id)),
    [onlinePhysicalCameras]
  );
  const [activeSectorId, setActiveSectorId] = useState<string>('sec-geral');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pipCamera, setPipCamera] = useState<string | null>(null);
  const [startingCam, setStartingCam] = useState<string | null>(null);
  const [camMetrics, setCamMetrics] = useState<Record<string, CameraDetailMetrics>>({});

  // Controles de visualização e edição 3D
  const [interactionMode, setInteractionMode] = useState<'navigate' | 'edit-camera'>('navigate');
  const [showCoverageCones, setShowCoverageCones] = useState<boolean>(true);
  const [showCoverageOverlap, setShowCoverageOverlap] = useState<boolean>(false);
  const [showArchLabels, setShowArchLabels] = useState<boolean>(false);
  const [isCamPanelOpen, setIsCamPanelOpen] = useState<boolean>(true);
  const [saveToast, setSaveToast] = useState<string | null>(null);

  // Estado persistido dos pontos do mapa.
  const [monitoringCameras, setMonitoringCameras] = useState<MonitoringCameraConfig[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_CAMERAS);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return INITIAL_MAP_CAMERAS.map((camera) => {
            const savedCamera = parsed.find((item: MonitoringCameraConfig) => item?.id === camera.id);
            return savedCamera ? { ...camera, ...savedCamera } : camera;
          });
        }
      }
    } catch {
      // ignore
    }
    return INITIAL_MAP_CAMERAS;
  });

  // Cria pontos automaticamente para todas as fontes online ainda sem posição salva.
  useEffect(() => {
    const configuredIds = new Set(monitoringCameras.map((camera) => camera.physicalCamId).filter(Boolean));
    const missingCameras = onlinePhysicalCameras.filter((camera) => !configuredIds.has(camera.id));
    if (missingCameras.length === 0) return;

    setMonitoringCameras((previous) => {
      const knownIds = new Set(previous.map((camera) => camera.physicalCamId).filter(Boolean));
      const additions = onlinePhysicalCameras
        .filter((camera) => !knownIds.has(camera.id))
        .map((camera, index) => createAutomaticMapCamera(camera, index));
      return additions.length > 0 ? [...previous, ...additions] : previous;
    });
  }, [onlinePhysicalCameras, monitoringCameras]);

  const mapMonitoringCameras = useMemo(
    () => {
      const configuredOnline = monitoringCameras.filter(
        (camera) => camera.physicalCamId && onlinePhysicalCameraIds.has(camera.physicalCamId)
      );
      const configuredIds = new Set(configuredOnline.map((camera) => camera.physicalCamId));
      const additionalOnline = onlinePhysicalCameras
        .filter((camera) => !configuredIds.has(camera.id))
        .map(createAutomaticMapCamera);
      const liveCameras = [...configuredOnline, ...additionalOnline];

      if (liveCameras.length > 0) {
        return liveCameras.map((mapCamera) => {
          const source = onlinePhysicalCameras.find((camera) => camera.id === mapCamera.physicalCamId);
          return source
            ? { ...mapCamera, name: source.name, locationLabel: source.location || mapCamera.locationLabel }
            : mapCamera;
        });
      }

      const unlinked = monitoringCameras.filter((camera) => !camera.physicalCamId);
      return unlinked.length > 0
        ? unlinked
        : monitoringCameras.map((camera) => ({ ...camera, physicalCamId: '' }));
    },
    [monitoringCameras, onlinePhysicalCameras, onlinePhysicalCameraIds]
  );
  const mappedPhysicalCameraIds = useMemo(
    () => new Set(mapMonitoringCameras.flatMap((camera) => camera.physicalCamId ? [camera.physicalCamId] : [])),
    [mapMonitoringCameras]
  );

  const [selectedCameraId, setSelectedCameraId] = useState<string>('cam-04');
  const [viewTargetRequest, setViewTargetRequest] = useState<CameraViewTarget | null>(null);
  const [resetSignal, setResetSignal] = useState<number>(0);

  // Persistir automaticamente no localStorage sempre que as câmeras forem alteradas
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_CAMERAS, JSON.stringify(monitoringCameras));
    } catch {
      // ignore
    }
  }, [monitoringCameras]);

  const AI_URL = import.meta.env.VITE_AI_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:8000` : '/ai');

  useEffect(() => {
    if (mapMode !== 'heatmap') return;
    let alive = true;
    const load = async () => {
      const minutes = heatWindow > 0
        ? heatWindow
        : Math.max(1, Math.ceil((Date.now() - new Date().setHours(0, 0, 0, 0)) / 60000));
      try {
        const r = await fetch(`${AI_URL}/heatmap?window=${minutes}`);
        if (r.ok && alive) setHeatmapData(await r.json());
      } catch {
        // IA indisponível: mantém o último mapa
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 10000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [mapMode, heatWindow, AI_URL]);

  // Buscar telemetria real dos workers de câmera IA ativos
  const fetchCameraStatuses = useCallback(async () => {
    const physicalIds = Array.from(mappedPhysicalCameraIds);
    const results: Record<string, CameraDetailMetrics> = {};
    await Promise.allSettled(
      physicalIds.map(async (physId) => {
        try {
          const res = await fetch(`${AI_URL}/portal/${physId}/status`);
          if (res.ok) {
            const data = await res.json();
            results[physId] = data;
          }
        } catch {
          // silencioso
        }
      })
    );
    setCamMetrics((prev) => ({ ...prev, ...results }));
  }, [AI_URL, mappedPhysicalCameraIds]);

  useEffect(() => {
    fetchCameraStatuses();
    const timer = setInterval(fetchCameraStatuses, 2200);
    return () => clearInterval(timer);
  }, [fetchCameraStatuses]);

  const startPhysicalCameraWorker = async (physicalCamId: string) => {
    if (!physicalCamId) return;
    setStartingCam(physicalCamId);
    try {
      const sourceInfo = DEFAULT_PHYSICAL_SOURCES[physicalCamId];
      await fetch(`${AI_URL}/portal/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          camera_id: physicalCamId,
          source: sourceInfo?.sourceUrl || '',
          model_name: 'yolo11n-seg.pt',
          confidence: 0.2,
        }),
      });
      await fetchCameraStatuses();
    } catch {
      // silencioso
    } finally {
      setStartingCam(null);
    }
  };

  // Mapa de telemetria real por ID de câmera física
  const cameraTelemetryMap = useMemo<Record<string, CameraLiveTelemetry>>(() => {
    const map: Record<string, CameraLiveTelemetry> = {};
    mappedPhysicalCameraIds.forEach((physId) => {
      const detailed = camMetrics[physId];
      const live = portalLive[physId];
      map[physId] = {
        running: detailed?.running ?? live?.running ?? false,
        people: detailed?.people_visible ?? live?.people ?? 0,
        entries: detailed?.entries ?? 0,
        exits: detailed?.exits ?? 0,
        fps: detailed?.fps ?? 0,
        frameAgeMs: detailed?.frame_age_ms,
      };
    });
    return map;
  }, [camMetrics, portalLive, mappedPhysicalCameraIds]);

  const selectedCamera = useMemo(
    () => mapMonitoringCameras.find((c) => c.id === selectedCameraId) || mapMonitoringCameras[0],
    [mapMonitoringCameras, selectedCameraId]
  );

  useEffect(() => {
    if (mapMonitoringCameras.length > 0 && !mapMonitoringCameras.some((camera) => camera.id === selectedCameraId)) {
      setSelectedCameraId(mapMonitoringCameras[0].id);
    }
  }, [mapMonitoringCameras, selectedCameraId]);

  // Atualizar qualquer propriedade da câmera selecionada
  const updateCameraConfig = useCallback(
    (camId: string, patch: Partial<MonitoringCameraConfig>) => {
      setMonitoringCameras((prev) =>
        prev.map((cam) => (cam.id === camId ? { ...cam, ...patch } : cam))
      );
    },
    []
  );

  // Atualizar posição X, Y durante o arraste manual no cenário 3D
  const handleUpdateCameraPosition = useCallback((camId: string, x: number, y: number) => {
    setMonitoringCameras((prev) =>
      prev.map((cam) => (cam.id === camId ? { ...cam, x, y } : cam))
    );
  }, []);

  // Selecionar uma câmera e centralizar suavemente a visualização 3D nela
  const handleSelectAndFocusCamera = useCallback(
    (camId: string, centerMap = true) => {
      setSelectedCameraId(camId);
      const cam = monitoringCameras.find((c) => c.id === camId);
      if (cam && centerMap) {
        setViewTargetRequest({
          x: cam.x,
          y: cam.y,
          zoomDistance: 680,
          timestamp: Date.now(),
        });
      }
    },
    [monitoringCameras]
  );

  // Focar em um setor do evento
  const focusOnSector = useCallback((sectorId: string) => {
    setActiveSectorId(sectorId);
    const sec = EVENT_SECTORS.find((s) => s.id === sectorId);
    if (!sec) return;
    setViewTargetRequest({
      x: sec.centerX,
      y: sec.centerY,
      zoomDistance: sec.zoomDistance,
      azimuthDeg: sec.azimuthDeg,
      polarDeg: sec.polarDeg,
      timestamp: Date.now(),
    });
  }, []);

  // Salvar explicitamente e mostrar confirmação visual
  const handleSaveCameras = () => {
    try {
      localStorage.setItem(STORAGE_KEY_CAMERAS, JSON.stringify(monitoringCameras));
      setSaveToast('Posicionamento das câmeras do mapa salvo com sucesso!');
      setTimeout(() => setSaveToast(null), 3200);
    } catch {
      // ignore
    }
  };

  // Redefinir apenas a câmera selecionada para a posição inicial recomendada
  const handleResetSelectedCamera = () => {
    const savedDefault = INITIAL_MAP_CAMERAS.find((camera) => camera.id === selectedCamera.id);
    const selectedSource = onlinePhysicalCameras.find((camera) => camera.id === selectedCamera.physicalCamId);
    const initial = savedDefault || (selectedSource
      ? createAutomaticMapCamera(
          selectedSource,
          Math.max(0, onlinePhysicalCameras.findIndex((camera) => camera.id === selectedSource.id))
        )
      : undefined);
    if (!initial) return;
    updateCameraConfig(selectedCamera.id, { ...initial });
    setViewTargetRequest({
      x: initial.x,
      y: initial.y,
      zoomDistance: 680,
      timestamp: Date.now(),
    });
    setSaveToast(`${initial.code} restaurada para a posição padrão.`);
    setTimeout(() => setSaveToast(null), 2800);
  };

  // Redefinir todas as posições visíveis do mapa
  const handleResetAllCameras = () => {
    setMonitoringCameras(INITIAL_MAP_CAMERAS);
    localStorage.setItem(STORAGE_KEY_CAMERAS, JSON.stringify(INITIAL_MAP_CAMERAS));
    setSaveToast('As câmeras visíveis foram redefinidas para as posições padrão.');
    setTimeout(() => setSaveToast(null), 3000);
  };

  // Indicadores Reais de Contagem (Sem simular números falsos)
  const totalRealOccupancy = useMemo(() => {
    const gtOcc = globalTracking?.estimated_occupancy ?? 0;
    const stOcc = stats.estimatedOccupancy ?? 0;
    const visibleSum = Object.values(cameraTelemetryMap).reduce((acc, c) => acc + (c.people || 0), 0);
    return Math.max(gtOcc, stOcc, visibleSum);
  }, [globalTracking, stats, cameraTelemetryMap]);

  const uniqueRealPeople = useMemo(() => {
    return Math.max(globalTracking?.unique_people ?? 0, stats.totalEntries ?? 0, totalRealOccupancy);
  }, [globalTracking, stats, totalRealOccupancy]);

  const activeStreamsCount = useMemo(
    () =>
      mapMonitoringCameras.filter(
        (c) => c.physicalCamId && cameraTelemetryMap[c.physicalCamId]?.running
      ).length,
    [mapMonitoringCameras, cameraTelemetryMap]
  );

  // Posicionar avatares 3D das pessoas reais rastreadas na região da câmera que as detectou
  const trackedPeople3D = useMemo(() => {
    const list = globalTracking?.people?.slice(0, 20) || [];
    return list.map((p, idx) => {
      const matchedCam = mapMonitoringCameras.find((c) => c.physicalCamId === p.last_camera);
      let baseX = 1230;
      let baseY = 1285;
      if (matchedCam) {
        const yawRad = (matchedCam.yaw * Math.PI) / 180;
        const dist = 90 + ((idx * 45) % Math.max(120, matchedCam.range * 0.65));
        const spread = (((idx % 5) - 2) * (matchedCam.fov * 0.12) * Math.PI) / 180;
        baseX = matchedCam.x + Math.cos(yawRad + spread) * dist;
        baseY = matchedCam.y + Math.sin(yawRad + spread) * dist;
      }
      return {
        id: p.id,
        shortId: p.id.replace(/^P-[A-F0-9]+-/, '#'),
        x: Math.max(80, Math.min(3080, baseX)),
        y: Math.max(320, Math.min(1920, baseY)),
        camera: p.last_camera,
      };
    });
  }, [globalTracking, mapMonitoringCameras]);

  // Métricas reais por setor baseadas nas câmeras associadas a cada setor
  const sectorRealSummary = useMemo(() => {
    return EVENT_SECTORS.filter((s) => s.id !== 'sec-geral').map((sec) => {
      const sectorCams = mapMonitoringCameras.filter((c) => c.sectorId === sec.id);
      let realVisible = 0;
      let realEntries = 0;
      let realExits = 0;
      let hasActiveStream = false;

      sectorCams.forEach((c) => {
        if (c.physicalCamId && cameraTelemetryMap[c.physicalCamId]?.running) {
          hasActiveStream = true;
          realVisible += cameraTelemetryMap[c.physicalCamId].people;
          realEntries += cameraTelemetryMap[c.physicalCamId].entries;
          realExits += cameraTelemetryMap[c.physicalCamId].exits;
        }
      });

      return {
        ...sec,
        camerasCount: sectorCams.length,
        hasActiveStream,
        realVisible,
        realEntries,
        realExits,
      };
    });
  }, [mapMonitoringCameras, cameraTelemetryMap]);

  const selectedCamTelemetry = selectedCamera.physicalCamId
    ? cameraTelemetryMap[selectedCamera.physicalCamId]
    : undefined;

  return (
    <div className={`live-map-container ${isFullscreen ? 'fullscreen-mode' : ''}`}>
      {/* HEADER EXECUTIVO */}
      <header className="live-map-header">
        <div>
          <div className="intelligence-kicker">
            <span className="live-dot-pulse" />
            <span>UESB · CAMPUS DE JEQUIÉ · AMBIENTE 3D INTERATIVO FENTEC 2026</span>
            <span className="kicker-cam-pill">
              <Camera size={11} /> {mapMonitoringCameras.length} CÂMERAS NO MAPA ({activeStreamsCount} COM STREAM ATIVO)
            </span>
          </div>
          <h1 className="live-map-title">Mapa 3D Interativo & Posicionamento de Câmeras — FENTEC 2026</h1>
        </div>

        <div className="map-header-controls">
          <div className="map-mode-pills" role="tablist" aria-label="Modos de visualização do cenário 3D">
            <button
              type="button"
              className={`mode-pill ${mapMode === 'fentec-dark' ? 'active' : ''}`}
              onClick={() => setMapMode('fentec-dark')}
            >
              <Moon size={14} />
              <span>Cenário 3D Noturno</span>
            </button>
            <button
              type="button"
              className={`mode-pill ${mapMode === 'fentec-light' ? 'active' : ''}`}
              onClick={() => setMapMode('fentec-light')}
            >
              <Sun size={14} />
              <span>Cenário 3D Claro</span>
            </button>
            <button
              type="button"
              className={`mode-pill ${mapMode === 'render-3d' ? 'active' : ''}`}
              onClick={() => setMapMode('render-3d')}
            >
              <Box size={14} />
              <span>Textura Ilustrada</span>
            </button>
            <button
              type="button"
              className={`mode-pill ${mapMode === 'heatmap' ? 'active' : ''}`}
              onClick={() => setMapMode('heatmap')}
            >
              <Flame size={14} />
              <span>Calor Espacial</span>
            </button>
          </div>

          <button
            type="button"
            className="fullscreen-toggle-btn"
            onClick={() => setIsFullscreen((f) => !f)}
            title={isFullscreen ? 'Sair da Tela Cheia' : 'Expandir para Modo Telão'}
          >
            {isFullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            <span>{isFullscreen ? 'Reduzir' : 'Modo Telão'}</span>
          </button>
        </div>
      </header>

      {/* BARRA DE ATALHOS DE SETORES DO CAMPUS */}
      <div className="focus-presets-bar" role="navigation" aria-label="Navegação rápida por setor">
        <div className="focus-bar-label">
          <Focus size={14} />
          <span>IR PARA REGIÃO:</span>
        </div>
        <div className="focus-presets-list">
          {EVENT_SECTORS.map((sec) => {
            const active = activeSectorId === sec.id;
            return (
              <button
                key={sec.id}
                type="button"
                className={`focus-preset-btn ${active ? 'active' : ''}`}
                style={{ '--preset-color': sec.color } as React.CSSProperties}
                onClick={() => focusOnSector(sec.id)}
              >
                <span className="preset-dot" style={{ background: sec.color }} />
                <div className="preset-btn-copy">
                  <strong>{sec.name}</strong>
                  <small>{sec.code}</small>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* KPI STRIP (Apenas Dados Reais do Sistema) */}
      <section className="map-kpi-strip">
        <div className="map-kpi-card highlight">
          <div className="kpi-icon-box blue">
            <Users size={18} />
          </div>
          <div>
            <span className="kpi-label">PÚBLICO DETECTADO (DADOS REAIS)</span>
            <div className="kpi-val-row">
              <strong>{totalRealOccupancy}</strong>
              <small>pessoas visíveis / ocupação real</small>
            </div>
          </div>
        </div>

        <div className="map-kpi-card">
          <div className="kpi-icon-box emerald">
            <ShieldCheck size={18} />
          </div>
          <div>
            <span className="kpi-label">VISITANTES ÚNICOS (RE-ID)</span>
            <div className="kpi-val-row">
              <strong>{uniqueRealPeople}</strong>
              <small>identificados sem duplicidade</small>
            </div>
          </div>
        </div>

        <div className="map-kpi-card">
          <div className="kpi-icon-box purple">
            <Camera size={18} />
          </div>
          <div>
            <span className="kpi-label">CÂMERAS NO CENÁRIO 3D</span>
            <div className="kpi-val-row">
              <strong>{mapMonitoringCameras.length} Câmeras</strong>
              <small>{activeStreamsCount} transmitindo vídeo IA</small>
            </div>
          </div>
        </div>

        <div className="map-kpi-card">
          <div className="kpi-icon-box amber">
            <Sliders size={18} />
          </div>
          <div>
            <span className="kpi-label">CÂMERA SELECIONADA NO EDITOR</span>
            <div className="kpi-val-row">
              <strong style={{ color: selectedCamera.color, fontSize: '14.5px' }}>
                {selectedCamera.code} · {Math.round(selectedCamera.yaw)}°
              </strong>
              <small>Alt {selectedCamera.height.toFixed(1)}m · FOV {selectedCamera.fov}°</small>
            </div>
          </div>
        </div>
      </section>

      {/* WORKSPACE PRINCIPAL: CENÁRIO 3D INTERATIVO + PAINEL LATERAL DISCRETO DE CÂMERAS */}
      <div className={`map-3d-workspace ${isCamPanelOpen ? 'with-cam-panel' : 'full-canvas'}`}>
        {/* PALCO 3D PRINCIPAL */}
        <div className="blueprint-canvas-card full-width-stage">
          {/* Barra Superior de Operação: Diferenciação explícita entre Navegar no Mapa e Editar Câmeras */}
          <div className="canvas-topbar">
            <div className="interaction-mode-switcher" role="group" aria-label="Modo de interação do mouse">
              <button
                type="button"
                className={`interaction-mode-btn ${interactionMode === 'navigate' ? 'active' : ''}`}
                onClick={() => setInteractionMode('navigate')}
                title="Botão esquerdo gira o cenário 3D, botão direito desloca (Pan), Scroll dá Zoom"
              >
                <MousePointer size={14} />
                <span>Navegar no Mapa 3D</span>
              </button>
              <button
                type="button"
                className={`interaction-mode-btn edit ${interactionMode === 'edit-camera' ? 'active' : ''}`}
                onClick={() => setInteractionMode('edit-camera')}
                title="Arraste qualquer câmera diretamente pelo chão do cenário 3D sem girar o mapa"
              >
                <Move size={14} />
                <span>Arrastar / Posicionar Câmeras</span>
              </button>
            </div>

            <div className="camera-3d-controls">
              <button
                type="button"
                className={`cam-ctrl-btn ${showCoverageCones ? 'active' : ''}`}
                onClick={() => setShowCoverageCones((v) => !v)}
                title={`Mostrar ou ocultar cones 3D de cobertura das ${mapMonitoringCameras.length} câmeras`}
              >
                <Eye size={13} />
                <span>{showCoverageCones ? 'Cones de Visão On' : 'Cones Off'}</span>
              </button>

              <button
                type="button"
                className={`cam-ctrl-btn ${showCoverageOverlap ? 'active' : ''}`}
                onClick={() => setShowCoverageOverlap((v) => !v)}
                title="Destacar sobreposição luminosa entre áreas cobertas pelas câmeras"
              >
                <Layers size={13} />
                <span>{showCoverageOverlap ? 'Sobreposição On' : 'Sobreposição'}</span>
              </button>

              <button
                type="button"
                className={`cam-ctrl-btn ${showArchLabels ? 'active' : ''}`}
                onClick={() => setShowArchLabels((v) => !v)}
                title="Mostrar ou ocultar etiquetas das estruturas do campus"
              >
                <MapPin size={13} />
                <span>{showArchLabels ? 'Rótulos 3D On' : 'Rótulos Off'}</span>
              </button>

              <button
                type="button"
                className="cam-ctrl-btn reset-view-btn"
                onClick={() => {
                  setActiveSectorId('sec-geral');
                  setResetSignal((n) => n + 1);
                }}
                title="Redefinir visualização para o ângulo inicial do campus"
              >
                <RotateCcw size={13} />
                <span>Redefinir Visão 3D</span>
              </button>

              <button
                type="button"
                className="cam-ctrl-btn toggle-panel-btn"
                onClick={() => setIsCamPanelOpen((o) => !o)}
                title={isCamPanelOpen ? 'Recolher painel lateral de câmeras' : `Abrir painel de gerenciamento das ${mapMonitoringCameras.length} câmeras`}
              >
                {isCamPanelOpen ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
                <span>{isCamPanelOpen ? 'Ocultar Painel' : `Painel de Câmeras (${mapMonitoringCameras.length})`}</span>
              </button>
            </div>
          </div>

          {/* VIEWPORT WEBGL THREE.JS COM GEOMETRIA 3D REAL */}
          <div className="map-viewport-wrapper expanded-full-right">
            <Fentec3DScene
              mapMode={mapMode}
              cameras={mapMonitoringCameras}
              selectedCameraId={selectedCameraId}
              interactionMode={interactionMode}
              showCoverageCones={showCoverageCones}
              showCoverageOverlap={showCoverageOverlap}
              showArchLabels={showArchLabels}
              cameraTelemetry={cameraTelemetryMap}
              trackedPeople={trackedPeople3D}
              heatmapData={heatmapData}
              viewTargetRequest={viewTargetRequest}
              resetSignal={resetSignal}
              onSelectCamera={(camId) => handleSelectAndFocusCamera(camId, false)}
              onUpdateCameraPosition={handleUpdateCameraPosition}
            />

            {mapMode === 'heatmap' && (
              <div className="heat-legend" role="group" aria-label="Zonas de calor">
                <div className="heat-legend-title">Zonas de calor · permanência</div>
                <div className="heat-window">
                  {[
                    { label: '15 min', value: 15 },
                    { label: '1 h', value: 60 },
                    { label: 'Hoje', value: 0 },
                  ].map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={heatWindow === opt.value ? 'active' : ''}
                      onClick={() => setHeatWindow(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <div className="heat-scale"><span>menos</span><i /><span>mais</span></div>
                <small>
                  {(() => {
                    const linked = mapMonitoringCameras.filter(
                      (c) => c.physicalCamId && heatmapData?.cameras[c.physicalCamId]
                    ).length;
                    return linked
                      ? `${linked} câmera${linked > 1 ? 's' : ''} com dados. Posição aproximada pelo ângulo de cada câmera no mapa.`
                      : 'Sem dados ainda: vincule câmeras do mapa às câmeras físicas (Editar câmera).';
                  })()}
                </small>
              </div>
            )}

            {/* Guia discreto de controles de mouse no rodapé interno da cena */}
            <div className="scene-mouse-guide">
              <span>
                <strong>Botão Esquerdo + Arrastar:</strong> Girar 3D
              </span>
              <span className="guide-sep">·</span>
              <span>
                <strong>Botão Direito + Arrastar:</strong> Deslocar (Pan)
              </span>
              <span className="guide-sep">·</span>
              <span>
                <strong>Scroll:</strong> Zoom Suave
              </span>
              <span className="guide-sep">·</span>
              <span>
                <strong>Duplo Clique:</strong> Centralizar Local
              </span>
            </div>

            {saveToast && (
              <div className="cam-save-toast">
                <CheckCircle2 size={15} />
                <span>{saveToast}</span>
              </div>
            )}
          </div>
        </div>

        {/* PAINEL LATERAL DISCRETO DE GERENCIAMENTO E EDIÇÃO DAS CÂMERAS VISÍVEIS */}
        {isCamPanelOpen && (
          <aside className="camera-manager-drawer" aria-label={`Gerenciamento das ${mapMonitoringCameras.length} câmeras de monitoramento`}>
            {/* Lista das câmeras visíveis no mapa */}
            <div className="cam-drawer-section">
              <div className="cam-drawer-header">
                <div>
                  <span className="sidebar-kicker">GERENCIAMENTO ESPACIAL</span>
                  <h3>Câmeras de Monitoramento ({mapMonitoringCameras.length})</h3>
                </div>
                <button
                  type="button"
                  className="btn-save-small"
                  onClick={handleSaveCameras}
                  title="Salvar todas as posições e orientações"
                >
                  <Save size={13} />
                  <span>Salvar</span>
                </button>
              </div>

              <div className="cam-6-list">
                {mapMonitoringCameras.map((cam) => {
                  const isSel = cam.id === selectedCameraId;
                  const tel = cam.physicalCamId ? cameraTelemetryMap[cam.physicalCamId] : undefined;
                  const isLive = Boolean(tel?.running);

                  return (
                    <button
                      key={cam.id}
                      type="button"
                      className={`cam-6-item ${isSel ? 'selected' : ''}`}
                      style={{ '--item-color': cam.color } as React.CSSProperties}
                      onClick={() => handleSelectAndFocusCamera(cam.id, true)}
                    >
                      <div className="cam-6-item-top">
                        <span className="cam-6-color-bar" style={{ background: cam.color }} />
                        <div className="cam-6-item-titles">
                          <strong>{cam.name}</strong>
                          <small>{cam.locationLabel}</small>
                        </div>
                        <span className={`cam-6-status-pill ${isLive ? 'live' : 'ready'}`}>
                          {isLive ? `LIVE · ${tel?.people ?? 0}` : `${Math.round(cam.yaw)}°`}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Editor Interativo da Câmera Selecionada */}
            <div className="cam-drawer-section cam-editor-box">
              <div className="cam-editor-head">
                <div className="cam-editor-badge-row">
                  <span className="cam-editor-code" style={{ background: selectedCamera.color }}>
                    {selectedCamera.code}
                  </span>
                  <div>
                    <h4>Editor Interativo de Câmera</h4>
                    <small>Ajustes refletidos em tempo real no cone 3D</small>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-center-cam"
                  onClick={() => handleSelectAndFocusCamera(selectedCamera.id, true)}
                  title="Centralizar mapa nesta câmera"
                >
                  <Focus size={13} />
                  <span>Focar</span>
                </button>
              </div>

              {/* Nome Editável */}
              <div className="editor-field">
                <label htmlFor="cam-name-input">Nome do Equipamento</label>
                <input
                  id="cam-name-input"
                  type="text"
                  className="editor-text-input"
                  value={selectedCamera.name}
                  onChange={(e) => updateCameraConfig(selectedCamera.id, { name: e.target.value })}
                />
              </div>

              {/* Botão Rápido para Arrastar a Câmera no Mapa */}
              <div className="editor-drag-toggle-row">
                <button
                  type="button"
                  className={`btn-toggle-drag-mode ${interactionMode === 'edit-camera' ? 'active' : ''}`}
                  onClick={() =>
                    setInteractionMode((m) => (m === 'edit-camera' ? 'navigate' : 'edit-camera'))
                  }
                >
                  <Move size={14} />
                  <span>
                    {interactionMode === 'edit-camera'
                      ? 'Modo Arrastar Ativo: Arraste a câmera no mapa 3D'
                      : 'Ativar Arraste Manual desta Câmera no Mapa'}
                  </span>
                </button>
              </div>

              {/* Coordenadas X / Y no Mapa */}
              <div className="editor-xy-grid">
                <div className="editor-field">
                  <label htmlFor="cam-x-input">Posição X (Leste-Oeste)</label>
                  <input
                    id="cam-x-input"
                    type="number"
                    min={40}
                    max={3140}
                    className="editor-num-input"
                    value={Math.round(selectedCamera.x)}
                    onChange={(e) =>
                      updateCameraConfig(selectedCamera.id, {
                        x: Math.max(40, Math.min(3140, Number(e.target.value) || 0)),
                      })
                    }
                  />
                </div>
                <div className="editor-field">
                  <label htmlFor="cam-y-input">Posição Y (Norte-Sul)</label>
                  <input
                    id="cam-y-input"
                    type="number"
                    min={120}
                    max={2180}
                    className="editor-num-input"
                    value={Math.round(selectedCamera.y)}
                    onChange={(e) =>
                      updateCameraConfig(selectedCamera.id, {
                        y: Math.max(120, Math.min(2180, Number(e.target.value) || 0)),
                      })
                    }
                  />
                </div>
              </div>

              {/* Rotação Horizontal 360° */}
              <div className="editor-slider-group">
                <div className="slider-label-row">
                  <span>Rotação Horizontal (360°)</span>
                  <strong>{Math.round(selectedCamera.yaw)}°</strong>
                </div>
                <input
                  type="range"
                  min={0}
                  max={360}
                  step={1}
                  value={selectedCamera.yaw}
                  onChange={(e) =>
                    updateCameraConfig(selectedCamera.id, { yaw: Number(e.target.value) })
                  }
                />
                <div className="compass-quick-btns">
                  <button
                    type="button"
                    onClick={() => updateCameraConfig(selectedCamera.id, { yaw: 180 })}
                    title="Apontar para a Esquerda (Oeste)"
                  >
                    ← Esquerda (180°)
                  </button>
                  <button
                    type="button"
                    onClick={() => updateCameraConfig(selectedCamera.id, { yaw: 270 })}
                    title="Apontar para o Norte (Acima)"
                  >
                    ↑ Norte (270°)
                  </button>
                  <button
                    type="button"
                    onClick={() => updateCameraConfig(selectedCamera.id, { yaw: 0 })}
                    title="Apontar para a Direita (Leste)"
                  >
                    → Direita (0°)
                  </button>
                  <button
                    type="button"
                    onClick={() => updateCameraConfig(selectedCamera.id, { yaw: 90 })}
                    title="Apontar para o Sul (Abaixo)"
                  >
                    ↓ Sul (90°)
                  </button>
                </div>
              </div>

              {/* Inclinação Vertical (Pitch) */}
              <div className="editor-slider-group">
                <div className="slider-label-row">
                  <span>Inclinação Vertical (Cima / Baixo)</span>
                  <strong>{selectedCamera.pitch}°</strong>
                </div>
                <input
                  type="range"
                  min={-75}
                  max={-5}
                  step={1}
                  value={selectedCamera.pitch}
                  onChange={(e) =>
                    updateCameraConfig(selectedCamera.id, { pitch: Number(e.target.value) })
                  }
                />
              </div>

              {/* Altura de Instalação (m) */}
              <div className="editor-slider-group">
                <div className="slider-label-row">
                  <span>Altura de Instalação</span>
                  <strong>{selectedCamera.height.toFixed(1)} m</strong>
                </div>
                <input
                  type="range"
                  min={2.0}
                  max={15.0}
                  step={0.5}
                  value={selectedCamera.height}
                  onChange={(e) =>
                    updateCameraConfig(selectedCamera.id, { height: Number(e.target.value) })
                  }
                />
              </div>

              {/* Ângulo de Visão (FOV) e Alcance da Área Coberta */}
              <div className="editor-xy-grid">
                <div className="editor-slider-group">
                  <div className="slider-label-row">
                    <span>Ângulo (FOV)</span>
                    <strong>{selectedCamera.fov}°</strong>
                  </div>
                  <input
                    type="range"
                    min={25}
                    max={120}
                    step={1}
                    value={selectedCamera.fov}
                    onChange={(e) =>
                      updateCameraConfig(selectedCamera.id, { fov: Number(e.target.value) })
                    }
                  />
                </div>

                <div className="editor-slider-group">
                  <div className="slider-label-row">
                    <span>Alcance do Cone</span>
                    <strong>{Math.round(selectedCamera.range / 10)} m</strong>
                  </div>
                  <input
                    type="range"
                    min={140}
                    max={750}
                    step={10}
                    value={selectedCamera.range}
                    onChange={(e) =>
                      updateCameraConfig(selectedCamera.id, { range: Number(e.target.value) })
                    }
                  />
                </div>
              </div>

              {/* Vínculo com Câmera Física / Stream de Contagem de Pessoas */}
              <div className="editor-field">
                <label htmlFor="cam-phys-select">Vínculo com Câmera Física (Contagem IA)</label>
                <select
                  id="cam-phys-select"
                  className="editor-select-input"
                  value={selectedCamera.physicalCamId}
                  onChange={(e) =>
                    updateCameraConfig(selectedCamera.id, { physicalCamId: e.target.value })
                  }
                >
                  <option value="">Sem vínculo ativo (Apenas planejamento 3D)</option>
                  {physicalCameraOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.name} ({opt.id})
                    </option>
                  ))}
                </select>
              </div>

              {/* Status Real de Conexão e Contagem da Câmera Selecionada */}
              {selectedCamera.physicalCamId ? (
                <div className="cam-real-telemetry-box">
                  <div className="telemetry-box-head">
                    <span className={`tel-dot ${selectedCamTelemetry?.running ? 'on' : 'off'}`} />
                    <strong>
                      {selectedCamTelemetry?.running
                        ? `Conectada (${selectedCamTelemetry.fps.toFixed(1)} FPS)`
                        : 'Câmera física parada'}
                    </strong>
                    {selectedCamTelemetry?.running ? (
                      <button
                        type="button"
                        className="btn-mini-stream"
                        onClick={() => setPipCamera(selectedCamera.physicalCamId)}
                      >
                        <Video size={12} /> Ver Vídeo
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn-mini-stream start"
                        disabled={startingCam === selectedCamera.physicalCamId}
                        onClick={() => void startPhysicalCameraWorker(selectedCamera.physicalCamId)}
                      >
                        <Play size={12} />{' '}
                        {startingCam === selectedCamera.physicalCamId ? 'Ativando...' : 'Iniciar IA'}
                      </button>
                    )}
                  </div>
                  {selectedCamTelemetry?.running && (
                    <div className="telemetry-box-metrics">
                      <div>
                        <small>Visíveis</small>
                        <strong>{selectedCamTelemetry.people}</strong>
                      </div>
                      <div>
                        <small>Entradas</small>
                        <strong>{selectedCamTelemetry.entries}</strong>
                      </div>
                      <div>
                        <small>Saídas</small>
                        <strong>{selectedCamTelemetry.exits}</strong>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="cam-unlinked-note">
                  Câmera posicionada no mapa 3D. Associe um Worker IA acima quando o equipamento físico estiver conectado.
                </div>
              )}

              {/* Ações de Salvar e Redefinir Posicionamento */}
              <div className="editor-actions-footer">
                <button type="button" className="btn-editor-save" onClick={handleSaveCameras}>
                  <Save size={14} />
                  <span>Salvar Posicionamento</span>
                </button>
                <div className="editor-reset-row">
                  <button
                    type="button"
                    className="btn-editor-reset"
                    onClick={handleResetSelectedCamera}
                  >
                    <RotateCcw size={12} /> Redefinir {selectedCamera.code}
                  </button>
                  <button type="button" className="btn-editor-reset" onClick={handleResetAllCameras}>
                    <RotateCcw size={12} /> Redefinir Todas (6)
                  </button>
                </div>
              </div>
            </div>
          </aside>
        )}
      </div>

      {/* PAINÉIS INFERIORES ABAIXO DO MAPA: COBERTURA POR SETOR + STREAMS DE VÍDEO REAIS */}
      <section className="map-bottom-grid two-cols">
        {/* Card 1: Indicadores Reais e Cobertura por Região do Evento */}
        <div className="sidebar-card">
          <div className="sidebar-card-head">
            <div>
              <span className="sidebar-kicker">MONITORAMENTO ESPACIAL POR REGIÃO</span>
              <h3>Regiões Monitoradas & Fluxo Real</h3>
            </div>
            <Activity size={15} className="text-sky-400" />
          </div>

          <div className="sector-coverage-table">
            {sectorRealSummary.map((sec) => (
              <div
                key={sec.id}
                className="sector-cov-row"
                onClick={() => focusOnSector(sec.id)}
                title="Clique para centralizar o mapa 3D nesta região"
              >
                <div className="sector-cov-info">
                  <span className="sec-cov-dot" style={{ background: sec.color }} />
                  <div>
                    <strong>{sec.name}</strong>
                    <small>{sec.camerasCount} câmera(s) cobrindo a região</small>
                  </div>
                </div>
                <div className="sector-cov-metrics">
                  {sec.hasActiveStream ? (
                    <>
                      <span className="cov-badge live">
                        ● {sec.realVisible} visíveis agora
                      </span>
                      <span className="cov-sub">
                        ↙ {sec.realEntries} entr. · ↗ {sec.realExits} saíd.
                      </span>
                    </>
                  ) : (
                    <span className="cov-badge standby">Cobertura 3D posicionada</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Card 2: Streams de Visão Computacional Vinculados às Câmeras do Mapa */}
        <div className="sidebar-card cameras-live-card">
          <div className="sidebar-card-head">
            <div>
              <span className="sidebar-kicker">STREAMS DE VISÃO COMPUTACIONAL ATIVOS</span>
              <h3>Câmeras Físicas & Vídeos no Evento</h3>
            </div>
            <Radio size={15} className="text-sky-400" />
          </div>

          <div className="bottom-cameras-grid">
            {mapMonitoringCameras
              .filter((c) => Boolean(c.physicalCamId))
              .map((cam) => {
                const state = cameraTelemetryMap[cam.physicalCamId] || {
                  running: false,
                  people: 0,
                  entries: 0,
                  exits: 0,
                  fps: 0,
                };
                const isStarting = startingCam === cam.physicalCamId;

                return (
                  <div
                    key={cam.id}
                    className={`sidebar-cam-item ${state.running ? 'online' : 'offline'}`}
                  >
                    <div className="sidebar-cam-top">
                      <div className="sidebar-cam-title">
                        <span
                          className="cam-dot"
                          style={{ background: state.running ? '#10b981' : '#f59e0b' }}
                        />
                        <div>
                          <strong>{cam.name}</strong>
                          <small>
                            {cam.locationLabel} ({cam.physicalCamId})
                            {state.running && ` · Monitorando · ${state.fps.toFixed(1)} fps`}
                            {state.running && state.frameAgeMs != null && ` · atraso interno ${Math.round(state.frameAgeMs)} ms`}
                          </small>
                        </div>
                      </div>
                      <span className={`cam-badge-state ${state.running ? 'on' : 'off'}`}>
                        {state.running ? `${state.fps.toFixed(1)} FPS` : 'PARADA'}
                      </span>
                    </div>

                    {state.running && (
                      <div
                        className="sidebar-cam-preview"
                        onClick={() => {
                          handleSelectAndFocusCamera(cam.id, true);
                          setPipCamera(cam.physicalCamId);
                        }}
                        title="Clique para ampliar o vídeo e focar na câmera 3D"
                      >
                        <LiveFrame cameraId={cam.physicalCamId} width={480} fps={2} alt={cam.name} showStatus={false} />
                        <div className="preview-overlay-bar">
                          <span>👁 {state.people} visíveis</span>
                          <span>↙ {state.entries} entr.</span>
                          <span>↗ {state.exits} saíd.</span>
                        </div>
                      </div>
                    )}

                    <div className="sidebar-cam-actions">
                      <button
                        type="button"
                        className="cam-action-btn"
                        onClick={() => handleSelectAndFocusCamera(cam.id, true)}
                      >
                        <Navigation size={12} /> Localizar 3D
                      </button>
                      {state.running ? (
                        <button
                          type="button"
                          className="cam-action-btn primary"
                          onClick={() => setPipCamera(cam.physicalCamId)}
                        >
                          <Video size={12} /> Ampliar Stream
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="cam-action-btn primary"
                          disabled={isStarting}
                          onClick={() => void startPhysicalCameraWorker(cam.physicalCamId)}
                        >
                          <Play size={12} /> {isStarting ? 'Iniciando...' : 'Iniciar Vídeo IA'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      </section>

      {/* MODAL PICTURE-IN-PICTURE (PiP) DE STREAM AO VIVO */}
      {pipCamera && (
        <div className="map-pip-modal">
          <div className="pip-header">
            <div className="pip-title-box">
              {cameraTelemetryMap[pipCamera]?.running ? (
                <Wifi size={14} className="text-emerald-400" />
              ) : (
                <WifiOff size={14} className="text-amber-400" />
              )}
              <strong>
                {monitoringCameras.find((c) => c.physicalCamId === pipCamera)?.name || pipCamera}
              </strong>
            </div>
            <button
              type="button"
              className="pip-close-btn"
              onClick={() => setPipCamera(null)}
              aria-label="Fechar stream"
            >
              <X size={16} />
            </button>
          </div>

          <div className="pip-video-frame">
            {cameraTelemetryMap[pipCamera]?.running ? (
              <LiveFrame cameraId={pipCamera} width={960} fps={6} alt={`Stream ao vivo ${pipCamera}`} className="pip-live-stream" />
            ) : (
              <div className="pip-offline-msg">
                <p>Esta câmera não está processando vídeo no momento.</p>
                <button
                  type="button"
                  disabled={startingCam === pipCamera}
                  onClick={() => void startPhysicalCameraWorker(pipCamera)}
                >
                  <Play size={14} />
                  <span>{startingCam === pipCamera ? 'Iniciando IA...' : 'Ativar Stream IA Agora'}</span>
                </button>
              </div>
            )}
          </div>

          <div className="pip-footer-metrics">
            <span>
              Pessoas visíveis: <strong>{cameraTelemetryMap[pipCamera]?.people ?? 0}</strong>
            </span>
            <span>
              Entradas: <strong>{cameraTelemetryMap[pipCamera]?.entries ?? 0}</strong>
            </span>
            <span>
              Saídas: <strong>{cameraTelemetryMap[pipCamera]?.exits ?? 0}</strong>
            </span>
            <span>
              Taxa: <strong>{(cameraTelemetryMap[pipCamera]?.fps ?? 0).toFixed(1)} FPS</strong>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
