/** The mark is a U whose first stroke turns into an undo arrow. */
export function Logo({ light = false, size = 26 }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, color: light ? '#fff' : 'var(--ink)', fontWeight: 750, fontSize: size * 0.77, letterSpacing: '-0.01em' }}>
      <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
        <path d="M10 6v12a6.5 6.5 0 0 0 13 0V6" fill="none" stroke="currentColor" strokeWidth="3.6" strokeLinecap="round" />
        <path d="M4.8 10.8 10 5.2l5.2 5.6" fill="none" stroke={light ? '#8fa2ff' : 'var(--carbon)'} strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      UNDO
    </span>
  );
}

/** Small version track: changes move forward, one arc leads back. */
export function TrackGraphic({ light = false }) {
  const line = light ? '#4d5f8c' : 'var(--line-strong)';
  const node = light ? '#fff' : 'var(--ink)';
  const arc = light ? '#8fa2ff' : 'var(--carbon)';
  return (
    <svg className="track" viewBox="0 0 168 44" aria-hidden="true">
      <path d="M8 34H160" stroke={line} strokeWidth="2" />
      {[8, 58, 108].map((x) => <circle key={x} cx={x} cy="34" r="5" fill={light ? 'var(--ink)' : '#fff'} stroke={node} strokeWidth="2" />)}
      <path d="M156 27C150 4 72 2 60 24" fill="none" stroke={arc} strokeWidth="2.4" strokeLinecap="round" />
      <path d="M57.5 16.5 59.6 25l8-3.4" fill="none" stroke={arc} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="158" cy="34" r="6" fill={arc} />
    </svg>
  );
}
