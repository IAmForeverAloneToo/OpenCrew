// Seeded random numbers, so a scenario builds the same files on every machine.
export function createRng(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: list => list[Math.floor(next() * list.length)],
    uniform: (min, max) => min + next() * (max - min),
  };
}

export function stamp(day, seconds, month = 12, year = 2026) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const pad = n => String(n).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}T${pad(h)}:${pad(m)}:${pad(s)}Z`;
}

// Lines are [day, seconds, text]; sorted by time, stable for equal times.
export function renderLog(lines) {
  return lines
    .map((line, index) => ({ line, index }))
    .sort((a, b) => a.line[0] - b.line[0] || a.line[1] - b.line[1] || a.index - b.index)
    .map(({ line: [day, seconds, text] }) => `${stamp(day, seconds)} ${text}`)
    .join('\n') + '\n';
}
