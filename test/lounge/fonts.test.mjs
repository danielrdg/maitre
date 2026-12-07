import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join, extname } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LOUNGE = join(ROOT, 'lounge');

const walk = dir => readdirSync(dir).flatMap(n => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});

// `cdn` counts only in a URL's host, so an identifier such as `cdnUrl` is not a hit.
const EXTERNAL = /googleapis|gstatic|https?:\/\/|\/\/[\w.-]*\bcdn\b/i;

test('lounge text assets have no external URLs or CDN references', () => {
  for (const s of ['//cdn.example.com/x.js', "url('//static-cdn.example.com/f.ttf')"]) assert.match(s, EXTERNAL);
  for (const s of ['const cdnUrl = 1;', 'opts.cdn.path', '// cdn is not used']) assert.doesNotMatch(s, EXTERNAL);

  const files = walk(LOUNGE).filter(f => ['.html', '.css', '.js'].includes(extname(f)));
  assert.ok(files.length > 0);
  const hits = files.filter(f => EXTERNAL.test(readFileSync(f, 'utf8')));
  assert.deepEqual(hits.map(f => f.slice(ROOT.length + 1)), []);
});

test('font files and OFL licenses are bundled', () => {
  for (const f of ['PixelifySans[wght].ttf', 'Silkscreen-Regular.ttf', 'Silkscreen-Bold.ttf']) {
    assert.ok(existsSync(join(LOUNGE, 'fonts', f)), f);
  }
  for (const f of ['OFL-PixelifySans.txt', 'OFL-Silkscreen.txt']) {
    const p = join(LOUNGE, 'fonts', f);
    assert.ok(existsSync(p), f);
    assert.match(readFileSync(p, 'utf8'), /SIL Open Font License/);
  }
});

test('style.css declares @font-face for each bundled file with swap', () => {
  const css = readFileSync(join(LOUNGE, 'style.css'), 'utf8');
  const faces = css.match(/@font-face\s*{[^}]*}/g) ?? [];
  assert.equal(faces.length, 3);
  for (const f of ['PixelifySans%5Bwght%5D.ttf', 'Silkscreen-Regular.ttf', 'Silkscreen-Bold.ttf']) {
    assert.ok(faces.some(b => b.includes(`url('fonts/${f}')`)), f);
  }
  assert.ok(faces.every(b => /font-display:\s*swap/.test(b)));
  assert.match(css, /font-weight:\s*400 700/);
});

test('@font-face family names are the ones --font-pixel and --font-tag ask for', () => {
  const css = readFileSync(join(LOUNGE, 'style.css'), 'utf8');
  const faces = (css.match(/@font-face\s*{[^}]*}/g) ?? []).map(b => [b.match(/font-family:\s*'([^']+)'/)?.[1], b.match(/url\('fonts\/([A-Za-z]+)/)?.[1]]);
  const first = name => css.match(new RegExp(`${name}:\\s*'([^']+)'`))?.[1];
  const pixel = first('--font-pixel'), tag = first('--font-tag');
  assert.deepEqual(faces, [[pixel, 'PixelifySans'], [tag, 'Silkscreen'], [tag, 'Silkscreen']]);
});
