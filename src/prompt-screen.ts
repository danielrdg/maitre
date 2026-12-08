// Claude Code's prompt as `pane read --source visible --format ansi` shows it: a permission box or one
// single-select question, read by a strict grammar from the bottom of the screen. Anything else is 'other'.

// An option group as drawn: the row with its digit, then the rows under it. fits: the second row's first word would
// have fit on the first, so the label ends on its first row. A row that does not fit may wrap the label or start its
// description: nothing on screen tells which (showsOption).
export type ShownOption = { digit: string; rows: string[]; fits: boolean };

export type Prompt =
  | { kind: 'question'; question: string; options: ShownOption[]; typeDigit?: string }
  // body: the rows between the box's dashed rules: a Bash command without its gutter, or an Edit or Write's numbered rows.
  | { kind: 'permission'; tool: string; yesOnce: string; no: string; head: string; body: string[] }
  | { kind: 'other' };

export type Cell = { c: string; dim: boolean; inverse: boolean };

// The visible characters of one line of `pane read --format ansi`, each with whether it is dim (SGR 2) or inverse (SGR 7).
// Colour parameters (38;2;r;g;b, 38;5;n) are skipped whole, so a 2 inside a colour is never read as dim.
// Colours themselves differ by theme: nothing here reads them.
export function cells(line: string): Cell[] {
  const out: Cell[] = [];
  let style = { dim: false, inverse: false };
  for (let i = 0; i < line.length; ) {
    const c = line[i]!;
    if (c === '\x1b') {
      const next = line[i + 1];
      if (next === '[') {
        let j = i + 2;
        while (j < line.length && !/[@-~]/.test(line[j]!)) j++;
        if (line[j] === 'm') style = sgr(line.slice(i + 2, j), style);
        i = j + 1;
      } else if (next === ']') {
        const bel = line.indexOf('\x07', i);
        const st = line.indexOf('\x1b\\', i + 2);
        if (bel < 0 && st < 0) i = line.length;
        else if (st < 0 || (bel >= 0 && bel < st)) i = bel + 1;
        else i = st + 2;
      } else i += 2;
      continue;
    }
    if (c !== '\r') out.push({ c, ...style });
    i++;
  }
  return out;
}

export const plainOf = (cs: Cell[]): string => cs.map((x) => x.c).join('');

function sgr(params: string, style: { dim: boolean; inverse: boolean }): { dim: boolean; inverse: boolean } {
  let { dim, inverse } = style;
  const ps = params === '' ? ['0'] : params.split(';');
  for (let k = 0; k < ps.length; k++) {
    const p = ps[k]!;
    if (p.includes(':')) continue;
    const n = p === '' ? 0 : Number(p);
    if (n === 0) dim = inverse = false;
    else if (n === 22) dim = false;
    else if (n === 27) inverse = false;
    else if (n === 7) inverse = true;
    else if (n === 2) dim = true;
    else if (n === 38 || n === 48 || n === 58) k += ps[k + 1] === '5' ? 2 : ps[k + 1] === '2' ? 4 : 0;
  }
  return { dim, inverse };
}

interface Row {
  text: string;
  cells: Cell[];
}

// top: the box's rule, -1 where it scrolled off. scrolled: its header went with it.
type Box = { top: number; end: number; scrolled?: boolean };

const OTHER: Prompt = { kind: 'other' };
const RULE = /^─{40,}$/;
const DASHED = /^╌{40,}$/;
const PERMISSION_HEADERS: Record<string, string> = { ' Bash command': 'Bash', ' Edit file': 'Edit', ' Create file': 'Write' };
const QUESTION_HEADER = /^ ☐ \S/;
// Claude Code 2.1.339 draws a question as "Ask · <header>" ("Ask  <tab>  <tab>" for several), indented two columns.
const ASK_HEADER = /^ {2}Ask(?: ·)? +\S/;
const ASK_ONE = /^ {2}Ask · \S/;
// Up to 2.1.337 or from 2.1.339: indent, footer, free-text label, and the "Chat about this" part under it.
const CLASSIC = { indent: 0, footer: /^Enter to select · .*Esc to cancel$/, type: 'Type something.', chat: true };
const ASK = { indent: 2, footer: /^↑\/↓ to navigate · Enter to (?:select|submit) · .*Esc to cancel$/, type: 'Type something else', chat: false };
// The bar Claude Code draws beside a long or multi-paragraph question.
const GUTTER = /^│(?: |$)/;
// Claude Code's mark, right above the footer, for rows scrolled out of the top of a dialog.
const MORE_ABOVE = /^ ↑ \d+ more lines?$/;
const TAB_HEADER = /^←/;
// The survey's own `<digit>: <label>` form, wherever it shows: a digit there rates the session.
const SURVEY = /How is Claude doing this session|\b1: Bad\b/;
const PERMISSION_OPTION = /^ (❯| ) ([1-9])\. (.*)$/;
const PERMISSION_WRAP = /^ {6}\S/;
const PERMISSION_FOOTER = ' Esc to cancel · Tab to amend';
const PERMISSION_QUESTION = /^ Do you want to \S/;
const QUESTION_OPTION = /^(❯| ) ([1-9])\.(?: (.*))?$/;
const QUESTION_SUB = /^ {3,}\S/;
// A cut description shows at least this much of its start (whitespace aside) before its "…".
const CUT_MIN = 8;
// Columns short of the box's rule a row must end to be sure the next word would have fit (the wrap width is unproven).
const WRAP_MARGIN = 3;
const CHAT_LABEL = 'Chat about this';

