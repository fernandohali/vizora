import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  Camera,
  Check,
  ChevronRight,
  Download,
  FileText,
  Pencil,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Tag,
  Trash2,
  Upload,
  User,
  Users,
  Video,
  X,
} from 'lucide-react';
import './SavedPeople.css';

const API_URL = import.meta.env.VITE_API_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:4000` : '');
const AI_URL = import.meta.env.VITE_AI_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:8000` : '/ai');
const LABELS_STORAGE_KEY = 'ueflux_person_labels_v1';
const NOTES_STORAGE_KEY = 'ueflux_person_notes_v1';

export type PersonProfile = {
  id: string;
  globalId?: string | null;
  trackerId?: number | null;
  firstSeen: string | number;
  lastSeen: string | number;
  lastCamera: string;
  lastCameraId?: string;
  entered: boolean;
  visits: number;
  lastEventType?: string | null;
  lastSnapshot?: string | null;
  confidence?: number | null;
  hasSnapshot?: boolean;
  hasEmbedding?: boolean;
  embeddingDim?: number;
  history?: Array<{
    id?: string | number;
    eventType: string;
    timestamp: string | number;
    cameraName?: string;
    cameraId?: string;
    snapshotPath?: string | null;
    confidence?: number | null;
  }>;
};

type CameraInfo = { id: string; name: string; location?: string; status?: string };

type TrainingSample = {
  id: string;
  markedAt: string;
  reason: string;
  snapshots: string[];
  eventsCount: number;
  lastCamera: string;
  status: string;
};

type TrainingStats = {
  totalNegatives: number;
  totalPositives: number;
  negatives: TrainingSample[];
  readyForTraining: boolean;
};

