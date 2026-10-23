export interface AccessEvent {
  id: number;
  cameraId: string;
  trackerId?: number;
  eventType: 'ENTRY' | 'EXIT';
  confidence?: number;
  snapshotPath?: string;
  timestamp: string;
  camera?: {
    name: string;
    location: string;
  };
}

export interface RealtimeStats {
  totalEntries: number;
  totalExits: number;
  estimatedOccupancy: number;
  onlineCameras: number;
  totalCameras: number;
  lastUpdated: string;
}

export interface Camera {
  id: string;
  name: string;
  location: string;
  rtspUrl: string;
  status: 'ONLINE' | 'OFFLINE' | 'WARNING';
}
