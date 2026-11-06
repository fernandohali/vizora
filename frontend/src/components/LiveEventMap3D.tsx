import { useMemo, useState } from 'react';
import { Activity, Camera, ChevronDown, ChevronUp, RotateCcw, Wifi, WifiOff } from 'lucide-react';
import './LiveEventMap3D.css';

type Props = {
  cameras: { id: string; name: string; location?: string; status?: string }[];
  stats: { totalEntries: number; totalExits: number; estimatedOccupancy: number };
  globalTracking: { unique_people: number; estimated_occupancy: number; events?: { global_id: string; camera_id: string; timestamp: number; type: string }[] } | null;
  portalLive: Record<string, { running: boolean; people: number }>;
};

const areas = [
  { id: 'cam-porta-1', name: 'Entrada principal', x: 7, y: 57, w: 26, h: 28, capacity: 20, color: '#43b9ff' },
  { id: 'cam-porta-2', name: 'PavilhÃ£o de estandes', x: 36, y: 17, w: 40, h: 52, capacity: 45, color: '#46d4a5' },
  { id: 'cam-porta-3', name: 'AuditÃ³rio', x: 79, y: 18, w: 17, h: 50, capacity: 60, color: '#a888ff' },
  { id: 'lounge', name: 'PraÃ§a de convivÃªncia', x: 36, y: 73, w: 60, h: 13, capacity: 30, color: '#f4a557' },
];

