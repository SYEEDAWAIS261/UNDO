const VERSIONS = [
  { v: 1, value: '85,000', who: 'Sara added the product' },
  { v: 2, value: '58,000', who: 'Price typed wrong' },
  { v: 3, value: '58,000', who: 'Stock and text updated' },
  { v: 4, value: '85,000', who: 'Only the price restored', past: true },
];

/** One price through four versions. The single arc back is the product in one picture. */
export function HeroTrack() {
  const x = [90, 405, 720, 1035];
  const y = [40, 170, 300, 430];
  return (
    <>
      <svg className="hero-track wide" viewBox="0 0 1140 268" role="img" aria-label="A product price over four versions: 85,000, then 58,000 by mistake, then other edits, then restored to 85,000 while the other edits stay.">
        <path d="M90 170H1035" stroke="var(--line-strong)" strokeWidth="3" />
        <path className="return-arc" pathLength="1" d="M1035 152C1010 4 130 -6 96 138" fill="none" stroke="var(--carbon)" strokeWidth="4" strokeLinecap="round" />
        <path className="after-arc" d="M82 122 95 141l19-13" fill="none" stroke="var(--carbon)" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
        {VERSIONS.map((s, i) => (
          <g key={s.v} className={s.past ? 'after-arc' : undefined}>
            <circle cx={x[i]} cy="170" r="11" fill={s.past ? 'var(--carbon)' : '#fff'} stroke={s.past ? 'var(--carbon)' : 'var(--ink)'} strokeWidth="3.5" />
            <text x={x[i]} y="214" textAnchor="middle" className={`v ${s.past ? 'past' : ''}`}>{s.value}</text>
            <text x={x[i]} y="240" textAnchor="middle">{s.who}</text>
          </g>
        ))}
      </svg>
      <svg className="hero-track tall" viewBox="0 0 340 480" aria-hidden="true">
        <path d="M110 40V430" stroke="var(--line-strong)" strokeWidth="3" />
        <path className="return-arc" pathLength="1" d="M94 430C6 400 4 90 88 48" fill="none" stroke="var(--carbon)" strokeWidth="4" strokeLinecap="round" />
        <path className="after-arc" d="M70 46 91 46 84 66" fill="none" stroke="var(--carbon)" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
        {VERSIONS.map((s, i) => (
          <g key={s.v} className={s.past ? 'after-arc' : undefined}>
            <circle cx="110" cy={y[i]} r="10" fill={s.past ? 'var(--carbon)' : '#fff'} stroke={s.past ? 'var(--carbon)' : 'var(--ink)'} strokeWidth="3.5" />
            <text x="140" y={y[i]} className={`v ${s.past ? 'past' : ''}`}>{s.value}</text>
            <text x="140" y={y[i] + 24}>{s.who}</text>
          </g>
        ))}
      </svg>
    </>
  );
}
