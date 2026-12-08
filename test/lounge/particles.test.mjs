import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createParticles, emitFirework, stepParticles } from '../../lounge/js/particles.js';
import { mulberry32 } from '../../lounge/js/rng.js';

test('a firework leaves its centre in every direction, from a bright core, in a few colours', () => {
  for (const seed of [1, 2, 3]) {
    const ps = createParticles(mulberry32(seed));
    emitFirework(ps, 551, 100);
    const sparks = ps.parts.filter(p => p.k === 'spark');
    assert.equal(ps.parts.filter(p => p.k === 'flash' && p.x === 551 && p.y === 100).length, 1);
    const octants = new Set(sparks.map(p => Math.floor((Math.atan2(p.vy, p.vx) + Math.PI) / (Math.PI / 4)) % 8));
    assert.equal(octants.size, 8);
    assert.ok(new Set(sparks.map(p => p.c)).size >= 2);
    for (let i = 0; i < 12; i++) stepParticles(ps);
    for (const p of ps.parts.filter(p => p.k === 'spark')) {
      const d = Math.hypot(p.x - 551, p.y - 100);
      assert.ok(d >= 5 && d <= 26, `seed ${seed}: ${d}`);
    }
    for (let i = 0; i < 60; i++) stepParticles(ps);
    assert.equal(ps.parts.length, 0);
  }
});
