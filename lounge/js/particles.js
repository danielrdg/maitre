import { WIN } from './scene-static.js';

// Particle physics is per simulation step (the loop runs it at a fixed 30 Hz).

export function createParticles(rng = Math.random) {
  const haze = [];
  for (let i = 0; i < 90; i++) {
    haze.push({ x: 90 + rng() * 480, y: 6 + rng() * 60, w: 12 + rng() * 26, h: 3 + rng() * 6, vx: (rng() - 0.5) * 0.08, a: 0.02 + rng() * 0.045 });
  }
  return { rng, parts: [], haze, tableCards: [] };
}

export function emitSmoke(ps, x, y, n, burst) {
  const { rng } = ps;
  for (let i = 0; i < n; i++) {
    ps.parts.push({ k: 'smoke', x: x + (rng() - 0.5) * (burst ? 3 : 0.6), y,
      vx: (rng() - 0.3) * (burst ? 0.35 : 0.08) + 0.04, vy: -(0.14 + rng() * (burst ? 0.25 : 0.12)), life: 0, max: 200 + rng() * 180 });
  }
}

// A thin thread from an ashtray, winding as it rises. No dice: it is the same whoever is in the room.
export function emitCurl(ps, frame, x, y, calm) {
  if (frame % (calm ? 8 : 4) === 0) ps.parts.push({ k: 'curl', x0: x, x, y, vy: calm ? -0.08 : -0.16, life: 0, max: calm ? 240 : 150 });
}

// A ring burst with a slower inner ring of a second colour around a bright flash. The angles are evenly spaced,
// so a burst always opens all round; drag stops it at about 20 px, inside the 46 px window.
export function emitFirework(ps, cx, cy) {
  const { rng } = ps;
  const x = cx ?? WIN.x + 16 + rng() * 14, y = cy ?? WIN.y + 24 + rng() * 80;
  const cols = ['#ff5fa2', '#ffd45c', '#5fd39a', '#5b9cf5'];
  const first = rng() * cols.length | 0, second = (first + 1 + (rng() * 3 | 0)) % cols.length;
  ps.parts.push({ k: 'flash', x, y, life: 0, max: 9, c: cols[first] });
  for (const [n, speed, c] of [[20, 2, cols[first]], [10, 1.1, cols[second]]]) {
    for (let i = 0; i < n; i++) {
      const an = (i + rng() * 0.3) / n * Math.PI * 2, sp = speed * (0.9 + rng() * 0.2);
      ps.parts.push({ k: 'spark', x, y, vx: Math.cos(an) * sp, vy: Math.sin(an) * sp, life: 0, max: 36 + rng() * 14, c });
    }
  }
}

export function stepParticles(ps) {
  const { parts, rng, tableCards } = ps;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]; p.life++;
    if (p.k === 'smoke' || p.k === 'ring' || p.k === 'steam') {
      p.x += p.vx + Math.sin((p.life + p.y) / 18) * 0.06; p.y += p.vy;
      if (p.y < 50) { p.vy *= 0.97; p.vx += (rng() - 0.5) * 0.04; }
    } else if (p.k === 'curl') { p.y += p.vy; p.x = p.x0 + Math.sin(p.life / 9) * Math.min(3, p.life / 20); }
    else if (p.k === 'note') { p.x += Math.sin(p.life / 10) * 0.3 + 0.15; p.y -= 0.35; }
    else if (p.k === 'zz') { p.x += 0.12; p.y -= 0.22; }
    else if (p.k === 'coin' || p.k === 'spark') {
      if (p.k === 'spark') { p.vx *= 0.9; p.vy *= 0.9; }
      p.vy += p.k === 'coin' ? 0.12 : 0.02; p.x += p.vx; p.y += p.vy;
      if (p.k === 'coin' && p.y > p.floor) { p.y = p.floor; p.vy *= -0.45; p.vx *= 0.7; }
    } else if (p.k === 'card') {
      const k = Math.min(1, p.life / 12);
      p.x = p.x0 + (p.x1 - p.x0) * k; p.y = p.y0 + (p.y1 - p.y0) * k - Math.sin(k * Math.PI) * 5;
      if (k >= 1) {
        tableCards.push({ x: p.x1, y: p.y1, red: rng() > 0.5 });
        if (tableCards.length > 14) tableCards.splice(0, 5);
        parts.splice(i, 1); continue;
      }
    }
    if (p.life > p.max) parts.splice(i, 1);
  }
  for (const h of ps.haze) { h.x += h.vx; if (h.x < 88) h.vx = Math.abs(h.vx); if (h.x > 570) h.vx = -Math.abs(h.vx); }
}

