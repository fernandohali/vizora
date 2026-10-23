# UEFlux IA

**Sistema Inteligente de Contagem e Monitoramento de Acesso de Pessoas — UESB**

O **UEFlux IA** é uma solução de visão computacional e inteligência artificial voltada para o monitoramento contínuo, seguro e em tempo real do fluxo de pessoas durante eventos, feiras acadêmicas e ambientes de circulação no campus da Universidade Estadual do Sudoeste da Bahia (UESB).

---

## 🚀 Principais Funcionalidades

- **Contagem Automática Bidirecional:** Contabilização precisa de entradas e saídas de pessoas utilizando linhas virtuais e rastreamento de trajetórias.
- **Identificação do Fluxo por Câmera/Setor:** Monitoramento simultâneo de múltiplos acessos (portões, pavilhões, auditórios, módulos).
- **Registro Temporal Auditável:** Armazenamento de data, hora e duração com vinculação a snapshots (fotos) do evento de passagem.
- **Dashboard em Tempo Real:** Painel web interativo exibindo o número de pessoas presentes no recinto no momento, picos de entrada e taxa de rotatividade.
- **Relatórios e Análises:** Gráficos de densidade temporal, histórico por período e exportação de dados para planejamento e segurança.
- **Compatibilidade com Câmeras IP Existentes:** Integração direta com fluxos RTSP/ONVIF sem necessidade de aquisição de hardware proprietário.
- **Privacidade e LGPD por Design:** Foco na análise de fluxo e contagem anônima sem dependência obrigatória de biometria facial intrusiva.

---

## 📁 Estrutura do Projeto

```text
UEFlux-IA/
├── backend/
│   ├── app/
│   │   ├── api/           # Rotas REST e WebSocket para estatísticas e eventos
│   │   ├── core/          # Configurações globais e inicialização de banco
│   │   ├── models/        # Modelos relacionais (Camera, AccessEvent)
│   │   ├── schemas/       # Schemas Pydantic de validação
│   │   └── vision/        # Pipeline de Visão Computacional (YOLO + ByteTrack + Linhas de Contagem)
│   ├── main.py            # Ponto de entrada da aplicação FastAPI
│   └── requirements.txt   # Dependências do backend em Python
├── config/
│   └── cameras.example.json # Modelo de configuração de câmeras RTSP e linhas virtuais
├── data/
│   ├── snapshots/         # Imagens geradas nos eventos de entrada/saída
│   └── ueflux.db          # Base de dados local (SQLite / aiosqlite)
├── frontend/              # Interface do Dashboard (React / Vite)
├── .env.example           # Variáveis de ambiente de exemplo
├── .gitignore             # Arquivos ignorados pelo controle de versão
├── ARCHITECTURE.md        # Detalhamento técnico e análise de privacidade (LGPD)
└── README.md              # Documentação principal do projeto
```

---

## 🛠️ Stack Tecnológica

- **Linguagem & Framework:** Python 3.10+, FastAPI
- **Visão Computacional & IA:** Ultralytics YOLO (v8/v11), Supervision, OpenCV, ByteTrack
- **Banco de Dados:** SQLAlchemy assíncrono + SQLite (ou PostgreSQL para produção de larga escala)
- **Comunicação em Tempo Real:** WebSockets
- **Interface Web:** React / Next.js / Tailwind CSS

---

## ⚡ Guia Rápido de Instalação (Backend)

### 1. Criar e ativar ambiente virtual
```bash
cd backend
python -m venv .venv

# Windows (PowerShell):
.venv\Scripts\Activate.ps1

# Linux/macOS:
source .venv/bin/activate
```

### 2. Instalar dependências
```bash
pip install -r requirements.txt
```

### 3. Configurar variáveis de ambiente
Copie o arquivo `.env.example` na raiz do projeto para `.env`:
```bash
copy ..\.env.example .env
```

### 4. Executar o servidor FastAPI
```bash
uvicorn main:app --reload --host 0.0.0.0 --port 8000
```
O servidor estará disponível em:
- **API & Docs interativa:** [http://localhost:8000/docs](http://localhost:8000/docs)
- **Snapshot Storage:** [http://localhost:8000/snapshots](http://localhost:8000/snapshots)

---

## 📄 Decisão de Projeto: Contagem de Fluxo vs. Reconhecimento Facial

Para uma análise comparativa aprofundada de requisitos, hardware e conformidade com a LGPD (Lei Geral de Proteção de Dados), consulte o documento [ARCHITECTURE.md](ARCHITECTURE.md).
