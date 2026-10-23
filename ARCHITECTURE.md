# Arquitetura e Decisões de Projeto — UEFlux IA

Este documento detalha as decisões técnicas, a comparação entre **Contagem de Fluxo Anônima** e **Reconhecimento Facial**, além do cumprimento às normas de privacidade (LGPD).

---

## 1. Decisão Estratégica: Contagem Anônima vs. Reconhecimento Facial

Uma das perguntas fundamentais do projeto é:
> *"Você pretende apenas contar e registrar visualmente as entradas, ou também reconhecer e identificar quem entrou?"*

Abaixo apresentamos a matriz comparativa técnica e jurídica:

| Critério | Opção A: Contagem e Fluxo Anônimo (Recomendado) | Opção B: Reconhecimento Facial Individual |
| :--- | :--- | :--- |
| **Objetivo Principal** | Quantificar público, lotação em tempo real, fluxo por portão/área e histórico de horários de pico. | Identificar nominar cada pessoa que passou pela câmera (ex: "Aluno X entrou às 14:02"). |
| **Tecnologias** | Detecção de Pessoas (YOLOv8/v11) + Rastreamento de Trajetória (ByteTrack) + Linhas Virtuais de Cruzamento. | Detecção Facial (SCRFD/RetinaFace) + Extração de Embeddings (ArcFace/InsightFace) + Banco Vetorial (Qdrant/Milvus). |
| **Conformidade LGPD** | **Totalmente amigável.** Não coleta dados biométricos sensíveis nem vincula imagens a CPFs/matrículas. | **Altíssimo rigor regulatório.** Exige consentimento explícito, avaliação de impacto à proteção de dados (RIPD) e base cadastral prévia. |
| **Requisitos de Câmeras** | Câmeras IP padrão de vigilância (abrangência ampla, portões, tetos, corredores altos). | Câmeras na altura dos olhos, excelente iluminação frontal e passagem individualizada. |
| **Cenário de Eventos/Feiras** | **Ideal.** Suporta multidões, passagens simultâneas e grandes grupos sem fila. | **Gargalo.** Difícil em multidões devido a oclusões, ângulos laterais e pessoas de cabeça baixa. |
| **Snapshots de Evento** | Registra uma foto panorâmica/recorte da passagem para auditoria visual e segurança temporal. | Extrai vetor biométrico de cada face individual. |

### Conclusão e Recomendação para a UESB:
Adotar a **Opção A (Contagem Inteligente com Snapshots de Auditoria)** como motor principal do UEFlux IA. Esse modelo resolve com perfeição:
1. Contagem automática de entradas e saídas;
2. Lotação e densidade em tempo real para eventos e feiras;
3. Relatórios analíticos por câmera e período;
4. Respeito irrestrito à LGPD e facilidade de implantação nas câmeras IP já instaladas no campus.

A arquitetura do UEFlux IA é **modular**, permitindo que no futuro seja acoplado um módulo de identificação específica caso a universidade queira controlar acessos a locais restritos (como laboratórios especiais).

---

## 2. Diagrama de Fluxo de Dados

```mermaid
flowchart LR
    A["Câmeras IP (RTSP Campus UESB)"] --> B["Pipeline de Visão (OpenCV / PyAV)"]
    B --> C["Detector de Pessoas (YOLOv8 / YOLOv11)"]
    C --> D["Rastreador de Trajetória (ByteTrack)"]
    D --> E["Validação de Linha Virtual (LineZone: IN / OUT)"]
    E -->|Evento Disparado| F["Snapshot do Momento (Disco/Storage)"]
    E -->|Registro de Acesso| G["Banco de Dados (SQLite / PostgreSQL)"]
    G --> H["FastAPI Engine"]
    H -->|WebSocket / SSE| I["Dashboard em Tempo Real (React / Web)"]
    H -->|API REST| J["Relatórios Analíticos & Exportação"]
```

---

## 3. Componentes do Sistema

1. **Vision Worker (`backend/app/vision`):**
   - Consome streams RTSP de cada câmera configurada.
   - Executa inferência em lote com otimização (CPU com OpenVINO/ONNX ou GPU via CUDA/TensorRT).
   - Gerencia contagem direcional cruzando linhas virtuais configuráveis.

2. **API & Data Core (`backend/app`):**
   - Endpoints REST para histórico, filtros de datas, locais e câmeras.
   - WebSockets para atualização instantânea dos contadores nos painéis.
   - Gerenciamento de câmeras e configurações de sensibilidade.

3. **Painel Interativo (`frontend`):**
   - Indicadores-chave (Entradas acumuladas, Saídas acumuladas, Ocupação atual).
   - Gráfico de densidade de fluxo por hora.
   - Feed visual dos últimos eventos registrados com thumbnail de confirmação.
