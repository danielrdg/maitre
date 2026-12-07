import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startLoungeServer } from '../src/lounge-server.js';

test('serves the percent-encoded bundled font as font/ttf', async () => {
  const root = fileURLToPath(new URL('../../lounge', import.meta.url));
  const s = await startLoungeServer({ root, port: 0, token: 'tok123' });
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/fonts/PixelifySans%5Bwght%5D.ttf?key=tok123`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'font/ttf');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), await readFile(`${root}/fonts/PixelifySans[wght].ttf`));
  } finally {
    await s.close();
  }
});