export function LiveEventMap3D({ cameras, stats, globalTracking, portalLive }: Props) {
  const [topDown, setTopDown] = useState(false);
  const [scale, setScale] = useState(1);
  const totalCameras = cameras.length;
  const online = Object.values(portalLive).filter(camera => camera.running).length;
  const alerts = useMemo(() => areas.filter(area => {
    const camera = portalLive[area.id];
    return camera?.running && camera.people / area.capacity >= .75;
  }), [portalLive]);
  const recent = (globalTracking?.events ?? []).filter(event => ['associated', 'first_detection'].includes(event.type)).slice(0, 4);

  return <main className="twin-page">
    <header className="twin-heading"><div><span className="twin-eyebrow"><Activity size={14}/> CENTRO INTELIGENTE DO EVENTO</span><h1>GÃªmeo digital Â· visÃ£o ao vivo</h1><p>Zonas e cÃ¢meras em perspectiva. A densidade usa detecÃ§Ãµes por cÃ¢mera; os marcadores nÃ£o representam posiÃ§Ãµes individuais.</p></div><span className="twin-live"><i/> {online}/{totalCameras} CÃ‚MERAS ONLINE</span></header>
    <section className="twin-kpis"><article><small>PESSOAS ÃšNICAS Â· SESSÃƒO</small><strong>{globalTracking?.unique_people ?? 'â€”'}</strong></article><article><small>ENTRADAS CONFIRMADAS</small><strong>{stats.totalEntries}</strong></article><article><small>OCUPAÃ‡ÃƒO ESTIMADA</small><strong>{globalTracking?.estimated_occupancy ?? stats.estimatedOccupancy}</strong></article><article><small>ALERTAS DE DENSIDADE</small><strong className={alerts.length ? 'warn' : ''}>{alerts.length}</strong></article></section>
    <div className="twin-layout"><section className={`twin-stage ${topDown ? 'top-down' : ''}`}>
      <div className="twin-toolbar"><span>MODELO ESPACIAL Â· DENSIDADE POR ZONA</span><div><button onClick={() => setTopDown(value => !value)}>{topDown ? 'Perspectiva 3D' : 'Vista superior'}</button><button aria-label="Afastar" onClick={() => setScale(value => Math.max(.8, value - .1))}><ChevronDown size={15}/></button><button aria-label="Aproximar" onClick={() => setScale(value => Math.min(1.3, value + .1))}><ChevronUp size={15}/></button><button aria-label="Restaurar vista" onClick={() => {setScale(1);setTopDown(false)}}><RotateCcw size={14}/></button></div></div>
      <div className="twin-viewport"><div className="twin-floor" style={{'--twin-scale': scale} as React.CSSProperties}>
        {areas.map(area => {
          const source = portalLive[area.id]; const people = source?.running ? source.people : null;
          const density = people === null ? 0 : Math.min(100, Math.round(people / area.capacity * 100));
          const level = density >= 85 ? 'critical' : density >= 65 ? 'warning' : 'normal';
          return <div key={area.id} className={`twin-zone ${level}`} style={{left:`${area.x}%`,top:`${area.y}%`,width:`${area.w}%`,height:`${area.h}%`,'--zone-color':area.color,'--heat':`${density}%`} as React.CSSProperties}>
            <div className="twin-zone-label"><strong>{area.name}</strong><span>{people === null ? 'Sem mediÃ§Ã£o' : `${people} visÃ­veis Â· ${density}%`}</span></div>
          </div>;
        })}
        {areas.slice(0,3).map((area,index) => {const state=portalLive[area.id];return <div className="twin-camera" key={area.id} style={{left:`${area.x+area.w/2}%`,top:`${Math.max(5,area.y-7)}%`,'--zone-color':area.color} as React.CSSProperties}><span className="camera-cone"/><Camera size={17}/><small>{`CAM-0${index+1}`}</small><i className={state?.running?'online':'offline'}/></div>})}
        {areas.slice(0,3).map((area,index)=>{const n=Math.min(10,portalLive[area.id]?.running?portalLive[area.id].people:0);return Array.from({length:n},(_,i)=><span className="twin-person-dot" key={`${area.id}-${i}`} style={{left:`${area.x+8+(i*17)%Math.max(10,area.w-12)}%`,top:`${area.y+20+(i*23)%Math.max(10,area.h-25)}%`,'--zone-color':area.color,'--delay':`${(i+index)%7/3}s`} as React.CSSProperties} title={`DetecÃ§Ã£o visÃ­vel em ${area.name}`}/>)})}
        <div className="twin-flow-line flow-a"/><div className="twin-flow-line flow-b"/><div className="twin-exit-label">SAÃDA</div>
      </div></div>
      <footer className="twin-legend"><span><i className="low"/> Baixa</span><span><i className="mid"/> AtenÃ§Ã£o â‰¥65%</span><span><i className="high"/> Alta â‰¥85%</span><span><i className="dot"/> DetecÃ§Ãµes aproximadas por cÃ¢mera</span></footer>
    </section>
    <aside className="twin-sidebar"><article className="twin-side-card"><h2>Câmeras por setor</h2>{cameras.slice(0,3).map(camera=>{const live=portalLive[camera.id];const isLive=live?.running;return <div className="twin-camera-row" key={camera.id}><span className={isLive ? 'twin-camera-status' : 'twin-camera-status off'}/><div><strong>{camera.name}</strong><small>{camera.location||camera.id}</small></div><b>{isLive ? `${live.people} pessoas` : 'Offline'}</b>{isLive ? <Wifi size={14}/> : <WifiOff size={14}/>}</div>})}</article>
      <article className="twin-side-card"><h2>TransiÃ§Ãµes globais recentes</h2>{recent.length?recent.map((event,index)=><div className="twin-event" key={`${event.global_id}-${event.timestamp}-${index}`}><strong>{event.global_id}</strong><span>{cameras.find(camera=>camera.id===event.camera_id)?.name??event.camera_id}</span><time>{new Date(event.timestamp*1000).toLocaleTimeString('pt-BR')}</time></div>):<p>Sem transiÃ§Ãµes de ID global nesta sessÃ£o.</p>}</article>
      <article className="twin-side-card"><h2>Fluxo entre zonas</h2><div className="twin-route"><span>Entrada</span><b>â†’</b><span>PavilhÃ£o</span></div><div className="twin-route"><span>PavilhÃ£o</span><b>â†’</b><span>AuditÃ³rio</span></div><small>Rotas ilustrativas. Vincule as transiÃ§Ãµes reais das cÃ¢meras para ativar o fluxo medido.</small></article>
      <article className="twin-side-card"><h2>Alertas de concentraÃ§Ã£o</h2>{alerts.length?alerts.map(alert=><p className="twin-alert" key={alert.id}>{alert.name}: {portalLive[alert.id]?.people} pessoas ({Math.round(portalLive[alert.id].people/alert.capacity*100)}%)</p>):<p>Nenhuma zona monitorada acima de 75%.</p>}</article>
    </aside></div>
  </main>;
}


