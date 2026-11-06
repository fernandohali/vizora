import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { io } from 'socket.io-client';
import { PortalMonitor } from './components/PortalMonitor';
import { GlobalTracking } from './components/GlobalTracking';
import { EventHistory } from './components/EventHistory';
import { SavedPeople } from './components/SavedPeople';
import { CameraWall } from './components/CameraWall';
import { MetricCard } from './components/MetricCard';
import { LiveEventMap } from './components/LiveEventMap';
import { CrowdRadar } from './components/CrowdRadar';
import { DemoExperience } from './components/DemoExperience';
import { EventReplay } from './components/EventReplay';
import { usePortalCamerasList } from './components/portalCameras';
import {
  Activity, ArrowDownLeft, ArrowUpRight, Camera, ChevronRight,
  Clock3, Download, Radio, RefreshCw, ShieldCheck,
  Signal, UserCheck, Users, Video, Wifi, WifiOff,
  Compass, AlertTriangle, Sparkles, History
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
  return Number.isNaN(date.getTime()) ? 'â€”' : date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function exportEvents(events: Event[]) {
  const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
  const rows = [
    ['DireÃ§Ã£o', 'CÃ¢mera', 'HorÃ¡rio', 'Snapshot'],
    ...events.map((event) => [
      event.eventType === 'ENTRY' ? 'Entrada' : 'SaÃ­da',
      event.camera?.name || event.cameraId || 'CÃ¢mera',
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
  const cameraList = portalCameraList;
  const displayedOnlineCameras = cameraList.filter(camera => camera.status === 'ONLINE').length;
  const flowData = useMemo(() => [
    { label: 'Entradas', value: stats.totalEntries, color: '#1688ee' },
    { label: 'SaÃ­das', value: stats.totalExits, color: '#f6a96b' },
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
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#painel" aria-label="UEFlux IA, inÃ­cio">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-copy">
            <strong>UEFlux<span> IA</span></strong>
            <small>MONITORAMENTO INTELIGENTE</small>
          </span>
        </a>
        <div className="side-label">OPERAÃ‡ÃƒO</div>
        <nav className="side-nav" aria-label="NavegaÃ§Ã£o operacional">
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
            <span>CÃ¢meras</span>
            <span className="nav-count">{displayedOnlineCameras}</span>
            {isCamerasView && <i />}
          </a>
          <a
            className={`nav-item ${isEventsView ? 'active' : ''}`}
            href="#eventos"
          >
            <Clock3 size={18} />
            <span>HistÃ³rico de acessos</span>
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

        <div className="side-label" style={{ marginTop: '1.25rem' }}>CENTRO DE INTELIGÃŠNCIA</div>
        <nav className="side-nav" aria-label="InteligÃªncia espacial do evento">
          <a
            className={`nav-item ${isLiveMapView ? 'active' : ''}`}
            href="#mapa-vivo"
          >
            <Compass size={18} />
            <span>Mapa Vivo 2D</span>
            <span className="nav-tag-live">AO VIVO</span>
            {isLiveMapView && <i />}
          </a>
          <a
            className={`nav-item ${isCrowdRadarView ? 'active' : ''}`}
            href="#radar-filas"
          >
            <AlertTriangle size={18} />
            <span>Radar de Filas</span>
            {isCrowdRadarView && <i />}
          </a>
          <a
            className={`nav-item ${isDemoExperienceView ? 'active' : ''}`}
            href="#experiencia-ao-vivo"
          >
            <Sparkles size={18} />
            <span>ExperiÃªncia ao Vivo</span>
            <span className="nav-tag-demo">DEMO</span>
            {isDemoExperienceView && <i />}
          </a>
          <a
            className={`nav-item ${isReplayView ? 'active' : ''}`}
            href="#replay"
          >
            <History size={18} />
            <span>Replay do Evento</span>
            {isReplayView && <i />}
          </a>
        </nav>
      </aside>

      <main className="main-content" id="inicio">
        {/* VIEW 1: CÃ‚MERAS - Sem o painel de fluxo, apenas as cÃ¢meras */}
        {isCamerasView && (
          <div className="content-wrap" id="cameras">
            <CameraWall cameras={cameraList} />
            <footer className="page-footer">
              <span>UEFlux IA <b>Â·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Ãšltima sincronizaÃ§Ã£o: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 2: HISTÃ“RICO DE ACESSOS */}
        {isEventsView && (
          <div className="content-wrap" id="eventos">
            <EventHistory cameras={cameraList} />
            <footer className="page-footer">
              <span>UEFlux IA <b>Â·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Ãšltima sincronizaÃ§Ã£o: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 3: PESSOAS SALVAS E IDENTIFICADAS */}
        {isPeopleView && (
          <div className="content-wrap" id="pessoas">
            <SavedPeople cameras={cameraList} />
            <footer className="page-footer">
              <span>UEFlux IA <b>Â·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Ãšltima sincronizaÃ§Ã£o: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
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
              <span>UEFlux IA <b>Â·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Ãšltima sincronizaÃ§Ã£o: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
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
              <span>UEFlux IA <b>Â·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Ãšltima sincronizaÃ§Ã£o: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 6: EXPERIÃŠNCIA AO VIVO (DEMONSTRAÃ‡ÃƒO EM 3 ETAPAS) */}
        {isDemoExperienceView && (
          <div className="content-wrap" id="experiencia-ao-vivo">
            <DemoExperience
              cameras={cameraList}
              globalTracking={globalTracking}
            />
            <footer className="page-footer">
              <span>UEFlux IA <b>Â·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Ãšltima sincronizaÃ§Ã£o: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 7: REPLAY INTELIGENTE DO EVENTO */}
        {isReplayView && (
          <div className="content-wrap" id="replay">
            <EventReplay stats={stats} />
            <footer className="page-footer">
              <span>UEFlux IA <b>Â·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Ãšltima sincronizaÃ§Ã£o: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
            </footer>
          </div>
        )}

        {/* VIEW 3: PAINEL GERAL (DASHBOARD) */}
        {isDashboardView && (
          <div className="content-wrap" id="painel">
            <section className="page-heading">
              <div>
                <div className="eyebrow"><span className="eyebrow-dot" /> FEIRA ACADÃŠMICA Â· UESB</div>
                <h1>Painel de fluxo</h1>
                <p>Acompanhe a ocupaÃ§Ã£o e a movimentaÃ§Ã£o dos acessos em tempo real.</p>
              </div>
            </section>

            {!liveData && (
              <div className="demo-banner">
                <Radio size={15} />
                <span>Sem conexÃ£o com a API. Indicadores indisponÃ­veis; os valores zerados nÃ£o significam ausÃªncia de pessoas.</span>
                <button onClick={() => void refresh()}>Tentar novamente</button>
              </div>
            )}

            <section className="metric-grid" aria-label="Indicadores do dia">
              <MetricCard
                label="Pessoas visÃ­veis agora"
                value={formatNumber(visiblePeople)}
                note="DetecÃ§Ãµes ativas nas cÃ¢meras"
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
                label="SaÃ­das hoje"
                value={formatNumber(stats.totalExits)}
                note="Pessoas que deixaram o local"
                icon={<ArrowUpRight size={19} />}
                tone="orange"
                trend="SAÃDAS"
              />
              <MetricCard
                label="OcupaÃ§Ã£o estimada"
                value={formatNumber(Math.max(visiblePeople, stats.estimatedOccupancy, globalTracking?.estimated_occupancy ?? 0))}
                note="Pessoas estimadas no local"
                icon={<Activity size={19} />}
                tone="mint"
                trend="ESTIMATIVA"
              />
            </section>

            <section className="overview-grid">
              <article className="panel occupancy-panel">
                <div className="panel-heading"><div><div className="section-kicker">ACOMPANHAMENTO</div><h2>OcupaÃ§Ã£o do local</h2></div><span className="live-tag"><i /> AO VIVO</span></div>
                <div className="occupancy-details">
                  <div className="occupancy-copy">
                    <div className="occupancy-summary">
                      <strong>{formatNumber(Math.max(visiblePeople, stats.estimatedOccupancy, globalTracking?.estimated_occupancy ?? 0))}</strong>
                      <span>{visiblePeople > 0 ? (visiblePeople === 1 ? 'pessoa visÃ­vel no local' : 'pessoas visÃ­veis no local') : 'pessoas presentes estimadas'}</span>
                    </div>
                    <div className="occupancy-context">
                      <span className="occupancy-context-line" />
                      <span>{formatNumber(visiblePeople)} detecÃ§Ãµes visÃ­veis nas cÃ¢meras em processamento{stats.estimatedOccupancy > 0 ? ` Â· ${formatNumber(stats.estimatedOccupancy)} pelo fluxo do dia` : ''}</span>
                    </div>
                  </div>
                  <div className="flow-chart" role="img" aria-label={`Fluxo de hoje: ${formatNumber(stats.totalEntries)} entradas e ${formatNumber(stats.totalExits)} saÃ­das`}>
                    <div className="flow-chart-heading"><span>FLUXO DE HOJE</span><span>Pessoas</span></div>
                    <Suspense fallback={<div className="chart-loading">Carregando grÃ¡ficoâ€¦</div>}>
                      <FlowCompositionChart data={flowData} domain={flowDomain} />
                    </Suspense>
                  </div>
                </div>
                <div className="data-footnote"><ShieldCheck size={14} /> Contagem anÃ´nima por cruzamento de linha virtual</div>
              </article>

              <article className="panel status-panel">
                <div className="panel-heading"><div><div className="section-kicker">INFRAESTRUTURA</div><h2>Status do sistema</h2></div><button className="icon-button small" onClick={() => void refresh()} aria-label="Atualizar status"><RefreshCw size={16} className={loading ? 'spin' : ''} /></button></div>
                <div className="status-row"><span className={`status-symbol ${liveData ? 'green' : 'amber'}`}>{liveData ? <Wifi size={17} /> : <WifiOff size={17} />}</span><div><strong>ServiÃ§o de contagem</strong><small>YOLO Â· ByteTrack</small></div><span className={`status-value ${liveData ? '' : 'waiting'}`}><i />{liveData ? 'Operacional' : 'Sem resposta'}</span></div>
                <div className="status-row"><span className="status-symbol cyan"><Signal size={17} /></span><div><strong>ConexÃ£o em tempo real</strong><small>WebSocket</small></div><span className={`status-value ${connected ? '' : 'waiting'}`}><i />{connected ? 'Conectado' : 'Aguardando'}</span></div>
                <div className="status-row"><span className={`status-symbol ${liveData ? 'green' : 'amber'}`}>{liveData ? <Wifi size={17} /> : <WifiOff size={17} />}</span><div><strong>API de dados</strong><small>Gateway UEFlux</small></div><span className={`status-value ${liveData ? '' : 'waiting'}`}><i />{liveData ? 'DisponÃ­vel' : 'Sem resposta'}</span></div>
                <div className="system-note"><span className="system-note-icon"><ShieldCheck size={16} /></span><p><strong>Privacidade em primeiro lugar</strong><br />O sistema conta passagens sem identificar pessoas.</p></div>
              </article>
            </section>

            <PortalMonitor />
            <GlobalTracking />

            <section className="lower-grid">
              <article className="panel cameras-panel" id="cameras">
                <div className="panel-heading">
                  <div><div className="section-kicker">MONITORAMENTO</div><h2>VisÃ£o das cÃ¢meras</h2></div>
                  <a className="text-action" href="#cameras">Ver ao vivo <ChevronRight size={15} /></a>
                </div>
                <div className="camera-grid">
                  {cameraList.map((camera, index) => <CameraTile key={camera.id} camera={camera} index={index} />)}
                </div>
              </article>
              <article className="panel events-panel" id="eventos">
                <div className="panel-heading">
                  <div><div className="section-kicker">ÃšLTIMAS MOVIMENTAÃ‡Ã•ES</div><h2>Eventos recentes</h2></div>
                  <button className="icon-button small" onClick={() => exportEvents(events)} aria-label="Exportar eventos" title="Exportar eventos"><Download size={16} /></button>
                </div>
                <div className="events-list">
                  {events.slice(0, 5).map((event) => <EventRow key={event.id} event={event} />)}
                  {events.length === 0 && <div className="empty-state">Nenhum evento registrado ainda.</div>}
                </div>
                <a className="all-events" href="#eventos">Ver histÃ³rico completo <ChevronRight size={14} /></a>
              </article>
            </section>

            <footer className="page-footer">
              <span>UEFlux IA <b>Â·</b> Universidade Estadual do Sudoeste da Bahia</span>
              <span>Ãšltima sincronizaÃ§Ã£o: {formatTime(stats.lastUpdated || clock.toISOString())}</span>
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
          <span>{online ? 'Clique para ver ao vivo' : 'CÃ¢mera sem sinal'}</span>
        </div>
        <span className="camera-time">{formatTime(new Date().toISOString())}</span>
      </div>
      <div className="camera-meta">
        <div>
          <strong>{camera.name}</strong>
          <small>{camera.location || 'LocalizaÃ§Ã£o nÃ£o informada'}</small>
        </div>
        <span className={`camera-health ${online ? '' : 'offline'}`}><i />{online ? 'Online' : 'Offline'}</span>
      </div>
    </a>
  );
}

function EventRow({ event }: { event: Event }) {
  const entry = event.eventType === 'ENTRY';
  return <div className="event-row"><span className={`event-icon ${entry ? 'entry' : 'exit'}`}>{entry ? <ArrowDownLeft size={16} /> : <ArrowUpRight size={16} />}</span><div className="event-info"><strong>{entry ? 'Entrada detectada' : 'SaÃ­da detectada'}{!event.validated ? ' Â· nÃ£o validada' : ''}</strong><small>{event.camera?.name || event.cameraId || 'CÃ¢mera'}{event.globalId ? ` Â· ${event.globalId}` : ''}</small></div><time>{formatTime(event.timestamp)}</time></div>;
}

export { App };

