import { useState } from 'react';
import { AlertTriangle, DoorOpen, PencilLine, Settings2, X } from 'lucide-react';

const API_URL = import.meta.env.VITE_API_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:4000` : '');

export const SITE_AREA = '__site__';

export interface AreaOccupancy {
  area: string;
  label: string;
  cameraIds: string[];
  value: number;
  entries: number;
  exits: number;
  ignoredExits: number;
  peak: number;
  peakAt: string | null;
  lastSetAt: string | null;
  offlineCameraIds: string[];
  reliable: boolean;
  warnings: string[];
}

export interface OccupancyReport {
  scope: { kind: 'day' | 'event'; startAt: string; eventId: string | null };
  site: AreaOccupancy & { configured: boolean };
  areas: AreaOccupancy[];
  unassignedCameras: { id: string; name: string }[];
  cameras: { id: string; name: string; enabled: boolean; status: string; role: 'site' | 'area' | 'none'; area: string | null }[];
  cameraHealth: { active: number; total: number; disabled: number; problems: { id: string; name: string; status: string }[] };
}

function hhmm(value: string | null) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

const n = (value: number) => value.toLocaleString('pt-BR');

async function send(path: string, method: string, body: unknown) {
  const response = await fetch(`${API_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `Erro ${response.status}`);
  return data;
}

/**
 * Ocupação do local e de cada área, sempre como o backend calculou a partir
 * das passagens gravadas (não soma nada localmente, então recarregar a página
 * ou reiniciar a IA não muda o número).
 */
