# Fase 1 — Integridade da contagem e histórico por evento

## O que mudou

### Banco (Prisma, aplicado por `prisma db push` na subida do backend)
Só acréscimos; nenhuma coluna existente muda de tipo.

| Tabela / campo | Para quê |
|---|---|
| `monitored_events` | Evento monitorado (nome, local, fuso, início/fim, estado PLANNED/ACTIVE/CLOSED, ocupação inicial, resumo gravado no encerramento) |
| `monitored_event_cameras` | Câmeras e área de cada câmera no evento |
| `counting_lines` | Linha de contagem por câmera: padrão (`scopeKey=default`) ou específica do evento; ativa, modo (ENTRY_ONLY/EXIT_ONLY/BIDIRECTIONAL), inversão do sentido, geometria, versão |
| `occupancy_samples` | Ocupação estimada por minuto (não por quadro), com cobertura |
| `operator_adjustments` | Ajustes manuais com motivo e operador |
| `camera_status_logs` | Só as transições de estado de cada câmera (perda/retomada de sinal) |
| `access_events.passageUid` (único) | Idempotência: reenvio não duplica |
| `access_events.eventId`, `countingLineId`, `source`, `receivedAt` | Passagem ligada ao evento e ao portal |
| FK `access_events → cameras` | `RESTRICT` (antes `CASCADE`): apagar câmera não apaga histórico |

### Backend — APIs novas
- `GET/POST /api/monitored-events`, `GET /api/monitored-events/active`, `GET/PATCH /api/monitored-events/:id`
- `POST /api/monitored-events/:id/start` (um evento ativo por vez) e `/close` (grava o resumo)
- `GET /api/monitored-events/:id/summary | occupancy | passages | adjustments`, `POST .../adjustments`
- `GET /api/counting-lines`, `GET /api/counting-lines/resolve/:cameraId[?format=ai]`, `PUT/DELETE /api/counting-lines/:cameraId`
- `POST /api/events/batch` (lote idempotente vindo da fila da IA)
- `POST /api/cameras/:id/status`, `GET /api/cameras/:id/status-log`
- `GET /api/stats/realtime` agora é do evento em andamento (ou do dia local no fuso `EVENT_TIMEZONE`), com `occupancy.kind = "estimate"`, `reliable` e `coverage.warnings`. Os campos antigos continuam.

### Backend — correções
- "Hoje" era calculado em UTC (zerava às 21h na Bahia); agora usa o fuso do evento.
- `POST /people/:id/photo` criava uma ENTRADA falsa quando a pessoa não tinha passagens — removido.
- Exclusões de pessoa e "limpar dados de teste" não apagam mais passagens de eventos (encerrados ou, no caso da limpeza, qualquer evento).
- A retenção de IDs internos não age durante um evento em andamento.

### Serviço de IA
- `app/vision/passage_rules.py`: regras da linha (ativar/desativar, modo, inversão, sair-e-voltar com o mesmo track conta as duas passagens, proteção contra reversão imediata).
- `app/services/outbox.py`: fila SQLite em `data/ai-state/` — passagem gravada em disco com `passageUid` antes do envio; reenvio com backoff; itens recusados vão para "dead letter" consultável em `GET /monitoring/outbox?dead=true`.
- Passagem sem ID global é gravada na hora (antes ficava pendente e podia se perder).
- Linha desativada continua detectando e rastreando; só não gera passagens. "Só vídeo" passou a ser a opção `analysis=false` (configurações antigas com contagem e overlay desligados são migradas para isso).
- Configuração da linha vem do backend; `portal_geometries.json` vira cópia local para quando o backend estiver fora.
- `POST /monitoring/event-changed` (chamado pelo backend ao iniciar/encerrar evento) zera IDs/contadores do vídeo e recarrega as linhas.
- Estados das câmeras vão ao backend pela mesma fila.

## Testes

Todos com dados simulados, exceto o teste de fumaça com câmera real.

| Teste | Onde | Resultado |
|---|---|---|
| Regras de passagem (cenários 1, 2, 3, 4, 8 + modos/inversão) | `ai-service/tests/test_passage_rules.py` | passou |
| Fila persistente (cenário 10 na IA, idempotência, dead letter) | `ai-service/tests/test_outbox.py` | passou |
| Testes antigos (gate, rastreamento global) | `ai-service/tests/` | passaram (53 no total) |
| Backend (cenários 9, 10, 11, 12, idempotência, ocupação, fuso, linhas) | `backend/test/phase1.test.ts` | 24/24 |
| Integração fila da IA → backend real | `ai-service/tests/e2e_outbox_backend.py` | passou |
| Loop do worker com câmera real (linha ativa/desativada) | `ai-service/tests/smoke_worker_live.py` | passou |

Comandos (banco de teste, nunca o de produção):

```bash
cd ai-service && python -m unittest discover -s tests -v
cd backend && DATABASE_URL=postgresql://...:5432/ueflux_test AI_NOTIFY_DISABLED=1 npm test
```

## Ainda não validado fisicamente
- Contagem com pessoas reais cruzando os portais configurados (precisa de vídeo gravado ou teste no local).
- Cenários 5, 6 e 7 (multicâmera) — Fase 2.
- Painel ainda usa as telas atuais; as novas telas (eventos, portais, histórico) são da Fase 4.

## Implantação (não feita — precisa de janela de manutenção)
1. `pg_dump` do `ueflux_db`.
2. Levar a branch para a pasta de produção.
3. `npm run build` do backend (o `dist/` é montado no container).
4. `mkdir -p data/ai-state` e `docker compose up -d backend ai-service` (o backend roda `prisma db push` ao subir).
5. Conferir `GET /api/stats/realtime`, `GET /monitoring/outbox` e as câmeras no painel.
