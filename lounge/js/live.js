import { mulberry32 } from './rng.js';
import { addAgent, hasFreeSpot, go, walkIn, seat, retarget, placeOf, SPOTS, calls } from './agents.js';
import { HAIR_STYLES, OUTFITS, dealCards } from './sim.js';
import { DingScheduler } from './timing.js';
import { t } from './i18n.js';
import { SCRATCH, viewOf } from './building.js';

// Live mode: rooms streamed by the daemon over SSE become lounge agents.

const MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
const LIVE_STATES = ['coffee', 'work', 'smoke', 'blocked', 'ready', 'whisky', 'exit', 'queue', 'dance'];
const NOTICE_KINDS = ['ci', 'review', 'merged', 'closed'];
export const PR_LINK = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/;

const colorKey = model => (MODELS.includes(model) ? model : 'queued');
// A couched room has a loose end, a parked one gave up its Claude: both sit on the demo's couch.
const liveState = state => (state === 'couch' || state === 'parked' ? 'sleep' : LIVE_STATES.includes(state) ? state : 'work');

function noticeOf(n) {
  if (!n || typeof n !== 'object' || !NOTICE_KINDS.includes(n.kind) || typeof n.text !== 'string') return undefined;
  return { kind: n.kind, text: n.text, ...(typeof n.url === 'string' && PR_LINK.test(n.url) ? { url: n.url } : {}) };
}

// `maitre status holding`: the item the room stays for, and when it ends.
function holdOf(h) {
  if (!h || typeof h !== 'object' || typeof h.reason !== 'string' || !Number.isFinite(h.until)) return undefined;
  return { reason: h.reason, until: h.until, ...(h.due === true ? { due: true } : {}) };
}

const PASS_STATES = ['queued', 'verifying', 'issues', 'ready', 'merging', 'merged', 'held'];

function passOf(p) {
  if (!p || typeof p !== 'object' || !PASS_STATES.includes(p.state) || !Number.isInteger(p.round) || typeof p.sha !== 'string') return undefined;
  return {
    state: p.state, round: p.round, sha: p.sha,
    ...(Number.isInteger(p.maxRounds) ? { maxRounds: p.maxRounds } : {}),
    ...(typeof p.reason === 'string' ? { reason: p.reason } : {}),
  };
}

const HOSTS = ['desktop', 'herdr', 'tmux', 'terminal', 'unknown'];

// What the server says of a Claude Code session that is no room's, cut down to what the page uses: the rest is dropped.
function outsideOf(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return undefined;
  return {
    host: HOSTS.includes(o.host) ? o.host : 'unknown',
    ...(o.plugin === true ? { plugin: true } : {}),
    label: typeof o.label === 'string' ? o.label : '',
    folder: typeof o.folder === 'string' ? o.folder : '',
    ...(o.titled === true ? { titled: true } : {}),
    ...(Number.isFinite(o.startedAt) ? { startedAt: o.startedAt } : {}),
    ...(o.open === 'herdr' || o.open === 'tmux' ? { open: o.open } : {}),
    ...(o.message === true ? { message: true } : {}),
    ...(o.outdated === true ? { outdated: true } : {}),
  };
}

const whereOf = (room, id, outside) => {
  if (typeof room.project === 'string' && room.project) return typeof room.branch === 'string' && room.branch ? `${room.project} · ${room.branch}` : room.project;
  if (outside?.folder) return outside.folder;
  return room.kind === 'scratch' ? 'scratch' : id;
};

// The server's rule: a room sent without a kind is not placed yet (still starting) and has no floor; a scratch
// room, or one without a project, is on the scratch floor.
function projectOf(room) {
  if (room.kind !== 'code' && room.kind !== 'scratch') return undefined;
  return room.kind === 'code' && typeof room.project === 'string' && room.project ? room.project : SCRATCH;
}

