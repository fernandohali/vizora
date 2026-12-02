# Vizora

**Sistema Inteligente de Contagem e Monitoramento de Acesso de Pessoas — UESB**

O **Vizora** é uma solução de visão computacional e inteligência artificial projetada para monitorar a circulação de pessoas durante eventos e feiras acadêmicas na Universidade Estadual do Sudoeste da Bahia (UESB). O sistema utiliza câmeras IP existentes para realizar a contagem automática de entradas e saídas através do cruzamento de linhas virtuais, sem dependência intrusiva de biometria facial, respeitando os preceitos da LGPD.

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

### Associação global entre as três câmeras (protótipo)

O portal agora atribui um ID de sessão como `P-A1B2C3-0001` a cada trajetória. O serviço compartilha um gerenciador entre os três workers, extrai um vetor visual do recorte da pessoa e tenta reutilizar o ID apenas quando aparência, rota e intervalo de deslocamento concordam. Casos ambíguos recebem IDs distintos. O painel mostra pessoas únicas estimadas, ocupação e observações por câmera em `/tracking` e na seção **Pessoas únicas na sessão**. Entradas e saídas continuam exigindo o cruzamento direcional das duas linhas; passagens repetidas de um mesmo ID enquanto ele permanece dentro não incrementam a entrada novamente.

Configure as transições em `.env` com `UEFLUX_ROUTES=cam-porta-1>cam-porta-2:2:120,cam-porta-2>cam-porta-3:2:120`. Cada par é direcional, com tempo mínimo e máximo em segundos. Para câmeras com campos de visão sobrepostos, use mínimo `0`. Rotas não listadas nunca são associadas. Ajuste `UEFLUX_MATCH_THRESHOLD` e `UEFLUX_MATCH_MARGIN` somente após medir erros nos vídeos de validação. IDs e observações ficam na memória da IA por `UEFLUX_ID_RETENTION_SECONDS` (padrão: 3600 segundos). O backend mantém o ID nos eventos de acesso por `GLOBAL_ID_RETENTION_HOURS` (padrão: 24 horas), após o qual o campo é apagado; o evento de passagem permanece.

O extrator atual usa ResNet18 pré treinado em ImageNet como **linha de base de aparência**, não um modelo ReID calibrado para estas câmeras. Portanto, a associação é experimental e a métrica de pessoas únicas é estimada. Antes de operar com RTSP real, valide vídeos sincronizados com trajetórias conhecidas, calibre os limiares e a topologia das rotas, e substitua o extrator por pesos ReID validados para os ângulos e a iluminação do local. A memória de IDs da IA reinicia com o processo; o prefixo da sessão evita colisão com IDs antigos no banco.

**Validação de contagem:** o indicador de entradas confirmadas do painel usa apenas eventos novos que cruzaram as linhas no sentido correto e receberam ID global. Eventos antigos permanecem no histórico com `validated=false` e não entram nesse indicador. O gerenciador não atribui o mesmo ID a dois rastros simultâneos da mesma câmera, tenta recuperar IDs após uma breve oclusão na mesma área e deixa associações ambíguas pendentes. Ele também registra eventos duplicados evitados e inversões de direção muito rápidas para revisão. `UEFLUX_PROBABLE_THRESHOLD` controla o limiar de candidatos incertos e `UEFLUX_REVERSAL_GUARD_SECONDS` o intervalo mínimo entre eventos de sentidos opostos (padrão: 5 s). `/tracking` mostra o número de rastros incertos e lista para revisão apenas os que têm passagem de linha pendente; um evento pendente não aumenta a contagem confirmada. O painel de câmeras mostra separadamente detecções visíveis, FPS, atraso interno de processamento e quadros ignorados.

Na lista de associações incertas, o operador pode confirmar um ID candidato ou marcar **Pessoa diferente**. A decisão usa `POST /tracking/resolve` e libera eventuais passagens pendentes daquele rastro enquanto o worker e o registro pendente ainda existem. Após a expiração do registro (até 120 s) ou a parada do worker, o evento não é inventado como entrada confirmada. A revisão não usa reconhecimento facial ou identidade civil.

O painel aceita uma contagem manual de referência para comparar com as entradas confirmadas **da sessão atual**. Ele mostra a diferença com sinal e o erro absoluto relativo. Esse número é um instrumento de validação; só faz sentido quando a contagem manual e a IA cobrem o mesmo intervalo e os mesmos acessos.

Para testar arquivos no contêiner, monte os três vídeos em um volume legível pelo serviço de IA e inicie cada câmera com uma URL `file:///caminho/no/container/video.mp4`. A leitura de arquivos respeita o FPS do vídeo. Inicie os três workers próximos no tempo e use gravações com relógios alinhados; as regras de transição usam o relógio do servidor.

### Contagem direcional no corredor central

As três câmeras das portas estão cadastradas como `cam-porta-1`, `cam-porta-2` e `cam-porta-3` (canais 1, 2 e 3 do NVR). O portal permite selecionar uma porta e calibra as linhas separadamente. As fontes RTSP ficam nas variáveis `PORTA_1_RTSP_URL`, `PORTA_2_RTSP_URL` e `PORTA_3_RTSP_URL` do arquivo local `.env`, ignorado pelo Git; o navegador recebe apenas a indicação de que a fonte está configurada. A associação presumida usa os canais 1, 2 e 3 do gravador Intelbras. Confirme os canais e a conectividade antes do uso operacional.