const blank = (r: Row | undefined): boolean => r !== undefined && r.text.trim() === '';
const bare = (s: string): string => s.replace(/\s+/g, '');
const inOrder = (digits: string[]): boolean => digits.every((d, k) => d === String(k + 1));
// The most columns s can take: a character outside ASCII may be drawn two wide.
const cols = (s: string): number => [...s].reduce((n, ch) => n + (ch.codePointAt(0)! < 0x80 ? 1 : 2), 0);
// Words end at U+0020 only: a wrapper may keep a no-break or other space inside the word it moves.
const fitsAfter = (row: string, next: string, width: number): boolean =>
  cols(row.replace(/ +$/, '')) + 1 + cols(next.replace(/^ +/, '').split(' ')[0]!) <= width - WRAP_MARGIN;

function rowsOf(screen: string): Row[] {
  return screen.split('\n').map((l) => {
    const cs = cells(l);
    return { text: plainOf(cs).trimEnd(), cells: cs };
  });
}

// The box: the last full rule at column 0 directly followed by a prompt header, down to the last row with
// text on screen. The user's prompt echo and the conversation are indented, so they never open one.
function box(rows: Row[]): Box | undefined {
  let end = rows.length - 1;
  while (end >= 0 && blank(rows[end])) end--;
  for (let i = end - 1; i >= 0; i--) {
    if (!RULE.test(rows[i]!.text)) continue;
    const h = rows[i + 1]!.text;
    if (PERMISSION_HEADERS[h] !== undefined || QUESTION_HEADER.test(h) || ASK_HEADER.test(h) || TAB_HEADER.test(h)) return { top: i, end };
  }
  // A pane a few rows short scrolls the rule off, then the header, and may still show the whole question.
  if (end > 0 && QUESTION_HEADER.test(rows[0]!.text)) return { top: -1, end };
  const footer = end > 0 && [CLASSIC, ASK].some((f) => f.footer.test(rows[end]!.text.slice(f.indent)));
  return footer && MORE_ABOVE.test(rows[end - 1]!.text) ? { top: -1, end, scrolled: true } : undefined;
}

// Any prompt box on screen, answerable here or not: its rule and header are still there.
export function promptShown(screen: string): boolean {
  return box(rowsOf(screen)) !== undefined;
}

export function readPrompt(screen: string): Prompt {
  const rows = rowsOf(screen);
  if (rows.some((r) => SURVEY.test(r.text))) return OTHER;
  const b = box(rows);
  if (b === undefined) return OTHER;
  const tool = b.scrolled ? undefined : PERMISSION_HEADERS[rows[b.top + 1]!.text];
  if (tool !== undefined) return permission(rows, b, tool);
  const q = question(rows, b);
  // The free-text field focused or holding a draft: a digit would be typed into it.
  if (q === undefined || q.type.cursor || !q.type.label) return OTHER;
  return { kind: 'question', question: q.question, options: q.options, typeDigit: q.type.digit };
}

// The single question on screen, with its free-text row: whether the cursor is on it, and what it holds ('' for
// its own label alone on its row, drawn dim while focused). A focused label that is not dim may be a draft that
// reads the same, so it counts as text: a theme that does not dim it is refused. undefined: no single question.
export function freeTextField(screen: string): { focused: boolean; typed: string; question: string; options: ShownOption[] } | undefined {
  const rows = rowsOf(screen);
  if (rows.some((r) => SURVEY.test(r.text))) return undefined;
  const b = box(rows);
  if (b === undefined) return undefined;
  const q = question(rows, b);
  if (q === undefined) return undefined;
  const placeholder = q.type.label && (q.type.allDim || !q.type.cursor);
  return { focused: q.type.cursor, typed: placeholder ? '' : q.type.text, question: q.question, options: q.options };
}