export function roomToAgents(room) {
  const id = String(room.room);
  const outside = outsideOf(room.outside);
  const where = whereOf(room, id, outside);
  const project = projectOf(room);
  const home = project ? { project, kind: room.kind } : {};
  const info = { task: room.task, steps: [...(room.steps || [])], where, since: room.since, live: true, ...home };
  if (outside) {
    info.outside = outside;
    if (typeof room.session === 'string') info.session = room.session;
  }
  if (typeof room.reply === 'string' && room.reply) info.reply = room.reply;
  if (room.block) info.block = structuredClone(room.block);
  if (typeof room.waitingOn === 'string' && room.waitingOn) info.waitingOn = room.waitingOn;
  if (typeof room.prUrl === 'string' && PR_LINK.test(room.prUrl)) info.prUrl = room.prUrl;
  if (Number.isInteger(room.queuePosition)) info.queuePosition = room.queuePosition;
  if (typeof room.queueReason === 'string') info.queueReason = room.queueReason;
  if (Array.isArray(room.couchReasons)) info.couchReasons = room.couchReasons.filter(r => typeof r === 'string');
  if (room.state === 'parked' || room.parked === true) info.parked = true;
  if (room.registered === true) info.registered = true;
  if (typeof room.guestOf === 'string' && room.guestOf) info.guest = true;
  const notice = noticeOf(room.notice);
  if (notice) info.notice = notice;
  const pass = passOf(room.pass);
  if (pass) info.pass = pass;
  const hold = holdOf(room.hold);
  if (hold) info.hold = hold;
  // A working room with live subagents is their orchestrator; every other state stays, so a bell is never hidden.
  const count = new Set((room.subagents || []).map(s => s.id)).size;
  let state = liveState(room.state);
  // At rest on its hold, a room waits on the couch: it is not done (the bar), and it asks nothing of you (the bell).
  if (hold && ['ready', 'whisky', 'coffee'].includes(state)) state = 'sleep';
  if (state === 'work' && count) { state = 'boss'; info.orchestrating = count; }
  return {
    main: { id, label: outside?.label || id, model: colorKey(room.model), state, info, tools: Number.isInteger(room.tools) ? room.tools : undefined },
    subagents: (room.subagents || []).map(s => {
      // A subagent seen only through its Agent tool result has no type yet.
      const type = s.type || 'subagent';
      return { id: `${id}/${s.id}`, label: `${outside?.label || id} ↳ ${type}`, model: colorKey(s.model), state: 'slot', info: { task: type, steps: [], where, live: true, ...home } };
    }),
  };
}

export function diffRooms(prevIds, nextIds) {
  const prev = new Set(prevIds), next = new Set(nextIds);
  return {
    add: [...next].filter(id => !prev.has(id)),
    remove: [...prev].filter(id => !next.has(id)),
    keep: [...next].filter(id => prev.has(id)),
  };
}

// Seeded by the id, so a room looks the same after a reload or a reconnect.
export function lookFor(id, model) {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  const r = mulberry32(h);
  return { model, skin: r() * 5 | 0, hair: r() * 7 | 0, hs: HAIR_STYLES[r() * 5 | 0], outfit: OUTFITS[r() * 3 | 0] };
}

