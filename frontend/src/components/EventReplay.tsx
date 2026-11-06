import { useState, useEffect, useMemo } from 'react';
import {
  History,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Clock,
  TrendingUp,
  Users
} from 'lucide-react';
import './EventReplay.css';

interface EventReplayProps {
  stats?: { totalEntries: number; totalExits: number; estimatedOccupancy: number };
}

interface HourlySnapshot {
  hour: string;
  hourNumber: number;
  totalOccupancy: number;
  entrance: number;
  stands: number;
  auditorium: number;
  lounge: number;
  label: string;
}

const TIMELINE_DATA: HourlySnapshot[] = [
  { hour: '08:00', hourNumber: 8, totalOccupancy: 18, entrance: 12, stands: 4, auditorium: 0, lounge: 2, label: 'Abertura dos Portões & Credenciamento' },
  { hour: '09:00', hourNumber: 9, totalOccupancy: 45, entrance: 22, stands: 15, auditorium: 5, lounge: 3, label: 'Início da Feira Tecnológica' },
  { hour: '10:00', hourNumber: 10, totalOccupancy: 95, entrance: 20, stands: 48, auditorium: 18, lounge: 9, label: 'Fluxo Intenso nos Estandes' },
  { hour: '11:00', hourNumber: 11, totalOccupancy: 148, entrance: 18, stands: 75, auditorium: 35, lounge: 20, label: 'Palestra de Abertura no Auditório' },
  { hour: '12:00', hourNumber: 12, totalOccupancy: 165, entrance: 14, stands: 80, auditorium: 42, lounge: 29, label: 'Pico Matutino da Feira' },
  { hour: '13:00', hourNumber: 13, totalOccupancy: 110, entrance: 10, stands: 40, auditorium: 15, lounge: 45, label: 'Intervalo de Almoço & Convivência' },
  { hour: '14:00', hourNumber: 14, totalOccupancy: 135, entrance: 16, stands: 65, auditorium: 38, lounge: 16, label: 'Retomada das Apresentações' },
  { hour: '15:00', hourNumber: 15, totalOccupancy: 172, entrance: 15, stands: 86, auditorium: 48, lounge: 23, label: 'Pico Vespertino & Mostra de Inovação' },
  { hour: '16:00', hourNumber: 16, totalOccupancy: 140, entrance: 12, stands: 72, auditorium: 40, lounge: 16, label: 'Mesa Redonda sobre IA e Futuro' },
  { hour: '17:00', hourNumber: 17, totalOccupancy: 88, entrance: 8, stands: 45, auditorium: 20, lounge: 15, label: 'Encerramento das Atividades' },
  { hour: '18:00', hourNumber: 18, totalOccupancy: 28, entrance: 4, stands: 15, auditorium: 5, lounge: 4, label: 'Desmobilização' },
];

