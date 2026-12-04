interface Flower {
  x: number;
  y: number;
  scale: number;
  colour: string;
}

const PETALS = ["#EF5753", "#FFC845", "#FFFFFF", "#B794F4", "#FF8FAB"];

/** Grass blades and flowers from a fixed seed: the same picture on every load, no Math.random. */
function paintMeadow(): { blades: string[]; flowers: Flower[] } {
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const blades: string[] = [];
  for (let x = -6; x < 810; x += 5 + rand() * 6) {
    const h = 28 + rand() * 52;
    const lean = (rand() - 0.5) * 22;
    const w = 3 + rand() * 3;
    const base = 1000;
    blades.push(`M${x} ${base} Q${x + lean * 0.4} ${base - h * 0.6} ${x + lean} ${base - h} Q${x + w + lean * 0.3} ${base - h * 0.5} ${x + w * 2} ${base}Z`);
  }
  const flowers: Flower[] = [];
  for (let i = 0; i < 34; i++) {
    const x = 10 + rand() * 780;
    const y = 905 + rand() * 80;
    const scale = 0.7 + rand() * 0.7;
    const colour = PETALS[Math.floor(rand() * PETALS.length)]!;
    flowers.push({ x, y, scale, colour });
  }
  return { blades, flowers };
}

const MEADOW = paintMeadow();

export function Scene() {
  return (
    <div className="scene" aria-hidden="true">
      <svg viewBox="0 0 800 1000" preserveAspectRatio="xMidYMax slice">
        <defs>
          <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" style={{ stopColor: "var(--sky-top)" }} />
            <stop offset=".55" style={{ stopColor: "var(--sky-mid)" }} />
            <stop offset=".78" style={{ stopColor: "var(--sky-low)" }} />
          </linearGradient>
          <radialGradient id="glow">
            <stop offset="0" style={{ stopColor: "var(--sun-glow)" }} />
            <stop offset="1" style={{ stopColor: "var(--sun-glow)", stopOpacity: 0 }} />
          </radialGradient>
          <linearGradient id="haze" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#fff" stopOpacity="0" />
            <stop offset="1" stopColor="#fff" stopOpacity=".35" />
          </linearGradient>
        </defs>
        <rect width="800" height="1000" fill="url(#sky)" />
        <circle cx="560" cy="430" r="170" fill="url(#glow)" />
        <circle cx="560" cy="430" r="62" style={{ fill: "var(--sun)" }} />
        <path d="M0 600 L80 520 L150 560 L250 450 L340 540 L430 470 L520 560 L620 470 L720 540 L800 500 V1000 H0Z" style={{ fill: "var(--mtn-far)" }} />
        <path d="M0 660 L120 560 L210 610 L330 470 L450 610 L540 540 L640 640 L800 560 V1000 H0Z" style={{ fill: "var(--mtn-mid)" }} />
        <path d="M330 470 L300 505 L318 500 L332 515 L348 498 L365 508Z" style={{ fill: "var(--snow)" }} />
        <path d="M120 560 L100 577 L114 574 L124 584 L136 572Z" style={{ fill: "var(--snow)" }} />
        <path d="M0 720 L150 640 L260 690 L400 610 L520 700 L660 640 L800 690 V1000 H0Z" style={{ fill: "var(--mtn-near)" }} />
        <rect y="600" width="800" height="160" fill="url(#haze)" />
        <path d="M0 790 C140 740 260 760 400 780 C540 800 660 750 800 760 V1000 H0Z" style={{ fill: "var(--hill-far)" }} />
        <path d="M0 850 C160 810 300 830 430 850 C580 872 700 830 800 840 V1000 H0Z" style={{ fill: "var(--hill-near)" }} />
        <path d="M0 1000 V900 C60 880 120 905 200 892 C280 880 340 900 420 893 C500 886 560 905 640 896 C700 890 760 900 800 896 V1000Z" style={{ fill: "var(--grass)" }} />
        <g style={{ fill: "var(--grass-dark)" }}>
          {MEADOW.blades.map((d, i) => (
            <path key={i} d={d} />
          ))}
        </g>
        <g>
          {MEADOW.flowers.map((f, i) => (
            <g key={i} transform={`translate(${f.x} ${f.y}) scale(${f.scale})`}>
              <path d="M0 0 Q2 22 0 44" fill="none" stroke="var(--grass-dark)" strokeWidth="2" />
              {[0, 72, 144, 216, 288].map((angle) => (
                <ellipse key={angle} cx="0" cy="-6" rx="4" ry="7" fill={f.colour} transform={`rotate(${angle})`} />
              ))}
              <circle r="3.2" fill="#FFB020" />
            </g>
          ))}
        </g>
        <g className="flock" fill="none" style={{ stroke: "var(--bird)" }} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M0 250 q9 -8 18 0 q9 -8 18 0" />
          <path d="M44 226 q7 -6 14 0 q7 -6 14 0" />
          <path d="M30 284 q6 -5 12 0 q6 -5 12 0" />
          <path d="M84 262 q5 -4 10 0 q5 -4 10 0" />
        </g>
      </svg>
    </div>
  );
}
