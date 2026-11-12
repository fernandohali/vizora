import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { io } from 'socket.io-client';
import { EventHistory } from './components/EventHistory';
import { SavedPeople } from './components/SavedPeople';
import { CameraWall } from './components/CameraWall';
import { MetricCard } from './components/MetricCard';
import { LiveEventMap } from './components/LiveEventMap';
import { CrowdRadar } from './components/CrowdRadar';
import { DemoExperience } from './components/DemoExperience';
import { EventReplay } from './components/EventReplay';
import { PortalMonitor } from './components/PortalMonitor';
import { GlobalTracking } from './components/GlobalTracking';
import { usePortalCamerasList } from './components/portalCameras';
import {
  Activity, ArrowDownLeft, ArrowUpRight, Camera, ChevronRight, PanelLeftClose, PanelLeftOpen,
  Clock3, Download, Radio, RefreshCw, ShieldCheck,
  Signal, UserCheck, Users, Video, Wifi, WifiOff,
  Compass, AlertTriangle, Sparkles, History, LogOut,
} from 'lucide-react';

const API_URL = import.meta.env.VITE_API_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:4000` : '');
const AI_URL = import.meta.env.VITE_AI_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:8000` : '/ai');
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
  validated?: boolean;
  globalId?: string;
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
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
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
  const [portalLive, setPortalLive] = useState<Record<string, { running: boolean; people: number }>>({});
  const [globalTracking, setGlobalTracking] = useState<{ unique_people: number; estimated_occupancy: number } | null>(null);

  useEffect(() => {
    let mounted = true;
    const pollPortal = async () => {
      try {
        const [camsRes, trackRes] = await Promise.allSettled([
          fetch(`${AI_URL}/cameras`),
          fetch(`${AI_URL}/tracking`),
        ]);
        if (mounted && camsRes.status === 'fulfilled' && camsRes.value.ok) {
          const cams: any[] = await camsRes.value.json();
          const next: Record<string, { running: boolean; people: number }> = {};
          for (const cam of cams) {
            next[cam.camera_id] = {
              running: Boolean(cam.running && cam.status === 'processing'),
              people: Number(cam.people_visible ?? 0),
            };
          }
          setPortalLive(next);
        }
        if (mounted && trackRes.status === 'fulfilled' && trackRes.value.ok) {
          setGlobalTracking(await trackRes.value.json());
        }
      } catch {
        if (mounted) setGlobalTracking(null);
      }
    };
    void pollPortal();
    const timer = window.setInterval(() => { void pollPortal(); }, 4000);
    return () => { mounted = false; window.clearInterval(timer); };
  }, [portalList]);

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

  const visiblePeople = useMemo(
    () => Object.values(portalLive).reduce((total, camera) => total + (camera.running ? camera.people : 0), 0),
    [portalLive],
  );
  const portalCameraList = portalList.map(({ id, name, location }) => {
    const existing = cameras.find(camera => camera.id === id);
    return {
      id,
      name: name || existing?.name || id,
      location: location || (existing?.location?.startsWith('IP ') ? undefined : existing?.location),
      status: portalLive[id]?.running ? 'ONLINE' : (existing?.status || 'OFFLINE'),
    };
  });
  // Portas fixas + câmeras extras cadastradas no backend (ex.: câmeras avulsas da VLAN).
  const cameraList = [
    ...portalCameraList,
    ...cameras
      .filter((camera) => !portalCameraList.some((portal) => portal.id === camera.id))
      .map((camera) => ({
        ...camera,
        status: portalLive[camera.id]?.running ? 'ONLINE' : 'OFFLINE',
      })),
  ];
  const displayedOnlineCameras = cameraList.filter(camera => camera.status === 'ONLINE').length;
  const flowData = useMemo(() => [
    { label: 'Entradas', value: stats.totalEntries, color: '#1688ee' },
    { label: 'Saídas', value: stats.totalExits, color: '#f6a96b' },
  ], [stats.totalEntries, stats.totalExits]);
  const flowDomain = Math.max(stats.totalEntries, stats.totalExits, 1) * 1.16;

  const isCamerasView = activeSection === 'cameras' || activeSection === 'portal';
  const isEventsView = activeSection === 'eventos';
  const isPeopleView = activeSection === 'pessoas';
  const isLiveMapView = activeSection === 'mapa-vivo';
  const isCrowdRadarView = activeSection === 'radar-filas';
  const isDemoExperienceView = activeSection === 'experiencia-ao-vivo';
  const isReplayView = activeSection === 'replay';
  const isDashboardView = !isCamerasView && !isEventsView && !isPeopleView && !isLiveMapView && !isCrowdRadarView && !isDemoExperienceView && !isReplayView;

  return (
    <div className={`app-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <aside className="sidebar">
        <a className="brand" href="#painel" aria-label="VIZORA, início">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-copy">
            <strong>VIZOR<span>A</span></strong>
            <small>VISÃO INTELIGENTE DE AMBIENTES</small>
          </span>
        </a>
        <button
          type="button"
          className="sidebar-toggle"
          onClick={() => setSidebarCollapsed(collapsed => !collapsed)}
          aria-label={sidebarCollapsed ? 'Expandir menu lateral' : 'Recolher menu lateral'}
          title={sidebarCollapsed ? 'Expandir menu' : 'Recolher menu'}
        >
          {sidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          <span>{sidebarCollapsed ? 'Expandir menu' : 'Recolher menu'}</span>
        </button>
        <div className="side-label">NAVEGAÇÃO</div>
        <nav className="side-nav" aria-label="Navegação operacional">
          <a
            className={`nav-item ${isDashboardView ? 'active' : ''}`}
            href="#painel"
          >
            <Activity size={18} />
            <span>Painel de fluxo</span>
            {isDashboardView && <i />}
          </a>
          <a
            className={`nav-item ${isCamerasView ? 'active' : ''}`}
            href="#cameras"
          >
            <Video size={18} />
            <span>Visão das câmeras</span>
            <span className="nav-count" title={`${displayedOnlineCameras} câmeras ativas de ${cameraList.length} cadastradas`}>{displayedOnlineCameras}/{cameraList.length}</span>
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
          <a
            className={`nav-item ${isPeopleView ? 'active' : ''}`}
            href="#pessoas"
          >
            <UserCheck size={18} />
            <span>Pessoas salvas</span>
            {globalTracking?.unique_people ? (
              <span className="nav-count">{globalTracking.unique_people}</span>
            ) : null}
            {isPeopleView && <i />}
          </a>
        </nav>

        <div className="side-label" style={{ marginTop: '1.25rem' }}>ANÁLISE DO EVENTO</div>
        <nav className="side-nav" aria-label="Inteligência espacial do evento">
          <a
            className={`nav-item ${isLiveMapView ? 'active' : ''}`}
            href="#mapa-vivo"
          >
            <Compass size={18} />
            <span>Mapa 3D do evento</span>
            <span className="nav-tag-live">AO VIVO</span>
            {isLiveMapView && <i />}
          </a>
          <a
            className={`nav-item ${isCrowdRadarView ? 'active' : ''}`}
            href="#radar-filas"
          >
            <AlertTriangle size={18} />
            <span>Radar de Filas e Lotação</span>
            {isCrowdRadarView && <i />}
          </a>
          <a
            className={`nav-item ${isDemoExperienceView ? 'active' : ''}`}
            href="#experiencia-ao-vivo"
          >
            <Sparkles size={18} />
            <span>Experiência ao Vivo com IA</span>
            <span className="nav-tag-demo">DEMO</span>
            {isDemoExperienceView && <i />}
          </a>
          <a
            className={`nav-item ${isReplayView ? 'active' : ''}`}
            href="#replay"
          >
            <History size={18} />
            <span>Replay inteligente</span>
            {isReplayView && <i />}
          </a>
        </nav>
        <a className="nav-item nav-logout" href="/logout" title="Sair do painel">
          <LogOut size={18} />
          <span>Sair</span>
        </a>
      </aside>

      <main className="main-content" id="inicio">
        {/* VIEW 1: CÂMERAS - Sem o painel de fluxo, apenas as câmeras */}
        {isCamerasView && (
          <div className="content-wrap" id="cameras">
            <CameraWall cameras={cameraList} sidebarCollapsed={sidebarCollapsed} />
            <footer className="page-footer">
              <span>VIZORA <b>·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Última sincronização: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 2: HISTÓRICO DE ACESSOS */}
        {isEventsView && (
          <div className="content-wrap" id="eventos">
            <EventHistory cameras={cameraList} />
            <footer className="page-footer">
              <span>VIZORA <b>·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Última sincronização: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 3: PESSOAS SALVAS E IDENTIFICADAS */}
        {isPeopleView && (
          <div className="content-wrap" id="pessoas">
            <SavedPeople cameras={cameraList} />
            <footer className="page-footer">
              <span>VIZORA <b>·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Última sincronização: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 4: MAPA VIVO 2D & MAPA DE CALOR */}
        {isLiveMapView && (
          <div className="content-wrap" id="mapa-vivo">
            <LiveEventMap
              cameras={cameraList}
              stats={stats}
              globalTracking={globalTracking}
              portalLive={portalLive}
            />
            <footer className="page-footer">
              <span>VIZORA <b>·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Última sincronização: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 5: RADAR DE FILAS E AGLOMERAÇÕES */}
        {isCrowdRadarView && (
          <div className="content-wrap" id="radar-filas">
            <CrowdRadar
              cameras={cameraList}
              stats={stats}
              globalTracking={globalTracking}
              portalLive={portalLive}
            />
            <footer className="page-footer">
              <span>VIZORA <b>·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Última sincronização: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 6: EXPERIÊNCIA AO VIVO (DEMONSTRAÇÃO EM 3 ETAPAS) */}
        {isDemoExperienceView && (
          <div className="content-wrap" id="experiencia-ao-vivo">
            <DemoExperience
              cameras={cameraList}
              globalTracking={globalTracking}
            />
            <footer className="page-footer">
              <span>VIZORA <b>·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Última sincronização: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 7: REPLAY INTELIGENTE DO EVENTO */}
        {isReplayView && (
          <div className="content-wrap" id="replay">
            <EventReplay stats={stats} />
            <footer className="page-footer">
              <span>VIZORA <b>·</b> Universidade Estadual do Sudoeste da Bahia</span>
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
              <MetricCard
                label="Pessoas visíveis agora"
                value={formatNumber(visiblePeople)}
                note="Detecções ativas nas câmeras"
                icon={<Users size={19} />}
                tone="blue"
                trend="AO VIVO"
              />
              <MetricCard
                label="Entradas hoje"
                value={formatNumber(stats.totalEntries)}
                note="Pessoas que acessaram o local"
                icon={<ArrowDownLeft size={19} />}
                tone="mint"
                trend="ENTRADAS"
              />
              <MetricCard
                label="Saídas hoje"
                value={formatNumber(stats.totalExits)}
                note="Pessoas que deixaram o local"
                icon={<ArrowUpRight size={19} />}
                tone="orange"
                trend="SAÍDAS"
              />
              <MetricCard
                label="Ocupação estimada"
                value={formatNumber(Math.max(visiblePeople, stats.estimatedOccupancy, globalTracking?.estimated_occupancy ?? 0))}
                note="Pessoas estimadas no local"
                icon={<Activity size={19} />}
                tone="mint"
                trend="ESTIMATIVA"
              />
            </section>

            <section className="overview-grid">
              <article className="panel occupancy-panel">
                <div className="panel-heading"><div><div className="section-kicker">ACOMPANHAMENTO</div><h2>Ocupação do local</h2></div><span className="live-tag"><i /> AO VIVO</span></div>
                <div className="occupancy-details">
                  <div className="occupancy-copy">
                    <div className="occupancy-summary">
                      <strong>{formatNumber(Math.max(visiblePeople, stats.estimatedOccupancy, globalTracking?.estimated_occupancy ?? 0))}</strong>
                      <span>{visiblePeople > 0 ? (visiblePeople === 1 ? 'pessoa visível no local' : 'pessoas visíveis no local') : 'pessoas presentes estimadas'}</span>
                    </div>
                    <div className="occupancy-context">
                      <span className="occupancy-context-line" />
                      <span>{formatNumber(visiblePeople)} detecções visíveis nas câmeras em processamento{stats.estimatedOccupancy > 0 ? ` · ${formatNumber(stats.estimatedOccupancy)} pelo fluxo do dia` : ''}</span>
                    </div>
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
                <div className="status-row"><span className={`status-symbol ${liveData ? 'green' : 'amber'}`}>{liveData ? <Wifi size={17} /> : <WifiOff size={17} />}</span><div><strong>API de dados</strong><small>Gateway VIZORA</small></div><span className={`status-value ${liveData ? '' : 'waiting'}`}><i />{liveData ? 'Disponível' : 'Sem resposta'}</span></div>
                <div className="system-note"><span className="system-note-icon"><ShieldCheck size={16} /></span><p><strong>Privacidade em primeiro lugar</strong><br />O sistema conta passagens sem identificar pessoas.</p></div>
              </article>
            </section>

            <PortalMonitor />
            <GlobalTracking />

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
              <span>VIZORA <b>·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Última sincronização: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}
      </main>
    </div>
  );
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
  return <div className="event-row"><span className={`event-icon ${entry ? 'entry' : 'exit'}`}>{entry ? <ArrowDownLeft size={16} /> : <ArrowUpRight size={16} />}</span><div className="event-info"><strong>{entry ? 'Entrada detectada' : 'Saída detectada'}{!event.validated ? ' · não validada' : ''}</strong><small>{event.camera?.name || event.cameraId || 'Câmera'}{event.globalId ? ` · ${event.globalId}` : ''}</small></div><time>{formatTime(event.timestamp)}</time></div>;
}

export { App };

