// Characters outside text (file names, check names, logins, minutes) may not bring to a screen or a prompt:
// C0 and C1 controls, bidi overrides and marks, zero-width and other invisible characters (word joiner and
// invisible operators, BOM, soft hyphen, Mongolian vowel separator, the tag block, Hangul fillers, the combining
// grapheme joiner, deprecated format controls, interlinear annotation), and line or paragraph separators. The
// zero-width joiner is among them (JOINER) except between two emoji, where it only joins them into one.
const INVISIBLE = '\\u00ad\\u180e\\u200b\\u200c\\u200e\\u200f\\u061c\\u2028\\u2029\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u206f\\ufeff\\u034f\\u115f\\u1160\\u3164\\uffa0\\ufff9-\\ufffb\\u{e0000}-\\u{e007f}';

// A zero-width joiner not between two emoji (Extended_Pictographic), the first one maybe with its skin tone. Read
// with the variation selectors already dropped, as everything below does.
const JOINER = '(?<!\\p{Extended_Pictographic}[\\u{1f3fb}-\\u{1f3ff}]?)\\u200d|\\u200d(?!\\p{Extended_Pictographic})';

// For one line of text. The `u` flag makes a tag character one match, never half a surrogate pair.
export const UNSAFE_LINE = new RegExp(`[\\x00-\\x1f\\x7f-\\x9f${INVISIBLE}]|${JOINER}`, 'gu');
// For a body of text: tabs and newlines stay.
export const UNSAFE_BODY = new RegExp(`[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f${INVISIBLE}]|${JOINER}`, 'gu');

// Variation selectors only pick a glyph's form: they hide nothing, and a '?' in their place would break emoji.
const VARIATION = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;

export const safeLine = (s: string): string => s.replace(VARIATION, '').replace(UNSAFE_LINE, '?');
export const safeBody = (s: string): string => s.replace(VARIATION, '').replace(UNSAFE_BODY, '?');

const UNSAFE_ONE = new RegExp(UNSAFE_LINE.source, 'u');
// Whether one line of text holds anything safeLine replaces: controls, newlines, bidi and invisible characters.
export const unsafeLine = (s: string): boolean => UNSAFE_ONE.test(s.replace(VARIATION, ''));

const UNSAFE_BODY_ONE = new RegExp(UNSAFE_BODY.source, 'u');
// Whether a body of text holds anything safeBody replaces (tabs and newlines are fine).
export const unsafeBody = (s: string): boolean => UNSAFE_BODY_ONE.test(s.replace(VARIATION, ''));

// A session id as Claude Code writes it; anything else (a string starting with `-`, spaces) is never passed on.
const SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const isSessionId = (s: unknown): s is string => typeof s === 'string' && SESSION.test(s);
