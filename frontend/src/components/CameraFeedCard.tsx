import React from 'react';
import { Video, Radio, AlertCircle } from 'lucide-react';
import { Camera } from '../types';

interface CameraFeedCardProps {
  camera: Camera;
  mediamtxHost?: string;
}

export const CameraFeedCard: React.FC<CameraFeedCardProps> = ({ camera, mediamtxHost = 'http://localhost:8889' }) => {
  const isOnline = camera.status === 'ONLINE';

  return (
    <div className="bg-slate-900/80 border border-slate-800 rounded-2xl overflow-hidden flex flex-col">
      <div className="p-4 border-b border-slate-800 flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-white">{camera.name}</h3>
          <p className="text-xs text-slate-400">{camera.location}</p>
        </div>
        <div className="flex items-center gap-1.5 text-xs">
          <span className={`w-2 h-2 rounded-full ${isOnline ? 'bg-emerald-500 animate-pulse' : 'bg-slate-600'}`} />
          <span className={isOnline ? 'text-emerald-400 font-medium' : 'text-slate-500'}>
            {camera.status}
          </span>
        </div>
      </div>

      {/* Área de Visualização do Fluxo WebRTC/HLS */}
      <div className="aspect-video bg-slate-950 relative flex items-center justify-center border-b border-slate-800">
        {isOnline ? (
          <iframe
            src={`${mediamtxHost}/${camera.id}`}
            title={camera.name}
            className="w-full h-full border-none pointer-events-none"
            allow="autoplay"
          />
        ) : (
          <div className="text-center p-6 text-slate-500">
            <Radio className="w-8 h-8 mx-auto mb-2 opacity-40 animate-pulse" />
            <p className="text-xs font-medium">Fluxo aguardando transmissão RTSP</p>
            <p className="text-[10px] text-slate-600 mt-1 font-mono">{camera.id}</p>
          </div>
        )}

        {/* Overlay com badge de Linha Virtual */}
        <div className="absolute top-2 left-2 bg-slate-900/80 backdrop-blur px-2 py-0.5 rounded text-[10px] text-cyan-400 border border-slate-700/60 font-mono">
          YOLO26 + ByteTrack: Ativo
        </div>
      </div>

      <div className="p-3 bg-slate-900/40 text-[11px] text-slate-400 flex items-center justify-between">
        <span>Protocolo: WebRTC / RTSP</span>
        <span className="font-mono text-slate-300">Portão UESB</span>
      </div>
    </div>
  );
};
