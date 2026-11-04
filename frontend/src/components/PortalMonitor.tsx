import { useCallback, useEffect, useState } from 'react';
import { Check, Pencil, Play, RotateCcw, Square, Video, X } from 'lucide-react';
import { DEFAULT_GEOMETRY, PortalGeometryEditor, validateGeometry, type PortalGeometry } from './PortalGeometryEditor';
import './PortalMonitor.css';

const AI_URL = import.meta.env.VITE_AI_URL ?? 'http://localhost:8000';
const INITIAL_SOURCE = 'https://www.youtube.com/watch?v=hMWSUCXkj6w';
const KEY_PREFIX = 'ueflux-portal-geometry-v1-';

type Status = {
  camera_id: string; running: boolean; status: string;
  entries: number; people_visible: number; processed_frames: number;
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
  const [source, setSource] = useState(INITIAL_SOURCE);
  const [cameraId, setCameraId] = useState('cam-portao-principal');
  const [activeId, setActiveId] = useState('cam-portao-principal');
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [geometry, setGeometry] = useState<PortalGeometry>(() => storedGeometry('cam-portao-principal'));
  const [applied, setApplied] = useState<PortalGeometry>(() => storedGeometry('cam-portao-principal'));

  const dirty = JSON.stringify(geometry) !== JSON.stringify(applied);
  const geometryError = validateGeometry(geometry);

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
    if (status?.running) return;
    const saved = storedGeometry(id);
    setGeometry(saved);
    setApplied(saved);
    setEditing(false);
    setFeedback('');
  };

  const persist = useCallback((current: PortalGeometry) => {
    try { window.localStorage.setItem(KEY_PREFIX + cameraId, JSON.stringify(current)); }
    catch { setFeedback('Linhas aplicadas, mas este navegador não permitiu salvar a preferência.'); }
  }, [cameraId]);

  const start = async () => {
    if (geometryError) { setError(geometryError); return; }
    setBusy(true); setError(''); setFeedback('');
    try {
      const response = await fetch(AI_URL + '/portal/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          camera_id: cameraId, source, entry_line: geometry.entry_line,
          confirmation_line: geometry.confirmation_line,
          entry_y: (geometry.entry_line[0][1] + geometry.entry_line[1][1]) / 2,
          confirm_y: (geometry.confirmation_line[0][1] + geometry.confirmation_line[1][1]) / 2,
          model_name: 'yolo26n.pt', confidence: .38,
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
  return <article className="panel portal-panel" id="portal">
    <div className="panel-heading">
      <div><div className="section-kicker">LABORATÓRIO DE IA</div><h2>Portal de contagem direcional</h2></div>
      <span className="portal-badge">{status?.status === 'processing' ? '● IA PROCESSANDO' : running ? '● CONECTANDO' : '○ PARADO'}</span>
    </div>
    <p className="portal-subtitle">Posicione as linhas diretamente na imagem. A IA registra uma entrada somente quando a mesma pessoa atravessa a linha verde e, depois, a confirmação no sentido permitido.</p>
    <div className="portal-layout">
      <div>
        <div className="portal-view">
          {running
            ? <img src={AI_URL + '/portal/' + encodeURIComponent(activeId) + '/stream'} alt="Vídeo da câmera com detecção de pessoas" />
            : <div className="portal-placeholder"><Video size={32} /><strong>Aguardando câmera</strong><span>Inicie o teste para visualizar as pessoas.</span></div>}
          <PortalGeometryEditor geometry={editing ? geometry : applied} onChange={setGeometry} editing={editing} />
          {editing && <span className="portal-edit-label">EDITANDO LINHAS · arraste as pontas ou o segmento</span>}
        </div>
        <div className="portal-legend">🟢 Entrada · 🟡 Confirmação durante edição · 🔴 Direção válida</div>
        <div className="portal-editor-actions">
          {!editing
            ? <button className="portal-edit-button" type="button" onClick={() => { setEditing(true); setError(''); setFeedback(''); }}>
                <Pencil size={15} /> Editar linhas no vídeo
              </button>
            : <>
              <button type="button" className="portal-apply-button" onClick={() => void apply()} disabled={busy || Boolean(geometryError)}><Check size={15} /> Aplicar à IA</button>
              <button type="button" className="portal-cancel-button" onClick={() => { setGeometry(clone(applied)); setEditing(false); setError(''); }}><X size={14} /> Cancelar</button>
              <button type="button" className="portal-cancel-button" onClick={() => setGeometry(clone(DEFAULT_GEOMETRY))}><RotateCcw size={14} /> Padrão</button>
            </>}
        </div>
        {editing && <p className="portal-help">Arraste uma ponta para inclinar ou redimensionar a linha; arraste o trecho central para movê-la inteira. A linha amarela aparece somente na edição. As alterações só afetam a contagem após clicar em “Aplicar à IA”.</p>}
        {editing && geometryError && <p className="portal-error" role="alert">{geometryError}</p>}
        {editing && dirty && !geometryError && <p className="portal-pending">● Alterações pendentes: ainda não aplicadas à contagem.</p>}
      </div>
      <div className="portal-controls">
        <div className="portal-metrics">
          <div><small>Entradas confirmadas nesta sessão</small><strong>{status?.entries ?? 0}</strong></div>
          <div><small>Pessoas no corredor</small><strong>{status?.people_visible ?? 0}</strong></div>
          <div><small>Aproximando</small><strong>{status?.armed ?? 0}</strong></div>
          <div><small>Cruzaram aguardando confirmação</small><strong>{status?.crossed ?? 0}</strong></div>
        </div>
        <label>Fonte (YouTube ao vivo, RTSP ou HTTP)<input value={source} onChange={e => setSource(e.target.value)} disabled={running} /></label>
        <label>Identificador da câmera no banco<input value={cameraId} onChange={e => switchCamera(e.target.value)} disabled={running} /></label>
        <div className="portal-actions">
          <button type="button" onClick={() => void start()} disabled={running || busy || !source || !cameraId || (editing && Boolean(geometryError))}><Play size={14} /> Iniciar teste</button>
          <button type="button" onClick={() => void stop()} disabled={!running || busy}><Square size={14} /> Parar</button>
        </div>
        <small>Estado: {status?.status ?? 'aguardando'} · Quadros: {status?.processed_frames ?? 0}</small>
        {feedback && <p className="portal-success" role="status">{feedback}</p>}
        {(error || status?.error) && <p className="portal-error" role="alert">{error || status?.error}</p>}
        <p className="portal-help">Linhas em coordenadas proporcionais ao vídeo. Configuração salva por câmera no navegador; valores enviados ao Python para validação real da passagem. Retornos não somam entradas.</p>
      </div>
    </div>
  </article>;
}
