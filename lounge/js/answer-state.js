// The panel's live answers, per agent: { key, phase, lines, open?, needsYou?, unconfirmed? }, by block key.
// Phases: busy, ok and moved keep the buttons disabled, notSent re-enables them. Every state is a new object,
// so a fallback timer acts only on the state it was set for.
// sticky(agent): a session's prompt is never re-asked. The server does not send a new state when the prompt goes
// stale or is decided, so a 409 or an answer the session has not picked up stays locked until another prompt shows.

export const UNCONFIRMED_MS = 15_000;
export const MOVED_RETRY_MS = 4_000;

export function answerStates({
  send, onChange = () => {}, onResult = () => {}, setTimer = (fn, ms) => setTimeout(fn, ms),
  unconfirmedMs = UNCONFIRMED_MS, movedMs = MOVED_RETRY_MS, sticky = () => false,
} = {}) {
  const states = new WeakMap();
  // Bumped on every state the server sends for the agent: a 409 that raced one is retried on what it shows.
  const versions = new WeakMap();
  // The server's lines for the last answer that went through, or was refused because the room moved on,
  // shown once their block is gone. One at a time, like the panel.
  let note = null;

  const reopen = (a, s) => {
    states.set(a, { ...s, phase: 'notSent', ...(s.phase === 'ok' ? { unconfirmed: true } : {}) });
    onChange(a);
  };
  const fallback = (a, s, ms) => setTimer(() => { if (states.get(a) === s) reopen(a, s); }, ms);

  return {
    get: a => states.get(a) ?? null,
    note: a => (note?.agent === a ? { lines: note.lines, failed: note.moved === true } : null),

    // Resolves to false when nothing was sent, or when the reply came after the block changed.
    async answer(a, key, body) {
      const prev = states.get(a);
      if (prev?.key === key && prev.phase !== 'notSent') return false;
      const mine = { key, phase: 'busy', lines: [] };
      states.set(a, mine);
      if (note?.agent === a) note = null;
      const version = versions.get(a) ?? 0;
      onChange(a);
      const r = await send(a, body);
      if (states.get(a) !== mine) return false;
      const next = { key, phase: r.kind, lines: r.lines, ...(r.needsYou ? { needsYou: true } : {}), ...(r.open ? { open: true } : {}),
        ...(r.kind === 'notSent' && r.unconfirmed ? { unconfirmed: true } : {}) };
      states.set(a, next);
      if (r.kind === 'ok') note = { agent: a, key, lines: r.lines };
      if (r.kind === 'moved') note = { agent: a, key, lines: r.lines, moved: true };
      onResult(a, r);
      if (sticky(a) && (r.kind === 'moved' || (r.kind === 'ok' && r.needsYou))) { /* locked for this prompt */ }
      else if (r.kind === 'moved' && (versions.get(a) ?? 0) !== version) reopen(a, next);
      else if (r.kind === 'moved') fallback(a, next, movedMs);
      // Maybe delivered: never sent twice before the room had time to show it; the server refuses a stale id.
      else if (r.kind === 'ok' && r.needsYou) fallback(a, next, unconfirmedMs);
      onChange(a);
      return true;
    },

    // The server's next state for these agents.
    roomMoved(touched) {
      for (const a of touched) {
        versions.set(a, (versions.get(a) ?? 0) + 1);
        const s = states.get(a);
        if (s?.phase === 'moved' && !sticky(a)) states.set(a, { ...s, phase: 'notSent' });
      }
    },

    // The panel shows this agent with this block key (undefined: no answerable block).
    shown(a, key) {
      const s = states.get(a);
      if (s && s.key !== key && s.phase !== 'busy') states.delete(a);
      if (note?.agent === a && !note.moved && key !== undefined && note.key !== key) note = null;
    },

    closed() { note = null; },
  };
}