export function OccupancyOverview({ report, visiblePeople, confirmedPresence = false, onChanged }: {
  report: OccupancyReport | undefined;
  visiblePeople: number;
  /** true quando visiblePeople vem da contagem de presentes (pessoas confirmadas). */
  confirmedPresence?: boolean;
  onChanged: () => void;
}) {
  const [mode, setMode] = useState<'none' | 'correct' | 'config'>('none');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ area: SITE_AREA, value: '', reason: '' });
  const [areaDrafts, setAreaDrafts] = useState<Record<string, string>>({});

  if (!report) {
    return <div className="occ-loading">Carregando ocupação…</div>;
  }
  const { site, areas } = report;
  const displayedOccupancy = confirmedPresence ? Math.max(site.value, visiblePeople) : site.value;
  const warnings = [...site.warnings, ...areas.flatMap((a) => a.warnings.map((w) => `${a.label}: ${w}`))];

  const submitCorrection = async () => {
    const value = Number(form.value);
    if (!Number.isInteger(value) || value < 0) { setError('Informe um número inteiro de pessoas (0 ou mais).'); return; }
    if (form.reason.trim().length < 3) { setError('Descreva o motivo (ex.: contagem manual na portaria).'); return; }
    setBusy(true); setError(null);
    try {
      await send('/api/occupancy/set', 'POST', { area: form.area, value, reason: form.reason.trim() });
      setForm({ area: SITE_AREA, value: '', reason: '' });
      setMode('none');
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const saveRole = async (cameraId: string, role: 'site' | 'area' | 'none', area?: string) => {
    setBusy(true); setError(null);
    try {
      await send(`/api/occupancy/cameras/${encodeURIComponent(cameraId)}`, 'PUT', role === 'area' ? { role, area } : { role });
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="occ">
      <div className="occupancy-summary">
        <strong>{n(displayedOccupancy)}</strong>
        <span>{displayedOccupancy === 1 ? 'pessoa no local' : 'pessoas no local'} <em className="occ-kind">estimativa</em></span>
      </div>
      <div className="occupancy-context">
        <span className="occupancy-context-line" />
        <span>
          Pico pelas passagens {report.scope.kind === 'event' ? 'do evento' : 'de hoje'}: <b>{n(site.peak)}</b>{site.peakAt ? ` às ${hhmm(site.peakAt)}` : ''}
          {' · '}{n(visiblePeople)} {confirmedPresence
            ? (visiblePeople === 1 ? 'pessoa confirmada' : 'pessoas confirmadas')
            : (visiblePeople === 1 ? 'pessoa visível' : 'pessoas visíveis')} nas câmeras agora
        </span>
      </div>
      <div className="occ-formula">
        {confirmedPresence && visiblePeople > site.value
          ? 'Mínimo confirmado nas câmeras agora; as passagens do portão indicam um valor menor.'
          : site.configured
          ? `Entradas − saídas pelos portões do local${site.lastSetAt ? `, a partir da correção das ${hhmm(site.lastSetAt)}` : ' desde 00:00'}.`
          : 'Nenhum portão do local definido: somando todas as câmeras.'}
      </div>

      {areas.length > 0 && (
        <ul className="occ-areas">
          {areas.map((area) => (
            <li key={area.area} className={area.reliable ? '' : 'warn'}>
              <DoorOpen size={14} />
              <span className="occ-area-name">{area.label}</span>
              <b>{n(area.value)}</b>
              <small>{n(area.entries)} entradas · {n(area.exits)} saídas{area.offlineCameraIds.length ? ' · sem sinal' : ''}</small>
            </li>
          ))}
        </ul>
      )}

      {warnings.length > 0 && (
        <div className="occ-warnings">
          {warnings.slice(0, 3).map((warning) => (
            <div key={warning}><AlertTriangle size={13} /> {warning}</div>
          ))}
        </div>
      )}

      <div className="occ-actions">
        <button type="button" className={mode === 'correct' ? 'active' : ''} onClick={() => { setMode(mode === 'correct' ? 'none' : 'correct'); setError(null); }}>
          <PencilLine size={14} /> Corrigir ocupação
        </button>
        <button type="button" className={mode === 'config' ? 'active' : ''} onClick={() => { setMode(mode === 'config' ? 'none' : 'config'); setError(null); }}>
          <Settings2 size={14} /> Portões e áreas
        </button>
      </div>

      {mode === 'correct' && (
        <div className="occ-form">
          <div className="occ-form-head"><span>Quantas pessoas há agora?</span><button type="button" onClick={() => setMode('none')} aria-label="Fechar"><X size={14} /></button></div>
          <label>Área
            <select value={form.area} onChange={(e) => setForm({ ...form, area: e.target.value })}>
              <option value={SITE_AREA}>Local inteiro</option>
              {areas.map((a) => <option key={a.area} value={a.area}>{a.label}</option>)}
            </select>
          </label>
          <label>Pessoas agora
            <input type="number" min={0} step={1} inputMode="numeric" value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} />
          </label>
          <label className="wide">Motivo
            <input type="text" maxLength={200} placeholder="Ex.: contagem manual na portaria" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
          </label>
          <p>A partir de agora a contagem continua deste número. As passagens registradas não são apagadas e a correção fica no histórico.</p>
          <button type="button" className="primary" disabled={busy} onClick={() => void submitCorrection()}>{busy ? 'Salvando…' : 'Salvar correção'}</button>
        </div>
      )}

      {mode === 'config' && (
        <div className="occ-form">
          <div className="occ-form-head"><span>Para onde cada câmera conta</span><button type="button" onClick={() => setMode('none')} aria-label="Fechar"><X size={14} /></button></div>
          <p>Só os <b>portões do local</b> mudam a ocupação geral. Câmeras na porta de uma sala ou auditório contam só para aquela área. Corredores e câmeras internas devem ficar em “Não soma”, para a mesma pessoa não ser contada várias vezes.</p>
          <div className="occ-config">
            {report.cameras.map((camera) => {
              const draft = areaDrafts[camera.id] ?? camera.area ?? '';
              return (
                <div key={camera.id} className="occ-config-row">
                  <span title={camera.id}>{camera.name}{!camera.enabled ? ' (desligada)' : ''}</span>
                  <select
                    value={camera.role}
                    disabled={busy}
                    onChange={(e) => {
                      const role = e.target.value as 'site' | 'area' | 'none';
                      if (role === 'area') {
                        const name = draft.trim() || camera.name;
                        setAreaDrafts({ ...areaDrafts, [camera.id]: name });
                        void saveRole(camera.id, 'area', name);
                      } else void saveRole(camera.id, role);
                    }}
                  >
                    <option value="site">Portão do local</option>
                    <option value="area">Porta de área interna</option>
                    <option value="none">Não soma</option>
                  </select>
                  {camera.role === 'area' && (
                    <input
                      type="text"
                      maxLength={60}
                      value={draft}
                      placeholder="Nome da área"
                      onChange={(e) => setAreaDrafts({ ...areaDrafts, [camera.id]: e.target.value })}
                      onBlur={() => { if (draft.trim() && draft.trim() !== camera.area) void saveRole(camera.id, 'area', draft.trim()); }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {error && <div className="occ-error"><AlertTriangle size={13} /> {error}</div>}
    </div>
  );
}
