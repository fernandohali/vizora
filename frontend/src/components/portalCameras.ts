import { useEffect, useState } from 'react';

export interface PortalCameraItem {
  id: string;
  name: string;
  location?: string;
  rtspUrl?: string;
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
function mergeWithBackend(base: PortalCameraItem[]): PortalCameraItem[] {
  const merged = base.map((cam) => {
    const remote = backendCameras.find((b) => b.id === cam.id);
    return remote && !cam.location ? { ...cam, location: remote.location } : cam;
  });
  backendCameras.forEach((remote) => {
    if (!merged.some((cam) => cam.id === remote.id)) merged.push(remote);
  });
  return merged;
}

export function usePortalCamerasList(): PortalCameraItem[] {
  const [list, setList] = useState<PortalCameraItem[]>(() => mergeWithBackend(loadPortalCameras()));

  useEffect(() => {
    let mounted = true;
    const handleUpdate = () => {
      setList(mergeWithBackend(loadPortalCameras()));
    };
    const fetchBackend = async () => {
      try {
        const response = await fetch(`${API_URL}/api/cameras`);
        if (!response.ok) return;
        const data = await response.json();
        if (!Array.isArray(data)) return;
        backendCameras = data
          .filter((c: any) => c && typeof c.id === 'string' && c.enabled !== false)
          .map((c: any) => ({ id: c.id, name: c.name || c.id, location: c.location || undefined }));
        if (mounted) handleUpdate();
      } catch {
        // backend indisponível: mantém a lista local
      }
    };
    void fetchBackend();
    const timer = window.setInterval(() => { void fetchBackend(); }, 30000);
    window.addEventListener(EVENT_NAME, handleUpdate);
    window.addEventListener('storage', handleUpdate);
    return () => {
      mounted = false;
      window.clearInterval(timer);
      window.removeEventListener(EVENT_NAME, handleUpdate);
      window.removeEventListener('storage', handleUpdate);
    };
  }, []);

  return list;
}
