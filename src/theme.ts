// The terminal look of maître: neon pink and gold over lacquer red. Colour is truecolor when the terminal says
// so, 256-colour otherwise, and none at all for NO_COLOR, a pipe or TERM=dumb. Boxes are measured, never padded
// by eye, and fall back to ASCII when the locale is not UTF-8 (or MAITRE_ASCII is set).

export interface Look {
  color: 'truecolor' | '256' | 'none';
  unicode: boolean;
}

export function lookOf(env: NodeJS.ProcessEnv = process.env, isTTY: boolean = process.stdout.isTTY === true): Look {
  const noColor = env.NO_COLOR !== undefined && env.NO_COLOR !== '';
  const forced = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '' && env.FORCE_COLOR !== '0';
  const color = noColor || env.TERM === 'dumb' || (!isTTY && !forced) ? 'none' : /truecolor|24bit/i.test(env.COLORTERM ?? '') ? 'truecolor' : '256';
  const locale = `${env.LC_ALL ?? ''}${env.LC_CTYPE ?? ''}${env.LANG ?? ''}`;
  const unicode = env.MAITRE_ASCII === undefined && (locale === '' ? process.platform !== 'win32' : /utf-?8/i.test(locale));
  return { color, unicode };
}

export type Tone = 'gold' | 'neon' | 'green' | 'blue' | 'red' | 'grey' | 'cream';
const RGB: Record<Tone, [number, number, number]> = {
  gold: [217, 164, 65],
  neon: [255, 95, 162],
  green: [95, 211, 154],
  blue: [91, 156, 245],
  red: [232, 84, 78],
  grey: [150, 135, 125],
  cream: [245, 230, 205],
};
// Nearest xterm-256 entries for the same tones.
const C256: Record<Tone, number> = { gold: 179, neon: 205, green: 79, blue: 75, red: 167, grey: 245, cream: 230 };

const RESET = '\x1b[0m';
// A readable selection on a dark or a purple terminal alike.
const SELECT_TRUE = '\x1b[48;2;74;28;40m';
const SELECT_256 = '\x1b[48;5;52m';

export interface Paint {
  look: Look;
  tone(t: Tone, s: string): string;
  bold(s: string): string;
  dim(s: string): string;
  select(s: string): string;
  // Gradient across the characters of s, from one tone to another.
  gradient(s: string, a: Tone, b: Tone): string;
}

export function painter(look: Look = lookOf()): Paint {
  const on = look.color !== 'none';
  const fg = (t: Tone) => (look.color === 'truecolor' ? `\x1b[38;2;${RGB[t].join(';')}m` : `\x1b[38;5;${C256[t]}m`);
  return {
    look,
    tone: (t, s) => (on ? `${fg(t)}${s}${RESET}` : s),
    bold: (s) => (on ? `\x1b[1m${s}${RESET}` : s),
    dim: (s) => (on ? `\x1b[2m${s}${RESET}` : s),
    // Every reset inside s would end the background: put it back after each.
    select(s) {
      if (!on) return `> ${s}`;
      const bg = look.color === 'truecolor' ? SELECT_TRUE : SELECT_256;
      return `${bg}${s.replaceAll(RESET, RESET + bg)}${RESET}`;
    },
    gradient(s, a, b) {
      if (look.color !== 'truecolor') return on ? `${fg(a)}${s}${RESET}` : s;
      const chars = [...s];
      return (
        chars
          .map((c, i) => {
            const t = chars.length > 1 ? i / (chars.length - 1) : 0;
            const rgb = RGB[a].map((v, k) => Math.round(v + (RGB[b][k]! - v) * t));
            return `\x1b[38;2;${rgb.join(';')}m${c}`;
          })
          .join('') + RESET
      );
    },
  };
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
export const visibleLength = (s: string): number => [...s.replace(ANSI, '')].length;

export function padEnd(s: string, width: number): string {
  return s + ' '.repeat(Math.max(0, width - visibleLength(s)));
}

// Cuts s to `width` visible columns with an ellipsis, keeping colour codes intact.
export function clip(s: string, width: number, look: Look = lookOf()): string {
  if (visibleLength(s) <= width) return s;
  const ell = look.unicode ? '…' : '~';
  let out = '';
  let seen = 0;
  for (let i = 0; i < s.length; ) {
    const m = /^\x1b\[[0-9;]*m/.exec(s.slice(i)); // eslint-disable-line no-control-regex
    if (m !== null) {
      out += m[0];
      i += m[0].length;
      continue;
    }
    if (seen >= width - 1) break;
    const ch = [...s.slice(i)][0]!;
    out += ch;
    seen++;
    i += ch.length;
  }
  return `${out}${ell}${s.includes('\x1b[') ? RESET : ''}`;
}

export interface Glyphs {
  work: string;
  blocked: string;
  plated: string;
  nap: string;
  taste: string;
  ghost: string;
  ok: string;
  fail: string;
  open: string;
  closed: string;
  branch: string;
  last: string;
  bar: string;
  h: string;
  v: string;
  tl: string;
  tr: string;
  bl: string;
  br: string;
  ml: string;
  mr: string;
}

export function glyphs(look: Look = lookOf()): Glyphs {
  return look.unicode
    ? { work: '●', blocked: '▲', plated: '✦', nap: '☾', taste: '◆', ghost: '⚠', ok: '✔', fail: '✘', open: '▾', closed: '▸', branch: '├─', last: '╰─', bar: '▌', h: '─', v: '│', tl: '╭', tr: '╮', bl: '╰', br: '╯', ml: '├', mr: '┤' }
    : { work: '*', blocked: '!', plated: '+', nap: 'z', taste: 'o', ghost: '?', ok: 'v', fail: 'x', open: 'v', closed: '>', branch: '|-', last: '`-', bar: '|', h: '-', v: '|', tl: '+', tr: '+', bl: '+', br: '+', ml: '+', mr: '+' };
}

// A rounded box of `width` columns; every line is measured, so colour codes and the ellipsis never break the border.
export function box(title: string, lines: string[], width: number, paint: Paint): string[] {
  const g = glyphs(paint.look);
  const inner = width - 4;
  const gold = (s: string) => paint.tone('gold', s);
  const out = [gold(g.tl + g.h + ' ') + paint.bold(paint.tone('cream', title)) + gold(` ${g.h.repeat(Math.max(0, width - 5 - visibleLength(title)))}${g.tr}`)];
  for (const l of lines) {
    if (l === '---') out.push(gold(g.ml + g.h.repeat(width - 2) + g.mr));
    else out.push(`${gold(g.v)} ${padEnd(clip(l, inner, paint.look), inner)} ${gold(g.v)}`);
  }
  out.push(gold(g.bl + g.h.repeat(width - 2) + g.br));
  return out;
}
