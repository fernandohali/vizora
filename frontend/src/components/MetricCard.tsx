import { type ReactNode } from 'react';

export function MetricCard({
  label,
  value,
  note,
  icon,
  tone,
  trend,
}: {
  label: string;
  value: string | number;
  note: string;
  icon: ReactNode;
  tone: string;
  trend: string;
}) {
  return (
    <article className="metric-card">
      <div className="metric-top">
        <span className={`metric-icon ${tone}`}>{icon}</span>
        <span className="metric-trend">{trend}</span>
      </div>
      <div className="metric-label">{label}</div>
      <strong className="metric-value">{value}</strong>
      <div className="metric-note">{note}</div>
    </article>
  );
}
