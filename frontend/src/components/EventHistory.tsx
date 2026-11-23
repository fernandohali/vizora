import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  CalendarDays,
  Camera,
  Download,
  Filter,
  RefreshCw,
} from 'lucide-react';

const API_URL = import.meta.env.VITE_API_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:4000` : '');
const PAGE_SIZE = 50;

type Passage = {
  id: number;
  cameraId: string;
  eventType: 'ENTRY' | 'EXIT';
  timestamp: string;
  confidence?: number | null;
  source?: 'AI' | 'MANUAL';
  validated?: boolean;
  camera?: { name?: string; location?: string };
};

type HourRow = { hour: string; entries: number; exits: number };
type DayRow = { date: string; entries: number; exits: number; busiestHour: string | null; busiestHourPassages: number };
type CameraRow = {
  id: string; name: string; location: string; enabled: boolean; status: string;
  role: 'site' | 'area' | 'none'; area: string | null; entries: number; exits: number; downtimeMs: number; downtimeCount: number;
};
type DowntimeRow = { cameraId: string; cameraName: string; from: string; to: string; ongoing: boolean; status: string; error: string | null; durationMs: number };
type Report = {
  range: { from: string; to: string; timezone: string };
  scope: { kind: 'site' | 'all' | 'camera'; label: string; note: string | null };
  totals: { entries: number; exits: number };
  busiestHour: { hour: string; passages: number } | null;
  hourly: HourRow[];
  daily: DayRow[];
  cameras: CameraRow[];
  downtime: DowntimeRow[];
  statusLogSince: string | null;
};

type CameraInfo = { id: string; name: string; location?: string; status?: string };

const STATUS_LABEL: Record<string, string> = {
  connecting: 'Conectando',
  reconnecting: 'Sem sinal',
  error: 'Erro',
  stopped: 'Parada',
};
const ROLE_LABEL = { site: 'Portão do local', area: 'Área interna', none: 'Não soma' } as const;

/** AAAA-MM-DD no relógio do navegador. */
function dayKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function shiftDays(key: string, days: number) {
  const [y, m, d] = key.split('-').map(Number);
  return dayKey(new Date(y, m - 1, d + days));
}
const brDate = (key: string) => `${key.slice(8, 10)}/${key.slice(5, 7)}${key.slice(0, 4) !== String(new Date().getFullYear()) ? `/${key.slice(0, 4)}` : ''}`;

function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}
function formatDateTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function duration(ms: number) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return `${h}h${String(min % 60).padStart(2, '0')}`;
}
const n = (v: number) => v.toLocaleString('pt-BR');

function DetectionConfidence({ event }: { event: Passage }) {
  if (event.source === 'MANUAL') return <span className="detection-score-unavailable">Manual</span>;
  const score = event.confidence;
  // Registros antigos gravavam o limite configurado (0,20), não a pontuação do modelo.
  if (score == null || !Number.isFinite(score) || score < 0 || score > 1 || score === 0.2) {
    return <span className="detection-score-unavailable" title={score === 0.2 ? 'Registro antigo: 20% era o limite configurado, não a confiança da detecção.' : 'Pontuação da detecção não registrada.'}>Não aferida</span>;
  }
  const percent = score * 100;
  const tone = score >= 0.75 ? 'high' : score >= 0.5 ? 'medium' : 'low';
  return (
    <span className={`detection-score ${tone}`} title="Pontuação do detector para a pessoa no instante da passagem; não mede a certeza da direção.">
      <span className="detection-score-track"><span style={{ width: `${percent}%` }} /></span>
      <span>{percent.toFixed(1)}%</span>
    </span>
  );
}

function query(params: Record<string, string | number | undefined>) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  return q.toString();
}

/**
 * Por hora: mostra só o trecho com movimento (primeira à última hora com
 * passagens, com uma hora de folga de cada lado), para as barras ficarem largas
 * e legíveis. Por dia: mostra todos os dias, porque um dia zerado é informação.
 */
function trimHourly<T extends { entries: number; exits: number }>(buckets: T[], padding = 1): T[] {
  const busy = buckets.map((b, i) => (b.entries + b.exits > 0 ? i : -1)).filter((i) => i >= 0);
  if (busy.length === 0) return buckets;
  return buckets.slice(Math.max(0, busy[0] - padding), Math.min(buckets.length, busy[busy.length - 1] + padding + 1));
}

/** Barras de entradas e saídas por hora (até 2 dias) ou por dia, com a quantidade em cada barra. */
function FlowBars({ report }: { report: Report }) {
  const byHour = report.daily.length <= 2;
  const all = byHour
    ? report.hourly.map((h) => ({ key: h.hour, label: `${h.hour.slice(11, 13)}h`, sub: report.daily.length > 1 ? brDate(h.hour.slice(0, 10)) : '', entries: h.entries, exits: h.exits }))
    : report.daily.map((d) => ({ key: d.date, label: brDate(d.date), sub: '', entries: d.entries, exits: d.exits }));
  const buckets = byHour ? trimHourly(all) : all;
  const trimmed = buckets.length < all.length;
  const max = Math.max(1, ...buckets.map((b) => Math.max(b.entries, b.exits)));
  const every = buckets.length > 31 ? Math.ceil(buckets.length / 24) : byHour && buckets.length > 12 ? 3 : 1;
  const showValues = buckets.length <= 31;
  const totalIn = buckets.reduce((sum, b) => sum + b.entries, 0);
  const totalOut = buckets.reduce((sum, b) => sum + b.exits, 0);
  // 85% deixa espaço para o número em cima da barra mais alta.
  const height = (value: number) => `${(value / max) * 85}%`;
  return (
    <div className={`rep-chart${showValues ? ' with-values' : ''}`} role="img"
      aria-label={`Entradas e saídas por ${byHour ? 'hora' : 'dia'}: ${totalIn} entradas e ${totalOut} saídas`}>
      <div className="rep-chart-bars">
        {buckets.map((b, i) => (
          <div key={b.key} className="rep-bucket" title={`${b.sub ? `${b.sub} ` : ''}${b.label}: ${b.entries} entradas, ${b.exits} saídas`}>
            <div className="rep-bars">
              <span className="in" style={{ height: height(b.entries) }}>{showValues && b.entries > 0 && <em>{n(b.entries)}</em>}</span>
              <span className="out" style={{ height: height(b.exits) }}>{showValues && b.exits > 0 && <em>{n(b.exits)}</em>}</span>
            </div>
            <small>{i % every === 0 ? `${b.sub && byHour ? `${b.sub} ` : ''}${b.label}` : ''}</small>
          </div>
        ))}
      </div>
      <div className="rep-legend">
        <i className="in" /> Entradas: <b>{n(totalIn)}</b>
        <i className="out" /> Saídas: <b>{n(totalOut)}</b>
        <span>{trimmed ? 'Só horas com movimento · ' : ''}Máximo: {n(max)} por {byHour ? 'hora' : 'dia'}</span>
      </div>
    </div>
  );
}

export function EventHistory({ cameras }: { cameras: CameraInfo[] }) {
  const today = dayKey(new Date());
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [scope, setScope] = useState('site');
  const [filterType, setFilterType] = useState<'ALL' | 'ENTRY' | 'EXIT'>('ALL');
  const [report, setReport] = useState<Report | null>(null);
  const [passages, setPassages] = useState<Passage[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const live = useRef({ from, to, scope, filterType });

  const range = useMemo(() => (from <= to ? { from, to } : { from: to, to: from }), [from, to]);
  // A listagem segue a mesma câmera do resumo; "portões do local" lista todas as câmeras.
  const listScope = scope === 'site' ? 'all' : scope;

  const loadReport = useCallback(async () => {
    const res = await fetch(`${API_URL}/api/reports/summary?${query({ ...range, scope })}`);
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || `Erro ${res.status}`);
    setReport(data as Report);
  }, [range, scope]);

  const loadPassages = useCallback(async (offset: number) => {
    const res = await fetch(`${API_URL}/api/reports/passages?${query({
      ...range, scope: listScope, type: filterType === 'ALL' ? undefined : filterType, offset, limit: PAGE_SIZE,
    })}`);
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || `Erro ${res.status}`);
    setTotal(data.total);
    setPassages((prev) => (offset === 0 ? data.rows : [...prev, ...data.rows.filter((r: Passage) => !prev.some((p) => p.id === r.id))]));
  }, [range, listScope, filterType]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      await Promise.all([loadReport(), loadPassages(0)]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [loadReport, loadPassages]);

  useEffect(() => { void refresh(); }, [refresh]);

  // Passagens novas em tempo real, só quando o período inclui hoje.
  const loadReportRef = useRef(loadReport);
  useEffect(() => {
    live.current = { from: range.from, to: range.to, scope: listScope, filterType };
    loadReportRef.current = loadReport;
  }, [range, listScope, filterType, loadReport]);
  const reportTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const socket = io(API_URL, { reconnectionAttempts: Infinity, reconnectionDelayMax: 10000, timeout: 5000 });
    socket.on('connect', () => setConnected(true));
    socket.on('disconnect', () => setConnected(false));
    socket.on('ACCESS_EVENT', (event: Passage) => {
      const f = live.current;
      const key = dayKey(new Date(event.timestamp));
      if (key < f.from || key > f.to) return;
      if (f.scope !== 'all' && event.cameraId !== f.scope) return;
      if (f.filterType !== 'ALL' && event.eventType !== f.filterType) return;
      setPassages((prev) => (prev.some((p) => p.id === event.id) ? prev : [event, ...prev]));
      setTotal((t) => t + 1);
      if (reportTimer.current) clearTimeout(reportTimer.current);
      reportTimer.current = setTimeout(() => { void loadReportRef.current().catch(() => undefined); }, 1500);
    });
    return () => {
      socket.disconnect();
      if (reportTimer.current) clearTimeout(reportTimer.current);
    };
  }, []);

  const preset = (days: number | 'yesterday') => {
    if (days === 'yesterday') { const y = shiftDays(today, -1); setFrom(y); setTo(y); return; }
    setFrom(shiftDays(today, -(days - 1))); setTo(today);
  };
  const activePreset = range.to === today
    ? (range.from === today ? 1 : range.from === shiftDays(today, -6) ? 7 : range.from === shiftDays(today, -29) ? 30 : null)
    : (range.from === range.to && range.from === shiftDays(today, -1) ? 'yesterday' : null);

  const exportUrl = `${API_URL}/api/reports/export.xlsx?${query({ ...range, scope })}`;
  const camerasDown = report ? new Set(report.downtime.map((d) => d.cameraId)).size : 0;
  const ongoing = report ? report.downtime.filter((d) => d.ongoing) : [];
  const periodLabel = range.from === range.to ? formatDate(`${range.from}T12:00:00`) : `${formatDate(`${range.from}T12:00:00`)} a ${formatDate(`${range.to}T12:00:00`)}`;

  return (
    <section className="page event-history-page" id="eventos" aria-label="Histórico de acessos">
      <div className="page-heading">
        <div>
          <div className="eyebrow"><span className="eyebrow-dot" /> HISTÓRICO</div>
          <h1>Histórico de acessos</h1>
          <p>Entradas e saídas gravadas no banco, por hora, por dia e por câmera.</p>
        </div>
        <div className="heading-actions">
          <a className="button-primary rep-export" href={exportUrl} download>
            <Download size={14} /> Exportar Excel
          </a>
          <button className="icon-button" onClick={() => void refresh()} aria-label="Atualizar" disabled={loading}>
            <RefreshCw size={16} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      <div className="history-filters">
        <div className="filter-group rep-presets">
          <CalendarDays size={14} />
          <button type="button" className={activePreset === 1 ? 'active' : ''} onClick={() => preset(1)}>Hoje</button>
          <button type="button" className={activePreset === 'yesterday' ? 'active' : ''} onClick={() => preset('yesterday')}>Ontem</button>
          <button type="button" className={activePreset === 7 ? 'active' : ''} onClick={() => preset(7)}>7 dias</button>
          <button type="button" className={activePreset === 30 ? 'active' : ''} onClick={() => preset(30)}>30 dias</button>
        </div>
        <div className="filter-group">
          <input type="date" className="filter-input rep-date" value={from} max={today} onChange={(e) => e.target.value && setFrom(e.target.value)} aria-label="Data inicial" />
          <span className="rep-to">até</span>
          <input type="date" className="filter-input rep-date" value={to} max={today} onChange={(e) => e.target.value && setTo(e.target.value)} aria-label="Data final" />
        </div>
        <div className="filter-group">
          <Camera size={14} />
          <select value={scope} onChange={(e) => setScope(e.target.value)} className="filter-select" aria-label="Câmeras">
            <option value="site">Portões do local</option>
            <option value="all">Todas as câmeras</option>
            {cameras.map((cam) => <option key={cam.id} value={cam.id}>{cam.name}</option>)}
          </select>
        </div>
        <span className="filter-chip connected">
          <span className={`chip-dot ${connected ? 'online' : 'offline'}`} />
          {connected ? 'Tempo real ativo' : 'Sem conexão ao servidor'}
        </span>
      </div>

      {error && <div className="rep-error"><AlertTriangle size={14} /> Não foi possível carregar o relatório: {error}</div>}

      <div className="history-summary">
        <div className="summary-card entry">
          <div className="summary-value">{report ? n(report.totals.entries) : '—'}</div>
          <div className="summary-label">Entradas</div>
        </div>
        <div className="summary-card exit">
          <div className="summary-value">{report ? n(report.totals.exits) : '—'}</div>
          <div className="summary-label">Saídas</div>
        </div>
        <div className="summary-card balance">
          <div className="summary-value">
            {report?.busiestHour ? `${report.busiestHour.hour.slice(11, 13)}h` : '—'}
          </div>
          <div className="summary-label">
            Hora de maior movimento{report?.busiestHour ? ` · ${n(report.busiestHour.passages)} passagens${report.daily.length > 1 ? ` em ${brDate(report.busiestHour.hour.slice(0, 10))}` : ''}` : ''}
          </div>
        </div>
        <div className={`summary-card ${camerasDown ? 'rep-warn' : ''}`}>
          <div className="summary-value">{report ? n(camerasDown) : '—'}</div>
          <div className="summary-label">Câmeras com queda no período{ongoing.length ? ` · ${ongoing.length} fora agora` : ''}</div>
        </div>
      </div>

      {report && (
        <>
          <p className="rep-scope">
            {periodLabel} · {report.scope.label}
            {report.scope.note ? <> · <em>{report.scope.note}</em></> : null}
          </p>
          <FlowBars report={report} />

          <div className="rep-grid">
            <div className="rep-panel">
              <h2>Por câmera</h2>
              <div className="history-table-wrap rep-small">
                <table className="history-table">
                  <thead><tr><th>Câmera</th><th>Ocupação</th><th className="numeric">Entradas</th><th className="numeric">Saídas</th><th className="numeric">Sem contar</th></tr></thead>
                  <tbody>
                    {report.cameras.map((c) => (
                      <tr key={c.id}>
                        <td><div className="cam-name">{c.name}</div>{!c.enabled && <small className="rep-muted">desligada</small>}</td>
                        <td className="cam-loc">{c.role === 'area' && c.area ? c.area : ROLE_LABEL[c.role]}</td>
                        <td className="numeric">{n(c.entries)}</td>
                        <td className="numeric">{n(c.exits)}</td>
                        <td className={`numeric ${c.downtimeMs ? 'rep-down' : 'rep-muted'}`}>{c.downtimeMs ? duration(c.downtimeMs) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="rep-panel">
              <h2>Quedas de câmera</h2>
              {report.downtime.length === 0 ? (
                <p className="rep-muted rep-empty">Nenhuma câmera ficou mais de 1 minuto sem contar neste período.</p>
              ) : (
                <ul className="rep-downtime">
                  {[...report.downtime].reverse().slice(0, 30).map((d) => (
                    <li key={`${d.cameraId}-${d.from}`} className={d.ongoing ? 'ongoing' : ''}>
                      <strong>{d.cameraName}</strong>
                      <span>{formatDateTime(d.from)} → {d.ongoing ? 'agora' : formatDateTime(d.to)} · {duration(d.durationMs)}</span>
                      <small>{STATUS_LABEL[d.status] ?? d.status}{d.error ? `: ${d.error}` : ''}</small>
                    </li>
                  ))}
                </ul>
              )}
              {report.downtime.length > 30 && <p className="rep-muted">Mostrando as 30 mais recentes; a planilha tem todas.</p>}
              {report.statusLogSince && (
                <p className="rep-muted">Quedas registradas desde {formatDate(report.statusLogSince)}, enquanto o serviço de IA estava no ar.</p>
              )}
            </div>
          </div>
        </>
      )}

      <div className="rep-list-head">
        <h2>Passagens <span className="rep-muted">({n(total)}{scope === 'site' ? ', todas as câmeras' : ''})</span></h2>
        <div className="filter-group">
          <Filter size={14} />
          <select value={filterType} onChange={(e) => setFilterType(e.target.value as 'ALL' | 'ENTRY' | 'EXIT')} className="filter-select" aria-label="Direção">
            <option value="ALL">Entradas e saídas</option>
            <option value="ENTRY">Somente entradas</option>
            <option value="EXIT">Somente saídas</option>
          </select>
        </div>
      </div>
      <div className="history-table-wrap">
        <table className="history-table">
          <thead>
            <tr>
              <th>Direção</th>
              <th>Câmera</th>
              <th>Localização</th>
              <th>Horário</th>
              <th>Data</th>
              <th className="numeric" title="Pontuação do detector para a pessoa no instante da passagem; não mede a certeza da direção.">Detecção</th>
            </tr>
          </thead>
          <tbody>
            {passages.length === 0 ? (
              <tr><td colSpan={6} className="empty">{loading ? 'Carregando…' : 'Nenhuma passagem neste período.'}</td></tr>
            ) : (
              passages.map((event) => (
                <tr key={event.id} className={event.eventType === 'ENTRY' ? 'entry-row' : 'exit-row'}>
                  <td className="direction-cell">
                    <span className={`direction-badge ${event.eventType === 'ENTRY' ? 'entry' : 'exit'}`}>
                      {event.eventType === 'ENTRY' ? <ArrowDownLeft size={12} /> : <ArrowUpRight size={12} />}
                      {event.eventType === 'ENTRY' ? 'Entrada' : 'Saída'}
                    </span>
                    {event.source === 'MANUAL' && <small> · manual</small>}
                  </td>
                  <td><div className="cam-name">{event.camera?.name || event.cameraId}</div></td>
                  <td className="cam-loc">{event.camera?.location || '—'}</td>
                  <td className="time-cell">{formatTime(event.timestamp)}</td>
                  <td className="date-cell">{formatDate(event.timestamp)}</td>
                  <td className="numeric conf-cell"><DetectionConfidence event={event} /></td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {passages.length < total && (
        <div className="load-more">
          <button onClick={() => void loadPassages(passages.length).catch((err) => setError((err as Error).message))} className="button-primary">
            Carregar mais ({n(total - passages.length)} restantes)
          </button>
        </div>
      )}

      <div className="history-footnote">
        A coluna Detecção mostra a pontuação do modelo para a pessoa, não a certeza da direção. Registros antigos de 20% exibem “Não aferida”, pois guardavam apenas o limite configurado. A planilha traz as passagens e as quedas de câmera, sem fotos nem identificação de pessoas.
      </div>
    </section>
  );
}