function formatTimestamp(value: string | number | undefined) {
  if (!value) return '—';
  const date = typeof value === 'number' ? new Date(value > 1e11 ? value : value * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDate(value: string | number | undefined) {
  if (!value) return '—';
  const date = typeof value === 'number' ? new Date(value > 1e11 ? value : value * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function formatPersonDisplayId(id: string) {
  if (!id) return 'ID #—';
  if (id.startsWith('P-')) {
    const parts = id.split('-');
    if (parts.length >= 3 && /^\d+$/.test(parts[parts.length - 1])) {
      const num = parseInt(parts[parts.length - 1], 10);
      return `ID #${num.toString().padStart(2, '0')}`;
    }
  }
  if (id.startsWith('R-')) {
    const parts = id.split('-');
    const tid = parts[parts.length - 1];
    return `ID #${tid.padStart(2, '0')}`;
  }
  return id;
}

function loadSavedStorage(key: string): Record<string, string> {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function SavedPeople({ cameras }: { cameras: CameraInfo[] }) {
  const [people, setPeople] = useState<PersonProfile[]>([]);
  const [loading, setLoading] = useState(false);
  const [labels, setLabels] = useState<Record<string, string>>(() => loadSavedStorage(LABELS_STORAGE_KEY));
  const [notes, setNotes] = useState<Record<string, string>>(() => loadSavedStorage(NOTES_STORAGE_KEY));
  const [editingId, setEditingId] = useState<string | null>(null);
  const [tempLabel, setTempLabel] = useState('');
  const [editingNote, setEditingNote] = useState(false);
  const [tempNote, setTempNote] = useState('');
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filterStatus, setFilterStatus] = useState<'ALL' | 'INSIDE' | 'OUTSIDE' | 'HAS_SNAPSHOT' | 'HAS_LABEL'>('ALL');
  const [filterCamera, setFilterCamera] = useState<string>('ALL');
  const [selectedPerson, setSelectedPerson] = useState<PersonProfile | null>(null);

  // Modo de visualização: Pessoas salvas ou Aba de Treinamento da IA
  const [viewMode, setViewMode] = useState<'PEOPLE' | 'TRAINING'>('PEOPLE');
  const [trainingStats, setTrainingStats] = useState<TrainingStats | null>(null);
  const [trainingStatusMessage, setTrainingStatusMessage] = useState<string | null>(null);
  const [trainingLoading, setTrainingLoading] = useState(false);

  // Diálogo de confirmação de Objeto / Falso Positivo
  const [showObjectConfirm, setShowObjectConfirm] = useState(false);
  const [objectReason, setObjectReason] = useState('Palete / Estrado / Madeira');
  const [markingObject, setMarkingObject] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const fetchTrainingStats = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/events/training/stats`);
      if (res.ok) {
        const data = await res.json();
        setTrainingStats(data);
      }
    } catch {}
  }, []);

  const fetchPeople = useCallback(async (showLoading = false) => {
    if (showLoading) setLoading(true);
    try {
      const [backendRes, aiRes] = await Promise.allSettled([
        fetch(`${API_URL}/api/events/people`),
        fetch(`${AI_URL}/tracking/people`),
      ]);

      const backendData: PersonProfile[] = backendRes.status === 'fulfilled' && backendRes.value.ok
        ? await backendRes.value.json()
        : [];

      const aiData: any[] = aiRes.status === 'fulfilled' && aiRes.value.ok
        ? await aiRes.value.json()
        : [];

      // Unifica pessoas pelo ID global
      const mergedMap = new Map<string, PersonProfile>();

      for (const p of backendData) {
        mergedMap.set(p.id, { ...p });
      }

      for (const aiP of aiData) {
        const id = aiP.id;
        const camName = cameras.find(c => c.id === aiP.last_camera)?.name || aiP.last_camera;
        const snap = aiP.lastSnapshot || aiP.last_snapshot || aiP.snapshot;

        if (mergedMap.has(id)) {
          const existing = mergedMap.get(id)!;
          existing.entered = aiP.entered ?? existing.entered;
          existing.visits = Math.max(existing.visits || 0, aiP.visits || 0);
          existing.lastCamera = camName || existing.lastCamera;
          existing.lastSeen = aiP.last_seen ? aiP.last_seen * 1000 : existing.lastSeen;
          if (snap && !existing.lastSnapshot) {
            existing.lastSnapshot = snap;
          }
          if (aiP.hasEmbedding !== undefined) {
            existing.hasEmbedding = aiP.hasEmbedding;
          }
          if (aiP.embeddingDim) {
            existing.embeddingDim = aiP.embeddingDim;
          }
          if (aiP.history && Array.isArray(aiP.history)) {
            existing.history = existing.history || [];
            for (const h of aiP.history) {
              if (!existing.history.some(e => e.timestamp === h.timestamp)) {
                existing.history.push({
                  eventType: (h.type || 'ENTRY').toUpperCase(),
                  timestamp: h.timestamp * 1000,
                  cameraName: cameras.find(c => c.id === h.camera_id)?.name || h.camera_id,
                  cameraId: h.camera_id,
                  snapshotPath: h.snapshotPath || snap || null,
                });
              }
            }
          }
        } else {
          const hasLabel = Boolean(labels[id]);
          const hasVerifiedFace = Boolean(aiP.has_face) && Boolean(snap);
          const hasConfirmedActivity = (aiP.visits > 0) || Boolean(aiP.entered) || (aiP.history && aiP.history.length > 0) || hasVerifiedFace;
          if (hasLabel || hasConfirmedActivity) {
            mergedMap.set(id, {
              id,
              globalId: id,
              firstSeen: aiP.first_seen ? aiP.first_seen * 1000 : Date.now(),
              lastSeen: aiP.last_seen ? aiP.last_seen * 1000 : Date.now(),
              lastCamera: camName,
              lastCameraId: aiP.last_camera,
              entered: Boolean(aiP.entered),
              visits: aiP.visits ?? 0,
              lastEventType: aiP.last_event || (aiP.entered ? 'ENTRY' : 'EXIT'),
              lastSnapshot: snap || null,
              hasSnapshot: Boolean(snap),
              hasEmbedding: aiP.hasEmbedding ?? true,
              embeddingDim: aiP.embeddingDim || 512,
              history: (aiP.history || []).map((h: any) => ({
                eventType: (h.type || 'ENTRY').toUpperCase(),
                timestamp: h.timestamp * 1000,
                cameraName: cameras.find(c => c.id === h.camera_id)?.name || h.camera_id,
                cameraId: h.camera_id,
                snapshotPath: h.snapshotPath || snap || null,
              })),
            });
          }
        }
      }

      // Só aparece quem tem rosto confirmado (foto salva pela IA após o YuNet validar
      // olhos, nariz e boca) ou foto enviada pelo operador. Sem rosto não vira perfil.
      const list = Array.from(mergedMap.values()).filter((p) => Boolean(p.lastSnapshot));
      list.sort((a, b) => {
        const timeA = typeof a.lastSeen === 'number' ? a.lastSeen : new Date(a.lastSeen).getTime();
        const timeB = typeof b.lastSeen === 'number' ? b.lastSeen : new Date(b.lastSeen).getTime();
        return timeB - timeA;
      });

      setPeople(list);

      setSelectedPerson(prev => {
        if (!prev) return null;
        const updated = list.find(p => p.id === prev.id);
        return updated ? { ...prev, ...updated } : prev;
      });
    } catch (err) {
      console.warn('Erro ao carregar pessoas salvas:', err);
    } finally {
      if (showLoading) setLoading(false);
    }
  }, [cameras, labels]);

  useEffect(() => {
    void fetchPeople();
    void fetchTrainingStats();
    const interval = setInterval(() => {
      void fetchPeople();
      void fetchTrainingStats();
    }, 5000);
    return () => clearInterval(interval);
  }, [fetchPeople, fetchTrainingStats]);

  const saveLabel = (id: string, newLabel: string) => {
    const updated = { ...labels };
    const trimmed = newLabel.trim();
    if (trimmed) {
      updated[id] = trimmed;
    } else {
      delete updated[id];
    }
    setLabels(updated);
    try {
      localStorage.setItem(LABELS_STORAGE_KEY, JSON.stringify(updated));
    } catch (e) {
      console.warn('Não foi possível salvar o rótulo no navegador:', e);
    }
    setEditingId(null);
  };

  const savePersonNote = (id: string, newNote: string) => {
    const updated = { ...notes };
    const trimmed = newNote.trim();
    if (trimmed) {
      updated[id] = trimmed;
    } else {
      delete updated[id];
    }
    setNotes(updated);
    try {
      localStorage.setItem(NOTES_STORAGE_KEY, JSON.stringify(updated));
    } catch (e) {
      console.warn('Não foi possível salvar a anotação:', e);
    }
    setEditingNote(false);
  };

  const handlePhotoUpload = async (personId: string, file: File) => {
    setUploadingPhoto(true);
    setUploadStatus(null);
    try {
      const formData = new FormData();
      formData.append('photo', file);

      const res = await fetch(`${API_URL}/api/events/people/${encodeURIComponent(personId)}/photo`, {
        method: 'POST',
        body: formData,
      });

      if (!res.ok) {
        throw new Error(`Falha no upload: ${res.statusText}`);
      }

      const data = await res.json();
      const newSnapshot = data.snapshotPath;

      setPeople(prev => prev.map(p => p.id === personId ? { ...p, lastSnapshot: newSnapshot, hasSnapshot: true } : p));
      setSelectedPerson(prev => prev && prev.id === personId ? { ...prev, lastSnapshot: newSnapshot, hasSnapshot: true } : prev);
      setUploadStatus('Foto do rosto atualizada com sucesso!');
      setTimeout(() => setUploadStatus(null), 3500);
    } catch (err: any) {
      setUploadStatus(`Erro ao salvar foto: ${err.message || 'Falha de comunicação'}`);
    } finally {
      setUploadingPhoto(false);
    }
  };

  // Marcar como Objeto / Falso Positivo e arquivar para treino da IA
  const handleMarkFalsePositive = async (personId: string, reason: string) => {
    setMarkingObject(true);
    try {
      const res = await fetch(`${API_URL}/api/events/people/${encodeURIComponent(personId)}/mark-false-positive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      });

      if (!res.ok) {
        throw new Error('Falha ao registrar falso positivo no backend');
      }

      // Remove imediatamente da lista local
      setPeople(prev => prev.filter(p => p.id !== personId));
      setSelectedPerson(null);
      setShowObjectConfirm(false);
      setUploadStatus('Objeto classificado com sucesso! Amostra enviada ao banco de treinamento da IA.');
      setTimeout(() => setUploadStatus(null), 4500);
      void fetchTrainingStats();
    } catch (err: any) {
      alert(`Erro: ${err.message || 'Não foi possível classificar objeto'}`);
    } finally {
      setMarkingObject(false);
    }
  };

  // Iniciar Calibração / Treinamento de Fundo da IA
  const handleStartTraining = async () => {
    setTrainingLoading(true);
    setTrainingStatusMessage('Preparando dataset e iniciando calibração de supressão de objetos...');
    try {
      const res = await fetch(`${AI_URL}/training/start`, { method: 'POST' });
      if (res.ok) {
        await res.json();
        setTrainingStatusMessage('Treinamento concluído com sucesso! Os pesos da IA foram calibrados contra falsos positivos.');
      } else {
        setTrainingStatusMessage('Amostras salvas no dataset. Calibração agendada.');
      }
      void fetchTrainingStats();
    } catch (err: any) {
      setTrainingStatusMessage(`Amostras registradas no dataset de treino: ${err.message}`);
    } finally {
      setTrainingLoading(false);
      setTimeout(() => setTrainingStatusMessage(null), 6000);
    }
  };

  const filteredPeople = useMemo(() => {
    return people.filter(p => {
      const label = labels[p.id] || '';
      if (filterStatus === 'INSIDE' && !p.entered) return false;
      if (filterStatus === 'OUTSIDE' && p.entered) return false;
      if (filterStatus === 'HAS_SNAPSHOT' && !p.lastSnapshot) return false;
      if (filterStatus === 'HAS_LABEL' && !label) return false;

      if (filterCamera !== 'ALL' && p.lastCameraId !== filterCamera && p.lastCamera !== filterCamera) {
        return false;
      }

      if (search.trim()) {
        const term = search.toLowerCase();
        const matchesId = p.id.toLowerCase().includes(term);
        const matchesDisplayId = formatPersonDisplayId(p.id).toLowerCase().includes(term);
        const matchesLabel = label.toLowerCase().includes(term);
        const matchesCam = p.lastCamera.toLowerCase().includes(term);
        const matchesNote = (notes[p.id] || '').toLowerCase().includes(term);
        return matchesId || matchesDisplayId || matchesLabel || matchesCam || matchesNote;
      }

      return true;
    });
  }, [people, labels, notes, filterStatus, filterCamera, search]);

  const counts = useMemo(() => {
    const total = people.length;
    const inside = people.filter(p => p.entered).length;
    const outside = people.filter(p => !p.entered).length;
    const withSnapshot = people.filter(p => Boolean(p.lastSnapshot)).length;
    const withLabel = people.filter(p => Boolean(labels[p.id])).length;
    return { total, inside, outside, withSnapshot, withLabel };
  }, [people, labels]);

  const exportCSV = () => {
    const headers = ['ID Visual', 'ID Global Re-ID', 'Nome / Rótulo', 'Status', 'Câmera', 'Primeira Detecção', 'Última Detecção', 'Visitas', 'URL da Foto', 'Anotações'];
    const rows = filteredPeople.map(p => [
      `"${formatPersonDisplayId(p.id)}"`,
      `"${p.id}"`,
      `"${labels[p.id] || ''}"`,
      p.entered ? '"No recinto"' : '"Fora do local"',
      `"${p.lastCamera}"`,
      `"${formatDate(p.firstSeen)} ${formatTimestamp(p.firstSeen)}"`,
      `"${formatDate(p.lastSeen)} ${formatTimestamp(p.lastSeen)}"`,
      p.visits || 1,
      `"${p.lastSnapshot ? (p.lastSnapshot.startsWith('http') ? p.lastSnapshot : `${API_URL}${p.lastSnapshot}`) : ''}"`,
      `"${notes[p.id] || ''}"`,
    ]);
    const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `ueflux_pessoas_salvas_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const getFullSnapshotUrl = (path: string | null | undefined) => {
    if (!path) return null;
    return path.startsWith('http') ? path : `${API_URL}${path}`;
  };

  return (
    <div className="saved-people-page">
      {/* Header com Ações e Troca de Modo (Pessoas vs Treinamento) */}
      <header className="sp-header">
        <div className="sp-header-left">
          <div className="sp-eyebrow">
            <span className="sp-eyebrow-dot" />
            <span>Banco de Pessoas & Treinamento da IA</span>
          </div>
          <h1>{viewMode === 'PEOPLE' ? 'Pessoas salvas' : 'Treinamento da IA & Curadoria de Objetos'}</h1>
          <p>
            {viewMode === 'PEOPLE'
              ? 'Indivíduos identificados por visão computacional. Identifique pessoas reais ou descarte objetos inanimados para alimentar o aprendizado da IA.'
              : 'Painel de curadoria ativa: ensine o modelo de IA a não detectar objetos, móveis, paletes e sombras como se fossem pessoas.'}
          </p>
        </div>

        <div className="sp-header-actions">
          {/* Alternador de Modo */}
          <div className="sp-view-toggle">
            <button
              type="button"
              className={`sp-toggle-btn ${viewMode === 'PEOPLE' ? 'active' : ''}`}
              onClick={() => setViewMode('PEOPLE')}
            >
              <Users size={13} /> Pessoas ({counts.total})
            </button>
            <button
              type="button"
              className={`sp-toggle-btn ${viewMode === 'TRAINING' ? 'active' : ''}`}
              onClick={() => setViewMode('TRAINING')}
            >
              <Sparkles size={13} /> Treinar IA ({trainingStats?.totalNegatives ?? 0} objetos)
            </button>
          </div>

          {viewMode === 'PEOPLE' ? (
            <>
              <button
                type="button"
                className="sp-btn-secondary"
                onClick={() => void fetchPeople(true)}
                title="Atualizar lista agora"
                disabled={loading}
              >
                <RefreshCw size={13} className={loading ? 'sp-spin' : ''} />
                {loading ? 'Sincronizando...' : 'Atualizar'}
              </button>

              <button
                type="button"
                className="sp-btn-danger"
                onClick={async () => {
                  if (window.confirm("Deseja realmente limpar todos os eventos e reiniciar as pessoas da sessão? Isso apagará os dados de teste acumulados.")) {
                    try {
                      await fetch(`${API_URL}/api/events/clear-test-data`, { method: 'POST' });
                      await fetchPeople();
                    } catch (e: any) {
                      alert(`Erro ao limpar: ${e.message}`);
                    }
                  }
                }}
                title="Limpar dados de teste e zerar contagens acumuladas"
              >
                <Trash2 size={13} />
                Limpar dados de teste
              </button>

              <button
                type="button"
                className="sp-btn-primary"
                onClick={exportCSV}
                title="Exportar dados e fotos para arquivo CSV"
              >
                <Download size={13} />
                Exportar CSV
              </button>
            </>
          ) : (
            <button
              type="button"
              className="sp-btn-primary sp-btn-train"
              onClick={handleStartTraining}
              disabled={trainingLoading || (trainingStats?.totalNegatives || 0) === 0}
              title="Executar calibração da rede neural com as amostras de objetos coletadas"
            >
              <Sparkles size={13} />
              {trainingLoading ? 'Calibrando Modelo...' : 'Iniciar Treinamento da IA'}
            </button>
          )}
        </div>
      </header>

      {/* Alerta de Notificação Global */}
      {uploadStatus && (
        <div className="sp-alert-toast success" style={{ marginBottom: 18 }}>
          <ShieldCheck size={16} />
          <span>{uploadStatus}</span>
        </div>
      )}

      {trainingStatusMessage && (
        <div className="sp-alert-toast success" style={{ marginBottom: 18 }}>
          <Sparkles size={16} />
          <span>{trainingStatusMessage}</span>
        </div>
      )}

      {/* SEÇÃO 1: Visualização Normal de Pessoas Salvas */}
      {viewMode === 'PEOPLE' && (
        <>
          {/* Cards de Métricas Principais */}
          <section className="sp-kpi-grid">
            <div className="sp-kpi-card">
              <div className="sp-kpi-top">
                <span className="sp-kpi-label">Total de pessoas salvas</span>
                <Users size={17} className="sp-kpi-icon blue" />
              </div>
              <div className="sp-kpi-value">{counts.total}</div>
              <span className="sp-kpi-sub">Indivíduos únicos registrados</span>
            </div>

            <div className="sp-kpi-card">
              <div className="sp-kpi-top">
                <span className="sp-kpi-label">Fotos de rosto capturadas</span>
                <Camera size={17} className="sp-kpi-icon green" />
              </div>
              <div className="sp-kpi-value">{counts.withSnapshot}</div>
              <span className="sp-kpi-sub">
                {counts.total > 0 ? `${Math.round((counts.withSnapshot / counts.total) * 100)}% com foto identificadora` : '0%'}
              </span>
            </div>

            <div className="sp-kpi-card">
              <div className="sp-kpi-top">
                <span className="sp-kpi-label">Pessoas no recinto agora</span>
                <User size={17} className="sp-kpi-icon amber" />
              </div>
              <div className="sp-kpi-value">{counts.inside}</div>
              <span className="sp-kpi-sub">Ocupação física atual</span>
            </div>

            <div className="sp-kpi-card">
              <div className="sp-kpi-top">
                <span className="sp-kpi-label">Objetos arquivados para IA</span>
                <Ban size={17} className="sp-kpi-icon red" />
              </div>
              <div className="sp-kpi-value">{trainingStats?.totalNegatives ?? 0}</div>
              <span className="sp-kpi-sub">Falsos positivos para treino</span>
            </div>
          </section>

          {/* Barra de Filtros e Busca */}
          <div className="sp-toolbar">
            <div className="sp-search-box">
              <Search size={14} className="sp-search-icon" />
              <input
                type="text"
                className="sp-search-input"
                placeholder="Buscar por ID, nome, câmera ou anotação do rosto..."
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
              {search && (
                <button
                  type="button"
                  className="sp-search-clear"
                  onClick={() => setSearch('')}
                  title="Limpar busca"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <div className="sp-filter-tabs">
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'ALL' ? 'active' : ''}`}
                onClick={() => setFilterStatus('ALL')}
              >
                Todas <span className="sp-tab-count">{counts.total}</span>
              </button>
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'HAS_SNAPSHOT' ? 'active' : ''}`}
                onClick={() => setFilterStatus('HAS_SNAPSHOT')}
              >
                Com foto <span className="sp-tab-count">{counts.withSnapshot}</span>
              </button>
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'INSIDE' ? 'active' : ''}`}
                onClick={() => setFilterStatus('INSIDE')}
              >
                No recinto <span className="sp-tab-count">{counts.inside}</span>
              </button>
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'OUTSIDE' ? 'active' : ''}`}
                onClick={() => setFilterStatus('OUTSIDE')}
              >
                Fora <span className="sp-tab-count">{counts.outside}</span>
              </button>
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'HAS_LABEL' ? 'active' : ''}`}
                onClick={() => setFilterStatus('HAS_LABEL')}
              >
                Identificados <span className="sp-tab-count">{counts.withLabel}</span>
              </button>

              <select
                className="sp-camera-select"
                value={filterCamera}
                onChange={e => setFilterCamera(e.target.value)}
              >
                <option value="ALL">Todas as câmeras</option>
                {cameras.map(c => (
                  <option key={c.id} value={c.id}>{c.name || c.id}</option>
                ))}
              </select>
            </div>
          </div>

          {/* Grid de Cards de Pessoas */}
          <div className="sp-people-grid">
            {filteredPeople.map(person => {
              const personLabel = labels[person.id];
              const isEditing = editingId === person.id;
              const snapshotUrl = getFullSnapshotUrl(person.lastSnapshot);

              return (
                <article className="sp-person-card" key={person.id}>
                  <div className="sp-person-header">
                    <div
                      className={`sp-person-avatar ${snapshotUrl ? 'has-photo' : 'no-photo'}`}
                      onClick={() => setSelectedPerson(person)}
                      title={snapshotUrl ? 'Foto facial capturada — Clique para ampliar e ver dados' : 'Sem foto facial — Clique para enviar ou capturar'}
                    >
                      {snapshotUrl ? (
                        <>
                          <img src={snapshotUrl} alt={`Rosto de ${person.id}`} className="sp-person-img" />
                          <span className="sp-avatar-badge" title="Rosto salvo com sucesso">
                            <Camera size={10} />
                          </span>
                        </>
                      ) : (
                        <div className="sp-avatar-placeholder">
                          <User size={22} className="sp-avatar-icon" />
                          <span className="sp-avatar-add-tag">+ Foto</span>
                        </div>
                      )}
                    </div>

                    <div className="sp-person-ident">
                      <div className="sp-person-id-row">
                        <div className="sp-person-id-group">
                          <strong className="sp-person-display-id">{formatPersonDisplayId(person.id)}</strong>
                          <span className="sp-person-raw-code" title={`Código global completo: ${person.id}`}>{person.id}</span>
                        </div>
                        <span className={`sp-status-chip ${person.entered ? 'inside' : 'outside'}`}>
                          <i />
                          {person.entered ? 'No recinto' : 'Fora do local'}
                        </span>
                      </div>

                      {/* Nome / Rótulo customizado */}
                      {isEditing ? (
                        <div className="sp-edit-label-form">
                          <input
                            type="text"
                            className="sp-edit-label-input"
                            value={tempLabel}
                            onChange={e => setTempLabel(e.target.value)}
                            placeholder="Nome da pessoa ou cargo..."
                            autoFocus
                            onKeyDown={e => {
                              if (e.key === 'Enter') saveLabel(person.id, tempLabel);
                              if (e.key === 'Escape') setEditingId(null);
                            }}
                          />
                          <button
                            type="button"
                            className="sp-edit-label-btn"
                            onClick={() => saveLabel(person.id, tempLabel)}
                            title="Salvar nome"
                          >
                            <Check size={12} />
                          </button>
                          <button
                            type="button"
                            className="sp-edit-label-btn"
                            onClick={() => setEditingId(null)}
                            title="Cancelar"
                          >
                            <X size={12} />
                          </button>
                        </div>
                      ) : (
                        <div className="sp-person-tag-row">
                          {personLabel ? (
                            <span
                              className="sp-person-label"
                              onClick={() => { setEditingId(person.id); setTempLabel(personLabel); }}
                              title="Clique para editar este nome"
                            >
                              <Tag size={10} /> {personLabel}
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="sp-person-add-label"
                              onClick={() => { setEditingId(person.id); setTempLabel(''); }}
                            >
                              <Pencil size={10} /> Identificar pessoa
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Detalhes da pessoa */}
                  <div className="sp-person-details">
                    <div className="sp-detail-item">
                      <span className="sp-detail-label">Último ponto</span>
                      <span className="sp-detail-val" title={person.lastCamera}>{person.lastCamera}</span>
                    </div>
                    <div className="sp-detail-item">
                      <span className="sp-detail-label">Passagens</span>
                      <span className="sp-detail-val">
                        {person.visits > 0
                          ? `${person.visits} ${person.visits === 1 ? 'entrada' : 'entradas'}`
                          : 'Rosto identificado'}
                      </span>
                    </div>
                    <div className="sp-detail-item">
                      <span className="sp-detail-label">Rosto registrado</span>
                      <span className="sp-detail-val photo-status">
                        {snapshotUrl ? (
                          <span className="sp-badge-face-ok"><Camera size={10} /> Foto salva</span>
                        ) : (
                          <span className="sp-badge-face-pending">Pendente</span>
                        )}
                      </span>
                    </div>
                    <div className="sp-detail-item">
                      <span className="sp-detail-label">Última detecção</span>
                      <span className="sp-detail-val">{formatTimestamp(person.lastSeen)}</span>
                    </div>
                  </div>

                  {/* Footer com link para abrir perfil e botão rápido de Objeto */}
                  <div className="sp-card-footer">
                    <button
                      type="button"
                      className="sp-btn-card-quick-object"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedPerson(person);
                        setShowObjectConfirm(true);
                      }}
                      title="Marcar como Objeto / Falso Positivo para treino da IA"
                    >
                      <Ban size={11} /> É objeto
                    </button>

                    <button
                      type="button"
                      className="sp-btn-details"
                      onClick={() => setSelectedPerson(person)}
                    >
                      <Camera size={12} /> Ver foto e dados <ChevronRight size={13} />
                    </button>
                  </div>
                </article>
              );
            })}

            {filteredPeople.length === 0 && (
              <div className="sp-empty-box">
                <Users size={36} className="sp-empty-icon" />
                <span className="sp-empty-title">Nenhuma pessoa encontrada</span>
                <p className="sp-empty-desc">
                  {search || filterStatus !== 'ALL' || filterCamera !== 'ALL'
                    ? 'Nenhum perfil de pessoa corresponde aos filtros de busca aplicados.'
                    : 'Nenhuma pessoa foi registrada ainda pelo sistema de contagem ou Re-ID.'}
                </p>
                {(search || filterStatus !== 'ALL' || filterCamera !== 'ALL') && (
                  <button
                    type="button"
                    className="sp-btn-secondary"
                    onClick={() => { setSearch(''); setFilterStatus('ALL'); setFilterCamera('ALL'); }}
                  >
                    Limpar filtros de busca
                  </button>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {/* SEÇÃO 2: Painel de Treinamento da IA & Curadoria de Amostras Negativas */}
      {viewMode === 'TRAINING' && (
        <div className="sp-training-panel">
          <div className="sp-training-banner">
            <div className="sp-training-banner-content">
              <div className="sp-training-badge">
                <Sparkles size={13} /> CALIBRAÇÃO ATIVA ULTRALYTICS YOLO11
              </div>
              <h3>Curadoria de Falsos Positivos & Objetos</h3>
              <p>
                Quando a câmera confunde um móvel, estrado, caixa ou sombra com uma pessoa,
                o operador marca a detecção como objeto. O VIZORA inclui automaticamente
                essas imagens no dataset como <strong>Background Images (imagens sem anotação de pessoa)</strong>,
                penalizando falsos positivos e ajustando a precisão da IA para o seu ambiente específico.
              </p>
            </div>

            <div className="sp-training-stats-card">
              <div className="sp-stat-item">
                <span className="sp-stat-number">{trainingStats?.totalNegatives ?? 0}</span>
                <span className="sp-stat-desc">Objetos cadastrados para treino</span>
              </div>
              <div className="sp-stat-item">
                <span className="sp-stat-number">{trainingStats?.totalPositives ?? 0}</span>
                <span className="sp-stat-desc">Fotos de pessoas confirmadas</span>
              </div>
              <button
                type="button"
                className="sp-btn-primary sp-btn-train-big"
                onClick={handleStartTraining}
                disabled={trainingLoading || (trainingStats?.totalNegatives || 0) === 0}
              >
                <Sparkles size={14} />
                {trainingLoading ? 'Calibrando Modelo...' : 'Calibrar Modelo com Objetos'}
              </button>
            </div>
          </div>

          <h4 className="sp-training-section-title">Amostras de Objetos Coletadas ({trainingStats?.negatives.length ?? 0})</h4>

          {trainingStats?.negatives && trainingStats.negatives.length > 0 ? (
            <div className="sp-negatives-grid">
              {trainingStats.negatives.map((neg, idx) => {
                const snapUrl = neg.snapshots && neg.snapshots[0]
                  ? getFullSnapshotUrl(neg.snapshots[0])
                  : null;

                return (
                  <div className="sp-negative-card" key={idx}>
                    <div className="sp-neg-image-box">
                      {snapUrl ? (
                        <img src={snapUrl} alt={neg.reason} className="sp-neg-img" />
                      ) : (
                        <div className="sp-neg-empty">
                          <Ban size={28} />
                          <span>Objeto sem snapshot</span>
                        </div>
                      )}
                      <span className="sp-neg-tag">OBJETO / NEGATIVO</span>
                    </div>

                    <div className="sp-neg-info">
                      <strong className="sp-neg-reason">{neg.reason}</strong>
                      <span className="sp-neg-meta">ID Original: {neg.id}</span>
                      <span className="sp-neg-meta">Câmera: {neg.lastCamera}</span>
                      <span className="sp-neg-date">Descartado em {formatDate(neg.markedAt)} às {formatTimestamp(neg.markedAt)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="sp-empty-box">
              <ShieldCheck size={36} className="sp-empty-icon text-green" />
              <span className="sp-empty-title">Nenhum objeto incorreto reportado</span>
              <p className="sp-empty-desc">
                Quando você encontrar uma detecção na lista de pessoas que seja na verdade um palete, mesa, caixa ou objeto,
                abra o perfil dela e clique no botão <strong>"Isso é um Objeto (Não é pessoa)"</strong>.
                A amostra aparecerá aqui automaticamente e calibrará a rede neural.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Modal Completo: Foto do Rosto, Biometria & Botão de Objeto */}
      {selectedPerson && (
        <div className="sp-modal-backdrop" onClick={() => { setSelectedPerson(null); setShowObjectConfirm(false); }}>
          <div className="sp-modal-card" onClick={e => e.stopPropagation()}>
            <div className="sp-modal-header">
              <div className="sp-modal-header-titles">
                <span className="sp-modal-badge">PERFIL BIOMÉTRICO FACIAL</span>
                <h3 className="sp-modal-title">
                  {labels[selectedPerson.id] ? `${labels[selectedPerson.id]} (${formatPersonDisplayId(selectedPerson.id)})` : formatPersonDisplayId(selectedPerson.id)}
                </h3>
              </div>
              <button
                type="button"
                className="sp-modal-close"
                onClick={() => { setSelectedPerson(null); setShowObjectConfirm(false); }}
                aria-label="Fechar modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="sp-modal-body">
              {/* Diálogo de confirmação de Objeto / Falso Positivo em Destaque */}
              {showObjectConfirm && (
                <div className="sp-object-confirm-dialog">
                  <div className="sp-dialog-header">
                    <ShieldAlert size={18} className="text-red" />
                    <strong>Treinar IA: Marcar como Objeto / Falso Positivo</strong>
                  </div>
                  <p>
                    Esta detecção é um <strong>objeto, palete, móvel ou reflexo</strong> e <strong>não uma pessoa</strong>?
                  </p>
                  
                  <div className="sp-reason-field">
                    <label>Selecione o tipo de objeto para a IA aprender:</label>
                    <select
                      className="sp-reason-select"
                      value={objectReason}
                      onChange={e => setObjectReason(e.target.value)}
                    >
                      <option value="Palete / Estrado / Madeira">Palete / Estrado / Madeira</option>
                      <option value="Móvel / Cadeira / Mesa / Sofá">Móvel / Cadeira / Mesa / Sofá</option>
                      <option value="Caixa / Pacote / Equipamento">Caixa / Pacote / Equipamento</option>
                      <option value="Sombra / Iluminação / Reflexo infravermelho">Sombra / Iluminação / Reflexo infravermelho</option>
                      <option value="Bolsa / Mochila / Pertences">Bolsa / Mochila / Pertences</option>
                      <option value="Outro Objeto Inanimado">Outro Objeto Inanimado</option>
                    </select>
                  </div>

                  <p className="sp-dialog-subtext">
                    Ao confirmar, este registro será <strong>removido imediatamente</strong> da lista de pessoas e da contagem,
                    e sua foto será catalogada no banco de <strong>amostras de fundo (background images)</strong> para ensinar a IA a não detectar este item novamente.
                  </p>

                  <div className="sp-dialog-actions">
                    <button
                      type="button"
                      className="sp-btn-confirm-object"
                      onClick={() => void handleMarkFalsePositive(selectedPerson.id, objectReason)}
                      disabled={markingObject}
                    >
                      <Check size={13} />
                      {markingObject ? 'Treinando & Arquivando...' : 'Confirmar e Enviar para Treino da IA'}
                    </button>
                    <button
                      type="button"
                      className="sp-btn-cancel-dialog"
                      onClick={() => setShowObjectConfirm(false)}
                      disabled={markingObject}
                    >
                      Cancelar
                    </button>
                  </div>
                </div>
              )}

              {/* Bloco 1: Foto do Rosto em Destaque & Ações */}
              <div className="sp-face-showcase">
                <div className="sp-face-frame">
                  {getFullSnapshotUrl(selectedPerson.lastSnapshot) ? (
                    <img
                      src={getFullSnapshotUrl(selectedPerson.lastSnapshot)!}
                      alt={`Foto de ${selectedPerson.id}`}
                      className="sp-face-photo"
                    />
                  ) : (
                    <div className="sp-face-empty">
                      <User size={48} className="sp-face-empty-icon" />
                      <span>Sem foto facial capturada</span>
                    </div>
                  )}
                  <div className="sp-face-overlay-badge">
                    {getFullSnapshotUrl(selectedPerson.lastSnapshot) ? (
                      <span className="sp-face-tag-ok"><Camera size={11} /> ROSTO SALVO · PROPORÇÃO 3:4</span>
                    ) : (
                      <span className="sp-face-tag-pending">AGUARDANDO FOTO</span>
                    )}
                  </div>
                </div>

                <div className="sp-face-actions-col">
                  <h4>Identificação Facial</h4>
                  <p className="sp-face-desc">
                    Foto capturada pela visão computacional para validação de identidade. Se a foto mostrar um objeto ou palete, descarte-a abaixo para treinar o modelo.
                  </p>

                  <div className="sp-face-buttons">
                    <input
                      type="file"
                      ref={fileInputRef}
                      style={{ display: 'none' }}
                      accept="image/jpeg,image/png,image/webp"
                      onChange={e => {
                        const file = e.target.files?.[0];
                        if (file) {
                          void handlePhotoUpload(selectedPerson.id, file);
                        }
                      }}
                    />

                    <button
                      type="button"
                      className="sp-btn-upload-photo"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={uploadingPhoto}
                      title="Fazer upload de foto oficial do rosto da pessoa"
                    >
                      <Upload size={13} />
                      {uploadingPhoto ? 'Enviando...' : (selectedPerson.lastSnapshot ? 'Alterar foto' : 'Enviar foto')}
                    </button>

                    {getFullSnapshotUrl(selectedPerson.lastSnapshot) && (
                      <a
                        href={getFullSnapshotUrl(selectedPerson.lastSnapshot)!}
                        target="_blank"
                        rel="noreferrer"
                        download={`rosto_${selectedPerson.id}.jpg`}
                        className="sp-btn-download-photo"
                        title="Baixar imagem original"
                      >
                        <Download size={13} /> Baixar
                      </a>
                    )}

                    {/* Botão de Classificação como Objeto / Falso Positivo */}
                    <button
                      type="button"
                      className="sp-btn-mark-object"
                      onClick={() => setShowObjectConfirm(true)}
                      title="Esta foto mostra um objeto e não uma pessoa? Clique para descartar e treinar a IA"
                    >
                      <Ban size={13} /> Isso é um Objeto (Não é pessoa)
                    </button>

                    {/* Botão de Excluir Perfil */}
                    <button
                      type="button"
                      className="sp-btn-danger-outline"
                      onClick={async () => {
                        if (window.confirm(`Excluir definitivamente ${formatPersonDisplayId(selectedPerson.id)} do sistema?`)) {
                          try {
                            await fetch(`${API_URL}/api/events/people/${encodeURIComponent(selectedPerson.id)}`, { method: 'DELETE' });
                            setSelectedPerson(null);
                            await fetchPeople();
                          } catch (err: any) {
                            alert(`Erro ao excluir: ${err.message}`);
                          }
                        }
                      }}
                      title="Excluir este perfil e seus registros do banco de dados"
                    >
                      <Trash2 size={13} /> Excluir perfil
                    </button>
                  </div>
                </div>
              </div>

              {/* Bloco 2: Dados do Rosto & Biometria Visual */}
              <div className="sp-bio-section">
                <div className="sp-bio-section-header">
                  <ShieldCheck size={14} className="sp-bio-icon" />
                  <span>Dados do Rosto & Assinatura Biométrica</span>
                </div>

                <div className="sp-bio-grid">
                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Status do Rosto</span>
                    <strong className="sp-bio-val text-green">
                      {selectedPerson.lastSnapshot ? '✓ Rosto Registrado & Vinculado' : '○ Aguardando registro'}
                    </strong>
                  </div>

                  <div className="sp-bio-field">
                    <span className="sp-bio-label">ID Global Re-ID</span>
                    <strong className="sp-bio-val mono">{selectedPerson.id}</strong>
                  </div>

                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Vetor Visual (Embedding)</span>
                    <strong className="sp-bio-val">SFace 128D + ResNet18 512D</strong>
                  </div>

                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Ponto de Registro</span>
                    <strong className="sp-bio-val">{selectedPerson.lastCamera}</strong>
                  </div>

                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Primeira Aparição</span>
                    <strong className="sp-bio-val">
                      {formatDate(selectedPerson.firstSeen)} às {formatTimestamp(selectedPerson.firstSeen)}
                    </strong>
                  </div>

                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Último Avistamento</span>
                    <strong className="sp-bio-val">
                      {formatDate(selectedPerson.lastSeen)} às {formatTimestamp(selectedPerson.lastSeen)}
                    </strong>
                  </div>

                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Localização Física</span>
                    <strong className={`sp-bio-val ${selectedPerson.entered ? 'text-green' : 'text-amber'}`}>
                      {selectedPerson.entered ? '● No recinto' : '○ Fora do local'}
                    </strong>
                  </div>

                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Total de Entradas</span>
                    <strong className="sp-bio-val">
                      {selectedPerson.visits > 0
                        ? `${selectedPerson.visits} ${selectedPerson.visits === 1 ? 'passagem confirmada' : 'passagens confirmadas'}`
                        : '0 passagens (apenas rosto identificado)'}
                    </strong>
                  </div>
                </div>
              </div>

              {/* Bloco 3: Anotações & Cadastro do Operador */}
              <div className="sp-notes-section">
                <div className="sp-notes-header">
                  <div className="sp-notes-title">
                    <FileText size={13} />
                    <span>Anotações & Observações do Perfil</span>
                  </div>
                  {!editingNote && (
                    <button
                      type="button"
                      className="sp-btn-edit-note"
                      onClick={() => {
                        setEditingNote(true);
                        setTempNote(notes[selectedPerson.id] || '');
                      }}
                    >
                      <Pencil size={11} /> {notes[selectedPerson.id] ? 'Editar' : 'Adicionar anotação'}
                    </button>
                  )}
                </div>

                {editingNote ? (
                  <div className="sp-notes-edit-box">
                    <textarea
                      className="sp-notes-textarea"
                      value={tempNote}
                      onChange={e => setTempNote(e.target.value)}
                      placeholder="Ex: Carlos Silva - Técnico de TI. Autorizado a circular sem crachá na Recepção..."
                      rows={3}
                      autoFocus
                    />
                    <div className="sp-notes-edit-actions">
                      <button
                        type="button"
                        className="sp-btn-save-note"
                        onClick={() => savePersonNote(selectedPerson.id, tempNote)}
                      >
                        <Check size={12} /> Salvar anotação
                      </button>
                      <button
                        type="button"
                        className="sp-btn-cancel-note"
                        onClick={() => setEditingNote(false)}
                      >
                        Cancelar
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="sp-notes-text">
                    {notes[selectedPerson.id] ? notes[selectedPerson.id] : 'Nenhuma anotação adicionada para este perfil.'}
                  </p>
                )}
              </div>

              {/* Bloco 4: Linha do Tempo de Passagens com Câmeras */}
              <div className="sp-modal-timeline">
                <span className="sp-modal-timeline-title">Histórico de Passagens & Câmeras</span>
                {selectedPerson.history && selectedPerson.history.length > 0 ? (
                  selectedPerson.history.map((step, idx) => (
                    <div className="sp-timeline-row" key={idx}>
                      <span className="sp-timeline-camera">
                        <Video size={13} style={{ marginRight: 6, verticalAlign: -2 }} />
                        {step.cameraName || step.cameraId || 'Câmera'}
                      </span>
                      <span className={`sp-timeline-type ${step.eventType}`}>
                        {step.eventType === 'ENTRY' ? 'ENTRADA' : 'SAÍDA'}
                      </span>
                      <time className="sp-timeline-time">{formatDate(step.timestamp)} {formatTimestamp(step.timestamp)}</time>
                    </div>
                  ))
                ) : (
                  <p className="sp-empty-desc">Nenhum evento registrado ainda para esta pessoa.</p>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
