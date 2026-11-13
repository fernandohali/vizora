import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';

const AI_URL = import.meta.env.VITE_AI_URL ?? (['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${window.location.hostname}:8000` : '/ai');

type FrameState = 'loading' | 'live' | 'reconnecting' | 'error';

/**
 * Vídeo ao vivo de uma câmera por quadros JPEG pedidos em sequência.
 *
 * Substitui o <img src=".../stream"> (MJPEG): cada MJPEG prende uma conexão HTTP
 * para sempre e o navegador só abre 6 por endereço (somando abas). Com o mosaico
 * aberto, o vídeo ampliado e o do portal ficavam pretos esperando conexão.
 * Aqui cada pedido termina na hora; não há conexão presa nem buffer de proxy.
 * Usa o quadro que a IA já decodificou: não abre conexão nova com a câmera.
 */
export function LiveFrame({
  cameraId,
  width = 960,
  quality = 70,
  fps = 6,
  className,
  alt,
  showStatus = true,
}: {
  cameraId: string;
  width?: number;
  quality?: number;
  fps?: number;
  className?: string;
  alt: string;
  showStatus?: boolean;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [state, setState] = useState<FrameState>('loading');
  const urlRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let controller: AbortController | null = null;
    let failures = 0;
    setState('loading');

    const schedule = (ms: number) => {
      if (!cancelled) timer = window.setTimeout(() => void tick(), ms);
    };

    const tick = async () => {
      if (cancelled) return;
      if (document.hidden) { schedule(1000); return; } // aba em segundo plano: não gasta banda
      const started = performance.now();
      controller = new AbortController();
      const abortTimer = window.setTimeout(() => controller?.abort(), 8000);
      try {
        const response = await fetch(
          `${AI_URL}/portal/${encodeURIComponent(cameraId)}/frame.jpg?width=${width}&quality=${quality}&t=${Date.now()}`,
          { cache: 'no-store', signal: controller.signal },
        );
        const blob = await response.blob();
        if (cancelled) return;
        if (response.ok && blob.size > 0) {
          const next = URL.createObjectURL(blob);
          if (urlRef.current) URL.revokeObjectURL(urlRef.current);
          urlRef.current = next;
          setSrc(next);
          setState('live');
          failures = 0;
          schedule(Math.max(0, 1000 / fps - (performance.now() - started)));
          return;
        }
        // 503: câmera conectando/reconectando (a IA manda uma imagem de aviso)
        failures += 1;
        if (response.status === 503 && blob.size > 0 && !urlRef.current) {
          const next = URL.createObjectURL(blob);
          urlRef.current = next;
          setSrc(next);
        }
        setState(response.status === 404 ? 'error' : 'reconnecting');
      } catch {
        if (cancelled) return;
        failures += 1;
        setState(failures >= 4 ? 'error' : 'reconnecting');
      } finally {
        window.clearTimeout(abortTimer);
      }
      // Nova tentativa com espera crescente (0,5 s → 8 s).
      schedule(Math.min(8000, 500 * 2 ** Math.min(failures - 1, 4)));
    };

    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller?.abort();
    };
  }, [cameraId, width, quality, fps]);

  useEffect(() => () => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
  }, []);

  return (
    <>
      {src && <img src={src} alt={alt} className={className} draggable={false} />}
      {showStatus && state !== 'live' && (
        <div className={`live-frame-status ${state}`} role="status">
          {state === 'error'
            ? 'Vídeo indisponível. Tentando novamente…'
            : <><RefreshCw size={15} className="spin" /> {state === 'loading' ? 'Carregando vídeo…' : 'Reconectando…'}</>}
        </div>
      )}
    </>
  );
}
