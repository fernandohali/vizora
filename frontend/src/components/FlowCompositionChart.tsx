import {
  Bar,
  BarChart,
  Cell,
  LabelList,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

type FlowItem = { label: string; value: number; color: string };
type FlowCompositionChartProps = { data: FlowItem[]; domain: number };

function formatNumber(value: number) {
  return value.toLocaleString('pt-BR');
}

export default function FlowCompositionChart({ data, domain }: FlowCompositionChartProps) {
  return (
    <ResponsiveContainer width="100%" height={112}>
      <BarChart data={data} layout="vertical" margin={{ top: 2, right: 24, bottom: 2, left: 0 }} accessibilityLayer>
        <XAxis type="number" domain={[0, domain]} hide />
        <YAxis type="category" dataKey="label" width={65} axisLine={false} tickLine={false} tick={{ fill: '#92a2b4', fontSize: 9 }} />
        <Tooltip cursor={{ fill: '#ffffff08' }} contentStyle={{ background: '#101b2a', border: '1px solid #2a3b4f', borderRadius: 7, color: '#e7edf5', fontSize: 10 }} formatter={(value) => [formatNumber(Number(value)), 'Pessoas']} />
        <Bar dataKey="value" barSize={13} radius={[0, 5, 5, 0]}>
          {data.map((item) => <Cell key={item.label} fill={item.color} />)}
          <LabelList dataKey="value" position="right" fill="#dbe5ee" fontSize={9} formatter={(value) => formatNumber(Number(value))} />
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}
