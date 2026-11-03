# Teste do portal com YouTube Live

Esta branch adiciona **Portal de contagem direcional** na página `http://localhost:3000/#portal`.

## Executar

```bash
git fetch origin
git checkout feat/monitoramento-portal-ia
docker compose up -d --build ai-service frontend
```

Confirme que PostgreSQL e backend estão rodando:

- `http://localhost:4000/health`
- `http://localhost:8000/health`
- `http://localhost:3000/#portal`

Na página, a fonte inicial é `https://www.youtube.com/watch?v=hMWSUCXkj6w`, usando o ID de câmera já cadastrado `cam-portao-principal`.

Clique em **Iniciar teste**. O serviço utiliza yt-dlp para resolver a URL HLS do YouTube; OpenCV lê os frames, YOLO detecta apenas pessoas, ByteTrack associa IDs temporários e o portal confirma cruzamentos **de baixo para cima**. O backend persiste só eventos `ENTRY`, que aparecem via WebSocket.

**Atenção:** a disponibilidade e o uso de vídeo público dependem das condições da transmissão. Para câmeras próprias, informe RTSP. O YouTube pode bloquear ou encerrar fluxos HLS, e a fonte pode exigir nova conexão. Não é possível garantir baixa latência nem acesso permanente.

## Regras e coordenadas

- ROI inicial em perspectiva (trapézio), coordenadas relativas à imagem: (0.401, 0.96) → (0.582, 0.96) → (0.515, 0.40) → (0.435, 0.40).
- Linha verde de entrada: y=0.78. Linha amarela de confirmação: y=0.65. Calibre conforme o frame real.
- Para registrar entrada, o mesmo ID deve estar na faixa inferior do corredor, cruzar a linha verde em direção ao topo e alcançar a zona de confirmação sem retornar.
- Saídas, deslocamentos laterais, pessoas já presentes acima da linha ao iniciar, e retornos antes da confirmação não são contados.
- Os controles no painel alteram a altura das duas linhas; alterações da ROI requerem editar `frontend/src/components/PortalMonitor.tsx` (ou melhorar futuramente com editor de polígono).
- A sessão zera ao reiniciar o worker, enquanto o histórico do backend permanece salvo.
- Os indicadores **armados** (vistos na região inferior) e **cruzaram** (passaram a linha verde, ainda aguardando a amarela) ajudam a diagnosticar por que o contador fica zero.
- Testes unitários da regra direcional: `docker compose exec ai-service python -m unittest discover -s tests -v`. Eles não substituem a validação visual com a live.
- A contagem de entradas não determina, sozinha, a ocupação total do local.

## Validações antes de produção

1. Verifique nos logs `docker compose logs -f ai-service` se a live foi aberta e o modelo carregou; caso contrário, leia o erro exibido na interface.
2. Observe o vídeo MJPEG com os retângulos identificados por ID e as linhas desenhadas. Um novo evento deve aparecer no histórico apenas após confirmação.
3. Teste pessoas indo para cima, para baixo e mudando de ideia. Ajuste a ROI e as linhas para reduzir oclusões entre os quiosques.
4. Compare os eventos registrados com uma contagem manual em vídeo gravado autorizado, calculando falsos positivos e entradas perdidas.
5. Antes da implantação, adicione autenticação aos endpoints de controle/stream, limite URLs de fontes aceitas para prevenir SSRF e proteja o endpoint de inserção de eventos com credencial de serviço. Essas medidas ainda não estão implementadas nesta branch.

**Estado da validação:** estrutura integrada no repositório, mas inferência YOLO/ByteTrack e conectividade real com a live **não foram executadas nesta sessão**. A contagem precisa ser confirmada no ambiente Docker do projeto.
