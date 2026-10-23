import React from 'react';
import { LucideIcon } from 'lucide-react';

interface StatCardProps {
  title: string;
  value: string | number;
  subtitle?: string;
  icon: LucideIcon;
  variant?: 'cyan' | 'emerald' | 'amber' | 'blue';
}

export const StatCard: React.FC<StatCardProps> = ({
  title,
  value,
  subtitle,
  icon: Icon,
  variant = 'cyan'
}) => {
  const colorMap = {
    cyan: 'text-cyan-400 bg-cyan-500/10 border-cyan-500/20',
    emerald: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20',
    amber: 'text-amber-400 bg-amber-500/10 border-amber-500/20',
    blue: 'text-blue-400 bg-blue-500/10 border-blue-500/20'
  };

  return (
    <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-6 relative overflow-hidden transition-all hover:border-slate-700 hover:shadow-lg">
      <div className="flex items-center justify-between mb-3">
        <span className="text-sm font-medium text-slate-400 uppercase tracking-wider">{title}</span>
        <div className={`p-2.5 rounded-xl border ${colorMap[variant]}`}>
          <Icon className="w-5 h-5" />
        </div>
      </div>

      <div className="text-4xl font-extrabold tracking-tight text-white mb-1">
        {value}
      </div>

      {subtitle && (
        <p className="text-xs text-slate-400 font-medium">
          {subtitle}
        </p>
      )}
    </div>
  );
};
