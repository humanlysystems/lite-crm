/** One polygon per person over the same axes; each axis is scaled to the team's highest value on it. */
export function Radar({ axes, people }: { axes: string[]; people: { name: string; color: string; values: number[] }[] }) {
  const cx = 200;
  const cy = 150;
  const R = 105;
  const top = axes.map((_, i) => Math.max(1, ...people.map((p) => p.values[i]!)));
  const P = (i: number, f: number) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / axes.length;
    return [cx + R * f * Math.cos(a), cy + R * f * Math.sin(a)] as const;
  };
  const points = (fractions: number[]) => fractions.map((f, i) => P(i, f).join(",")).join(" ");
  return (
    <svg className="chart" viewBox="0 0 400 300" role="img" aria-label={people.map((p) => `${p.name}: ${axes.map((a, i) => `${a} ${p.values[i]}`).join(", ")}`).join("; ")}>
      {[0.25, 0.5, 0.75, 1].map((f) => (
        <polygon key={f} points={points(axes.map(() => f))} fill="none" stroke="rgba(14,23,38,.08)" />
      ))}
      {axes.map((a, i) => {
        const [x, y] = P(i, 1);
        const [lx, ly] = P(i, 1.2);
        return (
          <g key={a}>
            <line x1={cx} y1={cy} x2={x} y2={y} stroke="rgba(14,23,38,.08)" />
            <text x={lx} y={ly + 4} textAnchor="middle" className="lbl">
              {a}
            </text>
          </g>
        );
      })}
      {people.map((p) => {
        const fractions = p.values.map((v, i) => v / top[i]!);
        return (
          <g key={p.name}>
            <title>{`${p.name}: ${axes.map((a, i) => `${a} ${p.values[i]}`).join(", ")}`}</title>
            <polygon points={points(fractions)} fill={p.color} fillOpacity={0.1} stroke={p.color} strokeWidth={2} strokeLinejoin="round" />
            {fractions.map((f, i) => {
              const [x, y] = P(i, f);
              return <circle key={axes[i]} cx={x} cy={y} r={3.5} fill={p.color} stroke="#fff" strokeWidth={1.5} />;
            })}
          </g>
        );
      })}
    </svg>
  );
}