const NOTE = ['.##', '.#.', '.#.', '##.', '##.'];
const inWin = p => p.x >= WIN.x && p.x < WIN.x + WIN.w && p.y >= WIN.y && p.y < 168;

export function drawHaze(g, ps) {
  for (const h of ps.haze) {
    g.fillStyle = `rgba(214,206,192,${h.a})`;
    g.fillRect(Math.round(h.x), Math.round(h.y), Math.round(h.w), Math.round(h.h));
  }
}

export function drawParticles(g, ps) {
  for (const p of ps.parts) {
    const t = p.life / p.max;
    if (p.k === 'smoke' || p.k === 'steam' || p.k === 'curl') {
      const a = (t < 0.08 ? t / 0.08 : 1 - t) * (p.k === 'steam' ? 0.35 : 0.45); const sz = 1 + Math.floor(t * (p.k === 'steam' ? 2 : 4));
      g.fillStyle = `rgba(228,222,212,${a.toFixed(3)})`; g.fillRect(Math.round(p.x - sz / 2), Math.round(p.y - sz / 2), sz, sz);
    } else if (p.k === 'ring') {
      const a = (1 - t) * 0.6, r = 1 + Math.floor(t * 5), cx = Math.round(p.x), cy = Math.round(p.y); g.fillStyle = `rgba(228,222,212,${a})`;
      for (let k = 0; k < 12; k++) { const an = k / 12 * Math.PI * 2; g.fillRect(Math.round(cx + Math.cos(an) * r), Math.round(cy + Math.sin(an) * r * 0.6), 1, 1); }
    } else if (p.k === 'note') {
      g.fillStyle = `rgba(255,212,92,${1 - t})`;
      NOTE.forEach((row, ry) => [...row].forEach((ch, rx) => { if (ch === '#') g.fillRect(Math.round(p.x) + rx, Math.round(p.y) + ry, 1, 1); }));
    } else if (p.k === 'zz') {
      g.fillStyle = `rgba(244,228,176,${1 - t})`; const x = Math.round(p.x), y = Math.round(p.y);
      g.fillRect(x, y, 4, 1); g.fillRect(x + 2, y + 1, 1, 1); g.fillRect(x + 1, y + 2, 1, 1); g.fillRect(x, y + 3, 4, 1);
    } else if (p.k === 'coin') { g.fillStyle = p.life % 6 < 3 ? '#ffd45c' : '#c8961e'; g.fillRect(Math.round(p.x), Math.round(p.y), 2, 2); }
    else if (p.k === 'spark' || p.k === 'flash') { if (inWin(p)) drawBurst(g, p); }
    else if (p.k === 'card') {
      g.fillStyle = '#f2ede2'; g.fillRect(Math.round(p.x), Math.round(p.y), 3, 4);
      g.fillStyle = '#ffffff'; g.fillRect(Math.round(p.x), Math.round(p.y), 3, 1);
    }
  }
}

// One part of a firework, in whole stage pixels: the flash is a white cross in the burst's colour, a spark a
// 2x2 head that turns from white to its colour, with a fading trail behind it.
export function drawBurst(g, p) {
  const x = Math.round(p.x), y = Math.round(p.y), fade = Math.min(1, 2 * (1 - p.life / p.max));
  const dot = (dx, dy, w, h, c, a) => { g.globalAlpha = a; g.fillStyle = c; g.fillRect(dx, dy, w, h); };
  if (p.k === 'flash') {
    dot(x - 5, y - 1, 11, 3, p.c, fade); dot(x - 1, y - 5, 3, 11, p.c, fade); dot(x - 2, y - 2, 5, 5, '#ffffff', fade);
  } else {
    // The trail never reaches back past where the spark started.
    for (let j = Math.min(4, p.life); j > 0; j--) dot(Math.round(p.x - p.vx * j * 1.3), Math.round(p.y - p.vy * j * 1.3), 1, 1, p.c, fade * (1 - j / 5));
    dot(x, y, 2, 2, p.life < 6 ? '#ffffff' : p.c, fade);
  }
  g.globalAlpha = 1;
}

// Fireworks drawn behind the terrace window frame, clipped to the glass.
export function drawFireworks(g, ps) {
  g.save(); g.beginPath(); g.rect(WIN.x, WIN.y, WIN.w, 148); g.clip();
  for (const p of ps.parts) if (p.k === 'spark' || p.k === 'flash') drawBurst(g, p);
  g.restore();
}
