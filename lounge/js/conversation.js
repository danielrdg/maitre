// The panel's conversation tab: the room's last turns, loaded when shown and again when the room changes,
// at most once every CONVERSATION_EVERY_MS, one load at a time. A load for a room no longer shown is dropped.

export const CONVERSATION_EVERY_MS = 2_000;

export function conversationFeed({
  load, onChange = () => {}, now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id), everyMs = CONVERSATION_EVERY_MS,
} = {}) {
  let shown = null; // { agent, turns, error }
  let kept = null; // the last room shown, for a tab toggled back to it
  // When the last load started, and for whom: toggling the tab back to the same room keeps the pace.
  let last = -Infinity, lastFor = null, timer = null, loading = false, again = false;

  const cancel = () => { if (timer !== null) clearTimer(timer); timer = null; };

  async function run() {
    timer = null;
    if (!shown) return;
    loading = true;
    last = now();
    const mine = shown;
    lastFor = mine.agent;
    let r;
    try { r = await load(mine.agent); } catch (e) { r = { ok: false, message: String(e?.message ?? e) }; }
    loading = false;
    if (shown === mine) {
      shown = { ...mine, ...(r.ok ? { turns: r.turns, error: null } : { error: r.message }) };
      onChange(mine.agent);
    }
    if (again) { again = false; schedule(); }
  }

  function schedule() {
    if (!shown) return;
    if (loading) { again = true; return; }
    const wait = last + everyMs - now();
    if (wait <= 0) { cancel(); run(); } else if (timer === null) timer = setTimer(run, wait);
  }

  return {
    get: a => (shown?.agent === a ? { turns: shown.turns, error: shown.error } : null),
    // The tab shows this agent's conversation, or its room changed.
    want(a) {
      if (shown?.agent !== a) {
        cancel();
        shown = kept?.agent === a ? kept : { agent: a, turns: null, error: null };
        if (lastFor !== a) last = -Infinity;
      }
      schedule();
    },
    stop() { cancel(); kept = shown ?? kept; shown = null; again = false; },
  };
}