Para reduzir atraso, o portal decodifica continuamente o RTSP e processa sempre o quadro mais recente. A taxa de processamento aparece em **Velocidade** no painel. O Compose usa o modelo YOLO26 montado de `ai-service/models` (`UEFLUX_PERSON_MODEL`, padrão `/app/models/yolo26s_openvino_model`); no servidor com GPU NVIDIA a inferência roda em PyTorch CUDA (ver `docs/GPU_NVIDIA.md`). `UEFLUX_INFERENCE_SIZE` (configurado como `384` no Compose), `UEFLUX_TORCH_THREADS` (padrão `2`) e `UEFLUX_OV_THREADS` (padrão `2`) controlam o custo da inferência. Para mudar a resolução, reexporte o modelo com o mesmo tamanho. Cada câmera precisa de linhas calibradas no vídeo: após reiniciar o serviço, o painel mostra as linhas ativas na IA e avisa quando a calibração guardada no navegador ainda não foi reaplicada.

O serviço Python oferece dois modos de contagem: câmeras compatíveis com a linha única existente e o portal com confirmação direcional. O portal aceita RTSP, arquivo de vídeo e URL de transmissão do YouTube. Para o modo confirmado, envie duas linhas e um polígono ROI em coordenadas normalizadas (0 a 1), conforme `config/contador_corredor.example.json`. O mesmo ID precisa cruzar as duas linhas em sequência. Da linha verde para a laranja registra `ENTRY`; no sentido inverso registra `EXIT`. `passages` soma os dois eventos. Um retorno antes da segunda linha não é contado. Os totais exibidos pelo serviço de IA são desta sessão; os eventos ficam gravados no backend.

Com o stack iniciado, abra `http://localhost:8000/docs` e use `POST /portal/start` com o conteúdo de `docs/TESTE_PORTAL_LIVE.md` ou os parâmetros do exemplo de câmera. Substitua a URL de exemplo pela URL pública da live ou pelo RTSP real. Para interromper, use `POST /portal/{camera_id}/stop`. Sem `UEFLUX_PERSON_MODEL`, o código usa `yolo11n-seg.pt`; o Compose seleciona o YOLO26 de `ai-service/models`. O rastreamento usa ByteTrack.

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

### Configuração e produção

1. Copie `.env.example` para `.env` e preencha câmeras, login do painel e segredos (`openssl rand -hex 32`). O `.env` nunca vai para o Git.
2. No servidor de produção (GPU NVIDIA, rede do host, túnel Cloudflare e gravação), copie `docker-compose.override.example.yml` para `docker-compose.override.yml` e ajuste os caminhos. O Compose carrega o override automaticamente.
3. A produção é atualizada por push na branch `devops` (CI, deploy por runner na rede privada, health checks e rollback automático). Para atualizar à mão: `bash scripts/deploy-remote.sh "$PWD" devops`. Detalhes em `docs/DEVOPS.md`.

### Documentação

| Documento | Assunto |
| :--- | :--- |
| `ARCHITECTURE.md` | Arquitetura, privacidade e LGPD |
| `docs/FASE1_INTEGRIDADE.md` | Integridade da contagem e histórico por evento |
| `docs/CONTAGEM_PRESENTES.md` | Contagem de pessoas presentes |
| `docs/EDITOR_LINHAS.md` | Editor das linhas de contagem |
| `docs/TESTE_PORTAL_LIVE.md` | Teste do portal com vídeo ao vivo |
| `docs/GPU_NVIDIA.md` | Inferência na GPU NVIDIA |
| `docs/GRAVACAO.md` | Gravação contínua das câmeras |
| `docs/DEVOPS.md` | CI/CD, branches, runner, rollback e troubleshooting |
| `docs/DEPLOY_AUTOMATICO.md` | Atualização manual do servidor |

### Execução local com GPU AMD no Windows

No Windows 11 24H2 ou mais recente, o serviço de IA pode usar Windows ML com uma exportação ONNX. Para a RX 7600, o runtime seleciona o provedor de GPU quando o driver e o provedor estão disponíveis. Esse caminho é local e não depende do modelo OpenVINO/CPU do Compose.

No PowerShell, a partir de `ai-service`, instale as dependências Python do projeto e gere/teste o modelo:

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe scripts\export_rx7600_model.py
```

Inicie o serviço local com esse mesmo Python na porta `8001`. Se `ai-service/models/yolo11n-seg.onnx` existir, o portal o seleciona automaticamente no Windows; caso contrário, mantém o modelo configurado. O status do portal informa o provedor reportado pelo runtime. A primeira exportação baixa `yolo11n-seg.pt` se os pesos ainda não estiverem no cache.

---

## ⚖️ Observação Sobre Licenciamento do YOLO (Ultralytics)

O framework Ultralytics YOLO é distribuído sob licença **AGPL-3.0** (código aberto com compartilhamento mútuo) ou licença Enterprise comercial.
- Para **pesquisa acadêmica, desenvolvimento interno na universidade ou projetos open-source mantidos pela UESB**, a licença AGPL-3.0 é perfeitamente aderente.
- Caso o sistema venha a ser comercializado como software fechado (SaaS proprietário), a arquitetura do Vizora foi construída com desacoplamento: o módulo de detecção pode ser substituído por modelos de licença permissiva como **YOLOv10 (Apache 2.0)** ou **RT-DETR (Apache 2.0)** via exportação ONNX sem impacto no restante da aplicação.

### Perfil RX 7600 com FPS priorizado

No PowerShell, dentro de `ai-service`, gere o detector YOLO11n ONNX e inicie o servico nativo:

```powershell
.\.venv\Scripts\python.exe scripts\export_rx7600_detector.py
.\scripts\run_rx7600.ps1
```

Esse perfil usa caixas delimitadoras em vez das mascaras do modelo de segmentacao. A base da caixa continua servindo como ponto dos pes da contagem. Para preservar mascaras, defina `UEFLUX_PERSON_MODEL` para `models\yolo11n-seg.onnx` antes de iniciar o servico.
