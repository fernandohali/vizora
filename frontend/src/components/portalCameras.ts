import { useEffect, useState } from 'react';

export interface PortalCameraItem {
  id: string;
  name: string;
  location?: string;
  rtspUrl?: string;
  /** false = desligada pelo operador na Visão das câmeras. */
  enabled?: boolean;
}

export const PORTAL_CAMERAS: PortalCameraItem[] = [
  { id: 'cam-porta-1', name: 'Porta 1' },
  { id: 'cam-porta-2', name: 'Porta 2' },
  { id: 'cam-porta-3', name: 'Porta 3' },
];

const STORAGE_KEY = 'ueflux_portal_cameras_v1';
const EVENT_NAME = 'ueflux_portal_cameras_updated';

export function loadPortalCameras(): PortalCameraItem[] {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(STORAGE_KEY) : null;
    if (!raw) return PORTAL_CAMERAS;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return PORTAL_CAMERAS.map((def) => {
        const custom = parsed.find((p: any) => p && p.id === def.id);
        if (!custom) return def;
        const stored = { ...custom };
        delete stored.ip;
        if (typeof stored.location === 'string' && stored.location.startsWith('IP ')) {
          delete stored.location;
        }
        return { ...def, ...stored };
      });
    }
  } catch (err) {
    console.warn('Erro ao carregar câmeras salvas:', err);
  }
  return PORTAL_CAMERAS;
}

export function savePortalCamera(cam: PortalCameraItem): PortalCameraItem[] {
  const current = loadPortalCameras();
  const next = current.map((c) => (c.id === cam.id ? { ...c, ...cam } : c));
  if (!next.some((c) => c.id === cam.id)) {
    next.push(cam);
  }
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: next }));
    }
  } catch (err) {
    console.warn('Erro ao salvar câmera no localStorage:', err);
  }
  return next;
}

const API_URL = import.meta.env.VITE_API_URL ?? (typeof window === 'undefined' || ['localhost', '127.0.0.1'].includes(window.location.hostname) ? `http://${typeof window !== 'undefined' ? window.location.hostname : 'localhost'}:4000` : '');
let backendCameras: PortalCameraItem[] = [];

/** Portas fixas + câmeras extras cadastradas no backend; completa o local das portas com o do backend. */
function mergeWithBackend(base: PortalCameraItem[], includeDisabled: boolean): PortalCameraItem[] {
  const merged: PortalCameraItem[] = base.map((cam) => {
    const remote = backendCameras.find((b) => b.id === cam.id);
    const withLocation = remote && !cam.location ? { ...cam, location: remote.location } : cam;
    return { ...withLocation, enabled: remote?.enabled !== false };
  });
  backendCameras.forEach((remote) => {
    if (!merged.some((cam) => cam.id === remote.id)) merged.push(remote);
  });
  return includeDisabled ? merged : merged.filter((cam) => cam.enabled !== false);
}

/** Pede a todas as listas abertas nesta aba que releiam o backend (ex.: após ligar/desligar). */
export function notifyCamerasChanged() {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(EVENT_NAME));
}

/**
 * Câmeras do sistema. Por padrão omite as desligadas pelo operador (painel de fluxo,
 * monitor do portal etc.); a Visão das câmeras usa includeDisabled para poder religá-las.
 */
export function usePortalCamerasList({ includeDisabled = false }: { includeDisabled?: boolean } = {}): PortalCameraItem[] {
  const [list, setList] = useState<PortalCameraItem[]>(() => mergeWithBackend(loadPortalCameras(), includeDisabled));

  useEffect(() => {
    let mounted = true;
    const handleUpdate = () => {
      setList(mergeWithBackend(loadPortalCameras(), includeDisabled));
    };
    const fetchBackend = async () => {
      try {
        const response = await fetch(`${API_URL}/api/cameras`);
        if (!response.ok) return;
        const data = await response.json();
        if (!Array.isArray(data)) return;
        backendCameras = data
          .filter((c: any) => c && typeof c.id === 'string')
          .map((c: any) => ({ id: c.id, name: c.name || c.id, location: c.location || undefined, enabled: c.enabled !== false }));
        if (mounted) handleUpdate();
      } catch {
        // backend indisponível: mantém a lista local
      }
    };
    const handleChanged = () => { handleUpdate(); void fetchBackend(); };
    void fetchBackend();
    const timer = window.setInterval(() => { void fetchBackend(); }, 30000);
    window.addEventListener(EVENT_NAME, handleChanged);
    window.addEventListener('storage', handleUpdate);
    return () => {
      mounted = false;
      window.clearInterval(timer);
      window.removeEventListener(EVENT_NAME, handleChanged);
      window.removeEventListener('storage', handleUpdate);
    };
  }, [includeDisabled]);

  return list;
}
