import { useEffect, useMemo, useState } from 'react';
import { usePortalCamerasList } from './portalCameras';
import { formatPersonDisplayId } from './SavedPeople';
import {
  Activity,
  AlertCircle,
  ArrowRightLeft,
  CheckCircle2,
  Clock,
  Compass,
  ShieldCheck,
  Users,
  Video,
  X,
} from 'lucide-react';
import './GlobalTracking.css';

const AI_URL = import.meta.env.VITE_AI_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:8000` : '/ai');

type Observation = {
  global_id: string;
  camera_id: string;
  tracker_id?: number;
  timestamp: number;
  type: string;
  counted?: boolean;
};

type Uncertain = {
  camera_id: string;
  tracker_id: number;
  timestamp: number;
  state: string;
  reason?: string;
  candidates?: { global_id: string; score: number }[];
};

type CameraStatus = {
  camera_id: string;
  running: boolean;
  people_visible: number;
  fps: number;
  frame_age_ms: number;
  skipped_frames: number;
  pending_passages: number;
};

type Tracking = {
  unique_people: number;
  session_entries: number;
  session_exits: number;
  estimated_occupancy: number;
  duplicates_avoided: number;
  unresolved_tracks: number;
  uncertain_associations: Uncertain[];
  review_events: Observation[];
  events: Observation[];
  retention_seconds: number;
};

type KpiCardProps = {
  value: string | number;
  label: string;
  note: string;
  icon: JSX.Element;
  tone: 'cyan' | 'mint' | 'amber' | 'indigo' | 'emerald' | 'neutral';
  pill: string;
  activePill?: boolean;
};

function KpiCard({ value, label, note, icon, tone, pill, activePill }: KpiCardProps) {
  return (
    <article className={`gt-kpi-card tone-${tone}`}>
      <div className="gt-kpi-top">
        <div className="gt-kpi-icon" aria-hidden="true">{icon}</div>
        <span className={`gt-kpi-pill ${activePill ? 'active' : ''}`}>{pill}</span>
      </div>
      <strong className="gt-kpi-value">{value}</strong>
      <div className="gt-kpi-label">{label}</div>
      <div className="gt-kpi-note">{note}</div>
    </article>
  );
}

export function GlobalTracking() {
  const [data, setData] = useState<Tracking | null>(null);
  const [cameraStatus, setCameraStatus] = useState<CameraStatus[]>([]);
  const [resolving, setResolving] = useState('');
  const [resolutionError, setResolutionError] = useState('');
  const [manualCount, setManualCount] = useState('');
  const cameras = usePortalCamerasList();

  useEffect(() => {
    let active = true;
    const poll = async () => {
      try {
        const [response, statusResponse] = await Promise.all([
          fetch(`${AI_URL}/tracking`),
          fetch(`${AI_URL}/cameras`),
        ]);
        if (active) {
          setData(response.ok ? await response.json() : null);
          setCameraStatus(statusResponse.ok ? await statusResponse.json() : []);
        }
      } catch {
        if (active) setData(null);
      }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const reference = manualCount.trim() === '' ? null : Number(manualCount);
  const isValidReference = reference !== null && !isNaN(reference) && reference >= 0;
  const difference = isValidReference && data ? data.session_entries - reference : null;
  const reviewCount = data ? data.uncertain_associations.length + data.review_events.length : 0;
  const reviewCases = data ? reviewCount : '—';
  const retentionMinutes = data ? Math.round(data.retention_seconds / 60) : 60;

  const resolve = async (item: Uncertain, globalId?: string) => {
    const key = `${item.camera_id}-${item.tracker_id}`;
    setResolving(key);
    setResolutionError('');
    try {
      const response = await fetch(`${AI_URL}/tracking/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ camera_id: item.camera_id, tracker_id: item.tracker_id, global_id: globalId }),
      });
      if (!response.ok) throw new Error((await response.json()).detail || 'Não foi possível resolver a associação.');
      const latest = await fetch(`${AI_URL}/tracking`);
      if (latest.ok) setData(await latest.json());
    } catch (error) {
      setResolutionError(error instanceof Error ? error.message : 'Falha na revisão.');
    } finally {
      setResolving('');
    }
  };

  // Ordena áreas por maior número de detecções visíveis primeiro
  const orderedAreas = useMemo(
    () => [...cameraStatus].sort((a, b) => b.people_visible - a.people_visible),
    [cameraStatus]
  );

  return (
    <section className="global-tracking-panel" aria-label="Rastreamento entre câmeras">
      {/* Header com identificação visual e badges */}
      <div className="gt-header-row">
        <div className="gt-title-group">
          <div className="gt-eyebrow">
            <span className="gt-pulse-dot" />
            ASSOCIAÇÃO ENTRE CÂMERAS · RE-ID GLOBAL
          </div>
          <h2 className="gt-main-title">Pessoas únicas na sessão</h2>
          <p className="gt-subtitle">
            Associação visual probabilística em tempo real para unificação de trajetórias e eliminação de duplicidades no fluxo.
          </p>
        </div>
        <div className="gt-header-badges">
          <span className="gt-live-badge"><i /> AO VIVO</span>
          <span className="gt-info-badge" title="Histórico e vetores mantidos na sessão">
            <Clock size={12} /> Janela de {retentionMinutes} min
          </span>
        </div>
      </div>

      {/* Grid com 5 Cards KPI */}
      <div className="gt-stats-grid">
        <KpiCard
          value={data?.unique_people ?? '—'}
          label="IDs globais estimados"
          note="Pessoas únicas identificadas"
          icon={<Users size={17} />}
          tone="cyan"
          pill="RE-ID GLOBAL"
        />
        <KpiCard
          value={data?.estimated_occupancy ?? '—'}
          label="Ocupação estimada"
          note="Pessoas presentes no recinto"
          icon={<Activity size={17} />}
          tone="mint"
          pill="PRESENÇA"
        />
        <KpiCard
          value={reviewCases}
          label="Casos para revisão"
          note={reviewCount > 0 ? 'Associações com ambiguidade' : 'Nenhuma pendência humana'}
          icon={<AlertCircle size={17} />}
          tone={reviewCount > 0 ? 'amber' : 'neutral'}
          pill={reviewCount > 0 ? 'ATENÇÃO' : 'EM DIA'}
          activePill={reviewCount > 0}
        />
        <KpiCard
          value={data?.unresolved_tracks ?? '—'}
          label="Rastros sem associação"
          note="Vistos em apenas uma câmera"
          icon={<Compass size={17} />}
          tone="indigo"
          pill="MONOCÂMERA"
        />
        <KpiCard
          value={data?.duplicates_avoided ?? '—'}
          label="Eventos duplicados evitados"
          note="Contagens redundantes filtradas"
          icon={<ShieldCheck size={17} />}
          tone="emerald"
          pill="FILTRO IA"
        />
      </div>

      {/* Grid com duas colunas funcionais */}
      <div className="gt-dashboard-grid">
        {/* Coluna 1: Estado por Área / Câmeras */}
        <div className="gt-subpanel gt-col-cameras">
          <div className="gt-subpanel-header">
            <div>
              <div className="gt-subpanel-kicker">MONITORAMENTO DE PONTOS</div>
              <h3 className="gt-subpanel-title">Estado por área</h3>
              <p className="gt-subpanel-desc">Detecções ativas, passagens pendentes e telemetria por câmera</p>
            </div>
            <span className="gt-count-chip">{cameraStatus.length} {cameraStatus.length === 1 ? 'câmera' : 'câmeras'}</span>
          </div>

          <div className="gt-areas-list">
            {orderedAreas.map(status => {
              const cam = cameras.find(camera => camera.id === status.camera_id);
              const name = cam?.name ?? status.camera_id;
              const isOnline = status.running || status.fps > 0;
              const hasVisiblePeople = status.people_visible > 0;
              const hasPending = (status.pending_passages ?? 0) > 0;
              const latencyClass = (status.frame_age_ms ?? 0) > 800 ? 'latency-high' : (status.frame_age_ms ?? 0) > 450 ? 'latency-med' : 'latency-low';

              return (
                <div className="gt-area-card" key={status.camera_id}>
                  <div className="gt-area-info">
                    <span className={`gt-status-dot ${isOnline ? 'online' : 'idle'}`} title={isOnline ? 'Em monitoramento' : 'Aguardando fluxo'} />
                    <div className="gt-area-name-wrap">
                      <span className="gt-area-name">{name}</span>
                      <span className="gt-area-id">{status.camera_id}</span>
                    </div>
                  </div>

                  <div className="gt-area-metrics">
                    <span className={`gt-metric-pill detections ${hasVisiblePeople ? 'has-people' : ''}`}>
                      <Users size={12} />
                      {status.people_visible === 1 ? '1 detecção visível' : `${status.people_visible} detecções visíveis`}
                    </span>
                    <span className={`gt-metric-pill pending ${hasPending ? 'has-pending' : ''}`}>
                      <ArrowRightLeft size={12} />
                      {status.pending_passages === 1 ? '1 passagem pendente' : `${status.pending_passages ?? 0} passagens pendentes`}
                    </span>
                  </div>

                  <div className="gt-area-telemetry">
                    <span className="gt-telem-tag" title="Quadros por segundo processados">
                      <Video size={11} /> {(status.fps ?? 0).toFixed(1)} fps
                    </span>
                    <span className={`gt-telem-tag ${latencyClass}`} title="Atraso de processamento de quadros">
                      <Clock size={11} /> {(status.frame_age_ms ?? 0)} ms
                    </span>
                    <span
                      className="gt-telem-tag pipeline"
                      title={`${((status.skipped_frames ?? 0)).toLocaleString('pt-BR')} quadros adaptados para manter tempo real sem atraso acumulado`}
                    >
                      <Activity size={11} /> Fluxo estável
                    </span>
                  </div>
                </div>
              );
            })}
            {cameraStatus.length === 0 && (
              <div className="gt-empty-reviews">
                <Video size={24} className="gt-empty-icon" />
                <span className="gt-empty-title">Sem dados de câmeras disponíveis</span>
                <p className="gt-empty-desc">Conecte o serviço de visão computacional na porta 8000 para receber a telemetria.</p>
              </div>
            )}
          </div>
        </div>

        {/* Coluna 2: Validação & Associações para Revisão */}
        <div className="gt-col-audits">
          {/* Card de Auditoria / Validação de Contagem */}
          <div className="gt-audit-card">
            <div className="gt-subpanel-header">
              <div>
                <div className="gt-subpanel-kicker">AUDITORIA DE PRECISÃO</div>
                <h3 className="gt-subpanel-title">Validação da contagem de entradas</h3>
                <p className="gt-subpanel-desc">Compare a contagem física com as passagens confirmadas pela IA</p>
              </div>
            </div>

            <div className="gt-val-box">
              <div className="gt-val-col">
                <label className="gt-val-label" htmlFor="manual-count-input">Contagem manual de referência</label>
                <div className="gt-val-input-wrap">
                  <input
                    id="manual-count-input"
                    className="gt-val-input"
                    type="number"
                    min="0"
                    step="1"
                    value={manualCount}
                    onChange={event => setManualCount(event.target.value)}
                    placeholder="Ex.: 120"
                  />
                  {manualCount && (
                    <button
                      type="button"
                      className="gt-val-clear"
                      onClick={() => setManualCount('')}
                      title="Limpar contagem de referência"
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
              </div>

              <div className="gt-val-ai-result">
                <span className="gt-val-label">Entradas confirmadas pela IA</span>
                <strong className="gt-val-ai-val">{data?.session_entries ?? 0}</strong>
                <span className="gt-val-ai-note">Passagens validadas no portal</span>
              </div>
            </div>

            {isValidReference && reference !== null && difference !== null && (
              <div className="gt-val-feedback">
                <div className="gt-val-feedback-stats">
                  <span className="gt-val-diff">
                    Diferença: <strong>{difference > 0 ? `+${difference}` : difference}</strong> {Math.abs(difference) === 1 ? 'pessoa' : 'pessoas'}
                  </span>
                  {reference > 0 ? (
                    <span className="gt-val-acc">
                      Precisão: {Math.max(0, 100 - (Math.abs(difference) / reference) * 100).toFixed(1)}%
                    </span>
                  ) : null}
                </div>
                {difference === 0 ? (
                  <span className="gt-val-tag match">Perfeita correspondência</span>
                ) : reference > 0 && Math.abs(difference) / reference <= 0.05 ? (
                  <span className="gt-val-tag minor">Alta precisão (&lt; 5% desvio)</span>
                ) : (
                  <span className="gt-val-tag warning">Desvio sob análise</span>
                )}
              </div>
            )}

            {!manualCount && (
              <p className="gt-val-hint">
                Insira o total aferido por catraca física ou clique manual para auditar a margem de erro da visão computacional em tempo real.
              </p>
            )}
          </div>

          {/* Card de Associações para Revisão */}
          <div className="gt-audit-card">
            <div className="gt-subpanel-header">
              <div>
                <div className="gt-subpanel-kicker">FILA DE CONFLITOS RE-ID</div>
                <h3 className="gt-subpanel-title">Associações para revisão</h3>
                <p className="gt-subpanel-desc">Confirme ou recuse candidatos quando houver similaridade visual ambígua</p>
              </div>
              {reviewCount > 0 && (
                <span className="gt-count-chip">{reviewCount} {reviewCount === 1 ? 'pendência' : 'pendências'}</span>
              )}
            </div>

            {resolutionError && <p role="alert" className="gt-error">{resolutionError}</p>}

            <div className="gt-reviews-list">
              {data?.uncertain_associations.slice(0, 5).map(item => {
                const camName = cameras.find(camera => camera.id === item.camera_id)?.name ?? item.camera_id;
                return (
                  <div className="gt-review-item" key={`${item.camera_id}-${item.tracker_id}`}>
                    <div className="gt-review-top">
                      <span className="gt-review-loc">{camName} · Rastreador #{item.tracker_id}</span>
                      <time className="gt-review-time">{new Date(item.timestamp * 1000).toLocaleTimeString('pt-BR')}</time>
                    </div>
                    <div className="gt-review-candidates">
                      {item.reason === 'line_crossing_pending' ? 'Passagem pendente · ' : ''}
                      {item.state === 'probable' ? 'Provável vínculo · ' : 'Não resolvida · '}
                      {item.candidates?.map(candidate => `${formatPersonDisplayId(candidate.global_id)} (${Math.round(candidate.score * 100)}% similaridade)`).join(', ') || 'Sem vetor confiável'}
                    </div>
                    <div className="gt-review-actions">
                      {item.candidates?.map(candidate => (
                        <button
                          key={candidate.global_id}
                          type="button"
                          disabled={Boolean(resolving)}
                          onClick={() => void resolve(item, candidate.global_id)}
                          className="gt-btn-confirm"
                        >
                          Confirmar {formatPersonDisplayId(candidate.global_id)}
                        </button>
                      ))}
                      {Boolean(item.candidates?.length) && (
                        <button
                          type="button"
                          disabled={Boolean(resolving)}
                          onClick={() => void resolve(item)}
                          className="gt-btn-reject"
                        >
                          Pessoa diferente
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}

              {data && data.uncertain_associations.length === 0 && (
                <div className="gt-empty-reviews">
                  <CheckCircle2 size={24} className="gt-empty-icon" />
                  <span className="gt-empty-title">Nenhuma associação pendente</span>
                  <p className="gt-empty-desc">
                    O algoritmo unificou todas as trajetórias detectadas automaticamente com alta confiança estatística.
                  </p>
                </div>
              )}

              {data?.review_events.slice(0, 3).map((event, index) => (
                <div className="gt-reversal-row" key={`reversal-${index}`}>
                  <span className="gt-reversal-text">
                    ID <strong>{formatPersonDisplayId(event.global_id)}</strong>: Inversão rápida de direção detectada (descartada)
                  </span>
                  <time className="gt-review-time">{new Date(event.timestamp * 1000).toLocaleTimeString('pt-BR')}</time>
                </div>
              ))}

              {!data && (
                <div className="gt-empty-reviews">
                  <AlertCircle size={24} style={{ color: '#f6a96b' }} />
                  <span className="gt-empty-title">Rastreamento indisponível</span>
                  <p className="gt-empty-desc">Não foi possível conectar ao serviço de rastreamento global.</p>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
