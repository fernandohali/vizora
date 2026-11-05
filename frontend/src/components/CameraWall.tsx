import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowDownLeft,
  ArrowUpRight,
  Camera,
  ChevronRight,
  Pause,
  Play,
  RefreshCw,
  Sliders,
  Users,
  Video,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { PORTAL_CAMERAS } from './portalCameras';
import { PortalMonitor } from './PortalMonitor';

const AI_URL = import.meta.env.VITE_AI_URL ?? `http://${window.location.hostname}:8000`;

type CameraInfo = { id: string; name: string; location?: string; status?: string; enabled?: boolean };
type CamStatus = { camera_id: string; running: boolean; status: string; people_visible: number; entries: number; exits: number; passages?: number };

function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

export function CameraWall({ cameras }: { cameras: CameraInfo[] }) {
  const [camStatus, setCamStatus] = useState<Record<string, CamStatus>>({});
  const [playing, setPlaying] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'wall' | 'portal'>('wall');

  const visibleCameras = useMemo(() => {
    const list: CameraInfo[] = PORTAL_CAMERAS.map((portal) => {
      const match = cameras.find((c) => c.id === portal.id);
      return {
        id: portal.id,
        name: match?.name || portal.name,
        location: match?.location || `IP ${portal.ip}`,
        status: match?.status || 'ONLINE',
        enabled: true,
      };
    });
    // Add any extra cameras from backend not in PORTAL_CAMERAS
    cameras.forEach((cam) => {
      if (!list.some((item) => item.id === cam.id)) {
        list.push(cam);
      }
    });
    return list;
  }, [cameras]);

  const pollStatus = useCallback(async () => {
    setLoading(true);
    try {
      const results = await Promise.allSettled(
        visibleCameras.map((cam) =>
          fetch(`${AI_URL}/portal/${encodeURIComponent(cam.id)}/status`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok ? r.json() : null)
        )
      );
      const next: Record<string, CamStatus> = {};
      visibleCameras.forEach((cam, i) => {
        if (results[i].status === 'fulfilled' && results[i].value) {
          next[cam.id] = results[i].value as CamStatus;
        }
      });
      setCamStatus(next);
      setPlaying((prev) => {
        const updated = new Set(prev);
        Object.entries(next).forEach(([id, s]) => {
          if (s.running) updated.add(id);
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
      if (e.key === 'Escape') setActiveId(null);
    };
    if (activeId) {
      window.addEventListener('keydown', handleKeyDown);
      return () => window.removeEventListener('keydown', handleKeyDown);
    }
  }, [activeId]);

  const streamFor = (id: string) => `${AI_URL}/portal/${encodeURIComponent(id)}/stream`;
  const statusFor = (id: string) => camStatus[id];

  const togglePlay = async (id: string) => {
    const isPlaying = playing.has(id);
    if (isPlaying) {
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
  const isDetailLive = Boolean(activeId && activeStatus?.running && playing.has(activeId));

  return (
    <section className="page camera-wall-page" id="cameras" aria-label="Visão das câmeras">
      <div className="page-heading">
        <div>
          <div className="eyebrow"><span className="eyebrow-dot" /> MONITORAMENTO</div>
          <h1>Visão das câmeras</h1>
          <p>Acompanhe o sinal e a ocupação de cada câmera em tempo real.</p>
        </div>
        <div className="heading-actions">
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
          <button className="button-primary" onClick={() => { void pollStatus(); }} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> Atualizar status
          </button>
        </div>
      </div>

      {viewMode === 'portal' ? (
        <PortalMonitor />
      ) : (
        <>
          <div className="camera-summary">
            <div className="summary-card">
              <div className="summary-value">{visibleCameras.length}</div>
              <div className="summary-label">Câmeras cadastradas</div>
            </div>
            <div className="summary-card online">
              <div className="summary-value">{Object.values(camStatus).filter((s) => s.running).length}</div>
              <div className="summary-label">Em monitoramento</div>
            </div>
            <div className="summary-card people">
              <div className="summary-value">{Object.values(camStatus).reduce((acc, s) => acc + (s.people_visible ?? 0), 0)}</div>
              <div className="summary-label">Pessoas visíveis</div>
            </div>
            <div className="summary-card entries">
              <div className="summary-value">{Object.values(camStatus).reduce((acc, s) => acc + (s.entries ?? 0), 0)}</div>
              <div className="summary-label">Entradas hoje</div>
            </div>
          </div>

          <div className="camera-grid">
            {visibleCameras.length === 0 ? (
              <div className="empty-cameras">
                <Camera size={40} />
                <h3>Nenhuma câmera cadastrada</h3>
                <p>Cadastre câmeras no backend para iniciar o monitoramento.</p>
              </div>
            ) : (
              visibleCameras.map((cam) => {
                const st = statusFor(cam.id);
                const online = st?.running ?? cam.status === 'ONLINE';
                const isPlaying = playing.has(cam.id);
                return (
                  <article key={cam.id} className={`camera-tile ${online ? 'online' : 'offline'} ${isPlaying ? 'playing' : ''}`}>
                    <div className="camera-header">
                      <div className="camera-ident">
                        <span className={`cam-chip ${online ? 'online' : 'offline'}`} />
                        <span className="cam-name">{cam.name}</span>
                      </div>
                      <div className="camera-actions">
                        <button
                          className={`icon-button ${isPlaying ? 'active' : ''}`}
                          onClick={() => void togglePlay(cam.id)}
                          title={isPlaying ? 'Pausar vídeo' : 'Iniciar vídeo'}
                        >
                          {isPlaying ? <Pause size={14} /> : <Play size={14} />}
                        </button>
                        <button className="icon-button" onClick={() => setActiveId(cam.id)} title="Ver detalhes">
                          <ChevronRight size={14} />
                        </button>
                      </div>
                    </div>
                    <div className="camera-preview">
                      {isPlaying && st?.running ? (
                        <div className="camera-live">
                          <img
                            src={streamFor(cam.id)}
                            alt={`Vídeo ao vivo - ${cam.name}`}
                            className="camera-video"
                          />
                          <div className="camera-live-badge">
                            <span className="live-dot" /> AO VIVO
                          </div>
                          <div className="camera-overlay">
                            <div className="overlay-left">
                              <span className="label">Pessoas</span>
                              <span className="value">{st?.people_visible ?? 0}</span>
                            </div>
                            <div className="overlay-right">
                              <span className="label">Entradas</span>
                              <span className="value">{st?.entries ?? 0}</span>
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
                      <div className="cam-loc">{cam.location || 'Sem localização informada'}</div>
                      <div className="cam-status">
                        <span className={`status-text ${online ? 'online' : 'offline'}`}>
                          {online ? (st?.running ? 'Monitorando' : 'Sinal ativo') : 'Offline'}
                        </span>
                        <span className="divider">·</span>
                        <span className="updated">{st ? `Último quadro: ${formatTime(new Date().toISOString())}` : '—'}</span>
                      </div>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </>
      )}

      {activeId && (
        <div className="camera-detail-overlay" onClick={() => setActiveId(null)}>
          <div className="camera-detail-panel" onClick={(e) => e.stopPropagation()}>
            <div className="detail-header">
              <div className="detail-title-group">
                <div className="detail-icon-wrap">
                  <Camera size={20} />
                </div>
                <div>
                  <div className="detail-name-row">
                    <h3 className="detail-name">{activeCam?.name || activeId}</h3>
                    <span className={`detail-status-pill ${isDetailLive ? 'online' : 'offline'}`}>
                      <i /> {isDetailLive ? 'AO VIVO' : 'PAUSADO'}
                    </span>
                  </div>
                  <div className="detail-loc">{activeCam?.location || 'Sem localização'}</div>
                </div>
              </div>
              <button
                className="close-detail"
                onClick={() => setActiveId(null)}
                aria-label="Fechar modal"
                title="Fechar"
              >
                <X size={18} />
              </button>
            </div>

            <div className="detail-body">
              <div className="detail-video">
                {isDetailLive ? (
                  <div className="detail-video-inner">
                    <img
                      src={streamFor(activeId)}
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
              </div>

              <div className="detail-metrics">
                <div className="detail-metric-card">
                  <div className="metric-meta">
                    <span className="metric-icon-small blue"><Users size={14} /></span>
                    <span className="label">Pessoas</span>
                  </div>
                  <div className="value">{activeStatus?.people_visible ?? 0}</div>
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

              <div className="detail-actions">
                <button
                  className={`button-modal ${isDetailLive ? 'button-stop' : 'button-start'}`}
                  onClick={() => void togglePlay(activeId)}
                >
                  {isDetailLive ? <Pause size={15} /> : <Play size={15} />}
                  {isDetailLive ? 'Pausar transmissão' : 'Iniciar transmissão ao vivo'}
                </button>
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
        </div>
      )}
    </section>
  );
}