// Applies snapshots and room events to world.agents. Each call returns the agents it touched.
// onMerged(place) hears a room seen unmerged turn merged.
export function createLiveCast(world, { onMerged = () => {} } = {}) {
  const { agents } = world;
  const mains = new Map();
  const subs = new Map();
  // The last room sent per id, and the floor claim it was applied with: floors change without room events.
  const raws = new Map();
  const claimed = new Map();
  // Rooms with subagents, id → floor, in the order they started: a floor has one armchair.
  const orchestrators = new Map();
  // Rooms already known as merged. The notice, the pass and the dance come and go apart, so it sticks
  // until the room leaves; a room has one watched PR per opening.
  const merged = new Set();
  let seated = false;

  function watchMerge(room, { id, info }) {
    if (merged.has(id) || !(room.state === 'dance' || info.notice?.kind === 'merged' || info.pass?.state === 'merged')) return;
    merged.add(id);
    if (mains.has(id)) onMerged(floorOf(info) ? `floor:${info.project}` : null);
  }

  // takeSpot only runs on a state change, so an agent sharing a full spot stays off to its side
  // until a spot frees up. hasFreeSpot ignores the agent itself, so the freed spot can be its own:
  // then it only sidesteps onto it instead of walking out to the aisle and back.
  const resettle = (b, state) => {
    const spot = b.spot, walking = b.walking;
    go(world, b, state);
    if (walking || b.spot !== spot) return;
    const to = b.path[b.path.length - 1];
    b.path = to[0] === b.x && to[1] === b.y ? [] : [to];
    b.walking = b.path.length > 0;
  };
  const reseat = state => {
    for (const b of agents) if (b.state === state && b.overflow && hasFreeSpot(agents, b, state)) resettle(b, state);
  };
  const shift = (a, state) => { const from = a.state; go(world, a, state); reseat(from); };

  // An agent sent to the street leaves the maps at once, so a reopened room gets a fresh walker.
  const leave = a => { if (a.state !== 'exit') shift(a, 'exit'); return a; };

  function drop(id) {
    const gone = [...(mains.has(id) ? [mains.get(id)] : []), ...(subs.get(id)?.values() ?? [])].map(leave);
    mains.delete(id); subs.delete(id); orchestrators.delete(id); merged.delete(id); raws.delete(id); claimed.delete(id);
    return gone;
  }

  // world.floors set means the building: a seated room goes straight to its place.
  function place(spec, arriving) {
    const a = addAgent(agents, { id: spec.id, label: spec.label, state: spec.state, look: lookFor(spec.id, spec.model), info: spec.info, stacks: true }, world.rng);
    a.liveId = spec.id;
    // The first count seen is only where counting starts.
    a.tools = spec.tools;
    if (arriving) walkIn(world, a, spec.state);
    else if (world.floors) seat(agents, a, world.floors);
    return a;
  }

  function update(a, spec) {
    // No comparison holds for an unknown count, and a count that fell (a new session) deals nothing.
    if (spec.tools > a.tools) dealCards(a, spec.tools - a.tools);
    a.tools = spec.tools;
    a.label = spec.label;
    a.info = structuredClone(spec.info);
    if (a.look.model !== spec.model) a.look = { ...a.look, model: spec.model };
    if (a.state !== spec.state) shift(a, spec.state);
    // A room's project can arrive after its first events (room.json is written later): same state, new floor.
    else if (world.floors && a.state !== 'exit' && placeOf(viewOf(a, world.floors)) !== a.dest) go(world, a, a.state);
    return a;
  }

  // The sidewalk line follows queuePosition: 1 stands at the front, by the rope (the largest x).
  const frontFirst = SPOTS.queue.map((_, i) => i).sort((i, j) => SPOTS.queue[j][0] - SPOTS.queue[i][0]);
  function lineUp(seat) {
    const line = [...mains.values()].filter(a => a.state === 'queue')
      .sort((p, q) => (p.info.queuePosition ?? Infinity) - (q.info.queuePosition ?? Infinity));
    line.forEach((a, k) => {
      // Past the last spot, a room shares one the usual way.
      if (k >= frontFirst.length) { if (!a.overflow) go(world, a, 'queue'); return; }
      const i = frontFirst[k];
      if (a.spot === i && !a.overflow) return;
      const to = SPOTS.queue[i];
      Object.assign(a, { spot: i, overflow: false, tier: 0, tx: to[0] });
      // The first snapshot seats everyone in place, as for the other states.
      if (seat && !a.walking) { a.x = to[0]; a.y = to[1]; a.path = []; return; }
      retarget(world, a, to);
    });
  }

  const floorOf = info => (world.floors ? info.project : '');
  // Where a session that opened rooms sits: the floor with the most of them still open, then the first one opened.
  function claimOf({ session }) {
    let best;
    for (const f of (session && world.floors) || []) {
      const o = f.openers?.find(x => x.session === session);
      if (o && (!best || o.rooms > best.rooms || (o.rooms === best.rooms && o.since < best.since))) best = { project: f.project, rooms: o.rooms, since: o.since };
    }
    return best;
  }
  // Only a working figure takes a chair: one blocked or ready lends it, and keeps its place in line.
  const free = room => liveState(room.state) === 'work';
  // The opener that holds a floor's armchair: the most rooms there, then who opened first.
  const openerAt = floor => [...raws]
    .map(([id, room]) => ({ id, room, claim: claimOf(room) }))
    .filter(o => o.claim?.project === floor && free(o.room))
    .sort((a, b) => b.claim.rooms - a.claim.rooms || a.claim.since - b.claim.since)[0]?.id;
  const holderOf = floor => openerAt(floor) ?? [...orchestrators].find(([id, f]) => f === floor && free(raws.get(id)))?.[0];

  // Where a working figure goes: the armchair, next to an opener's armchair with its subagents, or the table.
  function chairState(id, floor, hasSubs) {
    if (holderOf(floor) === id) return 'boss';
    return hasSubs && openerAt(floor) !== undefined ? 'bossSide' : 'work';
  }

  // Settled before the figure moves, so a newcomer never walks to a taken chair and back.
  function queueForChair(main, hasSubs, claim) {
    const floor = floorOf(main.info);
    const waits = hasSubs && !claim;
    if (!waits || orchestrators.get(main.id) !== floor) orchestrators.delete(main.id);
    if (waits) orchestrators.set(main.id, floor);
    if (main.state === 'boss' || (claim && main.state === 'work')) main.state = chairState(main.id, floor, hasSubs);
  }

  // After the rooms moved: a freed or reclaimed armchair changes hands.
  function seatBosses() {
    const moved = [];
    for (const [id, room] of raws) {
      const a = mains.get(id), hasSubs = !!a?.info.orchestrating;
      if (!a || !free(room) || !(hasSubs || claimed.get(id))) continue;
      const state = chairState(id, floorOf(a.info), hasSubs);
      if (a.state !== state) { shift(a, state); moved.push(a); }
    }
    return moved;
  }

  function apply(room, arriving) {
    const { main, subagents } = roomToAgents(room);
    if (main.state === 'exit') return drop(main.id);
    raws.set(main.id, room);
    const claim = claimOf(room);
    claimed.set(main.id, claim && JSON.stringify(claim));
    if (claim) {
      for (const spec of [main, ...subagents]) Object.assign(spec.info, { project: claim.project, kind: claim.project === SCRATCH ? 'scratch' : 'code' });
      main.info.openedRooms = claim.rooms;
    }
    watchMerge(room, main);
    queueForChair(main, subagents.length > 0, claim);
    const a = mains.has(main.id) ? update(mains.get(main.id), main) : place(main, arriving);
    mains.set(main.id, a);
    const prev = subs.get(main.id) ?? new Map(), next = new Map();
    for (const s of subagents) {
      if (next.has(s.id)) continue;
      next.set(s.id, prev.has(s.id) ? update(prev.get(s.id), s) : place(s, arriving));
    }
    const gone = [...prev].filter(([id]) => !next.has(id)).map(([, b]) => leave(b));
    subs.set(main.id, next);
    return [a, ...next.values(), ...gone];
  }

  return {
    // The first snapshot seats the rooms that were already there; after that, arrivals walk in.
    snapshot(rooms) {
      const arriving = seated; seated = true;
      const open = rooms.filter(r => r.state !== 'exit');
      const { remove } = diffRooms([...mains.keys()], open.map(r => String(r.room)));
      const gone = remove.flatMap(drop);
      // Known before anyone is placed, so a runner listed before its floor's opener never takes the chair first.
      for (const r of open) raws.set(String(r.room), r);
      const touched = [...gone, ...open.flatMap(r => apply(r, arriving))];
      touched.push(...seatBosses());
      lineUp(!arriving);
      return touched;
    },
    room: room => { const touched = [...apply(room, true), ...seatBosses()]; lineUp(false); return touched; },
    // world.floors changed: whoever's claim on a floor moved is applied again.
    floors() {
      const stale = [...raws].filter(([id, r]) => { const c = claimOf(r); return (c && JSON.stringify(c)) !== claimed.get(id); });
      return [...stale.flatMap(([, r]) => apply(r, true)), ...seatBosses()];
    },
    ids: () => [...mains.keys()],
  };
}

