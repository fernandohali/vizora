import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  ArrowDownLeft,
  ArrowUpRight,
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  GripVertical,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Pause,
  Pencil,
  Play,
  Power,
  RefreshCw,
  Sliders,
  Users,
  Video,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { notifyCamerasChanged, savePortalCamera, usePortalCamerasList, type PortalCameraItem } from './portalCameras';
import { PortalMonitor } from './PortalMonitor';
import { LiveFrame } from './LiveFrame';
import { MetricCard } from './MetricCard';

const AI_URL = import.meta.env.VITE_AI_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:8000` : '/ai');
const API_URL = import.meta.env.VITE_API_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:4000` : '');

type CameraInfo = {
  id: string;
  name: string;
  location?: string;
  status?: string;
  enabled?: boolean;
};

type CamStatus = {
  camera_id: string;
  running: boolean;
  status: string;
  people_visible: number;
  /** Presentes confirmados (inclui sentados); null quando a câmera não conta presentes. */
  people_present?: number | null;
  entries: number;
  exits: number;
  passages?: number;
  fps?: number;
  frame_age_ms?: number;
  skipped_frames?: number;
  counting?: boolean;
  overlay?: boolean;
};

type CameraOptions = { counting: boolean; overlay: boolean; enabled?: boolean };
const DEFAULT_OPTIONS: CameraOptions = { counting: true, overlay: true };

// Ordem dos quadros escolhida pelo operador (fica salva neste navegador).
const ORDER_KEY = 'vizora_camera_order_v1';

