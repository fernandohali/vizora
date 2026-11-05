# UEFlux IA

**Sistema Inteligente de Contagem e Monitoramento de Acesso de Pessoas — UESB**

O **UEFlux IA** é uma solução de visão computacional e inteligência artificial projetada para monitorar a circulação de pessoas durante eventos e feiras acadêmicas na Universidade Estadual do Sudoeste da Bahia (UESB). O sistema utiliza câmeras IP existentes para realizar a contagem automática de entradas e saídas através do cruzamento de linhas virtuais, sem dependência intrusiva de biometria facial, respeitando os preceitos da LGPD.

---

## 🏛️ Arquitetura do Sistema

O sistema é dividido em três camadas desacopladas e integradas por microsserviços via Docker:

```
           [ Câmeras IP PoE — Feira UESB ]
                          │
                   (Fluxos RTSP)
                          │
         ┌────────────────┴────────────────┐
         ▼                                 ▼
┌──────────────────┐             ┌──────────────────┐
│  MediaMTX Server │             │  Motor de IA     │
│  (RTSP ➔ WebRTC) │             │  (Python)        │
└────────┬─────────┘             │  • YOLO26 / v8   │
         │ (Vídeo ao vivo)       │  • ByteTrack     │
         │                       │  • LineZone (SV) │
         │                       └────────┬─────────┘
         │                                │ (Eventos HTTP + Snapshots)
         │                                ▼
         │                       ┌──────────────────┐
         │                       │  Backend Node.js │
         │                       │  • Express API   │
         │                       │  • Prisma ORM    │
         │                       │  • PostgreSQL    │
         │                       │  • WebSocket/io  │
         │                       └────────┬─────────┘
         │                                │ (Métricas & Alertas)
         └────────────────┬───────────────┘
                          ▼
              ┌────────────────────────┐
              │  Dashboard Web         │
              │  (React + TypeScript)  │
              │  • Lotação Tempo Real  │
              │  • Vídeo WebRTC (<0.5s)│
              │  • Relatórios & Fotos  │
              └────────────────────────┘
```

---

## 🛠️ Stack Tecnológica

| Camada | Tecnologia | Finalidade |
| :--- | :--- | :--- |
| **Inteligência Artificial** | YOLO26 / YOLOv8 (Ultralytics) | Detecção da classe `person` em tempo real |
| **Visão Computacional** | OpenCV + Python 3.10 | Captura e processamento de frames RTSP |
| **Rastreamento de Objetos** | ByteTrack | Acompanhamento de trajetórias temporais |
| **Contagem Bidirecional** | Supervision (`LineZone`) | Contabilização de entradas e saídas por linha virtual |
| **Serviço de IA** | FastAPI | Controle de pipelines e exposição dos workers |
| **Backend & Gateway** | Node.js + Express + TypeScript | Regras de negócio, câmeras, eventos e relatórios |
| **Banco de Dados** | PostgreSQL + Prisma ORM | Armazenamento de acessos, logs e agregados diários |
| **Tempo Real** | WebSockets (Socket.io) | Atualização instantânea dos contadores no dashboard |
| **Streaming de Vídeo** | MediaMTX | Conversão RTSP para WebRTC (baixa latência) e HLS |
| **Frontend** | React 18 + TypeScript + Tailwind CSS | Painel interativo moderno e responsivo |
| **Infraestrutura** | Docker + Docker Compose | Orquestração completa dos 5 serviços |

---

## 📁 Estrutura de Diretórios

```text
UEFlux-IA/
├── ai-service/              # Motor de IA em Python
│   ├── app/
│   │   ├── api/             # Endpoints FastAPI para controle de câmeras
│   │   └── vision/          # Pipeline YOLO + ByteTrack + LineZone + Snapshots
│   ├── Dockerfile
│   ├── main.py
│   └── requirements.txt
├── backend/                 # Backend em Node.js + TypeScript
│   ├── prisma/
│   │   └── schema.prisma    # Modelagem PostgreSQL (Camera, AccessEvent, User)
│   ├── src/
│   │   ├── config/          # Variáveis de ambiente
│   │   ├── routes/          # Rotas REST (/events, /cameras, /stats)
│   │   ├── services/        # Cliente Prisma
│   │   ├── websocket/       # Gateway Socket.io para atualização instantânea
│   │   ├── app.ts
│   │   └── server.ts
│   ├── Dockerfile
│   └── package.json
├── frontend/                # Painel Administrativo em React
│   ├── src/
│   │   ├── components/      # StatCard, CameraFeedCard, RecentEventsTable, Header
│   │   ├── types/           # Interfaces TypeScript
│   │   ├── App.tsx          # Tela principal do Dashboard
│   │   └── main.tsx
│   ├── Dockerfile
│   └── package.json
├── mediamtx/
│   └── mediamtx.yml         # Configuração de conversão de RTSP para WebRTC/HLS
├── config/
│   └── cameras.example.json # Mapeamento de câmeras e coordenadas de linhas virtuais
├── data/
│   └── snapshots/           # Registro visual dos eventos de entrada/saída
├── docker-compose.yml       # Orquestração de todos os containers
├── ARCHITECTURE.md          # Análise de privacidade, hardware e LGPD
└── README.md
```

