# Editor de linhas do portal — calibração manual

Acesse \`http://localhost:3000/#portal\`. Em **Editar linhas no vídeo**, as linhas são sobrepostas ao stream MJPEG da IA como SVG interativo.

- **Verde (entrada):** arraste a linha inteira ou suas duas pontas para mover, inclinar e alterar a largura.
- **Amarela (confirmação):** aparece durante a edição. Defina-a mais ao fundo, no sentido permitido da passagem.
- **Seta vermelha:** acompanha a direção entre os centros das linhas.
- A área entre os segmentos é a região de passagem e aparece com leve preenchimento durante a edição.
- **Aplicar à IA:** envia ambas as linhas ao endpoint \`PUT /portal/{camera_id}/geometry\` em coordenadas normalizadas [0,1], sem reiniciar o vídeo. O contador da sessão é preservado, mas o estado dos IDs em passagem é reiniciado para não misturar geometria antiga e nova.
- **Cancelar:** descarta alterações ainda não aplicadas.
- **Padrão:** carrega as coordenadas iniciais para revisão, sem aplicar até o comando explícito.
- O navegador guarda a última configuração aplicada por ID de câmera no \`localStorage\`. Isso não é armazenamento centralizado por usuário ou por dispositivo.

Ao iniciar uma nova sessão, \`POST /portal/start\` recebe \`entry_line\` e \`confirmation_line\`, com dois pontos cada. A API valida linhas degeneradas e cruzadas e rejeita geometrias inválidas com HTTP 422.

## Processamento e contagem

O YOLO detecta pessoas, ByteTrack mantém IDs e o serviço calcula a posição dos pés em proporções do frame. O mesmo ID deve passar primeiro do lado externo para o interior da linha verde e, depois, para além da linha de confirmação. Retorno antes da confirmação e passagem lateral não geram entrada. A linha amarela só é desenhada durante a edição; ambas são usadas pelo Python.

## Verificação

\`\`\`powershell
git fetch origin
git switch feat/editor-linhas-arrastaveis
docker compose up -d --build ai-service frontend
docker compose exec ai-service python -m unittest discover -s tests -v
\`\`\`

Para validar manualmente:
1. Abra a transmissão e clique em **Editar linhas no vídeo**.
2. Arraste as duas extremidades da verde até a abertura física entre os quiosques.
3. Arraste as extremidades da amarela ao ponto de confirmação no corredor.
4. Clique **Aplicar à IA**. Verifique a mensagem de confirmação, o stream sem linhas impressas pelo Python e a atualização da geometria.
5. Observe pessoas entrando, saindo e passando lateralmente. Compare com a contagem manual para estimar falsos positivos e negativos.

**Importante:** não foi executada inferência com a live nem um build completo do frontend nesta sessão. O posicionamento final precisa de calibração real. Os endpoints de controle do stream precisam de autenticação e a resolução de fontes externas deve ser restrita antes de disponibilizar a aplicação publicamente.