function loadCameraOrder(): string[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(ORDER_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function saveCameraOrder(order: string[]) {
  try {
    if (order.length) window.localStorage.setItem(ORDER_KEY, JSON.stringify(order));
    else window.localStorage.removeItem(ORDER_KEY);
  } catch {
    // armazenamento indisponível: a ordem vale só nesta visita
  }
}

function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function EditCameraModal({
  camera,
  onClose,
  onSave,
}: {
  camera: CameraInfo;
  onClose: () => void;
  onSave: (updated: CameraInfo) => void;
}) {
  const [name, setName] = useState(camera.name);
  const [location, setLocation] = useState(camera.location?.startsWith('IP ') ? '' : (camera.location || ''));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('O nome da câmera é obrigatório.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const formattedLocation = location.trim();
      const itemToSave: PortalCameraItem = {
        id: camera.id,
        name: name.trim(),
        location: formattedLocation,
      };

      // 1. Salva no localStorage e notifica os componentes da aplicação
      savePortalCamera(itemToSave);

      // 2. Persiste no banco de dados via backend
      try {
        await fetch(`${API_URL}/api/cameras`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: camera.id,
            name: itemToSave.name,
            location: itemToSave.location,
            rtspUrl: '',
            // Editar o nome não pode religar uma câmera desligada.
            enabled: camera.enabled !== false,
          }),
        });
      } catch (backendErr) {
        console.warn('Aviso: backend offline, dados salvos localmente:', backendErr);
      }

      onSave({
        ...camera,
        name: itemToSave.name,

        location: itemToSave.location,
      });
    } catch (err: any) {
      setError(err?.message || 'Falha ao salvar alterações.');
      setSaving(false);
    }
  };

  return (
    <div className="edit-camera-overlay" onClick={onClose} role="dialog" aria-modal="true">
      <div className="edit-camera-panel" onClick={(e) => e.stopPropagation()}>
        <div className="edit-camera-header">
          <div className="edit-camera-title-group">
            <div className="edit-camera-icon-wrap">
              <Pencil size={18} />
            </div>
            <div>
              <h3 className="edit-camera-title">Editar Câmera</h3>
              <div className="edit-camera-id">
                Identificador: <code>{camera.id}</code>
              </div>
            </div>
          </div>
          <button className="close-detail" onClick={onClose} title="Fechar (Esc)">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="edit-camera-form">
          {error && <div className="edit-camera-error">{error}</div>}

          <div className="edit-field">
            <label htmlFor="cam-name-input">
              Nome da Câmera <span className="req">*</span>
            </label>
            <input
              id="cam-name-input"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Ex: Porta 1, Entrada Pavilhão, Hall..."
              required
              autoFocus
            />
          </div>


          <div className="edit-field">
            <label htmlFor="cam-loc-input">
              Localização / Descrição <small>(Opcional)</small>
            </label>
            <input
              id="cam-loc-input"
              type="text"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder="Ex: Pavilhão Sul · Acesso Principal"
            />
          </div>

          <div className="edit-camera-actions">
            <button type="button" className="btn-secondary" onClick={onClose} disabled={saving}>
              Cancelar
            </button>
            <button type="submit" className="btn-primary" disabled={saving}>
              {saving ? 'Salvando...' : 'Salvar alterações'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function CameraWall({ cameras, sidebarCollapsed, eventPeople, occupancyEstimate, presenceConfirmed }: {
  cameras: CameraInfo[];
  sidebarCollapsed: boolean;
  eventPeople: number;
  occupancyEstimate: number;
  presenceConfirmed: boolean;
}) {
  const [camStatus, setCamStatus] = useState<Record<string, CamStatus>>({});
  const [globalStats, setGlobalStats] = useState<{ totalEntries: number; totalExits: number; estimatedOccupancy?: number } | null>(null);
  const [tracking, setTracking] = useState<{ unique_people: number; estimated_occupancy: number; duplicates_avoided: number; uncertain_associations: unknown[] } | null>(null);
  const [playing, setPlaying] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detailExpanded, setDetailExpanded] = useState(false);
  const [editingCam, setEditingCam] = useState<CameraInfo | null>(null);
  const [viewMode, setViewMode] = useState<'wall' | 'portal'>('wall');
  const [cameraOptions, setCameraOptions] = useState<Record<string, CameraOptions>>({});
  const [savingOption, setSavingOption] = useState<string | null>(null);
  const [powerBusy, setPowerBusy] = useState<string | null>(null);
  const [powerError, setPowerError] = useState<string | null>(null);

  // Lista completa (inclui as desligadas, para poder religá-las daqui).
  const portalList = usePortalCamerasList({ includeDisabled: true });

  const visibleCameras = useMemo(() => {
    const list: CameraInfo[] = portalList.map((portal) => {
      const match = cameras.find((c) => c.id === portal.id);
      return {
        id: portal.id,
        name: portal.name || match?.name || portal.id,
        location: portal.location || (match?.location?.startsWith('IP ') ? undefined : match?.location),
        status: match?.status || 'ONLINE',
        enabled: portal.enabled !== false,
      };
    });
    // Add any extra cameras from backend not in portalList
    cameras.forEach((cam) => {
      if (!list.some((item) => item.id === cam.id)) {
        list.push(cam);
      }
    });
    return list;
  }, [cameras, portalList]);

  const [cameraOrder, setCameraOrder] = useState<string[]>(() => loadCameraOrder());
  const [organizing, setOrganizing] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  // Quadros na ordem salva; câmeras novas entram no fim, na ordem original.
  const orderedCameras = useMemo(() => {
    const rank = new Map(cameraOrder.map((id, index) => [id, index]));
    return visibleCameras
      .map((cam, index) => ({ cam, index }))
      .sort((a, b) => {
        const enabledA = cameraOptions[a.cam.id]?.enabled ?? a.cam.enabled !== false;
        const enabledB = cameraOptions[b.cam.id]?.enabled ?? b.cam.enabled !== false;
        const enabledOrder = Number(enabledB) - Number(enabledA);
        if (enabledOrder !== 0) return enabledOrder;
        return (rank.get(a.cam.id) ?? 10_000 + a.index) - (rank.get(b.cam.id) ?? 10_000 + b.index);
      })
      .map(({ cam }) => cam);
  }, [visibleCameras, cameraOrder, cameraOptions]);

  const applyOrder = (ids: string[]) => {
    setCameraOrder(ids);
    saveCameraOrder(ids);
  };

  const moveCamera = (id: string, offset: number) => {
    const ids = orderedCameras.map((cam) => cam.id);
    const from = ids.indexOf(id);
    const to = from + offset;
    if (from < 0 || to < 0 || to >= ids.length) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    applyOrder(ids);
  };

  const dropCamera = (targetId: string) => {
    if (!dragId || dragId === targetId) return;
    // O quadro arrastado ocupa o lugar do quadro onde foi solto.
    const ids = orderedCameras.map((cam) => cam.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    applyOrder(ids);
  };

  const pollStatus = useCallback(async () => {
    setLoading(true);
    try {
      const configuredResponse = await fetch(`${AI_URL}/portal/configured-sources`, { signal: AbortSignal.timeout(3000) });
      const configuredSources: Record<string, boolean> = configuredResponse.ok ? await configuredResponse.json() : {};
      const configuredCameras = visibleCameras.filter((cam) => configuredSources[cam.id]);
      const results = await Promise.allSettled(
        configuredCameras.map((cam) =>
          fetch(`${AI_URL}/portal/${encodeURIComponent(cam.id)}/status`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok ? r.json() : null)
        )
      );
      const next: Record<string, CamStatus> = {};
      configuredCameras.forEach((cam, i) => {
        if (results[i].status === 'fulfilled' && results[i].value) {
          next[cam.id] = results[i].value as CamStatus;
        }
      });
      setCamStatus(next);
      try {
        const optionsResponse = await fetch(`${AI_URL}/portal/options`, { signal: AbortSignal.timeout(3000) });
        if (optionsResponse.ok) setCameraOptions(await optionsResponse.json());
      } catch {
        // mantém as opções conhecidas
      }
      const [statsResult, trackingResult] = await Promise.allSettled([
        fetch(`${API_URL}/api/stats/realtime`).then(response => response.ok ? response.json() : null),
        fetch(`${AI_URL}/tracking`).then(response => response.ok ? response.json() : null),
      ]);
      setGlobalStats(statsResult.status === 'fulfilled' ? statsResult.value : null);
      setTracking(trackingResult.status === 'fulfilled' ? trackingResult.value : null);
      setPlaying((prev) => {
        const updated = new Set(prev);
        Object.entries(next).forEach(([id, s]) => {
          if (s.running && s.status === 'processing') updated.add(id);
        });
        return updated;
      });
    } catch {
      // silencioso
    } finally {
      setLoading(false);
    }
  }, [visibleCameras]);

  useEffect(() => {
    void pollStatus();
    const timer = window.setInterval(() => void pollStatus(), 5000);
    return () => { window.clearInterval(timer); };
  }, [pollStatus]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (detailExpanded) setDetailExpanded(false);
        else if (editingCam) setEditingCam(null);
        else if (activeId) setActiveId(null);
      }
    };
    if (activeId || editingCam) {
      window.addEventListener('keydown', handleKeyDown);
      return () => window.removeEventListener('keydown', handleKeyDown);
    }
  }, [activeId, detailExpanded, editingCam]);

  const optionsFor = (id: string): CameraOptions => {
    const st = camStatus[id];
    if (st && typeof st.counting === 'boolean' && typeof st.overlay === 'boolean') {
      return { counting: st.counting, overlay: st.overlay };
    }
    return cameraOptions[id] ?? DEFAULT_OPTIONS;
  };

  const setOption = async (id: string, key: keyof CameraOptions, value: boolean) => {
    setSavingOption(`${id}:${key}`);
    try {
      const response = await fetch(`${AI_URL}/portal/${encodeURIComponent(id)}/options`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [key]: value }),
      });
      if (response.ok) {
        const saved = await response.json();
        const options = { counting: Boolean(saved.counting), overlay: Boolean(saved.overlay) };
        setCameraOptions((prev) => ({ ...prev, [id]: { ...prev[id], ...options } }));
        setCamStatus((prev) => (prev[id] ? { ...prev, [id]: { ...prev[id], ...options } } : prev));
      }
    } catch (err) {
      console.warn('Erro ao salvar opção da câmera:', err);
    } finally {
      setSavingOption(null);
    }
  };

  // Estado mais recente da IA (logo após ligar/desligar) e, sem ele, o cadastro do backend.
  const isEnabled = (cam: CameraInfo) => {
    const fromAi = cameraOptions[cam.id]?.enabled;
    return typeof fromAi === 'boolean' ? fromAi : cam.enabled !== false;
  };

  const setPower = async (cam: CameraInfo, enabled: boolean) => {
    if (!enabled && !window.confirm(
      `Desligar a câmera "${cam.name}"?\n\nEla para de transmitir e de contar pessoas e some do painel de fluxo. ` +
      'Você pode ligá-la de novo aqui a qualquer momento.',
    )) return;
    setPowerBusy(cam.id);
    setPowerError(null);
    try {
      const response = await fetch(`${AI_URL}/portal/${encodeURIComponent(cam.id)}/power`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const saved = await response.json();
      setCameraOptions((prev) => ({
        ...prev,
        [cam.id]: { counting: Boolean(saved.counting), overlay: Boolean(saved.overlay), enabled: Boolean(saved.enabled) },
      }));
      if (!enabled) {
        setPlaying((prev) => { const next = new Set(prev); next.delete(cam.id); return next; });
        setCamStatus((prev) => { const next = { ...prev }; delete next[cam.id]; return next; });
        if (activeId === cam.id) setActiveId(null);
      } else {
        setPlaying((prev) => new Set(prev).add(cam.id));
      }
      notifyCamerasChanged();
      void pollStatus();
    } catch (err) {
      console.warn('Erro ao ligar/desligar câmera:', err);
      setPowerError(`Não foi possível ${enabled ? 'ligar' : 'desligar'} a câmera "${cam.name}". Tente novamente.`);
    } finally {
      setPowerBusy(null);
    }
  };

  // Vídeo: <LiveFrame> (quadros em sequência). Mosaico 480 px/4 fps; ampliada 960 px
  // (1280 em tela cheia)/8 fps. Ver LiveFrame.tsx sobre o limite de conexões do MJPEG.
  const statusFor = (id: string) => camStatus[id];
  const isLive = (st?: CamStatus) => Boolean(st?.running && st.status === 'processing');

  const togglePlay = async (id: string) => {
    if (playing.has(id)) {
      setPlaying((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    } else {
      setPlaying((prev) => new Set(prev).add(id));
      const st = camStatus[id];
      if (!st?.running) {
        try {
          await fetch(`${AI_URL}/portal/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ camera_id: id }),
          });
          void pollStatus();
        } catch (err) {
          console.warn('Erro ao iniciar worker da câmera:', err);
        }
      }
    }
  };

  const activeCam = useMemo(() => visibleCameras.find((c) => c.id === activeId), [visibleCameras, activeId]);
  const activeStatus = activeId ? camStatus[activeId] : undefined;
  const isDetailLive = Boolean(activeId && isLive(activeStatus) && playing.has(activeId));

  return (
    <section className="camera-wall-container">
      <div className="camera-wall-header">
        <div>
          <span className="badge-small">MONITORAMENTO</span>
          <h2 className="title-large">Visão das câmeras</h2>
          <p className="subtitle">Acompanhe o sinal e a ocupação de cada câmera em tempo real.</p>
        </div>
        <div className="wall-actions">
          <div className="view-toggle">
            <button
              className={`button-toggle ${viewMode === 'wall' ? 'active' : ''}`}
              onClick={() => setViewMode('wall')}
            >
              <Video size={14} /> Câmeras ao vivo
            </button>
            <button
              className={`button-toggle ${viewMode === 'portal' ? 'active' : ''}`}
              onClick={() => setViewMode('portal')}
            >
              <Sliders size={14} /> Calibrar linhas
            </button>
          </div>
          {viewMode === 'wall' && (
            <button
              className={`button-organize ${organizing ? 'active' : ''}`}
              onClick={() => { setOrganizing((value) => !value); setDragId(null); setDropTargetId(null); }}
              title="Arraste os quadros ou use as setas para mudar a ordem"
            >
              {organizing ? <Check size={14} /> : <LayoutGrid size={14} />}
              {organizing ? 'Concluir' : 'Organizar quadros'}
            </button>
          )}
          <button className="button-primary-action" onClick={() => void pollStatus()} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> Atualizar status
          </button>
        </div>
      </div>

      {viewMode === 'portal' ? (
        <PortalMonitor />
      ) : (
        <>
          <div className="camera-summary">
            <MetricCard label="Câmeras cadastradas" value={visibleCameras.length} note={`${visibleCameras.filter((c) => !isEnabled(c)).length} desligada(s)`} icon={<Camera size={19} />} tone="blue" trend="CADASTRADAS" />
            <MetricCard label="Em monitoramento" value={Object.values(camStatus).filter((s) => s.running).length} note="Sinal ativo e processamento" icon={<Video size={19} />} tone="mint" trend="MONITORAMENTO" />
            <MetricCard label={presenceConfirmed ? 'Pessoas no evento agora' : 'Pessoas visíveis'} value={eventPeople} note={presenceConfirmed ? 'Confirmadas nas câmeras ativas' : 'Detecções nas câmeras ativas'} icon={<Users size={19} />} tone="blue" trend="AO VIVO" />
            <MetricCard label="Entradas hoje" value={globalStats?.totalEntries ?? Object.values(camStatus).reduce((acc, s) => acc + (s.entries ?? 0), 0)} note="Eventos persistidos no sistema" icon={<ArrowDownLeft size={19} />} tone="orange" trend="ENTRADAS" />
            <MetricCard label="Pessoas únicas na sessão" value={tracking?.unique_people ?? '—'} note="IDs globais estimados" icon={<Users size={19} />} tone="blue" trend="ESTIMATIVA" />
            <MetricCard label="Ocupação estimada" value={occupancyEstimate} note={presenceConfirmed ? 'Ao menos as pessoas confirmadas nas câmeras' : 'Passagens pelos portões do local'} icon={<Activity size={19} />} tone="mint" trend="AO VIVO" />
          </div>

          {powerError && (
            <div className="camera-power-error" role="alert">
              {powerError}
              <button type="button" onClick={() => setPowerError(null)} aria-label="Fechar aviso"><X size={14} /></button>
            </div>
          )}

          {organizing && (
            <div className="organize-hint">
              <GripVertical size={15} />
              <span>Arraste um quadro até a posição desejada ou use as setas. A ordem fica salva neste navegador.</span>
              {cameraOrder.length > 0 && (
                <button type="button" onClick={() => applyOrder([])}>Restaurar ordem original</button>
              )}
            </div>
          )}

          <div className={`camera-grid ${organizing ? 'organizing' : ''}`}>
            {visibleCameras.length === 0 ? (
              <div className="empty-cameras">
                <Camera size={40} />
                <h3>Nenhuma câmera cadastrada</h3>
                <p>Cadastre câmeras no backend para iniciar o monitoramento.</p>
              </div>
            ) : (
              orderedCameras.map((cam, position) => {
                const enabled = isEnabled(cam);
                const st = enabled ? statusFor(cam.id) : undefined;
                const online = enabled && (st ? isLive(st) : cam.status === 'ONLINE');
                const isPlaying = enabled && playing.has(cam.id);
                const busy = powerBusy === cam.id;
                return (
                  <article
                    key={cam.id}
                    className={`camera-tile ${enabled ? (online ? 'online' : 'offline') : 'disabled'} ${isPlaying ? 'playing' : ''} ${dragId === cam.id ? 'dragging' : ''} ${organizing && dropTargetId === cam.id && dragId !== cam.id ? 'drop-target' : ''}`}
                    draggable={organizing}
                    onDragStart={(e) => { if (!organizing) return; setDragId(cam.id); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', cam.id); }}
                    onDragOver={(e) => { if (!organizing || !dragId) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (dropTargetId !== cam.id) setDropTargetId(cam.id); }}
                    onDrop={(e) => { if (!organizing) return; e.preventDefault(); dropCamera(cam.id); setDragId(null); setDropTargetId(null); }}
                    onDragEnd={() => { setDragId(null); setDropTargetId(null); }}
                  >
                    <div className="camera-header">
                      {organizing && (
                        <div className="organize-controls">
                          <span className="drag-handle" title="Arraste para mudar a posição"><GripVertical size={16} /></span>
                          <button
                            type="button"
                            className="icon-button"
                            onClick={() => moveCamera(cam.id, -1)}
                            disabled={position === 0}
                            title="Mover para antes"
                            aria-label={`Mover ${cam.name} para antes`}
                          >
                            <ChevronLeft size={14} />
                          </button>
                          <button
                            type="button"
                            className="icon-button"
                            onClick={() => moveCamera(cam.id, 1)}
                            disabled={position === orderedCameras.length - 1}
                            title="Mover para depois"
                            aria-label={`Mover ${cam.name} para depois`}
                          >
                            <ChevronRight size={14} />
                          </button>
                        </div>
                      )}
                      <div className="camera-ident">
                        <span className={`cam-chip ${online ? 'online' : 'offline'}`} />
                        <span className="cam-name">{cam.name}</span>
                      </div>
                      <div className="camera-actions">
                        <button
                          className="icon-button"
                          onClick={() => setEditingCam({ ...cam, enabled })}
                          title="Editar nome e localiza\u00e7\u00e3o da c\u00e2mera"
                        >
                          <Pencil size={13} />
                        </button>
                        {enabled && (
                          <>
                            <button
                              className={`icon-button ${isPlaying ? 'active' : ''}`}
                              onClick={() => void togglePlay(cam.id)}
                              title={isPlaying ? 'Pausar vídeo' : 'Iniciar vídeo'}
                            >
                              {isPlaying ? <Pause size={14} /> : <Play size={14} />}
                            </button>
                            <button className="icon-button" onClick={() => setActiveId(cam.id)} title="Ampliar câmera">
                              <Maximize2 size={14} />
                            </button>
                          </>
                        )}
                        <button
                          className={`icon-button power-toggle ${enabled ? 'is-on' : 'is-off'}`}
                          onClick={() => void setPower(cam, !enabled)}
                          disabled={busy}
                          title={enabled ? 'Desligar câmera (para vídeo e contagem e some do painel de fluxo)' : 'Ligar câmera'}
                          aria-label={enabled ? `Desligar câmera ${cam.name}` : `Ligar câmera ${cam.name}`}
                        >
                          <Power size={14} className={busy ? 'spin' : ''} />
                        </button>
                      </div>
                    </div>
                    <div className="camera-preview">
                      {!enabled ? (
                        <div className="camera-placeholder camera-disabled-placeholder">
                          <div className="placeholder-disabled"><Power size={26} /></div>
                          <strong className="disabled-title">Câmera desligada</strong>
                          <span className="placeholder-text">Não transmite, não conta pessoas e não aparece no painel de fluxo.</span>
                          <button
                            type="button"
                            className="button-power-on"
                            onClick={() => void setPower(cam, true)}
                            disabled={busy}
                          >
                            <Power size={14} /> {busy ? 'Ligando…' : 'Ligar câmera'}
                          </button>
                        </div>
                      ) : isPlaying && isLive(st) ? (
                        <div className="camera-live">
                          <LiveFrame
                            cameraId={cam.id}
                            width={480}
                            fps={4}
                            alt={`Vídeo ao vivo - ${cam.name}`}
                            className="camera-video"
                          />
                          <div className="camera-live-badge">
                            <span className="live-dot" /> AO VIVO
                          </div>
                          <div className="camera-overlay">
                            <div className="overlay-left">
                              <span className="label">Pessoas</span>
                              <span className="value">{st?.people_present ?? st?.people_visible ?? 0}</span>
                            </div>
                            <div className="overlay-right">
                              {optionsFor(cam.id).counting ? (
                                <>
                                  <span className="label">Entradas</span>
                                  <span className="value">{st?.entries ?? 0}</span>
                                </>
                              ) : (
                                <span className="label">Sem contagem</span>
                              )}
                            </div>
                          </div>
                          <div className="camera-time">{formatTime(new Date().toISOString())}</div>
                        </div>
                      ) : (
                        <div
                          className="camera-placeholder"
                          onClick={() => void togglePlay(cam.id)}
                          role="button"
                          tabIndex={0}
                          title="Clique para iniciar o vídeo"
                        >
                          <div className={online ? 'placeholder-online' : 'placeholder-offline'}>
                            {online ? <Wifi size={26} /> : <WifiOff size={26} />}
                          </div>
                          <span className="placeholder-text">
                            {online ? 'Clique para iniciar o vídeo ao vivo' : 'Câmera offline'}
                          </span>
                        </div>
                      )}
                    </div>
                    <div className="camera-footer">
                      <div className="cam-loc">{cam.location || 'Sem localiza\u00e7\u00e3o'}</div>
                      <div className="cam-status">
                        <span className={`status-text ${online ? 'online' : 'offline'}`}>
                          {!enabled ? 'Desligada' : online ? 'Monitorando' : (st?.running ? 'Sem sinal · tentando reconectar' : 'Offline')}
                        </span>
                        <span className="divider">·</span>
                        <span className="updated">{enabled && st ? `${st.fps ?? 0} fps · atraso interno ${st.frame_age_ms ?? 0} ms` : '—'}</span>
                      </div>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </>
      )}

      {activeId && createPortal(
        <div className={'camera-detail-overlay ' + (sidebarCollapsed ? 'sidebar-collapsed ' : '') + (detailExpanded ? 'fullscreen' : '')} onClick={() => setActiveId(null)}>
          <div className={`camera-detail-panel ${detailExpanded ? 'expanded' : ''}`} onClick={(e) => e.stopPropagation()}>
            <div className="detail-header">
              <div className="detail-title-group">
                <div className="detail-icon-wrap">
                  <Camera size={20} />
                </div>
                <div>
                  <div className="detail-name-row">
                    <h3 className="detail-name">{activeCam?.name || activeId}</h3>
                    <button
                      className="edit-cam-btn"
                      onClick={() => activeCam && setEditingCam(activeCam)}
                          title="Editar nome e localiza\u00e7\u00e3o da c\u00e2mera"
                    >
                      <Pencil size={12} /> Editar
                    </button>
                    <span className={`detail-status-pill ${isDetailLive ? 'online' : 'offline'}`}>
                      <i /> {isDetailLive ? 'AO VIVO' : 'PAUSADO'}
                    </span>
                  </div>
                  <div className="detail-loc">{activeCam?.location || 'Sem localiza\u00e7\u00e3o'}</div>
                </div>
              </div>
              <button
                className="expand-detail"
                onClick={() => setDetailExpanded(value => !value)}
                aria-label={detailExpanded ? 'Reduzir tamanho da câmera' : 'Ampliar câmera'}
                title={detailExpanded ? 'Reduzir' : 'Ampliar'}
              >
                {detailExpanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
              </button>
              <button
                className="close-detail"
                onClick={() => setActiveId(null)}
                aria-label="Fechar modal"
                title="Fechar (Esc)"
              >
                <X size={18} />
              </button>
            </div>

            <div className="detail-body">
              <div className="detail-video">
                {isDetailLive ? (
                  <div className="detail-video-inner">
                    <LiveFrame
                      cameraId={activeId}
                      width={detailExpanded ? 1920 : 1280}
                      fps={8}
                      alt={`Vídeo ao vivo - ${activeCam?.name || activeId}`}
                      className="detail-video-img"
                    />
                    <div className="camera-live-badge">
                      <span className="live-dot" /> AO VIVO
                    </div>
                    <div className="detail-video-timestamp">
                      {formatTime(new Date().toISOString())}
                    </div>
                  </div>
                ) : (
                  <div
                    className="detail-placeholder"
                    onClick={() => void togglePlay(activeId)}
                    role="button"
                    tabIndex={0}
                    title="Clique para iniciar o vídeo ao vivo"
                  >
                    <div className="placeholder-icon-wrap">
                      <WifiOff size={28} />
                    </div>
                    <strong>Transmissão pausada</strong>
                    <span className="placeholder-text">Clique para iniciar o sinal de vídeo ao vivo</span>
                  </div>
                )}
                {detailExpanded && (
                  <button className="fullscreen-exit" type="button" onClick={() => setDetailExpanded(false)} aria-label="Sair da tela cheia" title="Sair da tela cheia (Esc)">
                    <Minimize2 size={18} />
                  </button>
                )}
              </div>

              <div className="detail-metrics">
                <div className="detail-metric-card">
                  <div className="metric-meta">
                    <span className="metric-icon-small blue"><Users size={14} /></span>
                    <span className="label">{activeStatus?.people_present != null ? 'Pessoas presentes' : 'Pessoas visíveis'}</span>
                  </div>
                  <div className="value">{activeStatus?.people_present ?? activeStatus?.people_visible ?? 0}</div>
                </div>
                <div className="detail-metric-card">
                  <div className="metric-meta">
                    <span className="metric-icon-small green"><ArrowDownLeft size={14} /></span>
                    <span className="label">Entradas</span>
                  </div>
                  <div className="value">{activeStatus?.entries ?? 0}</div>
                </div>
                <div className="detail-metric-card">
                  <div className="metric-meta">
                    <span className="metric-icon-small orange"><ArrowUpRight size={14} /></span>
                    <span className="label">Saídas</span>
                  </div>
                  <div className="value">{activeStatus?.exits ?? 0}</div>
                </div>
                <div className="detail-metric-card">
                  <div className="metric-meta">
                    <span className="metric-icon-small teal"><Activity size={14} /></span>
                    <span className="label">Status</span>
                  </div>
                  <div className={`value-status ${isDetailLive ? 'online' : 'offline'}`}>
                    <i /> {isDetailLive ? 'Monitorando' : 'Offline'}
                  </div>
                </div>
              </div>

              <div className="detail-options">
                {([
                  ['counting', 'Contar pessoas', 'Registra entradas, saídas, fotos e IDs desta câmera.'],
                  ['overlay', 'Marcar no vídeo', 'Desenha caixas, IDs e placar sobre a imagem.'],
                ] as const).map(([key, label, hint]) => {
                  const checked = optionsFor(activeId)[key];
                  return (
                    <label key={key} className={`option-switch ${checked ? 'on' : ''}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={savingOption === `${activeId}:${key}`}
                        onChange={(e) => void setOption(activeId, key, e.target.checked)}
                      />
                      <span className="option-track" aria-hidden="true"><i /></span>
                      <span className="option-copy">
                        <strong>{label}</strong>
                        <small>{hint}</small>
                      </span>
                    </label>
                  );
                })}
                {!optionsFor(activeId).counting && !optionsFor(activeId).overlay && (
                  <p className="option-note">Só vídeo: a IA fica desligada nesta câmera.</p>
                )}
              </div>

              <div className="detail-actions">
                <button
                  className={`button-modal ${isDetailLive ? 'button-stop' : 'button-start'}`}
                  onClick={() => void togglePlay(activeId)}
                >
                  {isDetailLive ? <Pause size={15} /> : <Play size={15} />}
                  {isDetailLive ? 'Pausar transmissão' : 'Iniciar transmissão ao vivo'}
                </button>
                {activeCam && (
                  <button
                    className="button-modal button-power-off"
                    onClick={() => void setPower(activeCam, false)}
                    disabled={powerBusy === activeCam.id}
                    title="Para vídeo e contagem e tira a câmera do painel de fluxo"
                  >
                    <Power size={15} /> Desligar câmera
                  </button>
                )}
                <button
                  className="button-modal button-calibrate"
                  onClick={() => { setActiveId(null); setViewMode('portal'); }}
                  title="Calibrar linhas de contagem no Portal IA"
                >
                  <Sliders size={15} /> Calibrar linhas
                </button>
                <button
                  className="button-modal button-close-alt"
                  onClick={() => setActiveId(null)}
                >
                  Fechar
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {editingCam && (
        <EditCameraModal
          camera={editingCam}
          onClose={() => setEditingCam(null)}
          onSave={() => setEditingCam(null)}
        />
      )}
    </section>
  );
}
