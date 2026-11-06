import { useState, useEffect } from 'react';
import {
  Sparkles,
  Footprints,
  Play,
  RotateCcw,
  CheckCircle2,
  Scan,
  ArrowRight,
  ShieldCheck,
  Activity,
  Award
} from 'lucide-react';
import './DemoExperience.css';

interface DemoExperienceProps {
  cameras?: Array<{ id: string; name: string; location?: string; status?: string }>;
  globalTracking?: { unique_people: number; estimated_occupancy: number } | null;
}

export function DemoExperience({ cameras: _cameras, globalTracking: _globalTracking }: DemoExperienceProps) {
  const [activeStep, setActiveStep] = useState<1 | 2 | 3>(1);
  const [isSimulating, setIsSimulating] = useState(false);
  const personId = 'P-0E5335-0001';
  const similarityScore = 0.88;

  // Ciclo de simulação automática quando o usuário clica em "Iniciar Demonstração Guiada"
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    if (isSimulating) {
      if (activeStep === 1) {
        timer = setTimeout(() => setActiveStep(2), 3500);
      } else if (activeStep === 2) {
        timer = setTimeout(() => setActiveStep(3), 4000);
      } else if (activeStep === 3) {
        timer = setTimeout(() => {
          setIsSimulating(false);
        }, 4000);
      }
    }
    return () => clearTimeout(timer);
  }, [isSimulating, activeStep]);

  const restartDemo = () => {
    setActiveStep(1);
    setIsSimulating(true);
  };

  return (
    <div className="demo-experience-container">
      {/* Topo do Modo Apresentação */}
      <header className="demo-header">
        <div>
          <div className="demo-badge">
            <Sparkles size={14} />
            <span>MODO APRESENTAÇÃO · FEIRA ACADÊMICA UESB</span>
          </div>
          <h1 className="demo-title">Experiência ao Vivo com IA</h1>
          <p className="demo-subtitle">
            Demonstração guiada em 3 etapas para comprovar o rastreamento anônimo inteligente e a eliminação de contagens duplicadas.
          </p>
        </div>

        <div className="demo-controls">
          <button
            className={`demo-btn-primary ${isSimulating ? 'simulating' : ''}`}
            onClick={restartDemo}
          >
            {isSimulating ? (
              <>
                <RotateCcw size={14} className="spin" />
                <span>Demonstrando Etapa {activeStep}/3...</span>
              </>
            ) : (
              <>
                <Play size={14} />
                <span>Iniciar Demonstração Guiada</span>
              </>
            )}
          </button>
        </div>
      </header>

      {/* Barra de Passos Interativos */}
      <nav className="steps-progress-bar">
        <button
          className={`step-progress-item ${activeStep === 1 ? 'current' : activeStep > 1 ? 'completed' : ''}`}
          onClick={() => { setIsSimulating(false); setActiveStep(1); }}
        >
          <div className="step-num-circle">
            {activeStep > 1 ? <CheckCircle2 size={16} /> : '1'}
          </div>
          <div className="step-text-col">
            <span className="step-tag">ETAPA 01</span>
            <strong>Entrada & Linha Virtual</strong>
            <small>Cruzamento direcional anônimo</small>
          </div>
        </button>

        <div className={`step-connector ${activeStep >= 2 ? 'filled' : ''}`} />

        <button
          className={`step-progress-item ${activeStep === 2 ? 'current' : activeStep > 2 ? 'completed' : ''}`}
          onClick={() => { setIsSimulating(false); setActiveStep(2); }}
        >
          <div className="step-num-circle">
            {activeStep > 2 ? <CheckCircle2 size={16} /> : '2'}
          </div>
          <div className="step-text-col">
            <span className="step-tag">ETAPA 02</span>
            <strong>Reconhecimento Multicâmera</strong>
            <small>Associação de ID global por ReID</small>
          </div>
        </button>

        <div className={`step-connector ${activeStep >= 3 ? 'filled' : ''}`} />

        <button
          className={`step-progress-item ${activeStep === 3 ? 'current' : ''}`}
          onClick={() => { setIsSimulating(false); setActiveStep(3); }}
        >
          <div className="step-num-circle">
            3
          </div>
          <div className="step-text-col">
            <span className="step-tag">ETAPA 03</span>
            <strong>Inteligência do Evento</strong>
            <small>Preservação de ID sem duplicidade</small>
          </div>
        </button>
      </nav>

      {/* Conteúdo Dinâmico da Etapa Atual */}
      <main className="stage-content-card">
        {/* ========================================================
            ETAPA 1: ENTRADA E CRUZAMENTO DA LINHA VIRTUAL
            ======================================================== */}
        {activeStep === 1 && (
          <div className="stage-inner step-1-view">
            <div className="stage-visual-col">
              <div className="camera-mockup-frame">
                <div className="mockup-top">
                  <span className="live-pill"><i /> CAM-01 · ENTRADA PRINCIPAL</span>
                  <span className="fps-pill">YOLO11-seg · 15.7 FPS</span>
                </div>

                <div className="mockup-canvas-area">
                  {/* Linha virtual direcional iluminada */}
                  <div className="virtual-gate-line">
                    <span className="gate-tag-left">LINHA DE ENTRADA</span>
                    <span className="gate-arrow-down">⬇ DIREÇÃO DE ACESSO ⬇</span>
                    <span className="gate-tag-right">CONFIRMAÇÃO</span>
                  </div>

                  {/* Silhueta simulando participante cruzando a linha */}
                  <div className="person-avatar-tracker crossed">
                    <div className="person-bbox-box">
                      <span className="bbox-label">{personId} [OK]</span>
                    </div>
                    <div className="pulse-foot-contact" />
                  </div>

                  <div className="event-trigger-banner active">
                    <CheckCircle2 size={18} />
                    <span>EVENTO DE ACESSO REGISTRADO: ENTRADA (+1)</span>
                  </div>
                </div>

                <div className="mockup-bottom">
                  <span>Detecção por contato de base dos pés (stance footpoint)</span>
                  <span className="badge-ok">VALIDADO</span>
                </div>
              </div>
            </div>

            <div className="stage-explanation-col">
              <div className="explanation-header">
                <span className="step-counter-badge">ETAPA 1 DE 3</span>
                <h2>Passagem pela Linha Virtual Inteligente</h2>
              </div>

              <p className="lead-text">
                O visitante atravessa a linha virtual desenhada na tela. Diferente de sensores ópticos comuns que podem falhar,
                a rede neural <strong>YOLO11</strong> rastreia os pés do visitante e valida o vetor direcional de entrada.
              </p>

              <div className="proof-point-card">
                <div className="proof-icon mint">
                  <Footprints size={20} />
                </div>
                <div>
                  <strong>Contador de Entradas: +1</strong>
                  <p>O evento é gravado no banco relacional PostgreSQL e publicado via WebSocket em menos de 100 milissegundos.</p>
                </div>
              </div>

              <div className="proof-point-card">
                <div className="proof-icon blue">
                  <Scan size={20} />
                </div>
                <div>
                  <strong>Geração do ID Global Único</strong>
                  <p>A pessoa recebe a etiqueta temporária <code>{personId}</code> com vetor de características visuais.</p>
                </div>
              </div>

              <button className="next-step-btn" onClick={() => setActiveStep(2)}>
                <span>Avançar para Etapa 2 (Caminhar até a Câmera 2)</span>
                <ArrowRight size={16} />
              </button>
            </div>
          </div>
        )}

        {/* ========================================================
            ETAPA 2: RECONHECIMENTO ENTRE CÂMERAS (RE-ID)
            ======================================================== */}
        {activeStep === 2 && (
          <div className="stage-inner step-2-view">
            <div className="stage-visual-col">
              <div className="dual-cam-comparison">
                {/* Câmera 1 (Origem) */}
                <div className="comparison-tile">
                  <div className="tile-header">
                    <span>CÂM-01 (ORIGEM)</span>
                    <span className="time-sub">14:20:05</span>
                  </div>
                  <div className="tile-canvas origin">
                    <div className="person-crop-box">
                      <span className="crop-tag">{personId}</span>
                      <div className="person-silhouette" />
                    </div>
                  </div>
                  <div className="tile-footer">Entrada Principal</div>
                </div>

                <div className="reid-matching-center">
                  <div className="reid-match-circle">
                    <Activity size={22} className="spin" />
                    <strong>{Math.round(similarityScore * 100)}%</strong>
                    <small>MATCH VISUAL</small>
                  </div>
                  <span className="reid-connector-arrow">➔</span>
                </div>

                {/* Câmera 2 (Destino no Pavilhão de Estandes) */}
                <div className="comparison-tile highlight">
                  <div className="tile-header active">
                    <span>CÂM-02 (DESTINO)</span>
                    <span className="time-sub">14:20:22</span>
                  </div>
                  <div className="tile-canvas destination">
                    <div className="person-crop-box matched">
                      <span className="crop-tag matched">{personId} [RECONHECIDO]</span>
                      <div className="person-silhouette" />
                    </div>
                  </div>
                  <div className="tile-footer active">Pavilhão de Estandes</div>
                </div>
              </div>

              <div className="reid-metrics-bar">
                <div className="metric-pill">
                  <span>Embedding ResNet-18:</span>
                  <strong>512 dimensões</strong>
                </div>
                <div className="metric-pill">
                  <span>Histograma HSV:</span>
                  <strong>Cores de Vestimenta</strong>
                </div>
                <div className="metric-pill">
                  <span>Continuidade Espacial:</span>
                  <strong>Rota Válida (17s)</strong>
                </div>
              </div>
            </div>

            <div className="stage-explanation-col">
              <div className="explanation-header">
                <span className="step-counter-badge">ETAPA 2 DE 3</span>
                <h2>Reconhecimento Multicâmera Sem Facial</h2>
              </div>

              <p className="lead-text">
                Quando a pessoa caminha da Entrada para o Pavilhão de Estandes e aparece na Câmera 2, o sistema 
                <strong>não gera um novo ID</strong>. Ele realiza Person Re-Identification (ReID) associando o vetor de aparência e o tempo de percurso.
              </p>

              <div className="proof-point-card">
                <div className="proof-icon purple">
                  <ShieldCheck size={20} />
                </div>
                <div>
                  <strong>Privacidade Absoluta (LGPD)</strong>
                  <p>Não há captura de traços biométricos faciais nem dados pessoais. A associação é puramente anônima através de cores e silhueta.</p>
                </div>
              </div>

              <div className="proof-point-card">
                <div className="proof-icon mint">
                  <CheckCircle2 size={20} />
                </div>
                <div>
                  <strong>Mesmo ID Preservado: {personId}</strong>
                  <p>A inteligência artificial reconhece que é o mesmo visitante transitando entre os setores do evento.</p>
                </div>
              </div>

              <button className="next-step-btn" onClick={() => setActiveStep(3)}>
                <span>Avançar para Etapa 3 (Inteligência do Evento)</span>
                <ArrowRight size={16} />
              </button>
            </div>
          </div>
        )}

        {/* ========================================================
            ETAPA 3: INTELIGÊNCIA DO EVENTO SEM DUPLICIDADE
            ======================================================== */}
        {activeStep === 3 && (
          <div className="stage-inner step-3-view">
            <div className="stage-visual-col">
              <div className="stage-result-board">
                <div className="board-header">
                  <Award size={20} className="award-icon" />
                  <div>
                    <strong>Resultado Consolidado da Demonstração</strong>
                    <small>O visitante percorreu 3 setores e continua sendo 1 pessoa</small>
                  </div>
                </div>

                <div className="result-kpis-grid">
                  <div className="result-kpi-box success">
                    <span>Pessoas Únicas Contadas</span>
                    <strong>1</strong>
                    <small>Nenhuma duplicação</small>
                  </div>

                  <div className="result-kpi-box">
                    <span>Câmeras Percorridas</span>
                    <strong>3 Câmeras</strong>
                    <small>Cam-1 ➔ Cam-2 ➔ Cam-3</small>
                  </div>

                  <div className="result-kpi-box">
                    <span>Ocupação Calculada</span>
                    <strong>1 Pessoa</strong>
                    <small>Em circulação ativa</small>
                  </div>
                </div>

                {/* Linha do Tempo da Jornada */}
                <div className="visitor-journey-strip">
                  <div className="journey-step">
                    <span className="dot" />
                    <strong>14:20:05</strong>
                    <small>Entrada Principal</small>
                  </div>
                  <div className="journey-line" />
                  <div className="journey-step">
                    <span className="dot" />
                    <strong>14:20:22</strong>
                    <small>Pavilhão Estandes</small>
                  </div>
                  <div className="journey-line" />
                  <div className="journey-step">
                    <span className="dot active" />
                    <strong>14:20:45</strong>
                    <small>Auditório UESB</small>
                  </div>
                </div>
              </div>
            </div>

            <div className="stage-explanation-col">
              <div className="explanation-header">
                <span className="step-counter-badge success">ETAPA 3 CONCLUÍDA</span>
                <h2>Inteligência e Precisão Comprovadas</h2>
              </div>

              <p className="lead-text">
                Em contadores convencionais, uma pessoa que passa por 3 câmeras seria registrada como 3 pessoas,
                inflando artificialmente os números da feira. <strong>No UEFlux IA, o evento permanece com contagem 100% fidedigna.</strong>
              </p>

              <div className="proof-point-card highlight">
                <div className="proof-icon mint">
                  <Award size={20} />
                </div>
                <div>
                  <strong>Diferencial para Feiras e Eventos</strong>
                  <p>Gestores do evento têm em mãos dados reais de público para relatórios, planejamento de segurança e comprovação de público.</p>
                </div>
              </div>

              <button className="next-step-btn restart" onClick={restartDemo}>
                <RotateCcw size={15} />
                <span>Reiniciar Demonstração para Outro Visitante</span>
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
