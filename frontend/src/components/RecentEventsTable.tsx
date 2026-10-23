import React from 'react';
import { AccessEvent } from '../types';
import { ArrowUpRight, ArrowDownLeft, Camera, Image as ImageIcon } from 'lucide-react';

interface RecentEventsTableProps {
  events: AccessEvent[];
}

export const RecentEventsTable: React.FC<RecentEventsTableProps> = ({ events }) => {
  return (
    <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="text-base font-semibold text-white">Últimos Acessos Registrados</h2>
          <p className="text-xs text-slate-400">Eventos de cruzamento de linha em tempo real</p>
        </div>
        <span className="text-xs text-cyan-400 bg-cyan-500/10 px-2.5 py-1 rounded-full border border-cyan-500/20">
          Feed ao vivo
        </span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-xs uppercase text-slate-400 border-b border-slate-800">
            <tr>
              <th className="py-3 px-3">Direção</th>
              <th className="py-3 px-3">Câmera / Local</th>
              <th className="py-3 px-3">Horário</th>
              <th className="py-3 px-3 text-center">Evidência Visual</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/60">
            {events.length === 0 ? (
              <tr>
                <td colSpan={4} className="py-8 text-center text-slate-500 text-xs">
                  Aguardando eventos de passagem das câmeras...
                </td>
              </tr>
            ) : (
              events.map((ev) => {
                const isEntry = ev.eventType === 'ENTRY';
                const date = new Date(ev.timestamp);
                const timeStr = date.toLocaleTimeString('pt-BR');

                return (
                  <tr key={ev.id} className="hover:bg-slate-800/30 transition-colors">
                    <td className="py-3 px-3">
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold ${
                          isEntry
                            ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                            : 'bg-rose-500/10 text-rose-400 border border-rose-500/20'
                        }`}
                      >
                        {isEntry ? (
                          <>
                            <ArrowDownLeft className="w-3.5 h-3.5" />
                            Entrada
                          </>
                        ) : (
                          <>
                            <ArrowUpRight className="w-3.5 h-3.5" />
                            Saída
                          </>
                        )}
                      </span>
                    </td>
                    <td className="py-3 px-3">
                      <div className="font-medium text-slate-200">
                        {ev.camera?.name || ev.cameraId}
                      </div>
                      <div className="text-xs text-slate-400">
                        {ev.camera?.location || 'Feira UESB'}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-slate-300 font-mono text-xs">
                      {timeStr}
                    </td>
                    <td className="py-3 px-3 text-center">
                      {ev.snapshotPath ? (
                        <a
                          href={`http://localhost:4000${ev.snapshotPath}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-xs text-cyan-400 hover:text-cyan-300 bg-cyan-500/10 px-2 py-1 rounded border border-cyan-500/20 transition-colors"
                        >
                          <ImageIcon className="w-3.5 h-3.5" />
                          Snapshot
                        </a>
                      ) : (
                        <span className="text-xs text-slate-500">—</span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
