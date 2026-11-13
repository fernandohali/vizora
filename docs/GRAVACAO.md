# Gravação das câmeras (no lugar de um DVR)

O serviço `recorder` grava o **vídeo original** de cada câmera, sem recodificar
(quase não usa CPU nem GPU) e sem as informações da IA. Grava mesmo se a IA
parar ou reiniciar.

- Arquivos MP4 de 15 minutos, alinhados ao relógio, no horário local:
  `~/CPDS/gravacoes/<câmera>/AAAA-MM-DD_HH-MM-SS.mp4`
- MP4 fragmentado: se o gravador cair no meio, o arquivo continua tocando.
- Câmera que cai é reconectada sozinha a cada 5 s.
- Guarda **24 horas** e apaga os mais antigos se o disco ficar com menos de
  **20 GB** livres.

Por que `ffmpeg` e não o MediaMTX: com a câmera de 2560×1440 (Entrada
principal), o MediaMTX 1.21 derruba a conexão a cada ~11 s ("buffer length
exceeds 64") e a gravação fica com buracos; o `ffmpeg` grava contínuo.

## Espaço em disco (medido em 13/11/2026)
| Câmera | Fluxo | Por dia |
|---|---|---|
| cam-extra-8cc4 Entrada da funto 1 | 6,2 Mbps | ~67 GB |
| cam-extra-8cd9 Entrada principal | 2,5 Mbps | ~27 GB |
| cam-extra-70d7 Sala de jogos | 2,3 Mbps | ~24 GB |
| cam-extra-5d59 Corredor sala de jogo | 2,2 Mbps | ~24 GB |
| cam-extra-8d56 Entrada dos funtos 2 | 1,0 Mbps | ~11 GB |

As 5 juntas: ~153 GB por dia. O disco do servidor é o mesmo do sistema.

## Configuração (fora do Git)
`~/CPDS/gravacao/cameras.tsv` (modelo em `recorder/cameras.example.tsv`), uma
câmera por linha, `id<TAB>url`. Tem usuário e senha: `chmod 600`. Para tirar ou
pôr uma câmera, edite o arquivo e rode `docker compose up -d recorder --force-recreate`.

No `docker-compose.override.yml`:

```yaml
  recorder:
    image: ueflux-ia-ai-service      # reaproveita a imagem da IA, que já tem ffmpeg
    container_name: ueflux_recorder
    restart: unless-stopped
    network_mode: host
    entrypoint: ["bash", "/recorder/record.sh"]
    environment:
      TZ: America/Bahia
      RECORD_SEGMENT_SECONDS: "900"
      RECORD_KEEP_HOURS: "24"
      RECORD_MIN_FREE_GB: "20"
    volumes:
      - ./recorder:/recorder:ro
      - /home/sipesquisa/CPDS/gravacao/cameras.tsv:/recorder-config/cameras.tsv:ro
      - /home/sipesquisa/CPDS/gravacoes:/recordings
```

## Assistir
Os arquivos abrem no VLC ou no navegador. Para copiar um trecho para o seu
computador:

```bash
scp "sipesquisa:CPDS/gravacoes/cam-extra-8cc4/2026-11-13_19-*.mp4" .
```

Acompanhar: `docker logs -f ueflux_recorder`.
