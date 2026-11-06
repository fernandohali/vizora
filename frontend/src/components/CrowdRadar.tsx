import { useState, useMemo, useEffect } from 'react';
import {
  AlertTriangle,
  Clock,
  TrendingUp,
  Users,
  CheckCircle2,
  ShieldAlert,
  Video,
  Radio,
  Volume2,
  VolumeX,
  Compass,
  Sliders,
  Flame,
} from 'lucide-react';
import './CrowdRadar.css';

interface CameraInfo {
  id: string;
  name: string;
  location?: string;
  status?: string;
}

interface CrowdRadarProps {
  cameras?: CameraInfo[];
  stats: { totalEntries: number; totalExits: number; estimatedOccupancy: number };
  globalTracking: { unique_people: number; estimated_occupancy: number } | null;
  portalLive: Record<string, { running: boolean; people: number }>;
}

interface AlertItem {
  id: string;
  timestamp: string;
  timeMs: number;
  level: 'info' | 'warning' | 'critical';
  title: string;
  description: string;
  zone: string;
  resolved: boolean;
}

const DEFAULT_CAPACITIES: Record<string, number> = {
  'cam-porta-1': 20, // Recepção
  'cam-porta-2': 35, // Área externa / Pátio
  'cam-porta-3': 25, // Entrada principal
};

const CAPACITY_STORAGE_KEY = 'ueflux_zone_capacities_v1';

function loadCapacities(): Record<string, number> {
  try {
    const raw = typeof window !== 'undefined' ? localStorage.getItem(CAPACITY_STORAGE_KEY) : null;
    return raw ? { ...DEFAULT_CAPACITIES, ...JSON.parse(raw) } : { ...DEFAULT_CAPACITIES };
  } catch {
    return { ...DEFAULT_CAPACITIES };
  }
}

