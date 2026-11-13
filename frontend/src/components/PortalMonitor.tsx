import { useCallback, useEffect, useState } from 'react';
import { LiveFrame } from './LiveFrame';
import { Check, Pencil, Play, RotateCcw, Square, Video, X, Layers } from 'lucide-react';
import { DEFAULT_GEOMETRY, PortalGeometryEditor, validateGeometry, type PortalGeometry } from './PortalGeometryEditor';
import { PORTAL_CAMERAS, usePortalCamerasList } from './portalCameras';
import './PortalMonitor.css';

const AI_URL = import.meta.env.VITE_AI_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:8000` : '/ai');
const KEY_PREFIX = 'ueflux-portal-geometry-v1-';
const INITIAL_CAMERA = PORTAL_CAMERAS[0].id;

type Status = {
  camera_id: string; running: boolean; status: string;
  entries: number; exits?: number; passages?: number;
  people_visible: number; processed_frames: number;
  fps?: number; model?: string; inference_provider?: string; decoder_acceleration?: string; processing_resolution?: string; appearance_provider?: string;
  armed?: number; crossed?: number; error?: string;
  geometry?: PortalGeometry;
};

const clone = (g: PortalGeometry) => structuredClone(g);
const storedGeometry = (id: string): PortalGeometry => {
  try {
    const saved = window.localStorage.getItem(KEY_PREFIX + id);
    if (saved) {
      const geometry: PortalGeometry = JSON.parse(saved);
      if (!validateGeometry(geometry)) return geometry;
    }
  } catch { /* No browser storage access: default configuration remains usable. */ }
  return clone(DEFAULT_GEOMETRY);
};

export function PortalMonitor() {
  const [serverSources, setServerSources] = useState<Record<string, boolean>>({});
  const [cameraId, setCameraId] = useState<string>(INITIAL_CAMERA);
  const [activeId, setActiveId] = useState<string>(INITIAL_CAMERA);
  const [status, setStatus] = useState<Status | null>(null);
  const [streamFailed, setStreamFailed] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [geometry, setGeometry] = useState<PortalGeometry>(() => storedGeometry(INITIAL_CAMERA));
  const [applied, setApplied] = useState<PortalGeometry>(() => storedGeometry(INITIAL_CAMERA));
  const portalList = usePortalCamerasList();
  const hasSource = Boolean(serverSources[cameraId]);
  const cameraLocation = portalList.find(item => item.id === cameraId)?.location ?? '';
  const cameraIp = cameraLocation.match(/\d{1,3}(?:\.\d{1,3}){3}/)?.[0];
  const cameraChannel = cameraLocation.match(/canal\s*(\d+)/i)?.[1];

  const dirty = JSON.stringify(geometry) !== JSON.stringify(applied);
  const geometryError = validateGeometry(geometry);
  const serverGeometry = status?.running ? status.geometry : undefined;
  const calibrationMismatch = Boolean(serverGeometry && JSON.stringify(serverGeometry) !== JSON.stringify(applied));

  useEffect(() => {
    fetch(AI_URL + '/portal/configured-sources')
      .then(response => response.ok ? response.json() : {})
      .then((configured: Record<string, boolean>) => setServerSources(configured))
      .catch(() => setServerSources({}));
  }, []);

  useEffect(() => {
    let mounted = true;
    async function poll() {
      try {
        const response = await fetch(AI_URL + '/portal/' + encodeURIComponent(activeId) + '/status');
        if (response.ok) {
          const next: Status = await response.json();
          if (mounted) setStatus(next);
        }
      } catch {
        if (mounted) setError('Não foi possível acessar o serviço Python na porta 8000.');
      }
    }
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 1800);
    return () => { mounted = false; window.clearInterval(timer); };
  }, [activeId]);

  const switchCamera = (id: string) => {
    setCameraId(id);
    setActiveId(id);
    setStatus(null);
    setStreamFailed(false);
    const saved = storedGeometry(id);
    setGeometry(saved);
    setApplied(saved);
    setEditing(false);
    setFeedback('');
    setError('');
  };

  const persist = useCallback((current: PortalGeometry) => {
    try { window.localStorage.setItem(KEY_PREFIX + cameraId, JSON.stringify(current)); }
    catch { setFeedback('Linhas aplicadas, mas este navegador não permitiu salvar a preferência.'); }
  }, [cameraId]);

  const start = async () => {
    if (geometryError) { setError(geometryError); return; }
    if (!hasSource) { setError('Configure a fonte RTSP desta câmera para iniciar o vídeo.'); return; }
    setBusy(true); setError(''); setFeedback(''); setStreamFailed(false);
    try {
      const powerResponse = await fetch(AI_URL + '/portal/' + encodeURIComponent(cameraId) + '/power', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      const powerData = await powerResponse.json().catch(() => ({}));
      if (!powerResponse.ok) throw new Error(typeof powerData.detail === 'string' ? powerData.detail : 'Não foi possível ligar a câmera selecionada.');
      const response = await fetch(AI_URL + '/portal/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          camera_id: cameraId, entry_line: geometry.entry_line,
          confirmation_line: geometry.confirmation_line,
          entry_y: (geometry.entry_line[0][1] + geometry.entry_line[1][1]) / 2,
          confirm_y: (geometry.confirmation_line[0][1] + geometry.confirmation_line[1][1]) / 2,
          model_name: 'yolo11n-seg.pt', confidence: .20,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Falha na inicialização');
      setStatus(data);
      setActiveId(cameraId);
      setApplied(clone(geometry));
      persist(geometry);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao iniciar a análise.');
    } finally { setBusy(false); }
  };

  const apply = async () => {
    if (geometryError) { setError(geometryError); return; }
    setBusy(true); setError(''); setFeedback('');
    try {
      if (status?.running) {
        const response = await fetch(AI_URL + '/portal/' + encodeURIComponent(activeId) + '/geometry', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(geometry),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Não foi possível aplicar as linhas.');
        setStatus(previous => previous ? { ...previous, geometry: clone(geometry) } : previous);
        setFeedback('Linhas aplicadas à IA sem reiniciar a câmera. O rastreamento de passagem foi reiniciado, mas as entradas já registradas foram preservadas.');
      } else {
        setFeedback('Posição salva. As novas linhas serão utilizadas quando iniciar o teste.');
      }
      persist(geometry);
      setApplied(clone(geometry));
      setEditing(false);
    } catch (err) { setError(err instanceof Error ? err.message : 'Erro ao aplicar a geometria.'); }
    finally { setBusy(false); }
  };

  const stop = async () => {
    setBusy(true); setError('');
    try {
      const response = await fetch(AI_URL + '/portal/' + encodeURIComponent(activeId) + '/stop', { method: 'POST' });
      if (!response.ok) throw new Error('Não foi possível interromper o processamento.');
      setStatus(await response.json());
    } catch (err) { setError(err instanceof Error ? err.message : 'Erro ao parar.'); }
    finally { setBusy(false); }
  };

  const running = Boolean(status?.running);
  const lineCenter = (line: PortalGeometry['entry_line']) => (line[0][0] + line[1][0]) * 50;
  const lineY = (line: PortalGeometry['entry_line']) => (line[0][1] + line[1][1]) * 50;
  return <article className="panel portal-panel" id="portal">
    <div className="panel-heading">
      <div><div className="section-kicker">LABORATÓRIO DE IA</div><h2>Portal de contagem direcional</h2></div>
      <span className="portal-badge">{status?.status === 'processing' ? '● IA PROCESSANDO' : running ? '● CONECTANDO' : '○ PARADO'}</span>
    </div>
    <p className="portal-subtitle">Posicione as linhas diretamente na imagem. Da linha verde para a laranja conta como entrada; no sentido inverso, como saída. Passagens soma os dois sentidos.</p>
    <div className="portal-layout">
      <div className="portal-preview-column">
        <div className="portal-view">
          {running
            ? <>
                <LiveFrame key={activeId} cameraId={activeId} width={1280} fps={6} alt="Vídeo da câmera com detecção de pessoas" />
                {streamFailed && <div className="portal-stream-error" role="status">Não foi possível receber o vídeo desta câmera. Verifique a conexão e tente novamente.</div>}
              </>
            : <div className="portal-placeholder"><Video size={32} /><strong>Aguardando câmera</strong><span>Selecione uma câmera e clique em “Iniciar teste” para abrir o vídeo.</span></div>}
          <PortalGeometryEditor geometry={editing ? geometry : serverGeometry ?? applied} onChange={setGeometry} editing={editing} />
          {editing && <div className="portal-line-label confirmation" style={{ left: `${lineCenter(geometry.confirmation_line)}%`, top: `${lineY(geometry.confirmation_line)}%` }}>Confirmação</div>}
          {editing && <div className="portal-line-label entry" style={{ left: `${lineCenter(geometry.entry_line)}%`, top: `${lineY(geometry.entry_line)}%` }}>Entrada</div>}
          {editing && <span className="portal-edit-label">EDITANDO LINHAS · arraste as pontas ou o segmento</span>}
        </div>
        <div className="portal-legend"><span><i className="entry" /> Entrada</span><span><i className="confirmation" /> Confirmação</span><span><i className="direction" /> Direção válida</span></div>
        <div className="portal-config-heading"><div><span>CALIBRAÇÃO</span><h3>Linhas de contagem</h3></div><small>{editing ? 'Arraste as pontas ou a linha inteira' : 'Ajuste a área de passagem no vídeo'}</small></div>
        <div className="portal-editor-actions">
          {!editing
            ? <button className="portal-edit-button" type="button" onClick={() => { setEditing(true); setError(''); setFeedback(''); }}>
                <Pencil size={15} /> Editar linhas no vídeo
              </button>
            : <>
              <button type="button" className="portal-apply-button" onClick={() => void apply()} disabled={busy || Boolean(geometryError)}><Check size={15} /> {busy ? 'Aplicando...' : running ? 'Aplicar à IA' : 'Salvar linhas'}</button>
              <button type="button" className="portal-cancel-button" onClick={() => { setGeometry(clone(applied)); setEditing(false); setError(''); }}><X size={14} /> Cancelar</button>
              <button type="button" className="portal-cancel-button" onClick={() => setGeometry(clone(DEFAULT_GEOMETRY))}><RotateCcw size={14} /> Padrão</button>
            </>}
        </div>
        {!editing && calibrationMismatch && <p className="portal-pending" role="status">A calibração salva neste navegador difere das linhas ativas na IA. Clique em Editar linhas e Aplicar para usar a calibração salva.</p>}
        {editing && <p className="portal-help">Posicione a entrada na passagem e a confirmação mais ao fundo. Arraste as pontas para ajustar a largura; arraste o segmento para mover a linha.</p>}
        {editing && geometryError && <p className="portal-error" role="alert">{geometryError}</p>}
        {editing && dirty && !geometryError && <p className="portal-pending">● Alterações pendentes: ainda não aplicadas à contagem.</p>}
        {feedback && <p className="portal-success" role="status">{feedback}</p>}
        {error && <p className="portal-error" role="alert">{error}</p>}
      </div>
      <div className="portal-controls">
        <div className="portal-config-heading"><div><span>MONITORAMENTO</span><h3>Configurações da câmera</h3></div></div>
        <div className="portal-metrics">
          <div><small>Passagens nesta sessão</small><strong>{status?.passages ?? (status?.entries ?? 0) + (status?.exits ?? 0)}</strong></div>
          <div><small>Entradas</small><strong>{status?.entries ?? 0}</strong></div>
          <div><small>Saídas</small><strong>{status?.exits ?? 0}</strong></div>
          <div><small>Pessoas detectadas no vídeo</small><strong>{status?.people_visible ?? 0}</strong></div>
          <div><small>Aproximando</small><strong>{status?.armed ?? 0}</strong></div>
          <div><small>Cruzaram aguardando confirmação</small><strong>{status?.crossed ?? 0}</strong></div>
        </div>
        <label>Câmera<select value={cameraId} onChange={e => switchCamera(e.target.value)} disabled={busy}>{portalList.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <div className="portal-actions">
          <button type="button" onClick={() => void start()} disabled={running || busy || !hasSource || (editing && Boolean(geometryError))}><Play size={14} /> Iniciar teste</button>
          <button type="button" onClick={() => void stop()} disabled={!running || busy}><Square size={14} /> Parar</button>
        </div>
        <div className="portal-runtime" role="status" aria-live="polite">
          <div className="portal-tech-row"><span>Estado</span><strong>{status?.status ?? 'stopped'}</strong><i>·</i><span>Velocidade</span><strong>{status?.fps ?? 0} fps</strong><i>·</i><span>Modelo</span><strong>{status?.model ? status.model.replace('_openvino_model', '') : 'yolo11n-seg'}</strong></div>
          <div className="portal-tech-row"><span>Execução</span><strong>{status?.inference_provider === 'DmlExecutionProvider' ? 'GPU · DirectML' : status?.inference_provider ?? 'aguardando'}</strong><i>·</i><span>Runtime</span><strong>{status?.appearance_provider ?? 'aguardando'}</strong><i>·</i><span>Vídeo</span><strong>{status?.decoder_acceleration ?? 'aguardando'}</strong><i>·</i><span>Resolução IA</span><strong>{status?.processing_resolution ?? 'aguardando'}</strong></div>
          <div className="portal-network-row"><span className="portal-network-chip"><Video size={17} /> IP: <strong>{cameraIp ?? '—'}</strong></span>{cameraChannel && <span className="portal-network-chip"><Layers size={17} /> Canal: <strong>{cameraChannel}</strong></span>}<span className="portal-network-chip"><i className={hasSource ? 'portal-state-dot is-running' : 'portal-state-dot'} /> Câmera: <strong>{hasSource ? 'online' : 'offline'}</strong></span></div>
        </div>
        {status?.error && !error && <p className="portal-error" role="alert">{status.error}</p>}
        <p className="portal-help">As linhas são salvas neste navegador por câmera. Com o teste ativo, Aplicar atualiza a contagem imediatamente.</p>
      </div>
    </div>
  </article>;
}
