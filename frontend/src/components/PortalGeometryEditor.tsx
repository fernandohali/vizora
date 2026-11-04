import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import './PortalGeometryEditor.css';

export type Point = [number, number];
export type Line = [Point, Point];
export type PortalGeometry = { entry_line: Line; confirmation_line: Line };
export const DEFAULT_GEOMETRY: PortalGeometry = {
  entry_line: [[.408, .78], [.569, .78]],
  confirmation_line: [[.43, .70], [.54, .70]],
};

const scale = (point: Point): Point => [point[0] * 1000, point[1] * 1000];
const clamp = (n: number) => Math.min(1, Math.max(0, n));
const rounded = (n: number) => Number(clamp(n).toFixed(4));

export function validateGeometry(geometry: PortalGeometry): string | null {
  const lines: Line[] = [geometry.entry_line, geometry.confirmation_line];
  for (const line of lines) {
    if (line.some(point => point.some(value => !Number.isFinite(value) || value < 0 || value > 1))) {
      return 'As linhas devem permanecer dentro do vídeo.';
    }
    if (Math.hypot(line[1][0] - line[0][0], line[1][1] - line[0][1]) < .025) {
      return 'Uma das linhas está curta demais.';
    }
  }
  const [a, b] = lines;
  const mid = (line: Line): Point => [(line[0][0] + line[1][0]) / 2, (line[0][1] + line[1][1]) / 2];
  const cross = (p: Point, q: Point, r: Point) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const distance = Math.hypot(mid(a)[0] - mid(b)[0], mid(a)[1] - mid(b)[1]);
  if (distance < .025 || Math.abs(cross(a[0], a[1], mid(b))) < .0008) {
    return 'Afaste a confirmação da entrada.';
  }
  const quad: Point[] = [a[0], a[1], b[1], b[0]];
  const turn = quad.map((p, i) => cross(p, quad[(i+1)%4], quad[(i+2)%4]));
  if (!turn.every(n => n > .00001) && !turn.every(n => n < -.00001)) {
    return 'As linhas estão cruzadas. Arraste as pontas para manter a ordem.';
  }
  return null;
}

type Props = {
  geometry: PortalGeometry;
  onChange: (next: PortalGeometry) => void;
  editing: boolean;
};

export function PortalGeometryEditor({ geometry, onChange, editing }: Props) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ width: 1000, height: 1000 });
  useEffect(() => {
    const element = svgRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      const { width, height } = element.getBoundingClientRect();
      if (width && height) setSize({ width, height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const drag = useRef<{
    line: keyof PortalGeometry;
    endpoint: number | null;
    initial: Point;
    original: PortalGeometry;
    pointerId: number;
  } | null>(null);

  const coordinates = (event: ReactPointerEvent<SVGSVGElement>): Point => {
    const box = svgRef.current!.getBoundingClientRect();
    return [clamp((event.clientX - box.left) / box.width), clamp((event.clientY - box.top) / box.height)];
  };

  const beginDrag = (
    event: ReactPointerEvent<SVGElement>,
    line: keyof PortalGeometry,
    endpoint: number | null
  ) => {
    if (!editing || !svgRef.current) return;
    event.preventDefault();
    const box = svgRef.current.getBoundingClientRect();
    drag.current = {
      line, endpoint,
      initial: [clamp((event.clientX - box.left) / box.width), clamp((event.clientY - box.top) / box.height)],
      original: structuredClone(geometry),
      pointerId: event.pointerId,
    };
    svgRef.current.setPointerCapture(event.pointerId);
  };

  const handleMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!drag.current || drag.current.pointerId !== event.pointerId) return;
    const state = drag.current;
    const current = coordinates(event);
    const delta: Point = [current[0] - state.initial[0], current[1] - state.initial[1]];
    const previous = state.original[state.line];
    const moved: Line = previous.map((point, index): Point => {
      if (state.endpoint !== null && state.endpoint !== index) return [...point] as Point;
      return [rounded(point[0] + delta[0]), rounded(point[1] + delta[1])];
    }) as Line;
    onChange({ ...geometry, [state.line]: moved });
  };

  const stopDrag = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (drag.current?.pointerId === event.pointerId) drag.current = null;
    if (svgRef.current?.hasPointerCapture(event.pointerId)) svgRef.current.releasePointerCapture(event.pointerId);
  };

  const entry = geometry.entry_line.map(scale) as Line;
  const confirm = geometry.confirmation_line.map(scale) as Line;
  const center = (line: Line): Point => [(line[0][0]+line[1][0])/2, (line[0][1]+line[1][1])/2];
  const a = center(entry), b = center(confirm);
  const distance = Math.hypot(b[0]-a[0], b[1]-a[1]) || 1;
  const arrow: Point = [a[0]+(b[0]-a[0])/distance*Math.min(115,distance*.75),a[1]+(b[1]-a[1])/distance*Math.min(115,distance*.75)];
  const lineItem = (key: keyof PortalGeometry, line: Line, color: string) =>
    <g key={key}>
      <line x1={line[0][0]} y1={line[0][1]} x2={line[1][0]} y2={line[1][1]}
        stroke={color} strokeWidth={5} vectorEffect="non-scaling-stroke" strokeLinecap="round"/>
      {editing && <>
        <line x1={line[0][0]} y1={line[0][1]} x2={line[1][0]} y2={line[1][1]}
          stroke="transparent" strokeWidth={24} vectorEffect="non-scaling-stroke"
          className="portal-drag-line" onPointerDown={event => beginDrag(event, key, null)}/>
        {line.map((point, index) =>
          <g key={index} onPointerDown={event => beginDrag(event, key, index)} className="portal-drag-handle">
            <ellipse cx={point[0]} cy={point[1]} rx={11 * 1000 / size.width} ry={11 * 1000 / size.height}
              stroke={color} strokeWidth={3} vectorEffect="non-scaling-stroke" fill="#081624" />
            <ellipse cx={point[0]} cy={point[1]} rx={22 * 1000 / size.width} ry={22 * 1000 / size.height}
              fill="transparent" />
          </g>)}
      </>}
    </g>;

  return <svg ref={svgRef} viewBox="0 0 1000 1000" preserveAspectRatio="none"
    className={'portal-svg-geometry' + (editing ? ' is-editing' : '')}
    onPointerMove={handleMove} onPointerUp={stopDrag} onPointerCancel={stopDrag}>
    <defs>
      <marker id="portal-direction-arrow" markerWidth="8" markerHeight="8" refX="5" refY="3"
        orient="auto" markerUnits="strokeWidth"><path d="M0 0 L6 3 L0 6 Z" fill="#f76f69"/></marker>
    </defs>
    {editing && <>
      <polygon points={[entry[0],entry[1],confirm[1],confirm[0]].map(p=>p.join(',')).join(' ')}
        fill="#2ba3ca" fillOpacity=".12" stroke="#5cc6e6" strokeOpacity=".4" strokeWidth={1}
        vectorEffect="non-scaling-stroke"/>
    </>}
    {lineItem('entry_line', entry, '#5ce6a5')}
    {lineItem('confirmation_line', confirm, '#f8be63')}
    <line x1={a[0]} y1={a[1]-12} x2={arrow[0]} y2={arrow[1]}
      stroke="#f76f69" strokeWidth="3" vectorEffect="non-scaling-stroke"
      markerEnd="url(#portal-direction-arrow)" pointerEvents="none"/>
  </svg>;
}
