import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { io } from 'socket.io-client';
import { PortalMonitor } from './components/PortalMonitor';
import { EventHistory } from './components/EventHistory';
import { CameraWall } from './components/CameraWall';
import { usePortalCamerasList } from './components/portalCameras';
import {
  Activity, ArrowDownLeft, ArrowUpRight, Camera, ChevronRight,
  Clock3, Download, Radio, RefreshCw, ShieldCheck,
  Signal, Users, Video, Wifi, WifiOff,
} from 'lucide-react';

const API_URL = import.meta.env.VITE_API_URL ?? `http://${window.location.hostname}:4000`;
const AI_URL = import.meta.env.VITE_AI_URL ?? `http://${window.location.hostname}:8000`;
const FlowCompositionChart = lazy(() => import('./components/FlowCompositionChart'));

type Stats = {
  totalEntries: number;
  totalExits: number;
  estimatedOccupancy: number;
  onlineCameras: number;
  totalCameras: number;
  lastUpdated: string;
};
type Event = {
  id: string | number;
  cameraId?: string;
  eventType: 'ENTRY' | 'EXIT';
  timestamp: string;
  camera?: { name?: string; location?: string };
  snapshotPath?: string;
};
type CameraInfo = { id: string; name: string; location?: string; status?: string };

const initialStats: Stats = {
  totalEntries: 0,
  totalExits: 0,
  estimatedOccupancy: 0,
  onlineCameras: 0,
  totalCameras: 0,
  lastUpdated: new Date().toISOString(),
};
function formatNumber(value: number) { return value.toLocaleString('pt-BR'); }
function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function exportEvents(events: Event[]) {
  const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
  const rows = [
    ['Direção', 'Câmera', 'Horário', 'Snapshot'],
    ...events.map((event) => [
      event.eventType === 'ENTRY' ? 'Entrada' : 'Saída',
      event.camera?.name || event.cameraId || 'Câmera',
      formatTime(event.timestamp),
      event.snapshotPath || '',
    ]),
  ];
  const content = `\uFEFF${rows.map((row) => row.map(quote).join(';')).join('\r\n')}`;
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `ueflux-eventos-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

function App() {
  const [stats, setStats] = useState<Stats>(initialStats);
  const [events, setEvents] = useState<Event[]>([]);
  const [cameras, setCameras] = useState<CameraInfo[]>([]);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(false);
  const [liveData, setLiveData] = useState(false);
  const [clock, setClock] = useState(new Date());
  const [activeSection, setActiveSection] = useState(() => {
    const hash = window.location.hash.replace('#', '');
    return hash || 'painel';
  });
  const portalList = usePortalCamerasList();
  const [portalRunning, setPortalRunning] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let mounted = true;
    const pollPortal = async () => {
      const states = await Promise.all(portalList.map(async camera => {
        try {
          const response = await fetch(`${AI_URL}/portal/${camera.id}/status`);
          if (!response.ok) return [camera.id, false] as const;
          const status: { running: boolean; status: string } = await response.json();
          return [camera.id, status.running && status.status === 'processing'] as const;
        } catch { return [camera.id, false] as const; }
      }));
      if (mounted) setPortalRunning(Object.fromEntries(states));
    };
    void pollPortal();
    const timer = window.setInterval(() => { void pollPortal(); }, 5000);
    return () => { mounted = false; window.clearInterval(timer); };
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [statsResponse, eventsResponse, cameraResponse] = await Promise.all([
        fetch(`${API_URL}/api/stats/realtime`),
        fetch(`${API_URL}/api/events?limit=8`),
        fetch(`${API_URL}/api/cameras`),
      ]);
      if (statsResponse.ok) { setStats(await statsResponse.json()); setLiveData(true); }
      if (eventsResponse.ok) {
        const result = await eventsResponse.json();
        if (Array.isArray(result)) setEvents(result);
      }
      if (cameraResponse.ok) {
        const result = await cameraResponse.json();
        if (Array.isArray(result)) setCameras(result);
      }
    } catch {
      setLiveData(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => setClock(new Date()), 1000);
    const socket = io(API_URL, { reconnectionAttempts: 5, timeout: 3000 });
    socket.on('connect', () => setConnected(true));
    socket.on('disconnect', () => setConnected(false));
    socket.on('ACCESS_EVENT', (event: Event) => {
      setLiveData(true);
      setEvents((previous) => [event, ...previous.filter((item) => item.id !== event.id)].slice(0, 8));
      setStats((previous) => {
        const entry = event.eventType === 'ENTRY';
        const totalEntries = previous.totalEntries + Number(entry);
        const totalExits = previous.totalExits + Number(!entry);
        return { ...previous, totalEntries, totalExits, estimatedOccupancy: Math.max(0, totalEntries - totalExits), lastUpdated: event.timestamp };
      });
    });
    const onHashChange = () => {
      const hash = window.location.hash.replace('#', '');
      setActiveSection(hash || 'painel');
    };
    window.addEventListener('hashchange', onHashChange);
    return () => { window.clearInterval(timer); socket.disconnect(); window.removeEventListener('hashchange', onHashChange); };
  }, [refresh]);

  const balance = useMemo(() => Math.max(0, stats.totalEntries - stats.totalExits), [stats]);
  const portalCameraList = portalList.map(({ id, name, ip, location }) => {
    const existing = cameras.find(camera => camera.id === id);
    return {
      id,
      name: name || existing?.name || id,
      location: location || existing?.location || (ip ? `IP ${ip}` : undefined),
      status: portalRunning[id] ? 'ONLINE' : (existing?.status || 'OFFLINE'),
    };
  });
  const cameraList = portalCameraList;
  const displayedOnlineCameras = cameraList.filter(camera => camera.status === 'ONLINE').length;
  const flowData = useMemo(() => [
    { label: 'Entradas', value: stats.totalEntries, color: '#1688ee' },
    { label: 'Saídas', value: stats.totalExits, color: '#f6a96b' },
  ], [stats.totalEntries, stats.totalExits]);
  const flowDomain = Math.max(stats.totalEntries, stats.totalExits, 1) * 1.16;

  const isCamerasView = activeSection === 'cameras' || activeSection === 'portal';
  const isEventsView = activeSection === 'eventos';
  const isDashboardView = !isCamerasView && !isEventsView;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#painel" aria-label="UEFlux IA, início">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-copy">
            <strong>UEFlux<span> IA</span></strong>
            <small>MONITORAMENTO INTELIGENTE</small>
          </span>
        </a>
        <div className="side-label">OPERAÇÃO</div>
        <nav className="side-nav" aria-label="Navegação principal">
          <a
            className={`nav-item ${isDashboardView ? 'active' : ''}`}
            href="#painel"
          >
            <Activity size={18} />
            <span>Painel geral</span>
            {isDashboardView && <i />}
          </a>
          <a
            className={`nav-item ${isCamerasView ? 'active' : ''}`}
            href="#cameras"
          >
            <Video size={18} />
            <span>Câmeras</span>
            <span className="nav-count">{displayedOnlineCameras}</span>
            {isCamerasView && <i />}
          </a>
          <a
            className={`nav-item ${isEventsView ? 'active' : ''}`}
            href="#eventos"
          >
            <Clock3 size={18} />
            <span>Histórico de acessos</span>
            {isEventsView && <i />}
          </a>
        </nav>
      </aside>

      <main className="main-content" id="inicio">
        {/* VIEW 1: CÂMERAS - Sem o painel de fluxo, apenas as câmeras */}
        {isCamerasView && (
          <div className="content-wrap" id="cameras">
            <CameraWall cameras={cameraList} />
            <footer className="page-footer">
              <span>UEFlux IA <b>·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Última sincronização: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 2: HISTÓRICO DE ACESSOS */}
        {isEventsView && (
          <div className="content-wrap" id="eventos">
            <EventHistory cameras={cameraList} />
            <footer className="page-footer">
              <span>UEFlux IA <b>·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Última sincronização: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 3: PAINEL GERAL (DASHBOARD) */}
        {isDashboardView && (
          <div className="content-wrap" id="painel">
            <section className="page-heading">
              <div>
                <div className="eyebrow"><span className="eyebrow-dot" /> FEIRA ACADÊMICA · UESB</div>
                <h1>Painel de fluxo</h1>
                <p>Acompanhe a ocupação e a movimentação dos acessos em tempo real.</p>
              </div>
            </section>

            {!liveData && (
              <div className="demo-banner">
                <Radio size={15} />
                <span>Sem conexão com a API. Indicadores indisponíveis; os valores zerados não significam ausência de pessoas.</span>
                <button onClick={() => void refresh()}>Tentar novamente</button>
              </div>
            )}

            <section className="metric-grid" aria-label="Indicadores do dia">
              <MetricCard label="Entradas hoje" value={formatNumber(stats.totalEntries)} note="Pessoas que acessaram o local" icon={<ArrowDownLeft size={19} />} tone="mint" trend="ENTRADAS" />
              <MetricCard label="Saídas hoje" value={formatNumber(stats.totalExits)} note="Pessoas que deixaram o local" icon={<ArrowUpRight size={19} />} tone="orange" trend="SAÍDAS" />
              <MetricCard label="Ocupação estimada" value={formatNumber(liveData ? stats.estimatedOccupancy : balance)} note="Pessoas estimadas no local" icon={<Users size={19} />} tone="blue" trend="AGORA" />
            </section>

            <section className="overview-grid">
              <article className="panel occupancy-panel">
                <div className="panel-heading"><div><div className="section-kicker">ACOMPANHAMENTO</div><h2>Ocupação do local</h2></div><span className="live-tag"><i /> AO VIVO</span></div>
                <div className="occupancy-details">
                  <div className="occupancy-copy">
                    <div className="occupancy-summary"><strong>{formatNumber(liveData ? stats.estimatedOccupancy : balance)}</strong><span>pessoas no local</span></div>
                    <div className="occupancy-context"><span className="occupancy-context-line" /><span>Estimativa pelo saldo de entradas e saídas de hoje</span></div>
                  </div>
                  <div className="flow-chart" role="img" aria-label={`Fluxo de hoje: ${formatNumber(stats.totalEntries)} entradas e ${formatNumber(stats.totalExits)} saídas`}>
                    <div className="flow-chart-heading"><span>FLUXO DE HOJE</span><span>Pessoas</span></div>
                    <Suspense fallback={<div className="chart-loading">Carregando gráfico…</div>}>
                      <FlowCompositionChart data={flowData} domain={flowDomain} />
                    </Suspense>
                  </div>
                </div>
                <div className="data-footnote"><ShieldCheck size={14} /> Contagem anônima por cruzamento de linha virtual</div>
              </article>

              <article className="panel status-panel">
                <div className="panel-heading"><div><div className="section-kicker">INFRAESTRUTURA</div><h2>Status do sistema</h2></div><button className="icon-button small" onClick={() => void refresh()} aria-label="Atualizar status"><RefreshCw size={16} className={loading ? 'spin' : ''} /></button></div>
                <div className="status-row"><span className={`status-symbol ${liveData ? 'green' : 'amber'}`}>{liveData ? <Wifi size={17} /> : <WifiOff size={17} />}</span><div><strong>Serviço de contagem</strong><small>YOLO · ByteTrack</small></div><span className={`status-value ${liveData ? '' : 'waiting'}`}><i />{liveData ? 'Operacional' : 'Sem resposta'}</span></div>
                <div className="status-row"><span className="status-symbol cyan"><Signal size={17} /></span><div><strong>Conexão em tempo real</strong><small>WebSocket</small></div><span className={`status-value ${connected ? '' : 'waiting'}`}><i />{connected ? 'Conectado' : 'Aguardando'}</span></div>
                <div className="status-row"><span className={`status-symbol ${liveData ? 'green' : 'amber'}`}>{liveData ? <Wifi size={17} /> : <WifiOff size={17} />}</span><div><strong>API de dados</strong><small>Gateway UEFlux</small></div><span className={`status-value ${liveData ? '' : 'waiting'}`}><i />{liveData ? 'Disponível' : 'Sem resposta'}</span></div>
                <div className="system-note"><span className="system-note-icon"><ShieldCheck size={16} /></span><p><strong>Privacidade em primeiro lugar</strong><br />O sistema conta passagens sem identificar pessoas.</p></div>
              </article>
            </section>

            <PortalMonitor />

            <section className="lower-grid">
              <article className="panel cameras-panel" id="cameras">
                <div className="panel-heading">
                  <div><div className="section-kicker">MONITORAMENTO</div><h2>Visão das câmeras</h2></div>
                  <a className="text-action" href="#cameras">Ver ao vivo <ChevronRight size={15} /></a>
                </div>
                <div className="camera-grid">
                  {cameraList.map((camera, index) => <CameraTile key={camera.id} camera={camera} index={index} />)}
                </div>
              </article>
              <article className="panel events-panel" id="eventos">
                <div className="panel-heading">
                  <div><div className="section-kicker">ÚLTIMAS MOVIMENTAÇÕES</div><h2>Eventos recentes</h2></div>
                  <button className="icon-button small" onClick={() => exportEvents(events)} aria-label="Exportar eventos" title="Exportar eventos"><Download size={16} /></button>
                </div>
                <div className="events-list">
                  {events.slice(0, 5).map((event) => <EventRow key={event.id} event={event} />)}
                  {events.length === 0 && <div className="empty-state">Nenhum evento registrado ainda.</div>}
                </div>
                <a className="all-events" href="#eventos">Ver histórico completo <ChevronRight size={14} /></a>
              </article>
            </section>

            <footer className="page-footer">
              <span>UEFlux IA <b>·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Última sincronização: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}
      </main>
    </div>
  );
}

function MetricCard({ label, value, note, icon, tone, trend }: { label: string; value: string; note: string; icon: React.ReactNode; tone: string; trend: string }) {
  return <article className="metric-card"><div className="metric-top"><span className={`metric-icon ${tone}`}>{icon}</span><span className="metric-trend">{trend}</span></div><div className="metric-label">{label}</div><strong className="metric-value">{value}</strong><div className="metric-note">{note}</div></article>;
}

function CameraTile({ camera, index }: { camera: CameraInfo; index: number }) {
  const online = camera.status === 'ONLINE' || !camera.status;
  return (
    <a href="#cameras" className="camera-tile">
      <div className={`camera-visual camera-visual-${index}`}>
        <div className="camera-gridlines" />
        <div className="camera-topline">
          <span className={`camera-state ${online ? '' : 'offline'}`}><i />{online ? 'SINAL ATIVO' : 'OFFLINE'}</span>
          <span className="camera-chip"><Camera size={13} /> CAM {String(index + 1).padStart(2, '0')}</span>
        </div>
        <div className="camera-center">
          <span className="camera-orbit"><Video size={22} /></span>
          <span>{online ? 'Clique para ver ao vivo' : 'Câmera sem sinal'}</span>
        </div>
        <span className="camera-time">{formatTime(new Date().toISOString())}</span>
      </div>
      <div className="camera-meta">
        <div>
          <strong>{camera.name}</strong>
          <small>{camera.location || 'Localização não informada'}</small>
        </div>
        <span className={`camera-health ${online ? '' : 'offline'}`}><i />{online ? 'Online' : 'Offline'}</span>
      </div>
    </a>
  );
}

function EventRow({ event }: { event: Event }) {
  const entry = event.eventType === 'ENTRY';
  return <div className="event-row"><span className={`event-icon ${entry ? 'entry' : 'exit'}`}>{entry ? <ArrowDownLeft size={16} /> : <ArrowUpRight size={16} />}</span><div className="event-info"><strong>{entry ? 'Entrada detectada' : 'Saída detectada'}</strong><small>{event.camera?.name || event.cameraId || 'Câmera'}</small></div><time>{formatTime(event.timestamp)}</time></div>;
}

export { App };
