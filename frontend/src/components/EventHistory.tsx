import { useCallback, useEffect, useMemo, useState } from 'react';
import { io } from 'socket.io-client';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Camera,
  Download,
  Filter,
  RefreshCw,
  Search,
} from 'lucide-react';

const API_URL = import.meta.env.VITE_API_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:4000` : '');

type Event = {
  id: string | number;
  cameraId?: string;
  eventType: 'ENTRY' | 'EXIT';
  timestamp: string;
  camera?: { name?: string; location?: string };
  snapshotPath?: string;
  confidence?: number;
  globalId?: string;
  validated?: boolean;
};

type CameraInfo = { id: string; name: string; location?: string; status?: string };

function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function EventHistory({ cameras }: { cameras: CameraInfo[] }) {
  const [events, setEvents] = useState<Event[]>([]);
  const [connected, setConnected] = useState(false);
  const [, setLoading] = useState(false);
  const [filterType, setFilterType] = useState<'ALL' | 'ENTRY' | 'EXIT'>('ALL');
  const [filterCamera, setFilterCamera] = useState<string>('ALL');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 50;

  const fetchEvents = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/events?limit=${PAGE_SIZE * page}`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          if (page === 1) setEvents(data);
          else setEvents((prev) => [...prev, ...data]);
        }
      }
    } catch {
      // silencioso
    } finally {
      setLoading(false);
    }
  }, [page]);

  useEffect(() => {
    void fetchEvents();
    const socket = io(API_URL, { reconnectionAttempts: 5, timeout: 3000 });
    socket.on('connect', () => setConnected(true));
    socket.on('disconnect', () => setConnected(false));
    socket.on('ACCESS_EVENT', (event: Event) => {
      setEvents((prev) => [event, ...prev.filter((item) => item.id !== event.id)]);
    });
    return () => { socket.disconnect(); };
  }, [fetchEvents]);

  const filtered = useMemo(() => {
    return events.filter((e) => {
      if (filterType !== 'ALL' && e.eventType !== filterType) return false;
      if (filterCamera !== 'ALL' && e.cameraId !== filterCamera) return false;
      if (search) {
        const term = search.toLowerCase();
        const camName = e.camera?.name?.toLowerCase() ?? '';
        const camLoc = e.camera?.location?.toLowerCase() ?? '';
        return camName.includes(term) || camLoc.includes(term) || String(e.id).includes(term);
      }
      return true;
    });
  }, [events, filterType, filterCamera, search]);

  const paginated = useMemo(() => filtered.slice(0, page * PAGE_SIZE), [filtered, page]);
  const hasMore = paginated.length < filtered.length;

  const counts = useMemo(() => {
    const entries = events.filter((e) => e.eventType === 'ENTRY').length;
    const exits = events.filter((e) => e.eventType === 'EXIT').length;
    return { total: events.length, entries, exits };
  }, [events]);

  const exportCsv = useCallback(() => {
    const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
    const rows = [
      ['Direção', 'Câmera', 'Localização', 'Horário', 'Confiança'],
      ...paginated.map((event) => [
        event.eventType === 'ENTRY' ? 'Entrada' : 'Saída',
        event.camera?.name || event.cameraId || 'Câmera',
        event.camera?.location || '',
        formatTime(event.timestamp),
        event.confidence != null ? `${(event.confidence * 100).toFixed(1)}%` : '',
      ]),
    ];
    const content = `\uFEFF${rows.map((row) => row.map(quote).join(';')).join('\r\n')}`;
    const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `ueflux-historico-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }, [paginated]);

  return (
    <section className="page event-history-page" id="eventos" aria-label="Histórico de acessos">
      <div className="page-heading">
        <div>
          <div className="eyebrow"><span className="eyebrow-dot" /> HISTÓRICO</div>
          <h1>Histórico de acessos</h1>
          <p>Consulte todas as entradas e saídas registradas pelo sistema de contagem.</p>
        </div>
        <div className="heading-actions">
          <button className="button-primary" onClick={exportCsv} disabled={paginated.length === 0}>
            <Download size={14} /> Exportar CSV
          </button>
          <button className="icon-button" onClick={() => { void fetchEvents(); setPage(1); }} aria-label="Atualizar lista">
            <RefreshCw size={16} />
          </button>
        </div>
      </div>

      <div className="history-summary">
        <div className="summary-card">
          <div className="summary-value">{counts.total}</div>
          <div className="summary-label">Total de eventos</div>
        </div>
        <div className="summary-card entry">
          <div className="summary-value">{counts.entries}</div>
          <div className="summary-label">Entradas</div>
        </div>
        <div className="summary-card exit">
          <div className="summary-value">{counts.exits}</div>
          <div className="summary-label">Saídas</div>
        </div>
        <div className="summary-card balance">
          <div className="summary-value">{Math.max(0, counts.entries - counts.exits)}</div>
          <div className="summary-label">Saldo atual</div>
        </div>
      </div>

      <div className="history-filters">
        <div className="filter-group">
          <Filter size={14} />
          <select
            value={filterType}
            onChange={(e) => { setFilterType(e.target.value as 'ALL' | 'ENTRY' | 'EXIT'); setPage(1); }}
            className="filter-select"
          >
            <option value="ALL">Todos os tipos</option>
            <option value="ENTRY">Somente entradas</option>
            <option value="EXIT">Somente saídas</option>
          </select>
        </div>
        <div className="filter-group">
          <Camera size={14} />
          <select
            value={filterCamera}
            onChange={(e) => { setFilterCamera(e.target.value); setPage(1); }}
            className="filter-select"
          >
            <option value="ALL">Todas as câmeras</option>
            {cameras.map((cam) => (
              <option key={cam.id} value={cam.id}>{cam.name}</option>
            ))}
          </select>
        </div>
        <div className="filter-group search">
          <Search size={14} />
          <input
            type="text"
            placeholder="Buscar câmera, local ou ID…"
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            className="filter-input"
          />
        </div>
        <span className="filter-chip connected">
          <span className={`chip-dot ${connected ? 'online' : 'offline'}`} />
          {connected ? 'Tempo real ativo' : 'Sem conexão ao servidor'}
        </span>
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
              <th className="numeric">Confiança</th>
            </tr>
          </thead>
          <tbody>
            {paginated.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty">
                  Nenhum evento encontrado.
                </td>
              </tr>
            ) : (
              paginated.map((event) => (
                <tr key={event.id} className={event.eventType === 'ENTRY' ? 'entry-row' : 'exit-row'}>
                  <td className="direction-cell">
                    <span className={`direction-badge ${event.eventType === 'ENTRY' ? 'entry' : 'exit'}`}>
                      {event.eventType === 'ENTRY' ? <ArrowDownLeft size={12} /> : <ArrowUpRight size={12} />}
                      {event.eventType === 'ENTRY' ? 'Entrada' : 'Saída'}
                    </span>
                    {!event.validated && <small> · legado, não validado</small>}
                  </td>
                  <td>
                    <div className="cam-name">{event.camera?.name || event.cameraId || 'Câmera'}</div>
                    {event.globalId && <small>{event.globalId}</small>}
                  </td>
                  <td className="cam-loc">{event.camera?.location || '—'}</td>
                  <td className="time-cell">{formatTime(event.timestamp)}</td>
                  <td className="date-cell">{formatDate(event.timestamp)}</td>
                  <td className="numeric conf-cell">
                    {event.confidence != null ? `${(event.confidence * 100).toFixed(1)}%` : '—'}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {hasMore && (
        <div className="load-more">
          <button onClick={() => setPage((p) => p + 1)} className="button-primary">
            Carregar mais eventos
          </button>
        </div>
      )}

      <div className="history-footnote">
        Os dados são atualizados em tempo real sempre que a IA registra um cruzamento de linha.
      </div>
    </section>
  );
}