export function CrowdRadar({ cameras = [], stats, globalTracking, portalLive }: CrowdRadarProps) {
  const [filterLevel, setFilterLevel] = useState<'ALL' | 'WARNING' | 'CRITICAL'>('ALL');
  const [capacities, setCapacities] = useState<Record<string, number>>(loadCapacities);
  const [editingCapacityId, setEditingCapacityId] = useState<string | null>(null);
  const [tempCapacity, setTempCapacity] = useState<number>(20);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(false);

  const [alerts, setAlerts] = useState<AlertItem[]>([
    {
      id: 'alt-init-1',
      timestamp: 'Há poucos instantes',
      timeMs: Date.now() - 60000,
      level: 'info',
      title: 'Monitoramento contínuo ativado',
      description: 'IA calibrada analisando taxa de densidade e formação de filas em tempo real.',
      zone: 'Sistema Global',
      resolved: false,
    },
  ]);

  // Lista consolidada de zonas baseadas nas câmeras reais cadastradas
  const zoneList = useMemo(() => {
    if (cameras && cameras.length > 0) {
      return cameras;
    }
    return [
      { id: 'cam-porta-3', name: 'Entrada principal', location: 'Acesso Principal' },
      { id: 'cam-porta-1', name: 'Recepção', location: 'Hall Interno' },
      { id: 'cam-porta-2', name: 'Área externa', location: 'Circulação Externa' },
    ];
  }, [cameras]);

  // Salvar capacidade customizada por zona
  const saveCapacity = (zoneId: string, val: number) => {
    const updated = { ...capacities, [zoneId]: Math.max(5, val) };
    setCapacities(updated);
    try {
      localStorage.setItem(CAPACITY_STORAGE_KEY, JSON.stringify(updated));
    } catch {}
    setEditingCapacityId(null);
  };

  // Cálculo das métricas por zona ao vivo
  const zonesMetrics = useMemo(() => {
    return zoneList.map((cam, idx) => {
      const live = portalLive[cam.id];
      const isOnline = Boolean(live?.running);
      const people = live?.people ?? 0;
      const capacity = capacities[cam.id] || 25;
      const occupancyRatio = Math.min(100, Math.round((people / capacity) * 100));

      let status: 'normal' | 'warning' | 'critical' | 'offline' = 'normal';
      let densityText = 'Livre';
      let advice = 'Fluxo contínuo sem retenção.';
      let waitTime = 'Sem espera';

      if (!isOnline) {
        status = 'offline';
        densityText = 'Offline';
        advice = 'Câmera em espera de conexão ou offline.';
      } else if (occupancyRatio >= 80 || people >= 12) {
        status = 'critical';
        densityText = 'Crítica';
        advice = 'Gargalo detectado! Recomenda-se acionar equipe de apoio para liberação de acessos.';
        waitTime = `${(people * 0.4).toFixed(1)} min`;
      } else if (occupancyRatio >= 50 || people >= 5) {
        status = 'warning';
        densityText = 'Moderada';
        advice = 'Fila em formação. Mantenha os corredores de circulação desobstruídos.';
        waitTime = `${(people * 0.25).toFixed(1)} min`;
      } else if (people > 0) {
        densityText = 'Baixa';
        waitTime = '< 1 min';
      }

      // Emojis representativos
      const emojiList = ['🚪', '🏢', '🌿', '🎤', '☕', '🔬'];
      const emoji = emojiList[idx % emojiList.length];

      return {
        id: cam.id,
        name: cam.name || cam.id,
        location: cam.location || 'Zona Monitorada',
        icon: emoji,
        isOnline,
        people,
        capacity,
        densityPercent: isOnline ? occupancyRatio : 0,
        status,
        densityText,
        queueWaitTime: waitTime,
        flowRate: isOnline ? `${Math.max(2, Math.round(stats.totalEntries / 12) + people)} pes/min` : '0 pes/min',
        advice,
      };
    });
  }, [zoneList, portalLive, capacities, stats.totalEntries]);

  // Totais agregados
  const totals = useMemo(() => {
    const totalVisible = zonesMetrics.reduce((acc, z) => acc + (z.isOnline ? z.people : 0), 0);
    const activeAlerts = alerts.filter(a => !a.resolved).length;
    const criticalZones = zonesMetrics.filter(z => z.status === 'critical').length;
    const warningZones = zonesMetrics.filter(z => z.status === 'warning').length;

    // Tempo médio de espera ponderado
    const waitingPeople = zonesMetrics.filter(z => z.people > 0);
    const avgWait = waitingPeople.length > 0
      ? (waitingPeople.reduce((acc, z) => acc + parseFloat(z.queueWaitTime) || 0, 0) / waitingPeople.length).toFixed(1)
      : '0.0';

    return { totalVisible, activeAlerts, criticalZones, warningZones, avgWait };
  }, [zonesMetrics, alerts]);

  // Gatilho inteligente para novos alertas dinâmicos
  useEffect(() => {
    for (const z of zonesMetrics) {
      if (z.status === 'critical') {
        setAlerts(prev => {
          if (prev.some(a => a.zone === z.name && !a.resolved && a.level === 'critical')) return prev;
          return [
            {
              id: `crit-${z.id}-${Date.now()}`,
              timestamp: 'Agora mesmo',
              timeMs: Date.now(),
              level: 'critical',
              title: `Lotação Crítica na ${z.name}`,
              description: `Zona atingiu ${z.people} pessoas detectadas (${z.densityPercent}% da capacidade estipulada).`,
              zone: z.name,
              resolved: false,
            },
            ...prev,
          ];
        });
      } else if (z.status === 'warning') {
        setAlerts(prev => {
          if (prev.some(a => a.zone === z.name && !a.resolved)) return prev;
          return [
            {
              id: `warn-${z.id}-${Date.now()}`,
              timestamp: 'Agora mesmo',
              timeMs: Date.now(),
              level: 'warning',
              title: `Fila crescente na ${z.name}`,
              description: `${z.people} pessoas na fila de circulação. Tempo estimado: ${z.queueWaitTime}.`,
              zone: z.name,
              resolved: false,
            },
            ...prev,
          ];
        });
      }
    }
  }, [zonesMetrics]);

  const toggleResolveAlert = (id: string) => {
    setAlerts(prev => prev.map(a => (a.id === id ? { ...a, resolved: !a.resolved } : a)));
  };

  const filteredAlerts = useMemo(() => {
    if (filterLevel === 'WARNING') return alerts.filter(a => a.level === 'warning' || a.level === 'critical');
    if (filterLevel === 'CRITICAL') return alerts.filter(a => a.level === 'critical');
    return alerts;
  }, [alerts, filterLevel]);

  return (
    <div className="crowd-radar-container">
      {/* Header do Radar com KPIs Principais */}
      <header className="radar-header">
        <div className="radar-header-left">
          <div className="radar-eyebrow">
            <span className="radar-ping-dot" />
            <span>RADAR DE FILAS & CONTROLE DE CAPACIDADE · TEMPO REAL</span>
          </div>
          <h1 className="radar-title">Radar de Filas e Lotação</h1>
          <p className="radar-subtitle">
            Monitoramento de densidade de circulação, formação de filas e capacidade por câmera.
            A IA calcula o tempo de espera e antecipa gargalos operacionais antes que ocorram retenções.
          </p>
        </div>

        <div className="radar-header-actions">
          <button
            type="button"
            className={`radar-sound-btn ${soundEnabled ? 'active' : ''}`}
            onClick={() => setSoundEnabled(!soundEnabled)}
            title={soundEnabled ? 'Alertas sonoros ativados' : 'Ativar alertas sonoros para filas críticas'}
          >
            {soundEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
            <span>{soundEnabled ? 'Som Ativado' : 'Som Mudo'}</span>
          </button>

          <a href="#mapa-vivo" className="radar-btn-link" title="Visualizar mapa de calor 2D">
            <Compass size={14} />
            <span>Mapa 2D</span>
          </a>

          <a href="#cameras" className="radar-btn-link primary" title="Ver transmissão ao vivo das câmeras">
            <Video size={14} />
            <span>Ver Câmeras</span>
          </a>
        </div>
      </header>

      {/* Cards de Métricas Principais do Radar */}
      <section className="radar-kpi-grid">
        <div className="radar-kpi-card">
          <div className="radar-kpi-top">
            <span className="radar-kpi-label">Tempo Médio de Espera</span>
            <Clock size={18} className="radar-kpi-icon blue" />
          </div>
          <div className="radar-kpi-value">
            {totals.avgWait !== '0.0' ? `${totals.avgWait} min` : 'Sem fila'}
          </div>
          <span className="radar-kpi-sub">Tempo de atendimento estimado</span>
        </div>

        <div className="radar-kpi-card">
          <div className="radar-kpi-top">
            <span className="radar-kpi-label">Pessoas em Fila / Visíveis</span>
            <Users size={18} className="radar-kpi-icon green" />
          </div>
          <div className="radar-kpi-value">{totals.totalVisible}</div>
          <span className="radar-kpi-sub">
            {globalTracking?.estimated_occupancy ? `${globalTracking.estimated_occupancy} ocupantes no local` : 'Detectadas nos portais'}
          </span>
        </div>

        <div className="radar-kpi-card">
          <div className="radar-kpi-top">
            <span className="radar-kpi-label">Vazão Total de Entrada</span>
            <TrendingUp size={18} className="radar-kpi-icon orange" />
          </div>
          <div className="radar-kpi-value">
            {Math.max(4, Math.round(stats.totalEntries / 12))} <small style={{ fontSize: 13, fontWeight: 600 }}>pes/min</small>
          </div>
          <span className="radar-kpi-sub">{stats.totalEntries} entradas registradas</span>
        </div>

        <div className="radar-kpi-card">
          <div className="radar-kpi-top">
            <span className="radar-kpi-label">Status Geral do Recinto</span>
            {totals.criticalZones > 0 ? (
              <Flame size={18} className="radar-kpi-icon red" />
            ) : totals.warningZones > 0 ? (
              <AlertTriangle size={18} className="radar-kpi-icon amber" />
            ) : (
              <Radio size={18} className="radar-kpi-icon green" />
            )}
          </div>
          <div className={`radar-kpi-value status-text ${totals.criticalZones > 0 ? 'critical' : totals.warningZones > 0 ? 'warning' : 'ok'}`}>
            {totals.criticalZones > 0 ? 'Gargalo Crítico' : totals.warningZones > 0 ? 'Fila Moderada' : 'Fluxo Fluído'}
          </div>
          <span className="radar-kpi-sub">
            {totals.criticalZones > 0
              ? `${totals.criticalZones} ponto(s) com retenção`
              : 'Circulação livre em todos os portais'}
          </span>
        </div>
      </section>

      {/* Grid de Zonas e Câmeras Monitoradas em Tempo Real */}
      <div className="radar-section-title-row">
        <h2>Pontos de Acesso & Zonas de Circulação ({zonesMetrics.length})</h2>
        <span className="radar-zones-hint">
          * A capacidade de cada zona pode ser customizada clicando no ícone de ajustes.
        </span>
      </div>

      <section className="radar-zones-grid">
        {zonesMetrics.map((z) => {
          const isEditing = editingCapacityId === z.id;

          return (
            <div key={z.id} className={`radar-zone-card status-${z.status}`}>
              <div className="zone-card-top">
                <span className="zone-emoji">{z.icon}</span>
                <div className="zone-title-box">
                  <strong>{z.name}</strong>
                  <span className="zone-camera-id">
                    <Video size={10} style={{ marginRight: 4 }} />
                    {z.id}
                  </span>
                </div>
                <span className={`zone-status-badge ${z.status}`}>
                  {z.status === 'critical' ? 'GARGALO' : z.status === 'warning' ? 'ATENÇÃO' : z.status === 'offline' ? 'OFFLINE' : 'NORMAL'}
                </span>
              </div>

              {/* Contagem de pessoas e Densidade */}
              <div className="zone-people-row">
                <div className="people-count-box">
                  <Users size={16} />
                  <span className="big-num">{z.people}</span>
                  <small>{z.people === 1 ? 'pessoa' : 'pessoas'}</small>
                </div>
                <div className="density-tag">
                  <span>Densidade:</span>
                  <strong className={`density-val ${z.status}`}>{z.densityText}</strong>
                </div>
              </div>

              {/* Barra de Densidade */}
              <div className="zone-density-bar">
                <div
                  className="density-fill"
                  style={{
                    width: `${Math.min(100, Math.max(z.isOnline ? 6 : 0, z.densityPercent))}%`,
                    backgroundColor:
                      z.status === 'critical'
                        ? '#ef4444'
                        : z.status === 'warning'
                        ? '#f59e0b'
                        : z.isOnline
                        ? '#10b981'
                        : '#334155',
                  }}
                />
              </div>

              {/* Detalhes de Espera e Capacidade */}
              <div className="zone-details-list">
                <div className="detail-item">
                  <span>Tempo de Espera:</span>
                  <strong style={{ color: z.status === 'critical' ? '#f87171' : z.status === 'warning' ? '#fde047' : '#94a3b8' }}>
                    {z.queueWaitTime}
                  </strong>
                </div>
                <div className="detail-item">
                  <span>Vazão na Linha:</span>
                  <strong>{z.flowRate}</strong>
                </div>
                <div className="detail-item">
                  <span>Capacidade da Zona:</span>
                  {isEditing ? (
                    <div className="zone-capacity-edit">
                      <input
                        type="number"
                        min="5"
                        max="200"
                        value={tempCapacity}
                        onChange={e => setTempCapacity(parseInt(e.target.value, 10) || 10)}
                        className="zone-capacity-input"
                      />
                      <button
                        type="button"
                        onClick={() => saveCapacity(z.id, tempCapacity)}
                        className="zone-btn-save-cap"
                      >
                        Salvar
                      </button>
                    </div>
                  ) : (
                    <span className="zone-capacity-val">
                      <strong>{z.capacity} pessoas</strong>
                      <button
                        type="button"
                        className="zone-btn-edit-cap"
                        onClick={() => { setEditingCapacityId(z.id); setTempCapacity(z.capacity); }}
                        title="Ajustar capacidade máxima desta zona"
                      >
                        <Sliders size={11} />
                      </button>
                    </span>
                  )}
                </div>
              </div>

              {/* Recomendação Operacional da IA */}
              <div className="zone-advice-box">
                <small>{z.advice}</small>
              </div>

              {/* Ação rápida para ver câmera */}
              <div className="zone-card-footer">
                <a href="#cameras" className="zone-view-cam-btn">
                  <Video size={12} /> Ver transmissão ao vivo
                </a>
              </div>
            </div>
          );
        })}
      </section>

      {/* Seção Inferior: Central de Alertas Inteligente */}
      <section className="alerts-center-panel">
        <div className="alerts-header">
          <div className="alerts-title-wrap">
            <ShieldAlert size={18} className="shield-icon" />
            <h2>Central de Alertas & Gestão Operacional</h2>
            <span className="unread-counter">{alerts.filter(a => !a.resolved).length} ativos</span>
          </div>

          <div className="alerts-filters">
            <button
              type="button"
              className={`filter-btn ${filterLevel === 'ALL' ? 'active' : ''}`}
              onClick={() => setFilterLevel('ALL')}
            >
              Todos ({alerts.length})
            </button>
            <button
              type="button"
              className={`filter-btn ${filterLevel === 'WARNING' ? 'active' : ''}`}
              onClick={() => setFilterLevel('WARNING')}
            >
              Atenção / Críticos
            </button>
          </div>
        </div>

        <div className="alerts-list">
          {filteredAlerts.map((alt) => (
            <div key={alt.id} className={`alert-row-item ${alt.level} ${alt.resolved ? 'resolved' : ''}`}>
              <div className="alert-level-indicator">
                {alt.level === 'critical' ? (
                  <Flame size={16} />
                ) : alt.level === 'warning' ? (
                  <AlertTriangle size={16} />
                ) : (
                  <CheckCircle2 size={16} />
                )}
              </div>

              <div className="alert-content-box">
                <div className="alert-title-row">
                  <strong>{alt.title}</strong>
                  <span className="zone-pill">{alt.zone}</span>
                  <span className="time-pill">{alt.timestamp}</span>
                </div>
                <p>{alt.description}</p>
              </div>

              <div className="alert-actions">
                <button
                  type="button"
                  className={`resolve-btn ${alt.resolved ? 'is-resolved' : ''}`}
                  onClick={() => toggleResolveAlert(alt.id)}
                >
                  <CheckCircle2 size={13} />
                  <span>{alt.resolved ? 'Atendido' : 'Marcar como Atendido'}</span>
                </button>
              </div>
            </div>
          ))}

          {filteredAlerts.length === 0 && (
            <div className="sp-empty-box" style={{ padding: '24px 16px' }}>
              <CheckCircle2 size={30} className="text-green" />
              <strong style={{ color: '#e2ecf5', fontSize: 14 }}>Nenhum alerta pendente no momento</strong>
              <p style={{ color: '#798ea4', fontSize: 12, margin: 0 }}>
                Todos os portais de entrada e zonas de circulação operam dentro da capacidade normal.
              </p>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