export function EventReplay({ stats: _stats }: EventReplayProps) {
  const [currentIndex, setCurrentIndex] = useState(4); // 12:00 por padrão
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState<1 | 2 | 5>(1);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    if (isPlaying) {
      const intervalMs = Math.round(2000 / playbackSpeed);
      timer = setInterval(() => {
        setCurrentIndex((prev) => {
          if (prev >= TIMELINE_DATA.length - 1) {
            setIsPlaying(false);
            return prev;
          }
          return prev + 1;
        });
      }, intervalMs);
    }
    return () => clearInterval(timer);
  }, [isPlaying, playbackSpeed]);

  const currentSnap = TIMELINE_DATA[currentIndex];

  const maxPeakOccupancy = useMemo(() => {
    return Math.max(...TIMELINE_DATA.map((d) => d.totalOccupancy));
  }, []);

  return (
    <div className="event-replay-container">
      {/* Header do Replay */}
      <header className="replay-header">
        <div>
          <div className="replay-badge">
            <History size={14} />
            <span>ANÁLISE TEMPORAL HISTÓRICA · EVENTO UESB</span>
          </div>
          <h1 className="replay-title">Replay Inteligente do Evento</h1>
          <p className="replay-subtitle">
            Navegue pela linha do tempo para rever como a ocupação e o fluxo de pessoas se distribuíram por setor ao longo do dia.
          </p>
        </div>

        <div className="replay-stats-mini">
          <div className="mini-stat-card">
            <span>HORÁRIO DE PICO</span>
            <strong>15:00 (172 pes)</strong>
          </div>
          <div className="mini-stat-card">
            <span>SETOR MAIS ATRAENTE</span>
            <strong>Pavilhão de Estandes</strong>
          </div>
        </div>
      </header>

      {/* Painel de Controle da Linha do Tempo */}
      <section className="timeline-control-panel">
        <div className="timeline-top-controls">
          <div className="time-display-box">
            <Clock size={18} className="time-icon" />
            <div>
              <span className="time-label">MOMENTO SELECIONADO:</span>
              <strong className="time-clock">{currentSnap.hour}</strong>
            </div>
          </div>

          <div className="current-event-tag">
            <span>{currentSnap.label}</span>
          </div>

          {/* Botões de Reprodução */}
          <div className="playback-actions">
            <button
              className="action-icon-btn"
              disabled={currentIndex <= 0}
              onClick={() => setCurrentIndex((i) => Math.max(0, i - 1))}
              title="Voltar 1 hora"
            >
              <SkipBack size={16} />
            </button>

            <button
              className={`play-toggle-btn ${isPlaying ? 'playing' : ''}`}
              onClick={() => setIsPlaying(!isPlaying)}
            >
              {isPlaying ? <Pause size={18} /> : <Play size={18} />}
              <span>{isPlaying ? 'Pausar' : 'Reproduzir Dia'}</span>
            </button>

            <button
              className="action-icon-btn"
              disabled={currentIndex >= TIMELINE_DATA.length - 1}
              onClick={() => setCurrentIndex((i) => Math.min(TIMELINE_DATA.length - 1, i + 1))}
              title="Avançar 1 hora"
            >
              <SkipForward size={16} />
            </button>

            {/* Velocidade */}
            <div className="speed-pills">
              <button
                className={`speed-pill ${playbackSpeed === 1 ? 'active' : ''}`}
                onClick={() => setPlaybackSpeed(1)}
              >
                1x
              </button>
              <button
                className={`speed-pill ${playbackSpeed === 2 ? 'active' : ''}`}
                onClick={() => setPlaybackSpeed(2)}
              >
                2x
              </button>
              <button
                className={`speed-pill ${playbackSpeed === 5 ? 'active' : ''}`}
                onClick={() => setPlaybackSpeed(5)}
              >
                5x
              </button>
            </div>
          </div>
        </div>

        {/* Linha do Tempo Interativa (Slider) */}
        <div className="timeline-slider-track">
          <input
            type="range"
            min={0}
            max={TIMELINE_DATA.length - 1}
            value={currentIndex}
            onChange={(e) => {
              setIsPlaying(false);
              setCurrentIndex(Number(e.target.value));
            }}
            className="timeline-range-input"
          />

          <div className="timeline-hours-markers">
            {TIMELINE_DATA.map((snap, idx) => (
              <button
                key={snap.hour}
                className={`hour-tick ${idx === currentIndex ? 'selected' : ''}`}
                onClick={() => {
                  setIsPlaying(false);
                  setCurrentIndex(idx);
                }}
              >
                <span className="tick-pipe" />
                <span className="tick-label">{snap.hour}</span>
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Grid Principal do Replay: Gráfico Horário + Mapa de Distribuição naquele horário */}
      <div className="replay-main-grid">
        {/* Gráfico de Barras do Dia */}
        <div className="replay-card chart-card">
          <div className="card-header-clean">
            <TrendingUp size={16} />
            <h3>CURVA HISTÓRICA DE FLUXO HORÁRIO</h3>
          </div>

          <div className="replay-bar-chart">
            {TIMELINE_DATA.map((item, idx) => {
              const heightPercent = Math.round((item.totalOccupancy / maxPeakOccupancy) * 100);
              const isSelected = idx === currentIndex;

              return (
                <div
                  key={item.hour}
                  className={`bar-column ${isSelected ? 'highlight-bar' : ''}`}
                  onClick={() => {
                    setIsPlaying(false);
                    setCurrentIndex(idx);
                  }}
                >
                  <span className="bar-val-pop">{item.totalOccupancy}</span>
                  <div className="bar-track">
                    <div
                      className="bar-fill"
                      style={{
                        height: `${heightPercent}%`,
                      }}
                    />
                  </div>
                  <span className="bar-time-label">{item.hour}</span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Distribuição naquele horário selecionado */}
        <div className="replay-card snapshot-detail-card">
          <div className="card-header-clean">
            <Users size={16} />
            <h3>OCUPAÇÃO POR ÁREA ÀS {currentSnap.hour}</h3>
          </div>

          <div className="replay-total-banner">
            <div>
              <span>Pessoas Presentes no Evento</span>
              <strong className="banner-total-num">{currentSnap.totalOccupancy}</strong>
            </div>
            <span className="badge-time-active">{currentSnap.hour}</span>
          </div>

          <div className="sectors-snapshot-list">
            <div className="snap-sector-row">
              <span className="emoji">🚪</span>
              <div className="snap-info">
                <strong>Entrada & Recepção</strong>
                <div className="snap-progress">
                  <div className="fill blue" style={{ width: `${(currentSnap.entrance / 60) * 100}%` }} />
                </div>
              </div>
              <span className="snap-count">{currentSnap.entrance} pes</span>
            </div>

            <div className="snap-sector-row">
              <span className="emoji">🔬</span>
              <div className="snap-info">
                <strong>Pavilhão de Estandes</strong>
                <div className="snap-progress">
                  <div className="fill green" style={{ width: `${(currentSnap.stands / 180) * 100}%` }} />
                </div>
              </div>
              <span className="snap-count">{currentSnap.stands} pes</span>
            </div>

            <div className="snap-sector-row">
              <span className="emoji">🎤</span>
              <div className="snap-info">
                <strong>Auditório</strong>
                <div className="snap-progress">
                  <div className="fill purple" style={{ width: `${(currentSnap.auditorium / 140) * 100}%` }} />
                </div>
              </div>
              <span className="snap-count">{currentSnap.auditorium} pes</span>
            </div>

            <div className="snap-sector-row">
              <span className="emoji">☕</span>
              <div className="snap-info">
                <strong>Espaço Convivência</strong>
                <div className="snap-progress">
                  <div className="fill orange" style={{ width: `${(currentSnap.lounge / 70) * 100}%` }} />
                </div>
              </div>
              <span className="snap-count">{currentSnap.lounge} pes</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