function permission(rows: Row[], b: Box, tool: string): Prompt {
  if (rows[b.end]!.text !== PERMISSION_FOOTER) return OTHER;
  let i = b.end - 1;
  while (i > b.top && blank(rows[i])) i--;
  // Read upwards: a row with no digit wraps the option above it.
  const options: { digit: string; label: string; cursor: boolean }[] = [];
  let wrapped: string[] = [];
  for (; i > b.top + 1; i--) {
    const t = rows[i]!.text;
    const m = PERMISSION_OPTION.exec(t);
    if (m) {
      options.unshift({ digit: m[2]!, label: [m[3]!.trim(), ...wrapped].join(' '), cursor: m[1] === '❯' });
      wrapped = [];
    } else if (PERMISSION_WRAP.test(t)) wrapped.unshift(t.trim());
    else break;
  }
  if (wrapped.length > 0 || options.length < 2 || !PERMISSION_QUESTION.test(rows[i]!.text)) return OTHER;
  if (!inOrder(options.map((o) => o.digit)) || options.filter((o) => o.cursor).length !== 1) return OTHER;
  const yes = options.find((o) => o.label === 'Yes');
  const no = options.filter((o) => o.label === 'No');
  if (yes === undefined || no.length !== 1) return OTHER;
  const body = shownBody(rows, b.top + 2, i, tool);
  const head = tool === 'Bash' ? body?.[0]?.trim() : fileHead(rows[b.top + 2]);
  if (body === undefined || head === undefined || head === '') return OTHER;
  return { kind: 'permission', tool, yesOnce: yes.digit, no: no[0]!.digit, head, body };
}

// The rows between the box's two dashed rules: a Bash command without the gutter of a multi-line one, or
// an Edit or Write's numbered rows. undefined unless both rules are there with rows in between.
function shownBody(rows: Row[], from: number, to: number, tool: string): string[] | undefined {
  const open = rows.findIndex((r, k) => k >= from && k < to && DASHED.test(r.text));
  if (open < 0) return undefined;
  const close = rows.findIndex((r, k) => k > open && k < to && DASHED.test(r.text));
  if (close < 0 || close === open + 1) return undefined;
  const body = rows.slice(open + 1, close).map((r) => r.text);
  if (body.some((t) => t !== '' && !t.startsWith(' '))) return undefined;
  if (tool !== 'Bash') return body.map((t) => t.trim());
  const lines = body.map((t) => t.slice(1));
  return lines.every((t) => t === '│' || t.startsWith('│ ')) ? lines.map((t) => t.slice(2)) : lines;
}

function fileHead(row: Row | undefined): string | undefined {
  return row !== undefined && /^ \S/.test(row.text) ? row.text.trim() : undefined;
}

interface Parsed {
  question: string;
  options: ShownOption[];
  // label: the row holds the free-text label alone, as its own label.
  type: { digit: string; text: string; cursor: boolean; label: boolean; allDim: boolean };
}