// Follows room events, not the render loop: a hidden tab pauses requestAnimationFrame, and a
// blocked room must still ring. The caller ticks it from a wall-clock timer.
export function createBell({ ring, ding = new DingScheduler(22) }) {
  let blocked = new Set();
  const ringing = r => calls({ state: r.state, info: r });
  const ringAt = tNow => { ding.markRung(tNow); ring(tNow); };
  return {
    snapshot(rooms, tNow) {
      ding.muted = false;
      const next = new Set(rooms.filter(ringing).map(r => r.room));
      const fresh = [...next].some(id => !blocked.has(id));
      blocked = next;
      if (fresh) ringAt(tNow);
    },
    room(r, tNow) {
      const was = blocked.has(r.room);
      const is = ringing(r);
      if (is) blocked.add(r.room); else blocked.delete(r.room);
      if (!was && is) ringAt(tNow);
    },
    tick(tNow) { if (ding.shouldRing(tNow, blocked.size)) ring(tNow); },
    // The stream is gone for good: nothing would ever clear the block, so stop repeating. Muting the
    // scheduler also silences the render loop when it shares it.
    disconnect() { ding.muted = true; },
    get disconnected() { return ding.muted; },
    get count() { return blocked.size; },
  };
}

export function titleFor(blocked, lang = 'en', { disconnected = false } = {}) {
  if (disconnected) return t('title.disconnected', lang);
  if (blocked > 0) return t(blocked === 1 ? 'title.blocked.one' : 'title.blocked.many', lang, { n: blocked });
  return t('page.title', lang);
}