---

## 🚀 Como Executar o Sistema

### Contagem direcional no corredor central

As três câmeras das portas estão cadastradas como `cam-porta-1` (`10.1.1.128`), `cam-porta-2` (`10.1.1.131`) e `cam-porta-3` (`10.1.1.130`). O portal permite selecionar uma porta e calibra as linhas separadamente. As fontes RTSP ficam nas variáveis `PORTA_1_RTSP_URL`, `PORTA_2_RTSP_URL` e `PORTA_3_RTSP_URL` do arquivo local `.env`, ignorado pelo Git; o navegador recebe apenas a indicação de que a fonte está configurada. A associação presumida usa os canais 1, 2 e 3 do gravador Intelbras. Confirme os canais e a conectividade antes do uso operacional.

Para reduzir atraso, o portal decodifica continuamente o RTSP e processa sempre o quadro mais recente. A taxa de processamento aparece em **Velocidade** no painel. O contêiner exporta o YOLO11-seg para OpenVINO com entrada de 384 px durante o build; `UEFLUX_PERSON_MODEL` seleciona esse modelo no serviço (utilizando segmentação de instâncias para separar pessoas sobrepostas em filas densas). `UEFLUX_INFERENCE_SIZE` (configurado como `384` no Compose), `UEFLUX_TORCH_THREADS` (padrão `2`) e `UEFLUX_OV_THREADS` (padrão `2`) controlam o custo da inferência. Para mudar a resolução, reexporte o modelo com o mesmo tamanho. Cada câmera precisa de linhas calibradas no vídeo: após reiniciar o serviço, o painel mostra as linhas ativas na IA e avisa quando a calibração guardada no navegador ainda não foi reaplicada.

O serviço Python oferece dois modos de contagem: câmeras compatíveis com a linha única existente e o portal com confirmação direcional. O portal aceita RTSP, arquivo de vídeo e URL de transmissão do YouTube. Para o modo confirmado, envie duas linhas e um polígono ROI em coordenadas normalizadas (0 a 1), conforme `config/contador_corredor.example.json`. O mesmo ID precisa cruzar as duas linhas em sequência. Da linha verde para a laranja registra `ENTRY`; no sentido inverso registra `EXIT`. `passages` soma os dois eventos. Um retorno antes da segunda linha não é contado. Os totais exibidos pelo serviço de IA são desta sessão; os eventos ficam gravados no backend.

Com o stack iniciado, abra `http://localhost:8000/docs` e use `POST /portal/start` com o conteúdo de `docs/TESTE_PORTAL_LIVE.md` ou os parâmetros do exemplo de câmera. Substitua a URL de exemplo pela URL pública da live ou pelo RTSP real. Para interromper, use `POST /portal/{camera_id}/stop`. O código usa `yolo11n-seg.pt` por padrão; o Compose seleciona `yolo11n-seg_openvino_model` em OpenVINO para o portal. O rastreamento usa ByteTrack.

YouTube pode interromper ou restringir o fluxo. A geometria incluída é uma aproximação da imagem de referência e deve ser calibrada na transmissão real antes de tratar os totais como medição operacional.

### Pré-requisitos
- [Docker](https://www.docker.com/) e Docker Compose instalados.
- (Opcional para desenvolvimento local sem Docker): Node.js 20+, Python 3.10+ e PostgreSQL.

### Execução via Docker Compose (Recomendado)
Para subir todos os serviços (PostgreSQL, MediaMTX, Backend Node.js, AI Service Python e Frontend React) com um único comando:

```bash
docker compose up -d --build
```

O frontend roda em modo de desenvolvimento nessa configuração. Depois da primeira inicialização, alterações em `frontend/src/App.tsx`, `frontend/src/index.css` e nos demais arquivos do frontend aparecem automaticamente em `http://localhost:3000`, sem reconstruir o container. Use `docker compose up -d --build frontend` após alterar dependências do frontend.

Acessos:
- **Dashboard Web:** [http://localhost:3000](http://localhost:3000)
- **API Backend Node.js:** [http://localhost:4000](http://localhost:4000) (Health: `/health`)
- **API do Motor de IA Python:** [http://localhost:8000](http://localhost:8000) (Docs: `/docs`)
- **Streaming WebRTC MediaMTX:** [http://localhost:8889](http://localhost:8889)

---

## ⚖️ Observação Sobre Licenciamento do YOLO (Ultralytics)

O framework Ultralytics YOLO é distribuído sob licença **AGPL-3.0** (código aberto com compartilhamento mútuo) ou licença Enterprise comercial.
- Para **pesquisa acadêmica, desenvolvimento interno na universidade ou projetos open-source mantidos pela UESB**, a licença AGPL-3.0 é perfeitamente aderente.
- Caso o sistema venha a ser comercializado como software fechado (SaaS proprietário), a arquitetura do UEFlux IA foi construída com desacoplamento: o módulo de detecção pode ser substituído por modelos de licença permissiva como **YOLOv10 (Apache 2.0)** ou **RT-DETR (Apache 2.0)** via exportação ONNX sem impacto no restante da aplicação.