// One single-select question, read upwards from its footer: "Chat about this" and the inner rule (up to 2.1.337),
// the free-text row, the options with the indented rows under each, the question (after a blank row up to 2.1.337),
// and blank rows up to the header.
function question(rows: Row[], b: Box): Parsed | undefined {
  const head = rows[b.top + 1]!.text;
  // With the header scrolled off, the footer tells the layout; the block's whole question must still be on screen.
  const form = b.scrolled
    ? [CLASSIC, ASK].find((f) => f.footer.test(rows[b.end]!.text.slice(f.indent)))
    : QUESTION_HEADER.test(head) ? CLASSIC : ASK_ONE.test(head) ? ASK : undefined;
  if (form === undefined) return undefined;
  const at = (k: number): string => rows[k]!.text.slice(form.indent);
  // Every row of the box with text is indented as its layout says.
  const margin = ' '.repeat(form.indent);
  // The first row under the header, or of the screen without one.
  const first = b.scrolled ? 0 : b.top + 2;
  const inner = rows.slice(first, b.end + 1).filter((r) => !blank(r) && !MORE_ABOVE.test(r.text));
  if (form.indent > 0 && inner.some((r) => !r.text.startsWith(margin))) return undefined;
  if (!form.footer.test(at(b.end))) return undefined;
  if (rows.slice(Math.max(0, b.top + 1), b.end).some((r) => r.text.trim() === 'Review your answers')) return undefined;
  let i = b.end - 1;
  while (i > b.top && (blank(rows[i]) || (b.scrolled && MORE_ABOVE.test(rows[i]!.text)))) i--;
  let chat: RegExpExecArray | null = null;
  // The box's rule; without it, the inner rule or the widest row, never more than the pane.
  let width = rows[b.top]?.text.length ?? Math.max(...rows.map((r) => r.text.length));
  if (form.chat) {
    chat = QUESTION_OPTION.exec(rows[i]!.text);
    if (!chat || chat[3] !== CHAT_LABEL) return undefined;
    i--;
    if (!RULE.test(rows[i]!.text)) return undefined;
    width = rows[i]!.text.length;
    i--;
  }
  const groups: { at: number; m: RegExpExecArray; sub: Row[] }[] = [];
  let sub: Row[] = [];
  for (; i >= first; i--) {
    const m = QUESTION_OPTION.exec(at(i));
    if (m) {
      groups.unshift({ at: i, m, sub });
      sub = [];
      if (m[2] === '1') break;
    } else if (QUESTION_SUB.test(at(i))) sub.unshift(rows[i]!);
    else return undefined;
  }
  if (sub.length > 0 || groups.length < 2 || groups[0]!.m[2] !== '1') return undefined;
  i--;
  if (form.chat) {
    if (!blank(rows[i])) return undefined;
    while (i > first && blank(rows[i])) i--;
  }
  const text: string[] = [];
  for (; i >= first && !blank(rows[i]); i--) text.unshift(rows[i]!.text.trim());
  for (; i >= first; i--) if (!blank(rows[i])) return undefined;
  if (text.length === 0) return undefined;
  const asked = text.every((t) => GUTTER.test(t)) ? text.map((t) => t.replace(GUTTER, '')) : text;

  const marks = [...groups.map((g) => g.m), ...(chat ? [chat] : [])];
  if (!inOrder(marks.map((m) => m[2]!))) return undefined;
  if (marks.filter((m) => m[1] === '❯').length !== 1) return undefined;

  const typeGroup = groups[groups.length - 1]!;
  const options = groups.slice(0, -1).map((g) => ({
    digit: g.m[2]!,
    rows: [(g.m[3] ?? '').trim(), ...g.sub.map((r) => r.text.trim())],
    fits: g.sub.length === 0 || fitsAfter(plainOf(rows[g.at]!.cells), plainOf(g.sub[0]!.cells), width),
  }));
  if (options.some((o) => o.rows[0] === '' || /^\[[ ✔]\]/.test(o.rows[0]!))) return undefined;

  const raw = typeGroup.m[3] ?? '';
  const label = raw.trim();
  const labelCells = rows[typeGroup.at]!.cells.slice(form.indent + typeGroup.m[0].length - raw.length);
  return {
    question: asked.join(' ').trim(),
    options,
    type: {
      digit: typeGroup.m[2]!,
      text: [label, ...typeGroup.sub.map((r) => r.text.trim())].join(' ').trim(),
      cursor: typeGroup.m[1] === '❯',
      label: label === form.type && typeGroup.sub.length === 0,
      // The placeholder is dim, but for its first letter where the cursor is drawn over it (inverse).
      allDim: labelCells.every((x, k) => x.c.trim() === '' || x.dim || (k === 0 && x.inverse)),
    },
  };
}

// The option group on screen is this option: its first row holds exactly the label, and the rows under it, if
// any, exactly its description. A label wrapped onto a second row is never matched: that row could as well be the
// description of another option whose label ends at the edge.
export function showsOption(o: ShownOption, option: { label: string; description?: string }): boolean {
  const label = bare(option.label);
  if (label === '' || o.rows.length === 0 || bare(o.rows[0]!) !== label) return false;
  return o.rows.length === 1 || (o.fits && describes(bare(o.rows.slice(1).join('')), option.description ?? ''));
}

// Inline markdown as Claude Code may draw it: the marks dropped, the text kept.
const unmarked = (s: string): string =>
  s
    .replace(/\*\*(?=\S)(.+?)\*\*/g, '$1')
    .replace(/__(?=\S)(.+?)__/g, '$1')
    .replace(/(?<![\w*])\*(?=\S)(.+?)\*(?![\w*])/g, '$1')
    .replace(/(?<!\w)_(?=\S)(.+?)_(?!\w)/g, '$1')
    .replace(/~~(?=\S)(.+?)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1');

// The rows under a label are its description: whitespace aside, as written or with its markdown marks dropped, or
// cut short with "…" after enough of its start. Only ever the description: the label is matched as written.
function describes(shown: string, description: string): boolean {
  const own = [bare(description), bare(unmarked(description))];
  if (own.includes(shown)) return true;
  const head = shown.endsWith('…') ? shown.slice(0, -1) : '';
  return head.length >= CUT_MIN && own.some((d) => d.length > head.length && d.startsWith(head));
}

export function sameOptions(shown: ShownOption[], options: { label: string; description?: string }[]): boolean {
  return shown.length === options.length && shown.every((o, k) => showsOption(o, options[k]!));
}