const parse = data => { try { return JSON.parse(data); } catch { return null; } };
const isRoom = r => !!r && typeof r === 'object' && typeof r.room === 'string' && typeof r.state === 'string';
const isFloor = f => !!f && typeof f === 'object' && typeof f.project === 'string' && f.project !== ''
  && Number.isInteger(f.floor) && f.floor > 0 && typeof f.theme === 'string';
const isOpener = o => !!o && typeof o.session === 'string' && Number.isInteger(o.rooms) && o.rooms > 0 && Number.isFinite(o.since);
const floorsOf = list => list.filter(isFloor).map(f => {
  const openers = Array.isArray(f.openers) ? f.openers.filter(isOpener).map(({ session, rooms, since }) => ({ session, rooms, since })) : [];
  return { project: f.project, floor: f.floor, theme: f.theme, locked: f.locked === true, ...(openers.length ? { openers } : {}) };
});

// A lounge server older than the building sends no floors at all: the page draws the single room it
// knew, everyone in it. Either way the cast is cleared (the agents are returned, for their tags), so the
// next snapshot seats every room afresh in the world it now is.
export function singleRoom(world, single, floors = []) {
  const gone = world.agents.splice(0);
  if (single) { delete world.floors; delete world.here; delete world.view; delete world.slotsAt; }
  else Object.assign(world, { floors, here: null, slotsAt: null });
  return gone;
}

// On error the browser's EventSource retries by itself and the cast stays until the next snapshot.
// A CLOSED source (e.g. 403 after the lounge restarted with a new token) never comes back.
// `floors` holds the latest open floors; onFloors hears each new list. onOldServer(old) hears, on every
// snapshot, whether the server is older than the building: a snapshot with no `floors` field at all.
export class LiveSource {
  constructor(url, onSnapshot, onRoom, { EventSource = globalThis.EventSource, onClosed = () => {}, onFloors = () => {}, onOldServer = () => {} } = {}) {
    this.url = url; this.onSnapshot = onSnapshot; this.onRoom = onRoom; this.onClosed = onClosed; this.onFloors = onFloors;
    this.onOldServer = onOldServer;
    this.ES = EventSource; this.es = null; this.floors = [];
  }

  #setFloors(list) {
    if (!Array.isArray(list)) return;
    this.floors = floorsOf(list);
    this.onFloors([...this.floors]);
  }

  start() {
    if (this.es || !this.ES) return;
    const es = this.es = new this.ES(this.url);
    es.addEventListener('snapshot', e => {
      const d = parse(e.data);
      if (!d || !Array.isArray(d.rooms)) return;
      // Floors first, so the rooms land on floors that exist.
      this.onOldServer(d.floors === undefined);
      this.#setFloors(d.floors);
      this.onSnapshot(d.rooms.filter(isRoom));
    });
    es.addEventListener('floors', e => {
      const list = parse(e.data);
      if (Array.isArray(list)) this.onOldServer(false);
      this.#setFloors(list);
    });
    es.addEventListener('room', e => {
      const r = parse(e.data);
      if (isRoom(r)) this.onRoom(r);
    });
    es.addEventListener('error', () => { if (es.readyState === 2) this.onClosed(); });
  }

  stop() {
    this.es?.close();
    this.es = null;
  }
}
