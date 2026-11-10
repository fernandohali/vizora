import { useCallback, useEffect, useState } from 'react';
import { Check, Pencil, Play, RotateCcw, Square, Video, X } from 'lucide-react';
import { DEFAULT_GEOMETRY, PortalGeometryEditor, validateGeometry, type PortalGeometry } from './PortalGeometryEditor';
import { PORTAL_CAMERAS, usePortalCamerasList } from './portalCameras';
import './PortalMonitor.css';

const AI_URL = import.meta.env.VITE_AI_URL ?? `http://${window.location.hostname}:8000`;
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

const SOURCES_STORAGE_KEY = 'ueflux-portal-sources-v2';
const DEFAULT_PORTAL_SOURCES: Record<string, string> = {
  'cam-porta-1': 'rtsp://admin:admin@10.8.113.210:554/cam/realmonitor?channel=1&subtype=0',
  'cam-porta-2': 'rtsp://admin:admin@10.8.113.210:554/cam/realmonitor?channel=2&subtype=0',
};

export function PortalMonitor() {
  const [sources, setSources] = useState<Record<string, string>>(() => {
    try {
      const saved = window.localStorage.getItem(SOURCES_STORAGE_KEY);
      const parsed = saved ? JSON.parse(saved) : {};
      return { ...DEFAULT_PORTAL_SOURCES, ...parsed };
    } catch {
      return { ...DEFAULT_PORTAL_SOURCES };
    }
  });
  const [serverSources, setServerSources] = useState<Record<string, boolean>>({});
  const [cameraId, setCameraId] = useState<string>(INITIAL_CAMERA);
  const [activeId, setActiveId] = useState<string>(INITIAL_CAMERA);
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [geometry, setGeometry] = useState<PortalGeometry>(() => storedGeometry(INITIAL_CAMERA));
  const [applied, setApplied] = useState<PortalGeometry>(() => storedGeometry(INITIAL_CAMERA));
  const portalList = usePortalCamerasList();
  const source = sources[cameraId] ?? '';
  const hasSource = Boolean(source.trim() || serverSources[cameraId]);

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
    setBusy(true); setError(''); setFeedback('');
    try {
      const response = await fetch(AI_URL + '/portal/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          camera_id: cameraId, source: source.trim() || undefined, entry_line: geometry.entry_line,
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
            ? <img src={AI_URL + '/portal/' + encodeURIComponent(activeId) + '/stream'} alt="Vídeo da câmera com detecção de pessoas" />
            : <div className="portal-placeholder"><Video size={32} /><strong>Aguardando câmera</strong><span>Inicie o teste para visualizar as pessoas.</span></div>}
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
        <div className="portal-camera-address"><span>{source ? 'Fonte preenchida nesta sessão' : serverSources[cameraId] ? 'RTSP configurado no servidor' : 'Fonte RTSP ainda não configurada'}</span></div>
        <label>Fonte do vídeo <small>Opcional: deixe vazio para usar o canal configurado no servidor</small><input value={source} onChange={e => { const val = e.target.value; setSources(previous => { const next = { ...previous, [cameraId]: val }; try { window.localStorage.setItem(SOURCES_STORAGE_KEY, JSON.stringify(next)); } catch {} return next; }); }} placeholder="URL RTSP alternativa" disabled={running} autoComplete="off" /></label>
        <div className="portal-actions">
          <button type="button" onClick={() => void start()} disabled={running || busy || !hasSource || (editing && Boolean(geometryError))}><Play size={14} /> Iniciar teste</button>
          <button type="button" onClick={() => void stop()} disabled={!running || busy}><Square size={14} /> Parar</button>
        </div>
        <div className="portal-runtime">
          Estado: <strong>{status?.status ?? 'aguardando'}</strong>
          <span>·</span> Velocidade: <strong>{status?.fps ?? 0} fps</strong>
          <span>·</span> Modelo: <strong>{status?.model ? (status.model.includes('openvino') ? `${status.model.replace('_openvino_model', '')} · OpenVINO` : status.model) : 'YOLO11-seg'}</strong>
          <span>·</span> Execução: <strong>{status?.inference_provider === 'DmlExecutionProvider' ? 'GPU · DirectML' : status?.inference_provider ?? 'aguardando'}</strong>
          <span>·</span> IDs: <strong>{status?.appearance_provider ?? 'aguardando'}</strong>
          <span>·</span> Vídeo: <strong>{status?.decoder_acceleration ?? 'aguardando'}</strong>
          <span>·</span> Resolução IA: <strong>{status?.processing_resolution ?? 'aguardando'}</strong>
          <span>·</span> Quadros: <strong>{status?.processed_frames ?? 0}</strong>
        </div>
        {status?.error && !error && <p className="portal-error" role="alert">{status.error}</p>}
        <p className="portal-help">As linhas são salvas neste navegador por câmera. Com o teste ativo, Aplicar atualiza a contagem imediatamente.</p>
      </div>
    </div>
  </article>;
}
