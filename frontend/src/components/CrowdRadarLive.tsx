import { useEffect, useState } from 'react';

const zones = [
  { id: 'cam-porta-1', name: 'Entrada Principal', capacity: 20 },
  { id: 'cam-porta-2', name: 'Pavilhão de Estandes', capacity: 45 },
  { id: 'cam-porta-3', name: 'Auditório', capacity: 60 },
];
const WARNING = 65;
const CRITICAL = 85;

export function CrowdRadarLive({ portalLive }: { portalLive: Record<string, { running: boolean; people: number }> }) {
  const [samples, setSamples] = useState<Record<string, { at: number; people: number }[]>>({});
  const [acknowledged, setAcknowledged] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const at = Date.now();
    setSamples(previous => {
      const next = { ...previous };
      for (const zone of zones) {
        const value = portalLive[zone.id];
        if (!value?.running) continue;
        next[zone.id] = [...(next[zone.id] ?? []), { at, people: value.people }].filter(item => at - item.at <= 120000);
      }
      return next;
    });
  }, [portalLive]);
  const measured = zones.map(zone => {
    const camera = portalLive[zone.id];
    const people = camera?.running ? camera.people : null;
    const density = people === null ? null : Math.min(100, Math.round(people / zone.capacity * 100));
    const history = samples[zone.id] ?? [];
    const rising = history.length > 1 && history[history.length - 1].people - history[0].people >= 3;
    const level = density === null ? 'offline' : density >= CRITICAL ? 'critical' : density >= WARNING || rising ? 'warning' : 'normal';
    return { ...zone, people, density, rising, level };
  });
  const alerts = measured.filter(zone => zone.level === 'warning' || zone.level === 'critical');
  return <section className="crowd-live-radar">
    <header><div><small>RADAR DE FILAS E AGLOMERAÇÕES</small><h1>Concentração por área</h1><p>Alertas baseados nas detecções atuais; os limites são configuráveis no código.</p></div><strong>{alerts.filter(a => !acknowledged[a.id]).length} alertas ativos</strong></header>
    <div className="crowd-live-grid">{measured.map(zone => <article key={zone.id} className={`crowd-live-card ${zone.level}`}>
      <div><small>{zone.name}</small><h2>{zone.people ?? '—'} <span>{zone.people === 1 ? 'pessoa' : 'pessoas'}</span></h2></div>
      <div className="crowd-live-meter"><i style={{ width: `${zone.density ?? 0}%` }} /></div>
      <p>{zone.density === null ? 'Sem medição: câmera offline' : `${zone.density}% da capacidade configurada${zone.rising ? ' · crescimento detectado' : ''}`}</p>
      <strong>{zone.level === 'critical' ? 'LOTAÇÃO CRÍTICA' : zone.level === 'warning' ? 'ATENÇÃO' : zone.level === 'offline' ? 'SEM SINAL' : 'NORMAL'}</strong>
    </article>)}</div>
    <h2>Alertas para a equipe</h2>
    {alerts.length ? alerts.map(alert => <article className={`crowd-live-alert ${alert.level}`} key={alert.id}><div><strong>{alert.name}: {alert.level === 'critical' ? 'densidade crítica' : 'fila ou concentração crescente'}</strong><p>{alert.people} pessoas detectadas · {alert.density}% da capacidade</p></div><button onClick={() => setAcknowledged(previous => ({ ...previous, [alert.id]: !previous[alert.id] }))}>{acknowledged[alert.id] ? 'Reabrir' : 'Marcar atendido'}</button></article>) : <p>Nenhuma zona acima dos limites de atenção.</p>}
    <p className="crowd-live-note">A planta espacial é ilustrativa: associe as câmeras às zonas físicas corretas e configure a capacidade por área antes de usar os alertas em operação. Áreas sem câmera mostram "Sem medição".</p>
  </section>;
}
