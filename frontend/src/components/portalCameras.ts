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

export function usePortalCamerasList(): PortalCameraItem[] {
  const [list, setList] = useState<PortalCameraItem[]>(() => loadPortalCameras());

  useEffect(() => {
    const handleUpdate = () => {
      setList(loadPortalCameras());
    };
    window.addEventListener(EVENT_NAME, handleUpdate);
    window.addEventListener('storage', handleUpdate);
    return () => {
      window.removeEventListener(EVENT_NAME, handleUpdate);
      window.removeEventListener('storage', handleUpdate);
    };
  }, []);

  return list;
}
