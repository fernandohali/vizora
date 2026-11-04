import { useEffect, useState } from 'react';
import { Play, Square, Video } from 'lucide-react';
import './PortalMonitor.css';

const AI_URL = import.meta.env.VITE_AI_URL ?? 'http://localhost:8000';
const INITIAL_SOURCE = 'https://www.youtube.com/watch?v=hMWSUCXkj6w';
type Status = {camera_id:string; running:boolean; status:string; entries:number; people_visible:number; processed_frames:number; armed?:number; crossed?:number; error?:string};

export function PortalMonitor(){
 const [source,setSource]=useState(INITIAL_SOURCE);
 const [cameraId,setCameraId]=useState('cam-portao-principal');
 const [activeId,setActiveId]=useState('cam-portao-principal');
 const [status,setStatus]=useState<Status|null>(null);
 const [error,setError]=useState('');
 const [busy,setBusy]=useState(false);
 const [entry,setEntry]=useState(.78);
 const [confirm,setConfirm]=useState(.71);
 useEffect(()=>{
   let mounted=true;
   async function poll(){
     try{
       const r=await fetch(AI_URL+'/portal/'+encodeURIComponent(activeId)+'/status');
       if(r.ok&&mounted)setStatus(await r.json());
     }catch{if(mounted)setError('Não foi possível acessar o serviço Python na porta 8000.');}
   }
   void poll();const t=window.setInterval(()=>void poll(),1800);
   return()=>{mounted=false;window.clearInterval(t);};
 },[activeId]);
 async function start(){
   setBusy(true);setError('');
   try{
     const r=await fetch(AI_URL+'/portal/start',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
       camera_id:cameraId,source,entry_y:entry,confirm_y:confirm,model_name:'yolo26n.pt',
       roi:[[.408,.78],[.569,.78],[.513,.47],[.443,.47]],confidence:.38
     })});
     const data=await r.json();
     if(!r.ok)throw Error(typeof data.detail==='string'?data.detail:'Falha na inicialização');
     setStatus(data);setActiveId(cameraId);
   }catch(e){setError(e instanceof Error?e.message:'Erro desconhecido');}finally{setBusy(false);}
 }
 async function stop(){
   setBusy(true);setError('');
   try{
     const r=await fetch(AI_URL+'/portal/'+encodeURIComponent(activeId)+'/stop',{method:'POST'});
     if(!r.ok)throw Error('Não foi possível interromper o processamento');
     setStatus(await r.json());
   }catch(e){setError(e instanceof Error?e.message:'Erro de comunicação');}finally{setBusy(false);}
 }
 const running=Boolean(status?.running);
 return <article className="panel portal-panel" id="portal">
   <div className="panel-heading"><div><div className="section-kicker">LABORATÓRIO DE IA</div><h2>Portal de contagem direcional</h2></div><span className="portal-badge">{status?.status==='processing'?'● IA PROCESSANDO':running?'● CONECTANDO':'○ PARADO'}</span></div>
   <p className="portal-subtitle">Vídeo com detecção de pessoas e rastreamento de IDs. O portal é a abertura entre os quiosques. A linha verde marca a entrada; a IA confirma a trajetória internamente e ignora o retorno.</p>
   <div className="portal-layout">
     <div><div className="portal-view">
       {running?<img src={AI_URL+'/portal/'+encodeURIComponent(activeId)+'/stream'} alt="Vídeo monitorado com caixas, IDs e linhas virtuais"/>:
       <div className="portal-placeholder"><Video size={32}/><strong>Aguardando câmera</strong><span>Inicie a análise para visualizar a IA sobre o vídeo.</span></div>}
     </div><div className="portal-legend">🟢 Linha de entrada · 🔴 Sentido permitido · Confirmação interna</div></div>
     <div className="portal-controls">
       <div className="portal-metrics"><div><small>Entradas confirmadas nesta sessão</small><strong>{status?.entries??0}</strong></div><div><small>Pessoas no corredor</small><strong>{status?.people_visible??0}</strong></div><div><small>Aproximando</small><strong>{status?.armed??0}</strong></div><div><small>Cruzaram aguardando confirmação</small><strong>{status?.crossed??0}</strong></div></div>
       <label>Fonte (YouTube ao vivo, RTSP ou HTTP)<input value={source} onChange={e=>setSource(e.target.value)} disabled={running}/></label>
       <label>Identificador da câmera no banco<input value={cameraId} onChange={e=>setCameraId(e.target.value)} disabled={running}/></label>
       <label>Linha de entrada ({Math.round(entry*100)}% altura)<input type="range" min=".66" max=".90" step=".01" value={entry} onChange={e=>setEntry(Number(e.target.value))} disabled={running}/></label>
       <label>Linha de confirmação ({Math.round(confirm*100)}% altura)<input type="range" min=".59" max=".76" step=".01" value={confirm} onChange={e=>setConfirm(Number(e.target.value))} disabled={running}/></label>
       <div className="portal-actions"><button onClick={()=>void start()} disabled={running||busy||!source||!cameraId}><Play size={14}/>Iniciar teste</button><button onClick={()=>void stop()} disabled={!running||busy}><Square size={14}/>Parar</button></div>
       <small>Estado: {status?.status??'aguardando'} · Quadros: {status?.processed_frames??0}</small>
       {(error||status?.error)&&<p className="portal-error">{error||status?.error}</p>}
       <p className="portal-help">As linhas são ajustáveis antes de iniciar. Os eventos ENTRY são enviados ao backend; movimentos de retorno são ignorados. A faixa de aproximação na calçada não aparece na tela nem gera contagem. Ajuste apenas dentro da abertura entre os quiosques.</p>
     </div>
   </div>
 </article>;
}
