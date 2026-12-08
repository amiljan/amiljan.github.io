/* ---- core.js ---- */
/* The Second Burning of Prospero: core logic. Pure functions, no DOM. Works in node (module.exports) and the
   browser (window.Core). Every function takes the data it needs as arguments. */
(function (root, factory) {
  const m = factory();
  if (typeof module === 'object' && module.exports) module.exports = m;
  else root.Core = m;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SCHEMA = 2;
  const OWNERS = ['custodes', 'tsons', 'ally2'];
  const SIDE_OF_FACTION = { TS: 'T', CD: 'T', CSM: 'T', QT: 'T', AC: 'C', BA: 'C', AoI: 'C', QI: 'C' };
  const d6 = (rng) => 1 + Math.floor((rng || Math.random)() * 6);

  // ---------------------------------------------------------------- data registry
  /** Build the lookup used everywhere: D.f[fid] = faction file, D.u.get(unitId) = unit (with .fid). */
  function makeData(index, factions) {
    const D = { index, sizes: index.battleSizes, f: {}, u: new Map() };
    for (const fid of Object.keys(factions)) {
      const fac = factions[fid];
      D.f[fid] = fac;
      for (const u of fac.units) { u.fid = fid; D.u.set(u.id, u); }
    }
    return D;
  }

  // ---------------------------------------------------------------- battle size + points
  function battleSize(points, sizes) {
    const s = sizes.slice().sort((a, b) => a.points - b.points);
    return s.find((x) => points <= x.points) || s[s.length - 1];
  }

  /** The ptsCopies group used by the Nth copy (1-based) of a datasheet. `allied`: the unit is taken as an ally
   *  (Imperial Agents as Assigned Agents have their own, higher price: ptsCopiesAllied). */
  function copyGroup(unit, n, allied) {
    const pc = (allied && unit.ptsCopiesAllied && unit.ptsCopiesAllied.length ? unit.ptsCopiesAllied : unit.ptsCopies) || [];
    return pc.find((g) => g.to == null || n <= g.to) || pc[pc.length - 1] || { t: [[1, 0]] };
  }
  function unitSizes(unit) {
    const s = new Set();
    for (const g of unit.ptsCopies || []) for (const [m] of g.t) s.add(m);
    return [...s].sort((a, b) => a - b);
  }
  /** Points of the Nth copy of a datasheet at `size` models (no wargear, no enhancement). */
  function unitPts(unit, size, n, allied) {
    const t = copyGroup(unit, n || 1, allied).t;
    const exact = t.find(([m]) => m === size);
    if (exact) return exact[1];
    const below = t.filter(([m]) => m <= size);
    return (below.length ? below[below.length - 1] : t[0])[1];
  }

  // ---------------------------------------------------------------- models + wargear
  /** Flatten the Iron Built model tree: every model variant with its min/max and its group. */
  function variants(unit) {
    const out = [];
    const groups = [];
    (unit.models || []).forEach((m) => {
      if (m.isGroup) {
        const gi = groups.length;
        groups.push({ name: m.name, min: m.min, max: m.max, ids: m.models.map((x) => x.id), caps: m.capGroups || [] });
        for (const x of m.models) out.push({ id: x.id, name: x.name, min: x.min, max: x.max, per: x.per, perMax: x.perMax, excl: !!x.excludeFromSize, gi, m: x });
      } else {
        out.push({ id: m.id, name: m.name, min: m.min, max: m.max, per: m.per, perMax: m.perMax, excl: !!m.excludeFromSize, gi: -1, m });
      }
    });
    return { list: out, groups };
  }
  function variantMax(v, size) {
    let mx = v.max == null ? 99 : v.max;
    if (v.per && v.perMax != null) mx = Math.min(mx, Math.floor(size / v.per) * v.perMax);
    return mx;
  }
  function modelsSize(unit, models) {
    let n = 0;
    for (const v of variants(unit).list) if (!v.excl) n += models[v.id] || 0;
    return n;
  }
  /** Default model counts for a unit size: every variant at its minimum, then fill in order. */
  function defaultModels(unit, size) {
    const { list, groups } = variants(unit);
    const c = {};
    for (const v of list) c[v.id] = v.min || 0;
    let rem = size - list.reduce((a, v) => a + (v.excl ? 0 : c[v.id]), 0);
    const gsum = (gi) => list.filter((v) => v.gi === gi).reduce((a, v) => a + c[v.id], 0);
    for (const v of list) {
      if (rem <= 0) break;
      if (v.excl) continue;
      let room = variantMax(v, size) - c[v.id];
      if (v.gi >= 0) room = Math.min(room, groups[v.gi].max - gsum(v.gi));
      const add = Math.max(0, Math.min(room, rem));
      c[v.id] += add; rem -= add;
    }
    return c;
  }
  /** Set one variant's count; the first variant of the same group (or any other) with room absorbs the change. */
  function setModelCount(unit, models, id, n, size) {
    const { list, groups } = variants(unit);
    const v = list.find((x) => x.id === id);
    if (!v) return models;
    const c = Object.assign({}, models);
    n = Math.max(v.min || 0, Math.min(variantMax(v, size), n));
    let delta = n - (c[id] || 0);
    c[id] = n;
    if (v.excl) return c;
    const pool = list.filter((x) => x.id !== id && !x.excl && (v.gi < 0 || x.gi === v.gi));
    const pool2 = pool.length ? pool : list.filter((x) => x.id !== id && !x.excl);
    for (const x of pool2) {
      if (!delta) break;
      const cur = c[x.id] || 0;
      if (delta > 0) { const take = Math.min(delta, cur - (x.min || 0)); if (take > 0) { c[x.id] = cur - take; delta -= take; } }
      else { const give = Math.min(-delta, variantMax(x, size) - cur); if (give > 0) { c[x.id] = cur + give; delta += give; } }
    }
    void groups;
    return c;
  }
  const optKey = (modelId, gi) => modelId + ':' + gi;
  const isMulti = (g) => !!(g.toggle || (g.max || 1) > 1);
  /** The base (free) option of a wargear group: the Iron Built `default` when it is a real, free option, else the
   *  first 0-pt option, else the IB default, else (only if the group must be filled) the cheapest option. */
  function baseOption(g) {
    const ops = g.options || [];
    const byId = (id) => ops.find((o) => o.id === id);
    const def = typeof g.default === 'string' ? byId(g.default) : null;
    if (def && !def.pts) return def;
    const free = ops.find((o) => !o.pts);
    if (free) return free;
    if (def) return def;
    if ((g.min || 0) >= 1 && ops.length) return ops.slice().sort((a, b) => (a.pts || 0) - (b.pts || 0))[0];
    return null;
  }
  /** Default wargear selections: {"<modelId>:<groupIndex>": optionId | [optionIds]}. */
  function defaultOpts(unit) {
    const o = {};
    for (const v of variants(unit).list) {
      (v.m.groups || []).forEach((g, gi) => {
        const k = optKey(v.id, gi);
        if (isMulti(g)) {
          const def = typeof g.default === 'string' ? g.options.find((x) => x.id === g.default) : null;
          o[k] = def && !def.pts ? [def.id] : (g.min || 0) >= 1 && baseOption(g) ? [baseOption(g).id] : [];
        } else {
          const b = (g.min || 0) >= 1 || (typeof g.default === 'string' && g.options.some((x) => x.id === g.default && !x.pts)) ? baseOption(g) : null;
          o[k] = b ? b.id : null;
        }
      });
    }
    return o;
  }
  /** Repair a saved entry's wargear: unknown option ids fall back to the base option, missing groups get defaults. */
  function repairOpts(unit, opts) {
    const out = {};
    const def = defaultOpts(unit);
    let fixed = 0;
    for (const v of variants(unit).list) {
      (v.m.groups || []).forEach((g, gi) => {
        const k = optKey(v.id, gi);
        const ids = new Set(g.options.map((x) => x.id));
        let cur = opts ? opts[k] : undefined;
        if (cur === undefined) { out[k] = def[k]; return; }
        if (isMulti(g)) {
          const arr = (Array.isArray(cur) ? cur : cur == null ? [] : [cur]).filter((x) => ids.has(x));
          if (arr.length !== (Array.isArray(cur) ? cur.length : cur == null ? 0 : 1)) fixed++;
          out[k] = arr.length || !(g.min >= 1) ? arr : def[k];
        } else {
          if (Array.isArray(cur)) cur = cur[0] == null ? null : cur[0];
          if (cur != null && !ids.has(cur)) { fixed++; cur = def[k]; }
          if (cur == null && (g.min || 0) >= 1) cur = def[k];
          out[k] = cur;
        }
      });
    }
    return { opts: out, fixed };
  }
  function selectedOptions(unit, entry) {
    const out = [];
    for (const v of variants(unit).list) {
      const cnt = entry ? entry.models[v.id] || 0 : 1;
      if (!cnt) continue;
      (v.m.groups || []).forEach((g, gi) => {
        let sel = entry ? entry.opts[optKey(v.id, gi)] : null;
        if (sel == null) return;
        if (!Array.isArray(sel)) sel = [sel];
        for (const id of sel) { const op = g.options.find((x) => x.id === id); if (op) out.push({ v, g, op, count: cnt }); }
      });
    }
    return out;
  }
  /** Weapons the unit carries (entry given) or could carry (no entry). Each {w, count}. */
  function unitWeapons(unit, entry) {
    const map = new Map();
    const add = (w, n) => {
      const k = w.name + '|' + w.type;
      if (map.has(k)) map.get(k).count += n; else map.set(k, { w, count: n });
    };
    for (const v of variants(unit).list) {
      const cnt = entry ? entry.models[v.id] || 0 : 1;
      if (!cnt) continue;
      for (const w of v.m.default || []) add(w, cnt);
      if (!entry) for (const g of v.m.groups || []) for (const op of g.options) for (const w of op.weapons || []) add(w, 0);
    }
    if (entry) for (const s of selectedOptions(unit, entry)) for (const w of s.op.weapons || []) add(w, s.count);
    return [...map.values()];
  }
  function optionPts(unit, entry) {
    return selectedOptions(unit, entry).reduce((a, s) => a + (s.op.pts || 0) * (s.g.toggle || s.op.unitMax ? 1 : s.count), 0);
  }

  // ---------------------------------------------------------------- list entries
  let _uidN = 0;
  const uid = (p) => (p || 'x') + Date.now().toString(36) + (++_uidN).toString(36) + Math.random().toString(36).slice(2, 5);

  function newEntry(unit, size) {
    size = size || unitSizes(unit)[0];
    return { uid: uid('e'), ru: null, unit: unit.id, faction: unit.fid, size, models: defaultModels(unit, size), opts: defaultOpts(unit),
      enh: null, warlord: false, leader: null, reserve: false, onTable: true, destroyed: false };
  }
  function resizeEntry(unit, e, size) {
    e.size = size;
    e.models = defaultModels(unit, size);
    return e;
  }
  function findEnhancement(D, list, name) {
    if (!name) return null;
    const f = D.f[list.faction];
    for (const det of f ? f.detachments : []) {
      if (!list.detachments.includes(det.name)) continue;
      const e = det.enhancements.find((x) => x.name === name);
      if (e) return Object.assign({ detachment: det.name }, e);
    }
    return null;
  }
  const isAllied = (list, e) => !!(e && list && e.faction && e.faction !== list.faction);
  /** Points of every entry, with the Nth-copy pricing. Summoned/resummoned entries carry a fixed `cost` (but they
   *  still count as copies, so a later copy of the same datasheet pays the higher tier). */
  function entryPoints(D, list) {
    const seen = {};
    return list.units.map((e) => {
      const u = D.u.get(e.unit);
      if (!u) return 0;
      seen[e.unit] = (seen[e.unit] || 0) + 1;
      if (e.cost != null) return e.cost;
      const enh = findEnhancement(D, list, e.enh);
      return unitPts(u, e.size, seen[e.unit], isAllied(list, e)) + optionPts(u, e) + (enh ? enh.pts || 0 : 0);
    });
  }
  /** Price of one more copy of `unit` in `list` at `size` with default wargear (Daemonic Incursion summons). */
  function nextCopyCost(D, list, unit, size) {
    const n = list ? list.units.filter((e) => e.unit === unit.id).length : 0;
    const e = { models: defaultModels(unit, size), opts: defaultOpts(unit) };
    return unitPts(unit, size, n + 1, list ? unit.fid !== list.faction : false) + optionPts(unit, e);
  }
  function listPoints(D, list) {
    const pts = entryPoints(D, list);
    let total = 0, onTable = 0, reserve = 0, extra = 0;
    list.units.forEach((e, i) => {
      if (e.extra) { extra += pts[i]; return; }
      total += pts[i];
      if (e.reserve) reserve += pts[i]; else onTable += pts[i];
    });
    return { total, onTable, reserve, extra, each: pts };
  }

  // ---------------------------------------------------------------- what can be added
  const hasKw = (u, k) => (u.keywords || []).some((x) => x.toLowerCase() === k.toLowerCase());
  /** Unit sources for a list: the army faction, then each ally with its rule. */
  function sources(D, list) {
    const f = D.f[list.faction];
    if (!f) return [];
    const out = [{ fid: list.faction, name: f.name, ally: null, units: f.units }];
    for (const a of f.allies || []) {
      const af = D.f[a.faction];
      if (!af) continue;
      let units = af.units;
      if (a.excludeKeywords) units = units.filter((u) => !a.excludeKeywords.some((k) => hasKw(u, k)));
      out.push({ fid: a.faction, name: af.name, ally: a, units });
    }
    return out;
  }
  function allyRule(D, list, fid) {
    const f = D.f[list.faction];
    return f && fid !== list.faction ? (f.allies || []).find((a) => a.faction === fid) || null : null;
  }

  // ---------------------------------------------------------------- keywords, leaders, enhancements, stratagems
  const lc = (s) => String(s || '').toLowerCase();
  /** A unit's keywords, faction keywords and datasheet name, lower-cased. */
  function baseKeywords(u) { return new Set([...(u.keywords || []), ...(u.factionKeywords || []), u.name].map(lc)); }
  /** Who-clauses (built by scraper/rules_text.py): a unit matches when any clause does, i.e. every `all` slot has one of
   *  its alternatives and no `none` keyword is present. An empty list matches every unit. */
  function whoMatches(who, kws) {
    if (!who || !who.length) return true;
    return who.some((c) => (c.all || []).every((slot) => slot.some((k) => kws.has(lc(k)))) && !(c.none || []).some((k) => kws.has(lc(k))));
  }
  /** Who-clauses as text: "ADEPTUS CUSTODES INFANTRY/MOUNTED (not TERMINATOR)". */
  function whoText(who) {
    return (who || []).map((c) => (c.all || []).map((s) => s.join('/')).join(' ').toUpperCase() + ((c.none || []).length ? ` (not ${c.none.join('/').toUpperCase()})` : '')).join(' or ');
  }
  function listDetachments(D, list) {
    const f = list && D.f[list.faction];
    return f ? list.detachments.map((n) => f.detachments.find((d) => d.name === n)).filter(Boolean) : [];
  }
  /** Keywords of a unit in a list: its own plus those the list's detachments grant (Null Maiden Vigil: Prosecutor
   *  Squads have BATTLELINE). */
  function effectiveKeywords(D, list, u) {
    const kws = baseKeywords(u);
    for (const det of listDetachments(D, list)) for (const g of det.grants || []) if (whoMatches(g.who, kws)) kws.add(lc(g.kw));
    return kws;
  }
  function isBattleline(D, list, u) { return !!u && (u.battleline || effectiveKeywords(D, list, u).has('battleline')); }
  /** Can leader datasheet `lu` lead bodyguard datasheet `bu` in this list: a named datasheet, or a keyword set such as
   *  the Inquisitor's IMPERIUM BATTLELINE INFANTRY (which follows detachment grants). */
  function canLead(D, list, lu, bu) {
    if (!lu || !bu || lu === bu) return false;
    if ((lu.leads || []).includes(bu.id)) return true;
    if (!(lu.leadsKw || []).length) return false;
    const kws = effectiveKeywords(D, list, bu);
    return lu.leadsKw.some((set) => set.every((k) => kws.has(lc(k))));
  }
  /** The entries of `list` the entry `e` can lead. */
  function leaderTargets(D, list, e) {
    const u = D.u.get(e.unit);
    return list.units.filter((x) => x !== e && canLead(D, list, u, D.u.get(x.unit)));
  }
  /** Why entry `e` cannot take enhancement `en` ('' when it can). */
  function enhancementProblem(D, list, e, en) {
    const u = D.u.get(e.unit);
    if (!u || !en) return 'unknown';
    const a = allyRule(D, list, e.faction);
    if (u.epic) return 'Epic Heroes cannot take enhancements.';
    if (a && a.noEnhancements) return `${a.rule} units cannot take enhancements.`;
    if (!en.upgrade && !u.character) return `"${en.name}" needs a Character.`;
    if ((en.req || []).length && !whoMatches(en.req, effectiveKeywords(D, list, u))) return `"${en.name}" is for ${whoText(en.req)} only.`;
    return '';
  }
  /** Enhancements of the list's chosen detachments that entry `e` can take (each with its detachment name). */
  function enhancementsFor(D, list, e) {
    const out = [];
    for (const det of listDetachments(D, list)) for (const en of det.enhancements) if (!enhancementProblem(D, list, e, en)) out.push(Object.assign({ detachment: det.name }, en));
    return out;
  }
  /** Stratagems a unit can be targeted with: {groups:[{name, strats}], core:[...]}. In a list, the list's chosen
   *  detachments; without one, every detachment of the unit's faction. */
  function stratagemsFor(D, list, u) {
    const kws = effectiveKeywords(D, list, u);
    const ok = (s) => whoMatches(s.who, kws);
    const dets = list ? listDetachments(D, list) : (D.f[u.fid] ? D.f[u.fid].detachments : []);
    // browsing without a list: each detachment is judged with the keywords it would grant (Shadow Legion)
    const okIn = (d) => {
      if (list) return ok;
      const k = new Set(kws);
      for (const g of d.grants || []) if (whoMatches(g.who, k)) k.add(lc(g.kw));
      return (s) => whoMatches(s.who, k);
    };
    return {
      groups: dets.map((d) => ({ name: d.name, strats: d.stratagems.filter(okIn(d)) })).filter((g) => g.strats.length),
      core: ((D.index && D.index.coreStratagems) || []).filter(ok),
    };
  }

  // ---------------------------------------------------------------- rosters + locks
  function sideOfOwner(owner, faction) {
    if (owner === 'custodes') return 'C';
    if (owner === 'tsons') return 'T';
    return SIDE_OF_FACTION[faction] || null;
  }
  function ownersOfSide(state, side) {
    const out = [side === 'C' ? 'custodes' : 'tsons'];
    const a2 = (state.rosters.ally2 && state.rosters.ally2.units) || [];
    if (a2.some((r) => SIDE_OF_FACTION[r.faction] === side)) out.push('ally2');
    return out;
  }
  /** A dead RU is locked forever when its unit is an Epic Hero or it carried at least one buff. */
  function isLockedRU(ru, unit) {
    return ru.status === 'dead' && (!!(unit && unit.epic) || (ru.buffs || []).length > 0);
  }
  /** Epic Heroes are unique by datasheet NAME: "The Changeling" is ts-the-changeling and cd-the-changeling. */
  const nameKey = (u) => String((u && u.name) || '').trim().toLowerCase();
  const gameNo = (g) => { const m = /^g([1-3])$/.exec(g || ''); return m ? +m[1] : 0; };
  /**
   * Locks for an owner: {datasheets: Set of Epic Hero datasheet names that fell (on this side) in a game BEFORE
   * `game` (all deaths when no game is given), fallenIn: name -> game, deadRU: Set, lockedRU: Set}.
   */
  function locks(D, state, owner, faction, game) {
    const side = sideOfOwner(owner, faction);
    const datasheets = new Set(), deadRU = new Set(), lockedRU = new Set(), fallenIn = new Map();
    const gn = gameNo(game);
    for (const o of OWNERS) {
      for (const ru of (state.rosters[o] && state.rosters[o].units) || []) {
        if (!ru || ru.status !== 'dead') continue;
        const u = D.u.get(ru.unit);
        if (o === owner) deadRU.add(ru.id);
        if (isLockedRU(ru, u)) { if (o === owner) lockedRU.add(ru.id); }
        if (u && u.epic && sideOfOwner(o, ru.faction) === side) {
          const dn = gameNo(ru.diedIn);
          if (!gn || !dn || dn < gn) { datasheets.add(nameKey(u)); if (!fallenIn.has(nameKey(u))) fallenIn.set(nameKey(u), ru.diedIn || null); }
        }
      }
    }
    return { datasheets, deadRU, lockedRU, fallenIn, fallen: (unit) => !!unit && datasheets.has(nameKey(unit)) };
  }
  /** The active list of an owner for a game: the one chosen in state.active, else the newest. */
  function activeList(state, owner, game, mission) {
    const ls = (state.lists || []).filter((l) => l && l.owner === owner && l.game === game && (!mission || !l.mission || l.mission === mission));
    if (!ls.length) return null;
    const id = state.active && state.active[game] && state.active[game][owner];
    return ls.find((l) => l.id === id) || ls.reduce((a, b) => ((b.created || 0) >= (a.created || 0) ? b : a));
  }
  /** Epic Hero datasheet names already fielded by this side in this game (active lists), except in `exceptList`. */
  function epicsFielded(D, state, side, game, exceptList) {
    const out = new Set();
    for (const o of OWNERS) {
      const l = activeList(state, o, game);
      if (!l || l === exceptList || sideOfOwner(l.owner, l.faction) !== side) continue;
      for (const e of l.units) { const u = D.u.get(e.unit); if (u && u.epic) out.add(nameKey(u)); }
    }
    return out;
  }
  function memorial(D, state) {
    const out = [];
    for (const o of OWNERS) for (const ru of (state.rosters[o] && state.rosters[o].units) || []) {
      const u = D.u.get(ru.unit);
      if (isLockedRU(ru, u)) out.push({ owner: o, side: sideOfOwner(o, ru.faction), ru, unit: u });
    }
    return out.sort((a, b) => String(a.ru.diedIn).localeCompare(String(b.ru.diedIn)));
  }

  // ---------------------------------------------------------------- legality
  /** How many enhancements the list uses (the header and the rule check share this): an Upgrade taken on several
   *  units counts once; every other enhancement counts each time. */
  function enhancementUse(D, list) {
    const seen = {};
    let count = 0;
    for (const e of list.units) {
      if (e.extra || !e.enh) continue;
      const en = findEnhancement(D, list, e.enh);
      if (!en) { count++; continue; }
      seen[en.name] = (seen[en.name] || 0) + 1;
      if (!en.upgrade || seen[en.name] === 1) count++;
    }
    return { count, seen };
  }
  function armyKeywords(f) { return (f && f.armyKeyword && f.armyKeyword.length ? f.armyKeyword : [f ? f.name : '']); }
  function checkList(D, list, state) {
    const iss = [];
    const err = (msg, uidv) => iss.push({ lvl: 'error', msg, uid: uidv || null });
    const warn = (msg, uidv) => iss.push({ lvl: 'warn', msg, uid: uidv || null });
    const f = D.f[list.faction];
    if (!f) { err('Unknown faction ' + list.faction); return iss; }
    const size = battleSize(list.points, D.sizes);
    const pts = listPoints(D, list);
    const units = list.units.filter((e) => !e.extra);
    const U = (e) => D.u.get(e.unit);
    const nm = (e) => (U(e) ? U(e).name : e.unit);

    if (pts.total > list.points) err(`Points: ${pts.total} / ${list.points} (${pts.total - list.points} over)`);
    if (list.start != null && pts.onTable > list.start) err(`Starting on the battlefield: ${pts.onTable} pts, the mission allows ${list.start}. Put ${pts.onTable - list.start} pts more into reserve.`);

    // detachments
    const dets = list.detachments.map((n) => f.detachments.find((d) => d.name === n)).filter(Boolean);
    const dp = dets.reduce((a, d) => a + (d.dp || 0), 0);
    if (!dets.length) warn('No detachment chosen.');
    if (dp > size.dp) err(`Detachments cost ${dp} DP; ${size.name} allows ${size.dp}.`);

    // enhancements
    const { count: enhCount, seen: enhSeen } = enhancementUse(D, list);
    for (const e of units) {
      if (!e.enh) continue;
      const u = U(e);
      const en = findEnhancement(D, list, e.enh);
      if (!en) { err(`${nm(e)}: enhancement "${e.enh}" is not from a chosen detachment.`, e.uid); continue; }
      const a = allyRule(D, list, e.faction);
      if (a && a.noEnhancements) err(`${nm(e)}: ${a.rule} units cannot take enhancements.`, e.uid);
      if (u && u.epic) err(`${nm(e)}: Epic Heroes cannot take enhancements.`, e.uid);
      else if (u && !en.upgrade && !u.character) err(`${nm(e)}: "${en.name}" needs a Character.`, e.uid);
      else if (u && (en.req || []).length && !whoMatches(en.req, effectiveKeywords(D, list, u))) err(`${nm(e)}: "${en.name}" is for ${whoText(en.req)} only.`, e.uid);
    }
    for (const [n, c] of Object.entries(enhSeen)) {
      const en = findEnhancement(D, list, n);
      if (!en) continue;
      if (en.onePerArmy && c > 1) err(`"${n}" is one per army; it is taken ${c} times.`);
      else if (!en.upgrade && c > 1) err(`Enhancement "${n}" is taken ${c} times (each enhancement is unique).`);
      else if (en.upgrade && c > 3) err(`Upgrade "${n}" is taken ${c} times (max 3).`);
    }
    if (enhCount > size.enhancements) err(`Enhancements: ${enhCount} / ${size.enhancements} for ${size.name}.`);

    // unit limits
    const copies = {};
    for (const e of units) copies[e.unit] = (copies[e.unit] || 0) + 1;
    for (const [id, c] of Object.entries(copies)) {
      const u = D.u.get(id);
      if (!u) { err('Unknown unit ' + id); continue; }
      const lim = u.epic ? 1 : size.unitLimit * (isBattleline(D, list, u) || u.dedicatedTransport ? 2 : 1);
      if (c > lim) err(`${u.name}: ${c} copies, the limit is ${lim}${u.epic ? ' (Epic Hero)' : ''}.`);
      if (u.legends) warn(`${u.name} is a Legends datasheet.`);
    }

    // unit size + models
    for (const e of units) {
      const u = U(e);
      if (!u) continue;
      if (!unitSizes(u).includes(e.size)) err(`${u.name}: ${e.size} models is not a legal unit size.`, e.uid);
      const n = modelsSize(u, e.models);
      // (a few datasheets, e.g. Canis Rex, list more models than the unit size: only flag splits the data can satisfy)
      if (n !== e.size && modelsSize(u, defaultModels(u, e.size)) === e.size) err(`${u.name}: the model split adds up to ${n}, not ${e.size}.`, e.uid);
      for (const v of variants(u).list) {
        const c = e.models[v.id] || 0;
        if (c < (v.min || 0) || c > variantMax(v, e.size)) err(`${u.name}: ${c}× ${v.name} (allowed ${v.min || 0}-${variantMax(v, e.size)}).`, e.uid);
      }
    }

    // allies
    const byAlly = {};
    for (const e of units) if (e.faction !== list.faction) (byAlly[e.faction] = byAlly[e.faction] || []).push(e);
    const each = pts.each;
    const ptsOf = (e) => each[list.units.indexOf(e)];
    for (const [fid, es] of Object.entries(byAlly)) {
      const a = allyRule(D, list, fid);
      if (!a) { for (const e of es) err(`${nm(e)}: ${fid} units are not allowed in this army.`, e.uid); continue; }
      const name = a.rule;
      if (a.excludeKeywords) for (const e of es) if (a.excludeKeywords.some((k) => hasKw(U(e), k))) err(`${nm(e)}: ${name} excludes ${a.excludeKeywords.join('/')} units.`, e.uid);
      if (a.maxPts) {
        const cap = a.maxPts[size.name] != null ? a.maxPts[size.name] : a.maxPts.Onslaught;
        const tot = es.reduce((s, e) => s + ptsOf(e), 0);
        if (tot > cap) err(`${name}: ${tot} pts of ${D.f[fid].name}, the cap at ${size.name} is ${cap}.`);
      }
      if (a.max) {
        const tit = es.filter((e) => U(e).titanic).length;
        const small = es.length - tit;
        const smallMax = a.max.orWarDogs || a.max.orArmigers || 3;
        if (tit > (a.max.titanic || 1)) err(`${name}: at most ${a.max.titanic || 1} Titanic model.`);
        if (tit && small) err(`${name}: either one Titanic model or up to ${smallMax} smaller ones, not both.`);
        if (small > smallMax) err(`${name}: at most ${smallMax} ${a.max.orWarDogs ? 'War Dogs' : 'Armigers'}.`);
      }
      if (a.table) {
        const row = a.table[size.name] || a.table.Onslaught;
        const cat = { 'Character Units': 0, 'Retinue Units': 0, 'Requisitioned Units': 0 };
        for (const e of es) {
          const u = U(e);
          if (u.dedicatedTransport) continue;
          if (u.character) cat['Character Units']++;
          else if (hasKw(u, 'Requisitioned')) cat['Requisitioned Units']++;
          else cat['Retinue Units']++;
        }
        for (const [k, v] of Object.entries(cat)) if (row && row[k] != null && v > +row[k]) err(`${name}: ${v} ${k.toLowerCase()}, the limit at ${size.name} is ${row[k]}.`);
      }
      if (a.note && /BATTLELINE/.test(a.note)) {
        for (const god of ['Khorne', 'Nurgle', 'Slaanesh']) {
          const g = es.filter((e) => hasKw(U(e), god));
          const bl = g.filter((e) => isBattleline(D, list, U(e))).length;
          if (g.length - bl > bl) err(`${name}: ${god} non-Battleline units (${g.length - bl}) outnumber ${god} Battleline units (${bl}).`);
        }
      }
      for (const e of es) if (e.warlord && a.noWarlord) err(`${nm(e)}: ${name} units cannot be the Warlord.`, e.uid);
    }

    // warlord
    const wl = units.filter((e) => e.warlord);
    if (wl.length === 0) err('Choose a Warlord.');
    if (wl.length > 1) err(`${wl.length} Warlords chosen; exactly one is allowed.`);
    const ak = armyKeywords(f);
    for (const e of wl) {
      const u = U(e);
      if (!u) continue;
      if (e.faction !== list.faction || !(u.factionKeywords || []).some((k) => ak.includes(k))) err(`${u.name} cannot be the Warlord: it needs the ${ak.join(' or ')} faction keyword.`, e.uid);
      if (!u.character) warn(`${u.name} is the Warlord but is not a Character.`, e.uid);
    }
    for (const e of units) {
      const u = U(e);
      if (u && u.mustWarlord && !e.warlord) err(`${u.name} must be your Warlord (its datasheet says so).`, e.uid);
    }

    // leaders
    const leadCount = {};
    for (const e of units) {
      if (!e.leader) continue;
      const u = U(e);
      const bg = list.units.find((x) => x.uid === e.leader);
      if (!bg) { err(`${nm(e)} is attached to a unit no longer in the list.`, e.uid); continue; }
      if (!canLead(D, list, u, U(bg))) err(`${u.name} cannot lead ${nm(bg)}.`, e.uid);
      leadCount[bg.uid] = (leadCount[bg.uid] || 0) + 1;
      if (bg.reserve !== e.reserve) warn(`${u.name} and ${nm(bg)} are attached but one is in reserve.`, e.uid);
    }
    for (const [k, c] of Object.entries(leadCount)) if (c > 1) { const bg = list.units.find((x) => x.uid === k); warn(`${nm(bg)} has ${c} leaders attached; check that its datasheet allows it.`, k); }

    // campaign locks (a death only locks lists for LATER games: the list it died in stays legal)
    if (state) {
      const L = locks(D, state, list.owner, list.faction, list.game || 'g1');
      const rus = (state.rosters[list.owner] && state.rosters[list.owner].units) || [];
      const seenRu = {};
      const side = sideOfOwner(list.owner, list.faction);
      const others = side ? epicsFielded(D, state, side, list.game || 'g1', list) : new Set();
      for (const e of units) {
        const u = U(e);
        if (u && L.fallen(u)) err(`${u.name} fell in an earlier game${L.fallenIn.get(nameKey(u)) ? ' (' + L.fallenIn.get(nameKey(u)) + ')' : ''} and can never be taken again.`, e.uid);
        if (u && u.epic && others.has(nameKey(u))) warn(`${u.name} is an Epic Hero and is already in another list of this side for this game.`, e.uid);
        if (e.ru) {
          const ru = rus.find((r) => r.id === e.ru);
          if (!ru) { warn(`${nm(e)}: its roster unit no longer exists.`, e.uid); continue; }
          if (ru.status === 'dead' && !e.destroyed) err(`${ru.name} is dead${ru.diedIn ? ' (fell in ' + ru.diedIn + ')' : ''}${L.lockedRU.has(ru.id) ? ' and can never return' : ''}.`, e.uid);
          if (ru.unit !== e.unit) err(`${ru.name} is a ${(D.u.get(ru.unit) || {}).name}, not a ${nm(e)}.`, e.uid);
          if (ru.ally && list.game === 'g3') err(`${ru.name} was a game 2 ally and does not fight in game 3.`, e.uid);
          seenRu[e.ru] = (seenRu[e.ru] || 0) + 1;
          if (seenRu[e.ru] === 2) err(`${ru.name} is used twice in this list.`, e.uid);
        }
      }
    }
    return iss;
  }

  // ---------------------------------------------------------------- buffs (blessings / honours)
  /** Which table a unit rolls on: Epic Hero, Knight, Character, Agents, then its type. */
  function tableType(unit, fid) {
    if (!unit) return 'infantry';
    if (unit.epic) return 'epic';
    if (fid === 'QI' || fid === 'QT') return 'knight';
    if (unit.character) return 'character';
    if (fid === 'AoI') return 'agents';
    return ['monster', 'vehicle', 'mounted', 'infantry'].includes(unit.type) ? unit.type : 'infantry';
  }
  function tableFileForSide(side) { return side === 'C' ? 'honours' : 'blessings'; }
  function isDuplicate(buffs, entry) { return (buffs || []).some((b) => b.name === entry.name); }
  /** Roll on a table: returns {roll, entry, duplicate}. The caller may re-roll a duplicate once. */
  function rollTable(rows, buffs, rng) {
    const roll = d6(rng);
    const entry = rows.find((r) => r.roll === roll) || rows[roll - 1];
    return { roll, entry, duplicate: isDuplicate(buffs, entry) };
  }

  const num = (v) => { const m = String(v).match(/-?\d+/); return m ? +m[0] : null; };
  /** Add d to a characteristic: '6"' -> '8"', '5' -> '6', 'D6' -> 'D6+1', 'D3+1' -> 'D3+2', '-' stays. */
  function addTo(v, d) {
    if (!d) return v;
    const s = String(v == null ? '' : v).trim();
    if (!s || s === '-' || /^n\/?a$/i.test(s)) return s;
    let m = s.match(/^(-?\d+)("?)$/);
    if (m) return String(+m[1] + d) + m[2];
    m = s.match(/^(\d*D\d+)([+-]\d+)?$/i);
    if (m) { const k = (m[2] ? +m[2] : 0) + d; return m[1] + (k ? (k > 0 ? '+' : '') + k : ''); }
    return s + (d > 0 ? '+' : '') + d;
  }
  /** Improve a roll characteristic ('3+') by d steps, never better than `best` ('2+'). Returns [value, capped].
   *  An improvement never makes a value worse: one already at the cap or better stays as it is (and is "capped"). */
  function improveRoll(v, d, best) {
    const n = num(v);
    if (n == null || !/\+/.test(String(v))) return [v, false];
    const lim = best ? num(best) : 2;
    if (d > 0 && n <= lim) return [v, true];
    const want = n - d;
    return [Math.max(lim, want) + '+', want < lim];
  }
  function improveAP(v, d) {
    const n = num(v);
    if (n == null) return v;
    const r = n - d;
    return r === 0 ? '0' : String(r);
  }
  function kwList(s) { return !s || s === '-' ? [] : String(s).split(',').map((x) => x.trim()).filter(Boolean); }
  function kwHas(list, k) {
    const base = k.replace(/\s+\d+\+?$/, '').toLowerCase();
    return list.some((x) => x.toLowerCase() === k.toLowerCase() || x.replace(/\s+\d+\+?$/, '').toLowerCase() === base && /^(sustained hits|anti-)/i.test(base));
  }
  const wClass = (w) => (/melee/i.test(w.type) ? 'melee' : 'ranged');
  const STAT_PROFILE = ['M', 'T', 'Sv', 'inv', 'W', 'Ld', 'OC'];

  /** Crafting cost of a set of Dark Vaults mods (Overload X = this). Torrent only counts on ranged weapons. */
  function craftCost(mods, weaponType) {
    if (!mods) return 0;
    let c = (mods.A || 0) + (mods.S || 0) + (mods.AP || 0) + (mods.D || 0);
    if (mods.lethal) c += 2;
    c += 2 * (mods.sustained || 0);
    if (mods.dev) c += 3;
    if (mods.twin) c += 3;
    if (mods.torrent && (!weaponType || !/melee/i.test(weaponType))) c += 3;
    return c;
  }
  /** Overload: one D6 per attacking model, each result <= X inflicts X mortal wounds. */
  function overloadRoll(x, models, rng) {
    const dice = [];
    for (let i = 0; i < models; i++) dice.push(d6(rng));
    const hits = dice.filter((d) => d <= x).length;
    return { dice, hits, mortals: hits * x };
  }
  function craftedWeapon(w, mods) {
    const out = Object.assign({}, w);
    const ch = {};
    const bump = (k, d) => { if (d) { out[k] = k === 'AP' ? improveAP(out[k], d) : addTo(out[k], d); ch[k] = true; } };
    bump('A', mods.A); bump('S', mods.S); bump('AP', mods.AP); bump('D', mods.D);
    const kws = kwList(out.Keywords);
    const addKw = (k) => { if (!kwHas(kws, k)) { kws.push(k); ch.Keywords = true; } };
    if (mods.lethal) addKw('Lethal Hits');
    if (mods.sustained) {
      // Sustained Hits N on the weapon + crafted Sustained Hits X = Sustained Hits N+X (they stack)
      const i = kws.findIndex((k) => /^sustained hits\s+\S+$/i.test(k));
      if (i >= 0) { kws[i] = 'Sustained Hits ' + addTo(kws[i].replace(/^sustained hits\s+/i, ''), mods.sustained); ch.Keywords = true; }
      else addKw('Sustained Hits ' + mods.sustained);
    }
    if (mods.dev) addKw('Devastating Wounds');
    if (mods.twin) addKw('Twin-linked');
    if (mods.torrent && wClass(w) === 'ranged') {
      addKw('Torrent');
      const bsk = 'BS';
      if (out[bsk] && out[bsk] !== 'N/A') { out[bsk] = 'N/A'; ch[bsk] = true; }
    }
    const x = craftCost(mods, w.type);
    if (x) { kws.push('Overload ' + x); ch.Keywords = true; }
    out.Keywords = kws.length ? kws.join(', ') : '-';
    return { w: out, changed: ch };
  }

  /** Does a buff / enhancement weapon class ('all' | 'melee' | 'ranged' | 'psychic') cover weapon w? */
  const classCovers = (cls, w) => !cls || cls === 'all' || cls === wClass(w) || (cls === 'psychic' && kwHas(kwList(w.Keywords), 'Psychic'));
  const rollNum = (v) => { const m = /^(\d)\+/.exec(String(v || '')); return m ? +m[1] : null; };

  /**
   * Apply an RU's buffs, its crafted weapon and the entry's enhancement to a unit's profiles and weapons.
   * caps: {M:4,T:2,W:3,A:2,OC:2,Sv:"2+",inv:"4+"} (increments for numbers, best value for saves); they limit the
   * campaign buffs only, not the enhancement. enhEffects: the enhancement's `effects` (scraper/rules_text.py).
   * Returns {profiles:[{name, stats, changed}], weapons:[{w, count, changed, crafted, enh}], rules:[], abilities:[],
   * defs:[], notes:[]}.
   */
  function applyBuffs(unit, weapons, buffs, crafted, caps, enhEffects) {
    caps = caps || {};
    const inc = {};     // stat -> total increment (profile stats), campaign buffs (capped)
    const winc = {};    // `${stat}|${class}` -> increment, campaign buffs
    const einc = {};    // enhancement increments (uncapped)
    const ewinc = {};
    const sets = {};    // enhancement: stat -> value ("W" -> "5", "Sv" -> "2+")
    const kwAdd = [];   // {kw, weapon}
    const rules = [];
    const abilities = [];
    const defs = [];
    const notes = [];
    const extraW = [];
    const take = (e, name, pi, wi) => {
      if (e.stat && STAT_PROFILE.includes(e.stat)) pi[e.stat] = (pi[e.stat] || 0) + e.d;
      else if (e.stat) { const k = e.stat + '|' + (e.weapon || 'all'); wi[k] = (wi[k] || 0) + e.d; }
      else if (e.kw) kwAdd.push({ kw: e.kw, weapon: e.weapon || 'all' });
      else if (e.rule) { if (!rules.includes(e.rule)) rules.push(e.rule); }
      else if (e.text) abilities.push({ name, text: e.text });
      else if (e.set) sets[e.set] = e.v;
      else if (e.addWeapon) extraW.push({ w: Object.assign({}, e.addWeapon), count: 1, enh: true });
      else if (e.def) defs.push(Object.assign({ src: name }, e.def));
    };
    for (const b of buffs || []) for (const e of b.effect || []) take(e, b.name, inc, winc);
    for (const e of enhEffects || []) take(e, 'Enhancement', einc, ewinc);
    // numeric caps on increments
    for (const k of ['M', 'T', 'W', 'OC']) if (caps[k] != null && inc[k] > caps[k]) { notes.push(`${k} capped at +${caps[k]}`); inc[k] = caps[k]; }
    const profiles = (unit.profiles || []).map((p) => {
      const stats = Object.assign({}, p);
      delete stats.name;
      const changed = {};
      for (const [k, v] of Object.entries(sets)) {
        if (!STAT_PROFILE.includes(k)) continue;
        if ((k === 'Sv' || k === 'inv') && stats[k] && rollNum(stats[k]) != null && rollNum(stats[k]) <= rollNum(v)) continue;
        if (stats[k] !== v) { stats[k] = v; changed[k] = true; }
      }
      for (const k of STAT_PROFILE) {
        for (const [d, capped0] of [[inc[k], true], [einc[k], false]]) {
          if (!d) continue;
          if (k === 'Sv' || k === 'inv' || k === 'Ld') {
            if (k === 'inv' && !stats.inv) { notes.push('No invulnerable save to improve'); continue; }
            const [v, capped] = improveRoll(stats[k], d, k === 'Ld' ? '2+' : capped0 ? caps[k] : '2+');
            if (v !== stats[k]) { stats[k] = v; changed[k] = true; }
            if (capped && capped0) {
              notes.push(`${k === 'inv' ? 'Invulnerable save' : k} capped at ${k === 'Ld' ? '2+' : caps[k]}`);
              // Auric Aegis: "if it is already 4+ or better, it gains Feel No Pain 6+ instead"
              if (k === 'inv') for (const b of buffs || []) {
                const m = /(Feel No Pain \d\+) instead/i.exec(b.text || '');
                if (m && (b.effect || []).some((e) => e.stat === 'inv') && !rules.includes(m[1])) rules.push(m[1]);
              }
            }
          } else { stats[k] = addTo(stats[k], d); changed[k] = true; }
        }
      }
      return { name: p.name, stats, changed };
    });
    const sumFor = (map, st, w) => Object.entries(map).reduce((a, [k, d]) => { const [s0, c] = k.split('|'); return s0 === st && classCovers(c, w) ? a + d : a; }, 0);
    const wout = (weapons || []).concat(extraW).map(({ w, count, enh }) => {
      let cur = Object.assign({}, w);
      const changed = enh ? { A: true, S: true, AP: true, D: true, BS: true, WS: true, Keywords: true } : {};
      for (const st of ['A', 'S', 'AP', 'D', 'BS', 'WS']) {
        let d = sumFor(winc, st, w);
        if (st === 'A' && caps.A != null && d > caps.A) { d = caps.A; if (!notes.includes('A capped at +' + caps.A)) notes.push('A capped at +' + caps.A); }
        d += sumFor(ewinc, st, w);
        if (!d) continue;
        if (st === 'BS' || st === 'WS') {
          if (!cur[st] || cur[st] === 'N/A') continue;
          const [v] = improveRoll(cur[st], d, '2+');
          if (v !== cur[st]) { cur[st] = v; changed[st] = true; }
        } else if (st === 'AP') { cur.AP = improveAP(cur.AP, d); changed.AP = true; }
        else { cur[st] = addTo(cur[st], d); changed[st] = true; }
      }
      const kws = kwList(cur.Keywords);
      for (const k of kwAdd) if (classCovers(k.weapon, w)) if (!kwHas(kws, k.kw)) { kws.push(k.kw); changed.Keywords = true; }
      cur.Keywords = kws.length ? kws.join(', ') : '-';
      let isCrafted = false;
      if (crafted && crafted.weapon === w.name && (!crafted.type || crafted.type === w.type)) {
        const r = craftedWeapon(cur, crafted.mods || {});
        cur = r.w; Object.assign(changed, r.changed); isCrafted = true;
      }
      return { w: cur, count, changed, crafted: isCrafted, enh: !!enh };
    });
    return { profiles, weapons: wout, rules, abilities, defs, notes: [...new Set(notes)] };
  }

  /** The enhancement an entry carries in its list (with `detachment`), or null. */
  function entryEnhancement(D, list, e) { return list && e && e.enh ? findEnhancement(D, list, e.enh) : null; }

  /** The attached unit an entry belongs to: [leaders..., bodyguard], or just [e]. */
  function attachedGroup(list, e) {
    if (!list || !e) return [e];
    const bg = e.leader ? list.units.find((x) => x.uid === e.leader) : e;
    if (!bg) return [e];
    const leaders = list.units.filter((x) => x.leader === bg.uid);
    return leaders.length ? leaders.concat([bg]) : [e];
  }

  /**
   * Movement and defensive profile of a list entry for play mode: profiles after buffs and enhancement, the best
   * invulnerable save (its own, an enhancement's, or one its leader gives the attached unit), Feel No Pain (general,
   * vs mortal wounds, vs psychic attacks) and the other defensive tags (-1 D, -1 to hit, -1 to wound if S > T,
   * Stealth). A general FNP that is as good or better hides the conditional ones ("5+++ overrides 5*").
   * Returns {profiles:[{name, M, T, W, Sv, inv, changed}], fnp, fnpMortal, fnpPsychic, tags:[{t, src}]}.
   */
  function defence(D, list, e, ru, caps) {
    const u = D.u.get(e.unit);
    if (!u) return { profiles: [], fnp: null, fnpMortal: null, fnpPsychic: null, tags: [] };
    const en = entryEnhancement(D, list, e);
    const A = applyBuffs(u, [], ru ? ru.buffs : [], null, caps, en ? en.effects : null);
    // abilities a detachment rule hands out (Shadow Legion's Gloam Rot...) count only with that detachment chosen
    const dets = new Set(listDetachments(D, list).map((d) => d.name));
    const ds = (u.defence || []).filter((d) => !d.det || dets.has(d.det)).concat(A.defs);
    for (const r of A.rules) {
      const m = /^Feel No Pain (\d)\+$/.exec(r);
      if (m) ds.push({ k: 'fnp', v: +m[1], src: 'buff' });
      if (r === 'Stealth') ds.push({ k: 'stealth', src: 'buff' });
    }
    for (const x of attachedGroup(list, e)) {
      if (!x || x.destroyed || !x.leader) continue;
      const lu = D.u.get(x.unit);
      for (const g of (lu && lu.leadGrants) || []) ds.push(Object.assign({ lead: lu.name }, g));
    }
    const best = (k) => ds.filter((d) => d.k === k && d.v).reduce((a, d) => (a == null || d.v < a ? d.v : a), null);
    let fnp = best('fnp'), fnpMortal = best('fnpMortal'), fnpPsychic = best('fnpPsychic');
    if (fnp != null && fnpMortal != null && fnp <= fnpMortal) fnpMortal = null;
    if (fnp != null && fnpPsychic != null && fnp <= fnpPsychic) fnpPsychic = null;
    const grantInv = best('inv');
    const profiles = A.profiles.map((p) => {
      const out = { name: p.name, M: p.stats.M, T: p.stats.T, W: p.stats.W, Sv: p.stats.Sv, inv: p.stats.inv || '', changed: Object.assign({}, p.changed) };
      if (grantInv != null && (rollNum(out.inv) == null || grantInv < rollNum(out.inv))) { out.inv = grantInv + '+'; out.changed.inv = true; }
      return out;
    });
    const tags = [];
    const tag = (t, src) => { if (!tags.some((x) => x.t === t)) tags.push({ t, src }); };
    for (const d of ds) {
      const only = d.only ? ' ' + d.only : '';
      if (d.k === 'dmg') tag('-1D' + only, d.src);
      else if (d.k === 'halfD') tag('½D', d.src);
      else if (d.k === 'woundSgtT') tag('-1W if S>T', d.src);
      else if (d.k === 'hit') tag('-1 hit' + only, d.src);
      else if (d.k === 'stealth') tag('Stealth', d.src);
      else if (d.k === 'range') tag(`shot only ≤${d.v}"`, d.src);
    }
    return { profiles, fnp, fnpMortal, fnpPsychic, tags };
  }
  /** The save chips of a defence profile: ["2+", "4++", "5+++", "5*", "3+++ vs psychic"]. */
  function saveChips(d, p) {
    const out = [];
    if (p && p.Sv) out.push(p.Sv);
    if (p && rollNum(p.inv) != null) out.push(rollNum(p.inv) + '++');
    if (d.fnp != null) out.push(d.fnp + '+++');
    if (d.fnpMortal != null) out.push(d.fnpMortal + '*');
    if (d.fnpPsychic != null) out.push(d.fnpPsychic + '+++ vs psychic');
    return out;
  }

  // ---------------------------------------------------------------- campaign flow
  function currentGame(results) { return Math.min(results.length, 2); }
  function isOver(results) { return results.length >= 3; }
  /** Mission id for game index gi (0-2) given the results so far; null if it is not decided yet. */
  function missionFor(campaign, gi, results) {
    const g = campaign.games[gi];
    if (!g) return null;
    if (results.length < gi) return null;
    const key = results.slice(0, gi);
    return g.mission[key] || null;
  }
  function possibleMissions(campaign, gi) { return [...new Set(Object.values(campaign.games[gi].mission))]; }
  function interludeFor(campaign, results, gi) { return results.length > gi && gi < 2 ? campaign.interludes[results.slice(0, gi + 1)] || null : null; }
  function epilogueFor(campaign, results) { return results.length >= 3 ? campaign.epilogues[results.slice(0, 3)] || null : null; }
  /** Branch summary: the mission per game, known or not. */
  function branch(campaign, results) {
    return campaign.games.map((g, gi) => ({ game: g.id, title: g.title, mission: missionFor(campaign, gi, results), result: results[gi] || null, options: possibleMissions(campaign, gi) }));
  }
  /** The ally2 faction for game 2 given game 1's result. */
  function ally2Faction(campaign, results) {
    const a = campaign.allies && campaign.allies.g2 && campaign.allies.g2[results[0]];
    return a && a.ally2 ? a.ally2.faction : null;
  }
  /** Points preset for a new list from mission front matter. */
  function missionPoints(mission, owner, faction) {
    const p = (mission && mission.points) || {};
    let key = owner;
    if (owner === 'ally2') key = faction === 'BA' ? 'angels' : 'daemons';
    return { points: p[key] != null ? p[key] : null, start: p[key + '_start'] != null ? p[key + '_start'] : null, pool: owner === 'ally2' && faction === 'CD' ? p.incursion_pool || null : null };
  }

  // ---------------------------------------------------------------- dice helpers
  /** Teleport Lottery. dice[i] = the D6 for unit i, rolled in order. arrivedBefore = a unit already arrived this turn. */
  function lottery(round, dice, arrivedBefore) {
    let first = !arrivedBefore;
    return dice.map((d) => {
      if (!(d < round)) return 'fail';
      if (first) { first = false; return 'arrive'; }
      return d === 1 ? 'destroyed' : 'arrive';
    });
  }
  function rowFor(rows, total) {
    return rows.find((r) => { const [a, b] = String(r.roll).split('-').map(Number); return total >= a && total <= (b || a); }) || null;
  }
  /** Weight of the Host: points of units on the battlefield in each side's game 2 lists. Only the ACTIVE list of
   *  each owner counts (drafts and duplicates do not), and only lists made for `mission` when it is given. */
  function tally(D, state, game, mission) {
    const out = { C: 0, T: 0, lists: [] };
    for (const o of OWNERS) {
      const l = activeList(state, o, game || 'g2', mission);
      if (!l) continue;
      const side = sideOfOwner(l.owner, l.faction);
      if (!side) continue;
      const each = entryPoints(D, l);
      let s = 0;
      l.units.forEach((e, i) => { if (e.onTable && !e.destroyed) s += each[i]; });
      out[side] += s;
      out.lists.push({ id: l.id, name: l.name, side, pts: s });
    }
    return out;
  }
  function fateStep(fate, dir, steps) {
    if (fate.locked) return fate;
    let pos = Math.max(-3, Math.min(3, fate.pos + dir * (steps || 1)));
    return { pos, locked: pos === 3 ? 'T' : pos === -3 ? 'C' : null };
  }

  // ---------------------------------------------------------------- export text
  function listText(D, list, state) {
    const f = D.f[list.faction];
    const p = listPoints(D, list);
    const size = battleSize(list.points, D.sizes);
    const rus = (state && state.rosters[list.owner] && state.rosters[list.owner].units) || [];
    const lines = [`${list.name} (${p.total}/${list.points} pts)`, `${f ? f.name : list.faction} · ${size.name}`];
    if (list.detachments.length) lines.push('Detachments: ' + list.detachments.join(', '));
    if (list.start != null) lines.push(`Starting on the battlefield: ${p.onTable} / ${list.start} pts · reserve ${p.reserve} pts`);
    lines.push('');
    list.units.forEach((e, i) => {
      const u = D.u.get(e.unit);
      if (!u) return;
      const ru = e.ru && rus.find((r) => r.id === e.ru);
      const tags = [];
      if (e.warlord) tags.push('Warlord');
      if (e.enh) tags.push(e.enh);
      if (e.reserve) tags.push('Reserve');
      if (e.extra) tags.push(e.extra);
      const lead = e.leader && list.units.find((x) => x.uid === e.leader);
      if (lead) tags.push('leads ' + (D.u.get(lead.unit) || {}).name);
      lines.push(`${u.name}${e.size > 1 ? ' ×' + e.size : ''}${ru ? ' "' + ru.name + '"' : ''} [${p.each[i]}]${tags.length ? ' (' + tags.join(', ') + ')' : ''}`);
      const v = variants(u).list.filter((x) => (e.models[x.id] || 0) > 0 && x.name !== u.name);
      if (v.length > 1 || (v.length === 1 && e.models[v[0].id] > 1)) lines.push('  ' + v.map((x) => `${e.models[x.id]}× ${x.name}`).join(', '));
      const opts = selectedOptions(u, e).map((s) => s.op.name);
      if (opts.length) lines.push('  • ' + [...new Set(opts)].join(', '));
      if (ru && ru.buffs && ru.buffs.length) lines.push('  ✦ ' + ru.buffs.map((b) => b.name).join(', '));
      if (ru && ru.crafted && ru.crafted.weapon) lines.push(`  ⚒ ${ru.crafted.weapon} (Overload ${craftCost(ru.crafted.mods, ru.crafted.type)})`);
    });
    return lines.join('\n');
  }

  // ---------------------------------------------------------------- state
  function emptyState() {
    return {
      schema: SCHEMA,
      campaign: { results: '', twists: {}, notes: {}, log: [] },
      rosters: { custodes: { units: [] }, tsons: { units: [] }, ally2: { units: [] } },
      lists: [],
      mech: { beacons: null, incursion: { bank: 0, summoned: 0, rolls: [] }, ascendant: { bank: 0, rolls: [] }, vp: {}, fate: { pos: 0, locked: null }, round: 2, arrived: {} },
      settings: { legends: false, theme: 'dark' },
      active: {},
    };
  }
  // Everything imported (share links, files) is untrusted: migrate() rebuilds the whole state from known fields,
  // with ids restricted to [\w-]+, numbers through Number(), strings coerced and nested defaults deep-merged.
  const ID_RE = /^[\w-]{1,80}$/;
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const nStr = (v, d) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : d === undefined ? '' : d);
  const nNum = (v, d, lo, hi) => { let n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN; if (!Number.isFinite(n)) n = d; if (n == null) return n; if (lo != null) n = Math.max(lo, n); if (hi != null) n = Math.min(hi, n); return n; };
  const nInt = (v, d, lo, hi) => { const n = nNum(v, d, lo, hi); return n == null ? n : Math.round(n); };
  const nBool = (v) => v === true || v === 'true' || v === 1;
  const nArr = (v) => (Array.isArray(v) ? v.filter((x) => x != null) : []);
  const nId = (v) => (typeof v === 'string' && ID_RE.test(v) ? v : null);
  const nGame = (v) => (/^g[1-3]$/.test(v) ? v : null);
  const nOpt = (v, allowed, d) => (allowed.includes(v) ? v : d);
  function normEffect(x) {
    if (!isObj(x)) return null;
    const o = {};
    if (x.stat != null) { o.stat = nStr(x.stat).slice(0, 12); o.d = nInt(x.d, 0, -6, 6); }
    if (x.weapon != null) o.weapon = nOpt(x.weapon, ['melee', 'ranged', 'all'], 'all');
    for (const k of ['kw', 'rule', 'text']) if (x[k] != null) o[k] = nStr(x[k]).slice(0, 2000);
    return Object.keys(o).length ? o : null;
  }
  function normBuff(b) {
    if (!isObj(b)) return null;
    return { table: nStr(b.table).slice(0, 40), roll: nInt(b.roll, 1, 1, 6), name: nStr(b.name).slice(0, 200), effect: nArr(b.effect).map(normEffect).filter(Boolean),
      text: nStr(b.text).slice(0, 2000), game: nGame(b.game), manual: nBool(b.manual) };
  }
  const MOD_N = ['A', 'S', 'AP', 'D', 'sustained'];
  const MOD_B = ['lethal', 'dev', 'twin', 'torrent'];
  function normCrafted(c) {
    if (!isObj(c) || !c.weapon) return null;
    const mods = {};
    const m = isObj(c.mods) ? c.mods : {};
    for (const k of MOD_N) mods[k] = nInt(m[k], 0, 0, 6);
    for (const k of MOD_B) mods[k] = nBool(m[k]);
    const out = { weapon: nStr(c.weapon).slice(0, 200), type: nStr(c.type).slice(0, 40), mods };
    out.overload = craftCost(mods, out.type);
    return out;
  }
  function normRU(r) {
    if (!isObj(r)) return null;
    const unit = nId(r.unit);
    if (!unit) return null;
    return { id: nId(r.id) || uid('r'), name: nStr(r.name, unit).slice(0, 200), unit, faction: SIDE_OF_FACTION[r.faction] ? r.faction : '', kills: nInt(r.kills, 0, 0, 9999),
      buffs: nArr(r.buffs).map(normBuff).filter(Boolean), crafted: normCrafted(r.crafted), status: r.status === 'dead' ? 'dead' : 'active',
      diedIn: r.status === 'dead' ? nGame(r.diedIn) : null, ally: nBool(r.ally) };
  }
  function normEntry(e, listFaction) {
    if (!isObj(e)) return null;
    const unit = nId(e.unit);
    if (!unit) return null;
    const models = {};
    if (isObj(e.models)) for (const [k, v] of Object.entries(e.models)) if (nId(k)) models[k] = nInt(v, 0, 0, 999);
    const opts = {};
    if (isObj(e.opts)) for (const [k, v] of Object.entries(e.opts)) {
      if (!/^[\w-]{1,80}:\d{1,3}$/.test(k)) continue;
      if (Array.isArray(v)) opts[k] = v.map(nId).filter(Boolean);
      else opts[k] = nId(v);
    }
    const reserve = nBool(e.reserve);
    const out = { uid: nId(e.uid) || uid('e'), ru: nId(e.ru), unit, faction: SIDE_OF_FACTION[e.faction] ? e.faction : listFaction, size: nInt(e.size, 1, 1, 999), models, opts,
      enh: e.enh == null || e.enh === '' ? null : nStr(e.enh).slice(0, 200), warlord: nBool(e.warlord), leader: nId(e.leader), reserve,
      onTable: e.onTable == null ? !reserve : nBool(e.onTable), destroyed: nBool(e.destroyed) };
    if (e.extra != null && e.extra !== '') out.extra = nOpt(e.extra, ['Summoned', 'Resummoned'], 'Summoned');
    if (e.cost != null) out.cost = nInt(e.cost, 0, 0, 99999);
    if (e.returned != null && nId(e.returned)) out.returned = e.returned;
    return out;
  }
  function normList(l) {
    if (!isObj(l) || !SIDE_OF_FACTION[l.faction] || !OWNERS.includes(l.owner)) return null;
    const out = { id: nId(l.id) || uid('l'), name: nStr(l.name, 'List').slice(0, 200), side: nOpt(l.side, ['C', 'T'], sideOfOwner(l.owner, l.faction)), faction: l.faction, owner: l.owner,
      game: nGame(l.game) || 'g1', mission: nId(l.mission), points: nInt(l.points, 2000, 0, 100000), start: l.start == null || l.start === '' ? null : nInt(l.start, null, 0, 100000),
      detachments: nArr(l.detachments).map((x) => nStr(x).slice(0, 200)).filter(Boolean), units: nArr(l.units).map((e) => normEntry(e, l.faction)).filter(Boolean),
      created: nNum(l.created, 0, 0) };
    const uids = new Set(out.units.map((e) => e.uid));
    for (const e of out.units) { if (e.leader && !uids.has(e.leader)) e.leader = null; if (e.returned && !uids.has(e.returned)) delete e.returned; }
    return out;
  }
  function normRoll(r) {
    if (!isObj(r)) return null;
    return { t: nNum(r.t, 0, 0), dice: nArr(r.dice).map((d) => nInt(d, 1, 1, 6)).slice(0, 4), pts: nInt(r.pts, 0, -10000, 10000), text: nStr(r.text).slice(0, 500) };
  }
  /** Rebuild a state of any version/shape into the current schema. Never throws. */
  function normState(s) {
    const base = emptyState();
    const c = isObj(s.campaign) ? s.campaign : {};
    let results = nStr(c.results).toUpperCase();
    if (!/^[CT]{0,3}$/.test(results)) results = results.replace(/[^CT]/g, '').slice(0, 3);
    const twists = {}, notes = {};
    if (isObj(c.twists)) for (const g of ['g1', 'g2', 'g3']) if (nId(c.twists[g])) twists[g] = c.twists[g];
    if (isObj(c.notes)) for (const g of ['g1', 'g2', 'g3']) if (c.notes[g] != null) notes[g] = nStr(c.notes[g]).slice(0, 20000);
    const out = {
      schema: SCHEMA,
      campaign: { results, twists, notes, log: nArr(c.log).filter(isObj).map((x) => ({ t: nStr(x.t), msg: nStr(x.msg).slice(0, 1000) })) },
      rosters: {},
      lists: nArr(s.lists).map(normList).filter(Boolean),
      mech: base.mech,
      settings: base.settings,
      active: {},
    };
    const r = isObj(s.rosters) ? s.rosters : {};
    for (const o of OWNERS) out.rosters[o] = { units: nArr(isObj(r[o]) ? r[o].units : null).map(normRU).filter(Boolean) };
    // unique ids (a hostile or broken file could repeat them)
    const seen = new Set();
    for (const o of OWNERS) for (const ru of out.rosters[o].units) { while (seen.has(ru.id)) ru.id = uid('r'); seen.add(ru.id); }
    const lseen = new Set();
    for (const l of out.lists) { while (lseen.has(l.id)) l.id = uid('l'); lseen.add(l.id); }
    const m = isObj(s.mech) ? s.mech : {};
    const mech = out.mech;
    if (Array.isArray(m.beacons) && m.beacons.length === 3 && m.beacons.every(isObj)) mech.beacons = m.beacons.map((b) => { const max = nInt(b.max, 10, 1, 99); return { name: nStr(b.name).slice(0, 100), max, w: nInt(b.w, max, 0, max) }; });
    const inc = isObj(m.incursion) ? m.incursion : {};
    mech.incursion = { bank: nInt(inc.bank, 0, 0, 100000), summoned: nInt(inc.summoned, 0, 0, 100000), rolls: nArr(inc.rolls).map(normRoll).filter(Boolean) };
    const asc = isObj(m.ascendant) ? m.ascendant : {};
    mech.ascendant = { bank: nInt(asc.bank, 0, 0, 100000), rolls: nArr(asc.rolls).map(normRoll).filter(Boolean) };
    if (isObj(m.vp)) for (const g of ['g1', 'g2', 'g3']) if (isObj(m.vp[g])) mech.vp[g] = { C: nInt(m.vp[g].C, 0, 0, 999), T: nInt(m.vp[g].T, 0, 0, 999) };
    const fate = isObj(m.fate) ? m.fate : {};
    mech.fate = { pos: nInt(fate.pos, 0, -3, 3), locked: nOpt(fate.locked, ['C', 'T'], null) };
    mech.round = nInt(m.round, 2, 1, 5);
    if (isObj(m.arrived)) for (const k of Object.keys(m.arrived)) if (nId(k)) mech.arrived[k] = nBool(m.arrived[k]);
    const st = isObj(s.settings) ? s.settings : {};
    out.settings = { legends: nBool(st.legends), theme: nOpt(st.theme, ['dark', 'light', 'auto'], 'dark') };
    if (isObj(s.active)) for (const g of ['g1', 'g2', 'g3']) if (isObj(s.active[g])) for (const o of OWNERS) {
      const id = nId(s.active[g][o]);
      if (id && out.lists.some((l) => l.id === id && l.owner === o && l.game === g)) (out.active[g] = out.active[g] || {})[o] = id;
    }
    return out;
  }
  const MIGRATIONS = {
    // 0 -> 1: pre-release states had no schema number
    0: (s) => s,
    // 1 -> 2: Epic locks by datasheet name, active lists per game (state.active), summoned/resummoned bookkeeping
    // (entry.returned) and full normalisation; nothing to convert, normState() fills the new fields.
    1: (s) => s,
  };
  function migrate(s) {
    if (!isObj(s)) return emptyState();
    let v = nInt(s.schema, 0, 0, SCHEMA);
    while (v < SCHEMA) { s = (MIGRATIONS[v] || ((x) => x))(s); v++; }
    try { return normState(s); } catch (e) { return emptyState(); }
  }
  /** Is this plausibly a Second Burning save (before migrate() cleans it)? */
  function validState(s) {
    return !!(isObj(s) && isObj(s.campaign) && typeof s.campaign.results === 'string' && Array.isArray(s.lists) && isObj(s.rosters));
  }
  /**
   * Data-aware repair after loading or importing (needs the faction data): wargear selections that point at unknown
   * options fall back to the base option, renamed enhancements ("X (one per army)" -> "X") are re-linked, and
   * entries of unknown datasheets are dropped. Returns the number of fixes.
   */
  function repairState(D, state) {
    let fixes = 0;
    for (const l of state.lists) {
      const before = l.units.length;
      l.units = l.units.filter((e) => D.u.has(e.unit));
      fixes += before - l.units.length;
      for (const e of l.units) {
        const u = D.u.get(e.unit);
        const r = repairOpts(u, e.opts);
        e.opts = r.opts; fixes += r.fixed;
        if (!Object.keys(e.models).length || modelsSize(u, e.models) === 0) { e.models = defaultModels(u, e.size); }
        if (e.enh && !findEnhancement(D, l, e.enh)) {
          const alt = e.enh.replace(/\s*\([^)]*\)\s*$/, '');
          if (alt !== e.enh && findEnhancement(D, l, alt)) { e.enh = alt; fixes++; }
        }
      }
    }
    return fixes;
  }
  function newRU(unit, name, opts) {
    return Object.assign({ id: uid('r'), name: name || unit.name, unit: unit.id, faction: unit.fid, kills: 0, buffs: [], crafted: null, status: 'active', diedIn: null, ally: false }, opts || {});
  }

  // ---------------------------------------------------------------- share codes (base64url)
  function toB64url(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function fromB64url(str) {
    const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
    const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    return b;
  }

  return {
    SCHEMA, OWNERS, SIDE_OF_FACTION, d6, makeData, battleSize, copyGroup, unitSizes, unitPts, variants, variantMax, modelsSize,
    defaultModels, setModelCount, optKey, baseOption, defaultOpts, repairOpts, selectedOptions, unitWeapons, optionPts, uid, newEntry, resizeEntry,
    findEnhancement, isAllied, entryPoints, nextCopyCost, listPoints, hasKw, sources, allyRule, sideOfOwner, ownersOfSide, isLockedRU, nameKey, locks,
    whoMatches, whoText, listDetachments, effectiveKeywords, isBattleline, canLead, leaderTargets, enhancementProblem, enhancementsFor, stratagemsFor,
    entryEnhancement, attachedGroup, defence, saveChips,
    activeList, epicsFielded, memorial, enhancementUse, armyKeywords, checkList, tableType, tableFileForSide, isDuplicate, rollTable, addTo, improveRoll, improveAP, kwList, craftCost, overloadRoll,
    craftedWeapon, applyBuffs, currentGame, isOver, missionFor, possibleMissions, interludeFor, epilogueFor, branch, ally2Faction,
    missionPoints, lottery, rowFor, tally, fateStep, listText, emptyState, migrate, validState, repairState, newRU, toB64url, fromB64url,
  };
});

/* ---- util.js ---- */
/* Shared UI helpers, state and storage. The bundle is one classic script: top-level names are shared. */
'use strict';
const STORE = 'tsb.v1';
const UI_STORE = 'tsb.ui';
const BUILD = '78d26513099d';
/** The release number shown in the header and About (bump it with each deployed release). */
const APP_VERSION = '1.1';
const $app = document.getElementById('app');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const attr = esc;
const fmt = (n) => Number(n || 0).toLocaleString('en-GB');
const ICON = {
  menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 5l-7 7 7 7"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 5v14M5 12h14"/></svg>',
  dots: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>',
  dice: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="9" cy="9" r="1.2" fill="currentColor"/><circle cx="15" cy="15" r="1.2" fill="currentColor"/><circle cx="15" cy="9" r="1.2" fill="currentColor"/><circle cx="9" cy="15" r="1.2" fill="currentColor"/></svg>',
  book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5M8 7h7"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l12.5-7.5z"/></svg>',
  zoom: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg>',
  skull: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3c-4.4 0-8 3.1-8 7.5 0 2.6 1.3 4.3 3 5.3V19h10v-3.2c1.7-1 3-2.7 3-5.3C20 6.1 16.4 3 12 3z"/><circle cx="9" cy="11" r="1.6" fill="currentColor"/><circle cx="15" cy="11" r="1.6" fill="currentColor"/><path d="M10 19v2M14 19v2"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>',
};
const SIDE_NAME = { C: 'Adeptus Custodes', T: 'Thousand Sons' };
const OWNER_NAME = { custodes: 'Custodes', tsons: 'Thousand Sons', ally2: 'Game 2 ally' };
const plural = (n, w) => `${n} ${w}${+n === 1 ? '' : 's'}`;
const GAME_NAME = { g1: 'Game 1', g2: 'Game 2', g3: 'Game 3' };

// ------------------------------------------------------------------ globals filled by main.js
let D = null;        // Core data registry
let CT = null;       // content.json
let S = null;        // persisted state (tsb.v1)
const UI = loadUI(); // view state (tsb.ui)
const ACT = {};      // data-act handlers
const DLG = {};      // dialog renderers
const T = {};        // transient helper state (dice results etc.), not persisted

function loadUI() {
  const base = { tab: 'story', army: { owner: 'custodes', view: 'lists', list: null, q: '', sub: 'lists' }, mech: { mission: null }, dlg: null };
  try {
    const j = JSON.parse(localStorage.getItem(UI_STORE) || 'null');
    if (j && typeof j === 'object') {
      const id = (v) => (typeof v === 'string' && /^[\w-]{1,80}$/.test(v) ? v : null);
      if (['story', 'mech', 'army'].includes(j.tab)) base.tab = j.tab;
      const a = j.army || {};
      if (['custodes', 'tsons', 'ally2'].includes(a.owner)) base.army.owner = a.owner;
      if (['lists', 'list', 'add', 'play', 'roster'].includes(a.view)) base.army.view = a.view;
      base.army.list = id(a.list);
      base.army.q = typeof a.q === 'string' ? a.q.slice(0, 100) : '';
      base.mech.mission = id((j.mech || {}).mission);
    }
  } catch (e) { /* fresh */ }
  return base;
}
function loadState() {
  try {
    const raw = localStorage.getItem(STORE);
    if (raw) return Core.migrate(JSON.parse(raw));
  } catch (e) { console.warn('state unreadable, starting fresh', e); }
  return Core.emptyState();
}
let saveT = 0;
function save(now) {
  clearTimeout(saveT);
  const doIt = () => {
    try {
      localStorage.setItem(STORE, JSON.stringify(S));
      localStorage.setItem(UI_STORE, JSON.stringify({ tab: UI.tab, army: UI.army, mech: UI.mech }));
    } catch (e) { toast('Could not save: ' + e.message); }
  };
  if (now) doIt(); else saveT = setTimeout(doIt, 200);
}
function log(msg) {
  S.campaign.log.push({ t: new Date().toISOString(), msg });
}

// ------------------------------------------------------------------ toasts + dialogs
/** Toasts stack at the top of the screen (over the title bar), so they never cover list rows or the tab bar. */
function toast(msg, ms, action) {
  let box = document.querySelector('.toasts');
  if (!box) { box = document.createElement('div'); box.className = 'toasts'; box.setAttribute('role', 'status'); document.body.appendChild(box); }
  box.querySelectorAll('.toast:not(.sticky)').forEach((x) => x.remove());
  const t = document.createElement('div');
  t.className = 'toast' + (ms === 0 ? ' sticky' : '');
  t.innerHTML = `<span>${esc(msg)}</span>` + (action ? `<button class="btn small gold">${esc(action.label)}</button>` : '');
  if (action) t.querySelector('button').addEventListener('click', () => { t.remove(); action.fn(); });
  box.appendChild(t);
  if (ms !== 0) setTimeout(() => t.remove(), ms || 2600);
  return t;
}
/** Open a dialog: renderer DLG[kind](d) returns {title, body, foot, cls}. */
function openDlg(kind, data) { UI.dlg = Object.assign({ kind }, data || {}); T.dlgTop = true; render(); }
function closeDlg() { UI.dlg = null; render(); }
function confirmDlg(title, body, okLabel, fn, danger) { openDlg('confirm', { title, body, okLabel, fn, danger }); }
DLG.confirm = (d) => ({
  title: d.title,
  body: `<div class="prose">${d.body}</div>`,
  foot: `<button class="btn ghost" data-act="close-dlg">Cancel</button><button class="btn ${d.danger ? 'danger' : 'gold'}" data-act="confirm-ok">${esc(d.okLabel || 'OK')}</button>`,
});
ACT['confirm-ok'] = () => { const fn = UI.dlg && UI.dlg.fn; UI.dlg = null; if (fn) fn(); save(); render(); };
ACT['close-dlg'] = () => closeDlg();

// ------------------------------------------------------------------ small view helpers
const seg = (act, items, cur, extra) => `<div class="seg">${items.map(([v, label]) => `<button class="${v === cur ? 'on' : ''}" data-act="${act}" data-v="${attr(v)}"${extra || ''}>${esc(label)}</button>`).join('')}</div>`;
const stepper = (act, val, args, label) => `<span class="stepper">${label ? `<span class="sl">${esc(label)}</span>` : ''}<button data-act="${act}" data-d="-1" ${args} aria-label="Decrease">−</button><b>${esc(val)}</b><button data-act="${act}" data-d="1" ${args} aria-label="Increase">+</button></span>`;
const die = (n, cls) => `<span class="die ${attr(cls || '')}">${esc(n)}</span>`;
const sideTag = (side) => side ? `<span class="tag ${side === 'C' ? 'gold' : 'blue'}">${side === 'C' ? 'Custodes' : 'Thousand Sons'}</span>` : '';
function sect(title, extra) { return `<div class="sect"><span>${title}</span>${extra || ''}</div>`; }
function missionName(id) { const m = CT.missions[id]; return m ? m.name : id; }
function mapSvg(mapId) { const m = CT.maps[mapId]; return m ? m.svg : ''; }
function unitName(id) { const u = D.u.get(id); return u ? u.name : id; }
function rosterOf(owner) { return S.rosters[owner].units; }
function findRU(id) {
  for (const o of Core.OWNERS) { const r = S.rosters[o].units.find((x) => x.id === id); if (r) return { ru: r, owner: o }; }
  return null;
}
function listById(id) { return S.lists.find((l) => l.id === id) || null; }
function curList() { return listById(UI.army.list); }
function curGameId() { return 'g' + (Core.currentGame(S.campaign.results) + 1); }
function tablesFor(side) { return CT.tables[Core.tableFileForSide(side)]; }
function sideOfRU(owner, ru) { return Core.sideOfOwner(owner, ru.faction); }
// Which artwork goes where: [subject, nth image of that subject]. Missing subjects fall back to any image.
const ART_FOR = {
  hero: ['battle', 0], prologue: ['prospero', 0], 'after-C': ['custodes', 0], 'after-T': ['blood-angels', 0],
  'after-CC': ['prospero', 1], 'after-CT': ['magnus', 0], 'after-TC': ['blood-angels', 1], 'after-TT': ['rubric', 0],
  'epilogue-CCC': ['prospero', 1], 'epilogue-CCT': ['rubric', 1], 'epilogue-CTC': ['warp', 0], 'epilogue-CTT': ['magnus', 0],
  'epilogue-TCC': ['custodes', 1], 'epilogue-TCT': ['tzeentch', 0], 'epilogue-TTC': ['battle', 0], 'epilogue-TTT': ['rubric', 2],
  m1: ['custodes', 0], 'm2-custodes': ['tzeentch', 0], 'm2-tsons': ['blood-angels', 0], 'm3-cc': ['prospero', 1], 'm3-split': ['warp', 0], 'm3-tt': ['rubric', 0],
};
function artFor(key) {
  const a = CT.art || [];
  if (!a.length) return null;
  const [subj, n] = ART_FOR[key] || ['', 0];
  const same = a.filter((x) => x.subject === subj);
  if (same.length) return same[n % same.length];
  let h = 0; for (const c of String(key)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return a[h % a.length];
}
function artImg(key, cls) {
  const a = artFor(key);
  return a ? `<figure class="art ${cls || ''}"><img src="${attr(a.file)}" alt="${attr(a.title || '')}" loading="lazy"><figcaption>${esc(a.title || '')}${a.artist ? ' · ' + esc(a.artist) : ''}</figcaption></figure>` : '';
}
async function copyText(txt) {
  try { await navigator.clipboard.writeText(txt); toast('Copied'); } catch (e) {
    const ta = document.createElement('textarea'); ta.value = txt; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('Copied'); } catch (e2) { toast('Copy failed'); }
    ta.remove();
  }
}
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: type || 'application/json' }));
  a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

/* ---- story.js ---- */
/* Story tab: campaign header (seals), prologue, interludes, epilogue, result entry, log, memorial wall. */
'use strict';

function seals(results) {
  return `<div class="seals">${[0, 1, 2].map((i) => {
    const r = results[i];
    const cls = r === 'C' ? 'c' : r === 'T' ? 't' : i === results.length ? 'next' : '';
    const glyph = r === 'C' ? SEAL_C : r === 'T' ? SEAL_T : `<span class="q">${esc(i + 1)}</span>`;
    return `<div class="seal ${cls}" title="Game ${i + 1}: ${r === 'C' ? 'Custodes victory' : r === 'T' ? 'Thousand Sons victory' : 'pending'}">${glyph}<small>Game ${i + 1}</small></div>`;
  }).join('<span class="seal-link"></span>')}</div>`;
}
// eagle-and-spear (Custodes) and eye-and-star (Thousand Sons) glyphs
const SEAL_C = '<svg viewBox="0 0 40 40"><path d="M20 4v32" stroke="currentColor" stroke-width="2.4"/><path d="M20 4l-3 6h6z" fill="currentColor"/><path d="M19 16c-4-4-10-5-15-3 4 1 6 3 7 5-3-1-5 0-7 1 4 1 8 3 10 6M21 16c4-4 10-5 15-3-4 1-6 3-7 5 3-1 5 0 7 1-4 1-8 3-10 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
const SEAL_T = '<svg viewBox="0 0 40 40"><path d="M20 3l3 9 9-3-3 9 9 2-9 2 3 9-9-3-3 9-3-9-9 3 3-9-9-2 9-2-3-9 9 3z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M10 20c3-5 7-7 10-7s7 2 10 7c-3 5-7 7-10 7s-7-2-10-7z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="20" cy="20" r="3.2" fill="currentColor"/></svg>';

function storyBlock(id, extraHead) {
  const s = CT.story[id];
  if (!s) return '';
  return `<article class="card story">${artImg(id, 'banner')}<div class="pad">${extraHead || ''}<h2 class="disp">${esc(s.title || '')}</h2><div class="prose">${s.html}</div></div></article>`;
}

function viewStory() {
  const r = S.campaign.results;
  const gi = Core.currentGame(r);
  const over = Core.isOver(r);
  const br = Core.branch(CT.campaign, r);
  const ha = artFor('hero');
  let h = `<section class="hero" ${ha ? `style="background:linear-gradient(180deg,#06101cdd,#0c2a4ab0 45%,#06101cf2),url('${attr(ha.file)}') center 30%/cover no-repeat"` : ''}>
    <div class="hero-t"><small class="disp">A narrative campaign · 3 battles</small><h1 class="disp">${esc(CT.campaign.title)}</h1></div>
    ${seals(r)}
    <div class="hero-next">${over ? `<b class="disp">The campaign is over</b> · ${esc(r.split('').filter((x) => x === 'C').length)}–${esc(r.split('').filter((x) => x === 'T').length)}` : `<span class="muted">Next battle</span> <b class="disp">${esc(br[gi].title)}: ${esc(missionName(br[gi].mission))}</b>`}</div>
  </section>`;

  if (!over) {
    h += `<div class="card pad result-card"><div class="sect tight"><span>Record the result of ${esc(br[gi].title)}</span></div>
      <div class="row wrap">
        <button class="btn big gold grow" data-act="result" data-v="C">${SEAL_C} Custodes victory</button>
        <button class="btn big blue grow" data-act="result" data-v="T">${SEAL_T} Thousand Sons victory</button>
      </div>
      ${r ? `<button class="btn small ghost undo" data-act="undo-result">Undo last result (${esc(br[r.length - 1].title)})</button>` : ''}</div>`;
  } else {
    h += `<div class="row end"><button class="btn small ghost" data-act="undo-result">Undo last result</button></div>`;
  }

  h += `<details class="fold" ${r ? '' : 'open'} data-dk="prologue"><summary>${sect('Prologue')}</summary>${storyBlock(CT.campaign.prologue)}</details>`;
  for (let i = 0; i < r.length; i++) {
    const head = `<div class="gamehead"><span class="tag">${esc(br[i].title)}</span> <span class="disp">${esc(missionName(br[i].mission))}</span> ${r[i] === 'C' ? '<span class="tag gold">Custodes victory</span>' : '<span class="tag blue">Thousand Sons victory</span>'}</div>`;
    const inter = Core.interludeFor(CT.campaign, r, i);
    if (inter) h += sect(`After ${br[i].title}`) + storyBlock(inter, head);
    else h += sect(`${br[i].title}`) + `<div class="card pad">${head}</div>`;
    const tw = twistById(S.campaign.twists['g' + (i + 1)]);
    if (tw) h += `<div class="small muted twline">Twist of Fate: <b>${esc(tw.name)}</b></div>`;
  }
  const ep = Core.epilogueFor(CT.campaign, r);
  if (ep) h += sect('Epilogue') + storyBlock(ep);

  // notes for the current game
  const gid = 'g' + (gi + 1);
  if (!over) h += sect(`Notes · ${GAME_NAME[gid]}`) + `<textarea class="notes" data-inp="note" data-g="${gid}" rows="3" placeholder="Anything to remember for this battle…">${esc(S.campaign.notes[gid] || '')}</textarea>`;

  // memorial
  const mem = Core.memorial(D, S);
  h += sect('Memorial wall', `<span class="n">${mem.length}</span>`);
  if (!mem.length) h += `<div class="empty small">No hero has fallen yet. The wall waits.</div>`;
  else h += `<div class="memorial">${mem.map((m) => `<div class="stone ${m.side === 'C' ? 'c' : 't'}">
      <div class="row"><b class="grow disp">${esc(m.ru.name)}</b><span class="tag">${esc(GAME_NAME[m.ru.diedIn] || m.ru.diedIn || '?')}</span></div>
      <div class="muted small">${esc(m.unit ? m.unit.name : m.ru.unit)}${m.unit && m.unit.epic ? ' · Epic Hero' : ''} · ${esc(m.side === 'C' ? 'Imperium' : 'Thousand Sons')}${m.ru.kills ? ' · ' + esc(plural(m.ru.kills, 'kill')) : ''}</div>
      ${m.ru.buffs.length ? `<div class="small buffline">✦ ${m.ru.buffs.map((b) => esc(b.name)).join(' · ')}</div>` : ''}
      <div class="never">never to return</div></div>`).join('')}</div>`;

  // log
  const logs = S.campaign.log.slice().reverse();
  h += sect('Campaign log', `<span class="n">${logs.length}</span>`);
  h += logs.length ? `<ol class="log">${logs.slice(0, UI.logAll ? 9999 : 25).map((e) => `<li><time>${esc(new Date(e.t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</time><span>${esc(e.msg)}</span></li>`).join('')}</ol>${logs.length > 25 && !UI.logAll ? '<button class="btn small ghost" data-act="log-all">Show all</button>' : ''}` : `<div class="empty small">Results, twists, blessings, honours and losses appear here.</div>`;
  return h;
}

ACT.result = (el) => {
  const v = el.dataset.v;
  const r = S.campaign.results;
  const gi = Core.currentGame(r);
  const br = Core.branch(CT.campaign, r);
  const nextR = r + v;
  const inter = Core.interludeFor(CT.campaign, nextR, gi);
  const next = gi < 2 ? Core.missionFor(CT.campaign, gi + 1, nextR) : null;
  confirmDlg(`${br[gi].title}: ${v === 'C' ? 'Custodes' : 'Thousand Sons'} victory?`,
    `<p>Record <b>${v === 'C' ? 'an Adeptus Custodes' : 'a Thousand Sons'} victory</b> in <i>${esc(missionName(br[gi].mission))}</i>.</p>` +
    (next ? `<p>The campaign then moves to <b>${esc(missionName(next))}</b>${inter ? ` (interlude: <i>${esc(CT.story[inter].title)}</i>)` : ''}.</p>` : '<p>This ends the campaign and reveals the epilogue.</p>'),
    'Record result', () => {
      S.campaign.results = nextR;
      log(`${br[gi].title} (${missionName(br[gi].mission)}): ${v === 'C' ? 'Custodes' : 'Thousand Sons'} victory`);
      UI.mech.mission = null;
    });
};
ACT['undo-result'] = () => {
  const r = S.campaign.results;
  if (!r) return;
  const br = Core.branch(CT.campaign, r);
  confirmDlg('Undo last result?', `<p>Remove the result of <b>${esc(br[r.length - 1].title)}</b> (${r.slice(-1) === 'C' ? 'Custodes' : 'Thousand Sons'} victory). Lists, rosters and the log are kept.</p>`, 'Undo', () => {
    S.campaign.results = r.slice(0, -1);
    log(`Result of ${br[r.length - 1].title} undone`);
    UI.mech.mission = null;
  }, true);
};
ACT['log-all'] = () => { UI.logAll = true; render(); };

/* ---- mech.js ---- */
/* Mechanics tab: mission + map + rules, Twist of Fate, and the dice helpers. */
'use strict';

const MISSION_ORDER = ['m1', 'm2-custodes', 'm2-tsons', 'm3-cc', 'm3-split', 'm3-tt'];
const BEACONS = [
  { name: 'The Ziggurat of Ahzek', max: 16, where: 'Thousand Sons deployment zone' },
  { name: 'Statue of the Crimson King', max: 10, where: 'Thousand Sons territory' },
  { name: 'Statue of the Cyclops', max: 10, where: "No man's land" },
];
const HELPERS = {
  twist: { title: 'Twist of Fate', icon: '✶' },
  buff: { title: 'Blessing / Honour roller', icon: '✦' },
  beacon: { title: 'Warp Beacons', icon: '▲' },
  arrival: { title: 'Teleport Lottery', icon: '⇣' },
  incursion: { title: 'Daemonic Incursion', icon: '✺' },
  ascendant: { title: 'Ascendant Incursion', icon: '⟲' },
  resummon: { title: 'Resummon the fallen', icon: '⟲' },
  tally: { title: 'Weight of the Host', icon: '⚖' },
  overload: { title: 'Overload calculator', icon: '⚡' },
  vp: { title: 'Victory points', icon: '★' },
  fate: { title: 'The Fate track', icon: '⇄' },
};

function selMission() {
  const r = S.campaign.results;
  const cur = Core.missionFor(CT.campaign, Core.currentGame(r), r);
  return { id: UI.mech.mission && CT.missions[UI.mech.mission] ? UI.mech.mission : cur || 'm1', cur };
}
const gameOf = (mid) => 'g' + ((CT.missions[mid] || {}).game || 1);
const pointsLine = (m) => {
  const p = m.points || {};
  const lab = { custodes: 'Custodes', tsons: 'Thousand Sons', daemons: 'Chaos Daemons', angels: 'Blood Angels' };
  return Object.keys(lab).filter((k) => p[k] != null).map((k) => `<span class="tag ${k === 'custodes' || k === 'angels' ? 'gold' : 'blue'}">${lab[k]} ${fmt(p[k])}${p[k + '_start'] != null ? ` <small>(${fmt(p[k + '_start'])} start)</small>` : ''}</span>`).join(' ') +
    (p.incursion_pool ? ` <span class="tag blue">+ ${fmt(p.incursion_pool)} summoned</span>` : '');
};

function viewMech() {
  const { id, cur } = selMission();
  const m = CT.missions[id];
  const r = S.campaign.results;
  const reach = new Set(Core.branch(CT.campaign, r).map((b) => b.mission).filter(Boolean));
  let h = `<div class="mpick" data-sk="mpick">${[1, 2, 3].map((g) => `<div class="mgame"><small class="disp">Game ${g}</small><div class="mchips">${MISSION_ORDER.filter((x) => CT.missions[x] && CT.missions[x].game === g).map((x) =>
    `<button class="chip ${x === id ? 'on' : ''} ${x === cur ? 'cur' : ''} ${reach.has(x) ? '' : 'off'}" data-act="pick-mission" data-v="${attr(x)}">${x === cur ? '● ' : ''}${esc(CT.missions[x].name.replace(/^The Domus Tenebri — /, ''))}</button>`).join('')}</div></div>`).join('')}</div>`;
  if (!m) return h + '<div class="empty">No mission.</div>';
  h += `<article class="card mission">${artImg(id, 'banner')}<div class="pad">
    <div class="row wrap"><span class="tag">${esc(GAME_NAME[gameOf(id)])}</span>${m.branch ? `<span class="tag">branch ${esc(m.branch)}</span>` : ''}${id === cur ? '<span class="tag ok">current</span>' : ''}<span class="tag">${esc(m.rounds || 5)} rounds</span>${m.board ? `<span class="tag">${esc(m.board[0])}"×${esc(m.board[1])}"</span>` : ''}</div>
    <h2 class="disp">${esc(m.name)}</h2><div class="tags">${pointsLine(m)}</div>
    <div class="prose">${m.html}</div></div></article>`;
  if (m.map && CT.maps[m.map]) {
    const mp = CT.maps[m.map];
    h += sect('Map', `<button class="btn small" data-act="map-full" data-map="${attr(m.map)}">${ICON.zoom} Full screen</button>`);
    h += `<div class="card mapcard"><div class="mapbox" data-map="${attr(m.map)}">${mp.svg}</div><div class="pad small mapnote">${esc(mp.notes || '')} <i>Tap a ruin for its name and size.</i></div></div>`;
  }
  if ((m.rules || []).length) {
    h += sect('Special rules', `<span class="n">${m.rules.length}</span>`);
    h += m.rules.map((rid) => { const rl = CT.rules[rid]; return rl ? `<details class="card rule" data-dk="rule-${attr(rid)}"><summary><span class="disp">${esc(rl.name)}</span><span class="tag">${esc(rl.scope || '')}</span></summary><div class="prose pad">${rl.html}</div></details>` : ''; }).join('');
  }
  const dice = m.dice || [];
  if (dice.length) {
    h += sect('Battle helpers');
    h += dice.map((d) => helperCard(d, id)).join('');
  }
  const rest = Object.keys(HELPERS).filter((k) => !dice.includes(k));
  h += `<details class="fold" data-dk="tools"><summary>${sect('All tools', `<span class="n">${Object.keys(HELPERS).length}</span>`)}</summary>${rest.map((d) => helperCard(d, id)).join('')}<div class="muted small pad">The helpers for this mission are listed above.</div></details>`;
  return h;
}

function helperCard(k, mid) {
  const H = HELPERS[k];
  if (!H) return '';
  const fn = HELPER_VIEW[k];
  return `<section class="card helper" id="h-${attr(k)}"><div class="hh"><span class="hi">${H.icon}</span><b class="disp grow">${esc(H.title)}</b></div><div class="pad">${fn ? fn(mid) : ''}</div></section>`;
}

// ------------------------------------------------------------------ twist
function twistById(id) { return (CT.tables.twists || []).find((t) => t.id === id); }
const HELPER_VIEW = {};
HELPER_VIEW.twist = (mid) => {
  const g = gameOf(mid);
  const tw = twistById(S.campaign.twists[g]);
  const asym = /^m(1|2|3-cc|3-tt)/.test(mid);
  return (tw ? `<div class="twist"><small class="disp muted">${esc(GAME_NAME[g])} · Twist</small><h3 class="disp">${esc(tw.name)}</h3><p class="flav">${esc(tw.flavour || '')}</p><div class="prose">${tw.html || esc(tw.text)}</div>
      ${asym && /mirrored-world|scrambled-communications/.test(tw.id) ? '<div class="note warn">This mission\'s primary objectives are asymmetric, so this twist has no effect: draw again.</div>' : ''}</div>`
    : `<p class="muted">No twist drawn for ${GAME_NAME[g]} yet. Draw one after the mission is revealed, before deployment.</p>`) +
    `<div class="row"><button class="btn gold grow" data-act="twist-draw" data-g="${attr(g)}">${ICON.dice} ${tw ? 'Redraw' : 'Draw a Twist'}</button>${tw ? `<button class="btn ghost" data-act="twist-clear" data-g="${attr(g)}">Clear</button>` : ''}</div>`;
};
ACT['twist-draw'] = (el) => {
  const g = el.dataset.g;
  const doDraw = () => {
    const all = CT.tables.twists;
    const cur = S.campaign.twists[g];
    const pool = all.length > 1 ? all.filter((t) => t.id !== cur) : all;
    const tw = pool[Math.floor(Math.random() * pool.length)];
    S.campaign.twists[g] = tw.id;
    log(`${GAME_NAME[g]}: Twist of Fate drawn: ${tw.name}`);
    save(); render();
  };
  if (S.campaign.twists[g]) confirmDlg('Redraw the twist?', `<p>${esc(GAME_NAME[g])} already has <b>${esc((twistById(S.campaign.twists[g]) || {}).name)}</b>. Draw a different card?</p>`, 'Redraw', doDraw);
  else doDraw();
};
ACT['twist-clear'] = (el) => { delete S.campaign.twists[el.dataset.g]; save(); render(); };

// ------------------------------------------------------------------ blessing / honour roller (also used in play mode)
/** Roster units that can still earn buffs on a side. Game 2 allies only earn them in game 2. */
function liveRUs(side) {
  const out = [];
  const g3 = curGameId() === 'g3';
  for (const o of Core.OWNERS) for (const ru of S.rosters[o].units) if (ru.status !== 'dead' && !(g3 && ru.ally) && Core.sideOfOwner(o, ru.faction) === side) out.push({ ru, owner: o });
  return out;
}
function buffState(k) { return (T.buff = T.buff || {})[k] = (T.buff || {})[k] || { side: 'T', type: 'infantry', ru: '', rolls: [], pending: false, done: false, kill: null, manual: false, byHand: false }; }
/** The list entry a pending "destroyed an enemy" belongs to (play mode), or null. */
function pendingKill(b) {
  if (!b.kill) return null;
  const l = listById(b.kill.list);
  const e = l && l.units.find((x) => x.uid === b.kill.uid);
  return e ? { l, e } : null;
}
/** Count the pending kill: create the roster unit if needed, add the kill, and point the roller at it. */
function commitKill(b) {
  const pk = pendingKill(b);
  b.kill = null;
  if (!pk) return null;
  const ru = ensureRU(pk.l, pk.e);
  ru.kills++;
  log(`${GAME_NAME[pk.l.game]}: ${ru.name} destroyed an enemy unit (${plural(ru.kills, 'kill')})`);
  b.ru = ru.id; b.game = pk.l.game;
  return ru;
}
function buffRoller(k) {
  const b = buffState(k);
  const tb = tablesFor(b.side);
  const rus = liveRUs(b.side);
  const ruRec = b.ru ? findRU(b.ru) : null;
  const ru = ruRec && ruRec.ru;
  const pk = k === 'play' ? pendingKill(b) : null;
  const types = Object.keys(tb.tables);
  const fixed = k === 'play' && (ru || pk);
  const pkName = pk ? (pk.e.ru && findRU(pk.e.ru) ? findRU(pk.e.ru).ru.name : unitName(pk.e.unit)) : '';
  let h = fixed ? `<div class="rucard"><b class="disp">“${esc(ru ? ru.name : pkName)}”</b> · ${esc(unitName(ru ? ru.unit : pk.e.unit))} · ${esc(tb.name)}</div>` : `<div class="row wrap">${seg('buff-side', [['T', 'Blessings (Thousand Sons)'], ['C', 'Honours (Imperium)']], b.side, ` data-k="${attr(k)}"`)}</div>
    <label class="fld"><span>Roster unit</span><select data-inp="buff-ru" data-k="${attr(k)}"><option value="">— none: pick a table —</option>${rus.map(({ ru: r, owner }) => `<option value="${attr(r.id)}" ${r.id === b.ru ? 'selected' : ''}>${esc(r.name)} · ${esc(unitName(r.unit))}${owner === 'ally2' ? ' (ally)' : ''}</option>`).join('')}</select></label>`;
  if (pk) h += `<div class="note">The kill is counted when you roll or pick a result. Closing this dialog changes nothing.</div>`;
  if (!fixed) h += `<div class="chips">${types.map((t) => `<button class="chip ${t === b.type ? 'on' : ''}" data-act="buff-type" data-k="${attr(k)}" data-v="${attr(t)}">${esc(t === 'epic' ? 'Epic Hero' : t[0].toUpperCase() + t.slice(1))}</button>`).join('')}</div>`;
  else if (ru) h += `<div class="small muted">Table: <b>${esc(b.type === 'epic' ? 'Epic Hero' : b.type)}</b> · ${esc(plural(ru.kills, 'kill'))} · ${ru.buffs.length ? ru.buffs.map((x) => esc(x.name)).join(', ') : 'no buffs yet'}</div>`;
  else h += `<div class="small muted">Table: <b>${esc(b.type === 'epic' ? 'Epic Hero' : b.type)}</b></div>`;
  h += `<div class="tbl"><table class="mini"><tbody>${tb.tables[b.type].map((e) => `<tr class="${b.rolls.length && b.rolls[b.rolls.length - 1].roll === e.roll ? 'hit' : ''}"><td>${esc(e.roll)}</td><td><b>${esc(e.name)}</b> <span class="muted">${esc(e.text)}</span></td></tr>`).join('')}</tbody></table></div>`;
  if (b.rolls.length) {
    const last = b.rolls[b.rolls.length - 1];
    h += `<div class="rollres">${b.rolls.map((x, i) => die(x.roll, i < b.rolls.length - 1 ? 'old' : '')).join('')}<div class="grow"><b class="disp">${esc(last.entry.name)}</b><div class="small">${esc(last.entry.text)}</div></div></div>`;
    if (b.pending && !b.manual) h += `<div class="note warn">${esc(ru.name)} already has <b>${esc(last.entry.name)}</b>. It may re-roll once; if the re-roll is a duplicate too, it stacks (up to the caps).</div><div class="row"><button class="btn gold grow" data-act="buff-reroll" data-k="${attr(k)}">${b.byHand ? 'Re-roll once (by hand)' : 'Re-roll once'}</button><button class="btn grow" data-act="buff-keep" data-k="${attr(k)}">Keep (stacks)</button></div>`;
    else if (b.done && ru) {
      const caps = Core.applyBuffs(D.u.get(ru.unit), Core.unitWeapons(D.u.get(ru.unit), null), ru.buffs, null, tb.rules.caps).notes.filter((n) => /capped/.test(n));
      h += `<div class="note ok">Added to <b>${esc(ru.name)}</b>.${caps.length ? ' ' + esc(caps.join('; ')) + ': anything over the cap is lost.' : ''} <button class="link" data-act="buff-undo" data-k="${attr(k)}">Undo</button></div>`;
    }
  }
  if (b.manual) {
    // a physical die: the player taps the result
    h += `<div class="note">${b.pending ? 'Re-roll the die' : 'Roll a D6'} and tap the result.</div><div class="dicepick">${[1, 2, 3, 4, 5, 6].map((n) => `<button class="dpick" data-act="buff-pick" data-k="${attr(k)}" data-v="${n}" aria-label="Rolled ${n}">${die(n)}</button>`).join('')}</div>
      ${b.pending ? `<button class="btn wide" data-act="buff-keep" data-k="${attr(k)}">Keep (stacks)</button>` : `<button class="btn ghost wide" data-act="buff-manual" data-k="${attr(k)}" data-v="0">Cancel</button>`}`;
  } else if (!(fixed && b.done)) {
    h += `<button class="btn gold wide" data-act="buff-roll" data-k="${attr(k)}" ${b.pending ? 'disabled' : ''}>${ICON.dice} Roll D6${ru || pk ? ' for ' + esc(ru ? ru.name : pkName) : ''}</button>`;
    if (!b.pending) h += `<button class="btn wide" data-act="buff-manual" data-k="${attr(k)}" data-v="1">✋ Manual roll (I rolled a die)</button>`;
  }
  return h;
}
HELPER_VIEW.buff = () => buffRoller('mech');
ACT['buff-side'] = (el) => { const b = buffState(el.dataset.k); b.side = el.dataset.v; b.ru = ''; b.rolls = []; b.pending = b.done = b.manual = false; if (!tablesFor(b.side).tables[b.type]) b.type = 'infantry'; render(); };
ACT['buff-type'] = (el) => { const b = buffState(el.dataset.k); b.type = el.dataset.v; b.rolls = []; b.done = b.pending = b.manual = false; render(); };
function buffSetRU(k, id) {
  const b = buffState(k);
  b.ru = id; b.rolls = []; b.done = b.pending = b.manual = b.byHand = false; b.kill = null; b.game = null;
  const rec = id && findRU(id);
  if (rec) { b.side = sideOfRU(rec.owner, rec.ru); b.type = Core.tableType(D.u.get(rec.ru.unit), rec.ru.faction); }
}
function buffFinal(b, x) {
  b.pending = false; b.done = true;
  const rec = b.ru && findRU(b.ru);
  if (!rec) return;
  const tb = tablesFor(b.side);
  const game = b.game || curGameId();
  rec.ru.buffs.push({ table: b.type, roll: x.roll, name: x.entry.name, effect: x.entry.effect, text: x.entry.text, game });
  log(`${rec.ru.name} gains ${b.side === 'C' ? 'the honour' : 'the blessing'} ${x.entry.name} (${tb.name}, ${b.type} ${x.roll})`);
  save();
}
/** Apply a result (rolled here or on a physical die): the first result of a kill, or the one re-roll of a duplicate. */
function buffResult(b, x) {
  const rec = b.ru && findRU(b.ru);
  if (b.pending) { b.rolls.push(x); buffFinal(b, x); return; }
  b.rolls = [x]; b.done = false;
  if (x.duplicate && rec) b.pending = true; else buffFinal(b, x);
}
ACT['buff-roll'] = (el) => {
  const b = buffState(el.dataset.k);
  if (b.kill) commitKill(b);
  const rec = b.ru && findRU(b.ru);
  b.byHand = false;
  buffResult(b, Core.rollTable(tablesFor(b.side).tables[b.type], rec ? rec.ru.buffs : []));
  render();
};
ACT['buff-reroll'] = (el) => {
  const b = buffState(el.dataset.k);
  if (b.byHand) { b.manual = true; render(); return; }   // re-roll the physical die too
  const rec = b.ru && findRU(b.ru);
  buffResult(b, Core.rollTable(tablesFor(b.side).tables[b.type], rec ? rec.ru.buffs : []));
  render();
};
/** Manual roll on / off: the dice row replaces the Roll button. */
ACT['buff-manual'] = (el) => { const b = buffState(el.dataset.k); b.manual = el.dataset.v === '1'; render(); };
/** The player tapped the result of a physical die. */
ACT['buff-pick'] = (el) => {
  const b = buffState(el.dataset.k);
  const n = +el.dataset.v;
  if (!(n >= 1 && n <= 6)) return;
  if (!b.pending && b.kill) commitKill(b);
  const rec = b.ru && findRU(b.ru);
  const rows = tablesFor(b.side).tables[b.type];
  const entry = rows.find((r) => r.roll === n) || rows[n - 1];
  b.manual = false; b.byHand = true;
  buffResult(b, { roll: n, entry, duplicate: Core.isDuplicate(rec ? rec.ru.buffs : [], entry) });
  render();
};
ACT['buff-keep'] = (el) => { const b = buffState(el.dataset.k); b.manual = false; buffFinal(b, b.rolls[0]); render(); };
ACT['buff-undo'] = (el) => {
  const b = buffState(el.dataset.k);
  const rec = b.ru && findRU(b.ru);
  if (rec && rec.ru.buffs.length) { const x = rec.ru.buffs.pop(); log(`${rec.ru.name}: ${x.name} removed (undo)`); }
  b.rolls = []; b.done = false; save(); render();
};

// ------------------------------------------------------------------ beacons (m1)
function beacons() {
  if (!Array.isArray(S.mech.beacons) || S.mech.beacons.length !== 3) S.mech.beacons = BEACONS.map((b) => ({ name: b.name, max: b.max, w: b.max }));
  return S.mech.beacons;
}
HELPER_VIEW.beacon = () => {
  const bs = beacons();
  const down = bs.filter((b) => b.w <= 0).length;
  return `<div class="beacons">${bs.map((b, i) => {
    const dead = b.w <= 0;
    return `<div class="beacon ${dead ? 'dead' : ''}"><div class="row"><b class="disp grow">${esc(b.name)}</b>${dead ? '<span class="tag bad">destroyed</span>' : `<span class="wnd">${esc(b.w)}<small>/${esc(b.max)}</small></span>`}</div>
      <div class="bar"><i style="width:${+(Math.max(0, b.w) / b.max * 100) || 0}%"></i></div>
      <div class="small muted">${esc(BEACONS[i].where)} · T${b.max === 16 ? 10 : 8} · 5+/6++ · FNP 6+</div>
      <div class="row wrap">
        <button class="btn small" data-act="beacon-w" data-i="${i}" data-d="-1" aria-label="1 wound">−1</button><button class="btn small" data-act="beacon-w" data-i="${i}" data-d="-3" aria-label="3 wounds">−3</button><button class="btn small" data-act="beacon-w" data-i="${i}" data-d="-6" aria-label="6 wounds">−6</button>
        <button class="btn small" data-act="beacon-w" data-i="${i}" data-d="1" aria-label="Heal 1">+1</button>
        <button class="btn small blue" data-act="beacon-ward" data-i="${i}" ${dead ? 'disabled' : ''}>Ward +D3</button></div></div>`;
  }).join('')}</div>
  <div class="note ${down === 3 ? 'ok' : ''}">${down === 3 ? '<b>All three beacons destroyed:</b> Custodes victory at the end of round 5.' : `${down}/3 destroyed. Each destroyed beacon gives the Custodes 1CP. Any beacon standing at the end of round 5: Thousand Sons victory.`}</div>
  <button class="btn small ghost" data-act="beacon-reset">Reset beacons</button>`;
};
ACT['beacon-w'] = (el) => {
  const b = beacons()[+el.dataset.i];
  const was = b.w;
  b.w = Math.max(0, Math.min(b.max, b.w + +el.dataset.d));
  if (was > 0 && b.w === 0) { log(`Game 1: ${b.name} destroyed (Custodes +1CP)`); toast(`${b.name} destroyed: the Custodes gain 1CP`); }
  save(); render();
};
ACT['beacon-ward'] = (el) => {
  const b = beacons()[+el.dataset.i];
  const r = 1 + Math.floor(Math.random() * 3);
  const before = b.w;
  b.w = Math.min(b.max, b.w + r);
  toast(`Ward the Beacon: D3 = ${r}, ${b.name} regains ${b.w - before} wound${b.w - before === 1 ? '' : 's'}`, 3500);
  save(); render();
};
ACT['beacon-reset'] = () => confirmDlg('Reset beacons?', '<p>All three beacons go back to full wounds.</p>', 'Reset', () => { S.mech.beacons = null; });

// ------------------------------------------------------------------ teleport lottery (m2)
function g2Lists(owner) { return S.lists.filter((l) => l.game === 'g2' && (!owner || l.owner === owner)); }
/** The active game 2 list of an owner (drafts and copies are ignored by the helpers). */
function g2Active(owner) { return Core.activeList(S, owner, 'g2', selMission().id); }
HELPER_VIEW.arrival = () => {
  const L = (T.lot = T.lot || { list: '', sel: {}, n: 2, res: null });
  const round = S.mech.round || 2;
  const lists = g2Lists().filter((l) => l.owner !== 'tsons' || l.units.some((e) => !e.onTable && !e.destroyed));
  const list = listById(L.list);
  const key = list ? list.owner : 'free';
  const arrived = !!(S.mech.arrived || {})[key];
  let h = `<div class="row wrap"><span class="small muted">Battle round</span>${seg('lot-round', [1, 2, 3, 4, 5].map((n) => [String(n), String(n)]), String(round))}</div>
    <div class="small">Arrives on a D6 <b>lower than ${esc(round)}</b>${round <= 1 ? ': <b>nothing can arrive in round 1</b>' : ` (${round === 2 ? '1' : '1-' + esc(round - 1)})`}. The first unit to arrive each turn is safe; each further arrival that rolled a <b>1</b> is destroyed.</div>
    <label class="fld"><span>Reserves from</span><select data-inp="lot-list"><option value="">— just roll dice —</option>${lists.map((l) => `<option value="${attr(l.id)}" ${l.id === L.list ? 'selected' : ''}>${esc(l.name)} (${esc(OWNER_NAME[l.owner])}${Core.activeList(S, l.owner, 'g2') === l ? '' : ', not the active list'})</option>`).join('')}</select></label>`;
  if (list) {
    const each = Core.entryPoints(D, list);
    const res = list.units.map((e, i) => ({ e, i })).filter(({ e }) => !e.onTable && !e.destroyed);
    h += res.length ? `<div class="checks">${res.map(({ e, i }) => `<label class="check"><input type="checkbox" data-inp="lot-sel" data-u="${attr(e.uid)}" ${L.sel[e.uid] ? 'checked' : ''}><span class="grow">${esc(entryLabel(list, e))}</span><span class="pts">${esc(each[i])}</span></label>`).join('')}</div>`
      : '<div class="note">No units of this list are waiting in reserve.</div>';
  } else h += `<div class="row">${stepper('lot-n', L.n, '', 'Units')}</div>`;
  h += `<div class="row"><button class="btn gold grow" data-act="lot-roll" ${round <= 1 ? 'disabled' : ''}>${ICON.dice} Roll</button><button class="btn" data-act="lot-turn">New turn</button></div>
    <div class="small muted">${arrived ? 'A unit has already arrived this turn: every further 1 is lost in the Warp.' : 'No unit has arrived yet this turn.'}</div>`;
  if (L.res) h += `<div class="lotres">${L.res.map((r) => `<div class="lr ${r.out}">${die(r.d, r.out)}<span class="grow">${esc(r.name)}</span><b>${r.out === 'arrive' ? 'arrives' : r.out === 'destroyed' ? 'lost in the Warp' : 'stays in reserve'}</b></div>`).join('')}</div>`;
  return h;
};
ACT['lot-round'] = (el) => { S.mech.round = +el.dataset.v; S.mech.arrived = {}; save(); render(); };
ACT['lot-n'] = (el) => { T.lot.n = Math.max(1, Math.min(12, T.lot.n + +el.dataset.d)); render(); };
ACT['lot-turn'] = () => { S.mech.arrived = {}; T.lot.res = null; toast('New turn: the next arrival is safe'); save(); render(); };
ACT['lot-roll'] = () => {
  const L = T.lot;
  const list = listById(L.list);
  const key = list ? list.owner : 'free';
  const round = S.mech.round || 2;
  let targets;
  if (list) {
    targets = list.units.filter((e) => !e.onTable && !e.destroyed && L.sel[e.uid]);
    if (!targets.length) { toast('Tick the reserve units to bring in'); return; }
  } else targets = Array.from({ length: L.n }, (_, i) => ({ name: 'Unit ' + (i + 1) }));
  const dice = targets.map(() => Core.d6());
  const outs = Core.lottery(round, dice, !!(S.mech.arrived || {})[key]);
  L.res = targets.map((e, i) => ({ d: dice[i], out: outs[i], name: list ? entryLabel(list, e) : e.name }));
  if (outs.some((o) => o !== 'fail')) (S.mech.arrived = S.mech.arrived || {})[key] = true;
  if (list) {
    targets.forEach((e, i) => {
      // only the battlefield state changes: `reserve` is the list-building split (checked against the start limit)
      if (outs[i] === 'arrive') { e.onTable = true; delete L.sel[e.uid]; }
      if (outs[i] === 'destroyed') { delete L.sel[e.uid]; markDestroyed(list, e, true, 'lost in the Warp (Teleport Lottery)'); }
    });
    log(`Teleport Lottery, round ${round} (${list.name}): ${L.res.map((r) => `${r.name} ${r.d}→${r.out === 'arrive' ? 'arrives' : r.out === 'destroyed' ? 'destroyed' : 'stays'}`).join('; ')}`);
  }
  save(); render();
};

// ------------------------------------------------------------------ daemonic incursion (m2-custodes)
function diceRow(dice) { return dice.map((d) => die(d)).join(''); }
HELPER_VIEW.incursion = () => {
  const I = S.mech.incursion;
  const tb = CT.tables.incursion.standard;
  const pool = tb.pool || 1500;
  const last = I.rolls[I.rolls.length - 1];
  const a2 = summonList();
  const P = (T.inc = T.inc || { unit: '', size: 0 });
  const cd = D.f.CD.units.filter((u) => !u.legends || S.settings.legends).slice().sort((a, b) => a.name.localeCompare(b.name));
  const u = D.u.get(P.unit);
  const size = u ? (Core.unitSizes(u).includes(P.size) ? P.size : Core.unitSizes(u)[0]) : 0;
  const cost = u ? Core.nextCopyCost(D, a2, u, size) : 0;
  const left = pool - I.summoned;
  const block = u ? summonBlock(u, a2) : '';
  return `<div class="meters"><div class="meter"><small>Bank</small><b>${fmt(I.bank)}</b></div><div class="meter"><small>Summoned</small><b>${fmt(I.summoned)}<small>/${fmt(pool)}</small></b></div><div class="meter"><small>Pool left</small><b>${fmt(left)}</b></div></div>
    <button class="btn gold wide" data-act="inc-roll">${ICON.dice} Roll 2D6 (Reinforcements step)</button>
    ${last ? `<div class="rollres">${diceRow(last.dice)}<div class="grow"><b class="disp">${esc((last.dice[0] || 0) + (last.dice[1] || 0))}: ${last.pts ? '+' + esc(last.pts) + ' pts' : 'no points'}</b><div class="small">${esc(last.text)}</div></div></div>` : ''}
    <details class="mini-fold"><summary>Table</summary><div class="tbl"><table class="mini"><tbody>${tb.rows.map((r) => `<tr><td>${esc(r.roll)}</td><td>${esc(r.points)}</td><td class="small">${esc(r.text)}</td></tr>`).join('')}</tbody></table></div></details>
    <div class="sub">Summon</div>
    <label class="fld"><span>Chaos Daemons datasheet</span><select data-inp="inc-unit"><option value="">— choose —</option>${cd.map((x) => `<option value="${attr(x.id)}" ${x.id === P.unit ? 'selected' : ''}>${esc(x.name)} · ${esc(Core.nextCopyCost(D, a2, x, Core.unitSizes(x)[0]))}</option>`).join('')}</select></label>
    ${u ? `<div class="row wrap">${Core.unitSizes(u).length > 1 ? seg('inc-size', Core.unitSizes(u).map((s) => [String(s), s + ' models']), String(size)) : ''}<span class="grow"></span><b class="pts">${esc(cost)} pts</b></div>
      <div class="small muted">Priced as copy ${esc((a2 ? a2.units.filter((e) => e.unit === u.id).length : 0) + 1)} of this datasheet in the daemon list, with its default wargear.</div>
      ${block ? `<div class="note warn">${esc(block)}</div>` : ''}
      <button class="btn blue wide" data-act="inc-summon" ${cost > I.bank || cost > left || block ? 'disabled' : ''}>Summon for ${esc(cost)} pts${a2 ? ` into ${esc(a2.name)}` : ''}</button>` : ''}
    ${a2 ? '<div class="small muted">Summoned units can be undone: remove the unit from the daemon list and its points go back to the bank and the pool.</div>' : '<div class="small muted">Create the Chaos Daemons game 2 list (Army tab, Game 2 ally) to add summoned units to it and to the Weight of the Host tally.</div>'}
    <div class="row"><button class="btn small ghost" data-act="inc-adj" data-d="-50">Bank −50</button><button class="btn small ghost" data-act="inc-adj" data-d="50">Bank +50</button><span class="grow"></span><button class="btn small ghost" data-act="inc-reset">Reset</button></div>`;
};
ACT['inc-roll'] = () => {
  const I = S.mech.incursion;
  const dice = [Core.d6(), Core.d6()];
  const row = Core.rowFor(CT.tables.incursion.standard.rows, dice[0] + dice[1]);
  I.bank += row.points;
  I.rolls.push({ t: Date.now(), dice, pts: row.points, text: row.text });
  log(`Daemonic Incursion: ${dice[0]}+${dice[1]} = ${dice[0] + dice[1]}, ${row.points} pts banked (bank ${I.bank})`);
  save(); render();
};
ACT['inc-size'] = (el) => { T.inc.size = +el.dataset.v; render(); };
ACT['inc-adj'] = (el) => { S.mech.incursion.bank = Math.max(0, S.mech.incursion.bank + +el.dataset.d); save(); render(); };
ACT['inc-reset'] = () => confirmDlg('Reset the incursion?', '<p>Bank, summoned total and rolls go back to zero. Summoned units stay in the list.</p>', 'Reset', () => { S.mech.incursion = { bank: 0, summoned: 0, rolls: [] }; });
/** The daemon list summons go into: the active Chaos Daemons game 2 list. */
function summonList() { const l = g2Active('ally2'); return l && l.faction === 'CD' ? l : null; }
/** Why a summon is not allowed (Epic Heroes: fallen in an earlier game, or already fielded by this side), or ''. */
function summonBlock(u, a2) {
  if (!u.epic) return '';
  const L = Core.locks(D, S, 'ally2', 'CD', 'g2');
  if (L.fallen(u)) return `${u.name} fell in an earlier game and can never return.`;
  if (Core.epicsFielded(D, S, 'T', 'g2', null).has(Core.nameKey(u)) || (a2 && a2.units.some((e) => Core.nameKey(D.u.get(e.unit)) === Core.nameKey(u)))) return `Epic Heroes stay unique: ${u.name} is already on the Thousand Sons side.`;
  return '';
}
ACT['inc-summon'] = () => {
  const I = S.mech.incursion;
  const u = D.u.get(T.inc.unit);
  if (!u) return;
  const a2 = summonList();
  const size = Core.unitSizes(u).includes(T.inc.size) ? T.inc.size : Core.unitSizes(u)[0];
  const cost = Core.nextCopyCost(D, a2, u, size);
  const pool = CT.tables.incursion.standard.pool || 1500;
  if (summonBlock(u, a2) || cost > I.bank || cost > pool - I.summoned) return;
  I.bank -= cost; I.summoned += cost;
  if (a2) { const e = Core.newEntry(u, size); e.extra = 'Summoned'; e.cost = cost; a2.units.push(e); }
  log(`Daemonic Incursion: ${u.name} summoned for ${cost} pts (bank ${I.bank}, ${I.summoned}/${pool} summoned)`);
  toast(`${u.name} summoned`);
  save(); render();
};

// ------------------------------------------------------------------ ascendant incursion + resummon (m2-tsons)
HELPER_VIEW.ascendant = () => {
  const A = S.mech.ascendant;
  const tb = CT.tables.incursion.ascendant;
  const last = A.rolls[A.rolls.length - 1];
  return `<div class="meters"><div class="meter"><small>Bank</small><b>${fmt(A.bank)}</b></div><div class="meter"><small>Rolls</small><b>${esc(A.rolls.length)}</b></div></div>
    <button class="btn gold wide" data-act="asc-roll">${ICON.dice} Roll 2D6 (Reinforcements step)</button>
    ${last ? `<div class="rollres">${diceRow(last.dice)}<div class="grow"><b class="disp">${esc((last.dice[0] || 0) + (last.dice[1] || 0))}: +${esc(last.pts)} pts</b><div class="small">${esc(last.text)}</div></div></div>` : ''}
    <details class="mini-fold"><summary>Table</summary><div class="tbl"><table class="mini"><tbody>${tb.rows.map((r) => `<tr><td>${esc(r.roll)}</td><td>${esc(r.points)}</td><td class="small">${esc(r.text)}</td></tr>`).join('')}</tbody></table></div></details>
    <div class="row"><button class="btn small ghost" data-act="asc-adj" data-d="-50">Bank −50</button><button class="btn small ghost" data-act="asc-adj" data-d="50">Bank +50</button><span class="grow"></span><button class="btn small ghost" data-act="asc-reset">Reset</button></div>`;
};
ACT['asc-roll'] = () => {
  const A = S.mech.ascendant;
  const dice = [Core.d6(), Core.d6()];
  const row = Core.rowFor(CT.tables.incursion.ascendant.rows, dice[0] + dice[1]);
  A.bank += row.points;
  A.rolls.push({ t: Date.now(), dice, pts: row.points, text: row.text });
  log(`Ascendant Incursion: ${dice[0]}+${dice[1]} = ${dice[0] + dice[1]}, ${row.points} pts banked (bank ${A.bank})`);
  save(); render();
};
ACT['asc-adj'] = (el) => { S.mech.ascendant.bank = Math.max(0, S.mech.ascendant.bank + +el.dataset.d); save(); render(); };
ACT['asc-reset'] = () => confirmDlg('Reset the Ascendant bank?', '<p>The bank and rolls go back to zero.</p>', 'Reset', () => { S.mech.ascendant = { bank: 0, rolls: [] }; });
function resummonCost(list, e) {
  if (e.cost != null) return e.cost;
  const i = list.units.indexOf(e);
  const enh = Core.findEnhancement(D, list, e.enh);
  return Core.entryPoints(D, list)[i] - (enh ? enh.pts || 0 : 0);
}
/** A destroyed entry can return once per death: `returned` points at the copy it came back as. */
function canReturn(l, e) { return e.destroyed && !(e.returned && l.units.some((x) => x.uid === e.returned)); }
HELPER_VIEW.resummon = () => {
  const act = g2Active('tsons');
  const lists = act ? [act] : [];
  const bank = S.mech.ascendant.bank;
  if (!lists.length) return '<div class="note">Create the Thousand Sons game 2 list in the Army tab. Its destroyed units appear here.</div>';
  let h = `<div class="small">Bank <b>${fmt(bank)}</b> pts. A returned unit is a <b>new unit</b> at full strength, without enhancement and without blessings. The blessed original stays dead.</div>`;
  for (const l of lists) {
    const dead = l.units.filter((e) => canReturn(l, e));
    const used = l.units.filter((e) => e.destroyed && !canReturn(l, e)).length;
    h += `<div class="sub">${esc(l.name)}</div>` + (dead.length ? dead.map((e) => {
      const c = resummonCost(l, e);
      return `<div class="rrow"><span class="grow">${esc(entryLabel(l, e))}</span><button class="btn small blue" data-act="resummon" data-l="${attr(l.id)}" data-u="${attr(e.uid)}" ${c > bank ? 'disabled' : ''}>Return · ${esc(c)}</button></div>`;
    }).join('') : '<div class="small muted">No destroyed units waiting to return.</div>') +
      (used ? `<div class="small muted">${esc(plural(used, 'destroyed unit'))} already returned. Each death allows one return; when the returned unit dies, it can return again.</div>` : '');
  }
  return h;
};
ACT.resummon = (el) => {
  const l = listById(el.dataset.l);
  const e = l && l.units.find((x) => x.uid === el.dataset.u);
  if (!e || !canReturn(l, e)) return;
  const c = resummonCost(l, e);
  if (c > S.mech.ascendant.bank) return;
  const u = D.u.get(e.unit);
  S.mech.ascendant.bank -= c;
  const old = e.ru && findRU(e.ru);
  const ru = Core.newRU(u, (old ? old.ru.name.replace(/ \(returned( \d+)?\)$/, '') : u.name) + ' (returned)');
  S.rosters.tsons.units.push(ru);
  const ne = JSON.parse(JSON.stringify(e));
  Object.assign(ne, { uid: Core.uid('e'), ru: ru.id, enh: null, warlord: false, leader: null, reserve: false, onTable: true, destroyed: false, extra: 'Resummoned', cost: c });
  delete ne.returned;
  e.returned = ne.uid;
  l.units.push(ne);
  log(`Cycle of Change: ${u.name} resummoned for ${c} pts as "${ru.name}" (bank ${S.mech.ascendant.bank})`);
  toast(`${u.name} returns from the dust`);
  save(); render();
};

// ------------------------------------------------------------------ weight of the host (m2)
HELPER_VIEW.tally = () => {
  const mid = selMission().id;
  const t = Core.tally(D, S, 'g2', /^m2/.test(mid) ? mid : null);
  const tot = t.C + t.T || 1;
  const tieT = mid === 'm2-tsons';
  return `<div class="tally"><div class="tc c"><small>Imperium</small><b>${fmt(t.C)}</b></div><div class="tc t"><small>Chaos</small><b>${fmt(t.T)}</b></div></div>
    <div class="tbar"><i class="c" style="width:${+(t.C / tot * 100) || 0}%"></i><i class="t" style="width:${+(t.T / tot * 100) || 0}%"></i></div>
    <div class="small">${t.lists.length ? t.lists.map((x) => `${esc(x.name)}: <b>${fmt(x.pts)}</b>`).join(' · ') : 'No game 2 lists yet.'}</div>
    <div class="small muted">Only each player's <b>active</b> game 2 list counts (Army tab: the list menu sets it).</div>
    <div class="note">${t.C === t.T ? `Tied: the ${tieT ? 'Thousand Sons' : 'Defenders'} win.` : `${t.C > t.T ? 'The Imperium' : 'Chaos'} leads by ${fmt(Math.abs(t.C - t.T))} pts.`} Mark units on-table, in reserve or destroyed in the Army tab's play mode.</div>`;
};

// ------------------------------------------------------------------ overload
function craftedRUs() {
  const out = [];
  for (const o of Core.OWNERS) for (const ru of S.rosters[o].units) if (ru.crafted && ru.crafted.weapon && ru.status !== 'dead') out.push({ ru, owner: o });
  return out;
}
HELPER_VIEW.overload = () => {
  const O = (T.ov = T.ov || { ru: '', x: 3, n: 3, res: null });
  const list = craftedRUs();
  const rec = O.ru && findRU(O.ru);
  const x = rec && rec.ru.crafted ? Core.craftCost(rec.ru.crafted.mods, rec.ru.crafted.type) : O.x;
  return `<label class="fld"><span>Crafted weapon</span><select data-inp="ov-ru"><option value="">— manual Overload value —</option>${list.map(({ ru }) => `<option value="${attr(ru.id)}" ${ru.id === O.ru ? 'selected' : ''}>${esc(ru.name)}: ${esc(ru.crafted.weapon)} (Overload ${esc(Core.craftCost(ru.crafted.mods, ru.crafted.type))})</option>`).join('')}</select></label>
    <div class="row wrap">${rec ? `<span class="tag gold">Overload ${esc(x)}</span>` : stepper('ov-x', 'X = ' + O.x, '')}${stepper('ov-n', O.n, '', 'Models')}</div>
    <button class="btn gold wide" data-act="ov-roll">${ICON.dice} Roll ${esc(O.n)} D6</button>
    ${O.res ? `<div class="rollres wrap">${O.res.dice.map((d) => die(d, d <= O.res.x ? 'bad' : 'old')).join('')}</div><div class="note ${O.res.mortals ? 'bad' : 'ok'}">${esc(O.res.hits)} of ${esc(O.res.dice.length)} rolled ${esc(O.res.x)} or less: <b>${esc(plural(O.res.mortals, 'mortal wound'))}</b> to the unit.</div>` : ''}
    <div class="small muted">After the unit has resolved its attacks, roll one D6 per model that attacked with the weapon: each result ≤ X inflicts X mortal wounds. Uncapped, and in addition to [HAZARDOUS].</div>`;
};
ACT['ov-x'] = (el) => { T.ov.x = Math.max(1, Math.min(30, T.ov.x + +el.dataset.d)); render(); };
ACT['ov-n'] = (el) => { T.ov.n = Math.max(1, Math.min(20, T.ov.n + +el.dataset.d)); render(); };
ACT['ov-roll'] = () => {
  const O = T.ov;
  const rec = O.ru && findRU(O.ru);
  const x = rec && rec.ru.crafted ? Core.craftCost(rec.ru.crafted.mods, rec.ru.crafted.type) : O.x;
  O.res = Object.assign({ x }, Core.overloadRoll(x, O.n));
  if (rec && O.res.mortals) log(`Overload: ${rec.ru.name} suffers ${O.res.mortals} mortal wounds (${O.res.dice.join(',')} vs ${x})`);
  save(); render();
};

// ------------------------------------------------------------------ VP + fate (m3)
HELPER_VIEW.vp = (mid) => {
  const g = gameOf(mid);
  const v = (S.mech.vp[g] = S.mech.vp[g] || { C: 0, T: 0 });
  const col = (s, name) => `<div class="vpcol ${s === 'C' ? 'c' : 't'}"><small class="disp">${name}</small><b>${esc(v[s])}</b><div class="row">${[-1, 1, 2, 4, 5].map((d) => `<button class="btn small" data-act="vp" data-g="${attr(g)}" data-s="${s}" data-d="${d}">${d > 0 ? '+' : '−'}${Math.abs(d)}</button>`).join('')}</div></div>`;
  return `<div class="vp">${col('C', 'Custodes')}${col('T', 'Thousand Sons')}</div>
    <div class="small muted">Primary objectives score at most 50 VP each, plus 10 VP for the battle-ready army. ${v.C === v.T ? 'Level.' : `${v.C > v.T ? 'Custodes' : 'Thousand Sons'} lead by ${esc(Math.abs(v.C - v.T))}.`}</div>
    <button class="btn small ghost" data-act="vp-reset" data-g="${attr(g)}">Reset</button>`;
};
ACT.vp = (el) => { const v = S.mech.vp[el.dataset.g]; v[el.dataset.s] = Math.max(0, v[el.dataset.s] + +el.dataset.d); save(); render(); };
ACT['vp-reset'] = (el) => confirmDlg('Reset the VP?', '<p>Both scores go back to 0.</p>', 'Reset', () => { S.mech.vp[el.dataset.g] = { C: 0, T: 0 }; });
HELPER_VIEW.fate = () => {
  const f = S.mech.fate;
  const cells = [-3, -2, -1, 0, 1, 2, 3];
  return `<div class="fate">${cells.map((c) => `<span class="fc ${c < 0 ? 'c' : c > 0 ? 't' : 'z'} ${c === f.pos ? 'on' : ''}">${Math.abs(c)}</span>`).join('')}</div>
    <div class="row fate-l"><small class="disp gold">← Custodes</small><span class="grow"></span><small class="disp blue">Thousand Sons →</small></div>
    ${f.locked ? `<div class="note ok"><b>The Fulcrum turns</b> for the ${f.locked === 'C' ? 'Custodes' : 'Thousand Sons'}: 15 VP, and the track is locked.</div>` : `<div class="row wrap"><button class="btn small gold" data-act="fate" data-d="-1" data-n="1">Custodes 1</button><button class="btn small gold" data-act="fate" data-d="-1" data-n="2">Custodes 2</button><span class="grow"></span><button class="btn small blue" data-act="fate" data-d="1" data-n="1">TS 1</button><button class="btn small blue" data-act="fate" data-d="1" data-n="2">TS 2</button></div>
    <div class="small muted">End of each battle round: whoever controls the Fulcrum moves it 1 step, or 2 if they also hold both Wards in the enemy half. ${f.pos ? `At the end of the battle it scores ${esc(Math.abs(f.pos) * 5)} VP for the ${f.pos < 0 ? 'Custodes' : 'Thousand Sons'}.` : ''}</div>`}
    <button class="btn small ghost" data-act="fate-reset">Reset</button>`;
};
ACT.fate = (el) => {
  const before = S.mech.fate;
  S.mech.fate = Core.fateStep(before, +el.dataset.d, +el.dataset.n);
  if (S.mech.fate.locked && !before.locked) { log(`Fate track locked: the Fulcrum turns for the ${S.mech.fate.locked === 'C' ? 'Custodes' : 'Thousand Sons'} (15 VP)`); toast('The Fulcrum turns!'); }
  save(); render();
};
ACT['fate-reset'] = () => confirmDlg('Reset the Fate track?', '<p>The track goes back to 0 and unlocks.</p>', 'Reset', () => { S.mech.fate = { pos: 0, locked: null }; });

// ------------------------------------------------------------------ mission picker + map
ACT['pick-mission'] = (el) => { UI.mech.mission = el.dataset.v; T.mechTop = true; save(); render(); };
ACT['map-full'] = (el) => {
  const mp = CT.maps[el.dataset.map];
  // a landscape board (72"×48") on a portrait screen is shown turned 90° so it fills the screen
  const rot = !!(mp && mp.w > mp.h && window.innerHeight > window.innerWidth);
  openDlg('map', { map: el.dataset.map, zoom: 1, rot });
};
/** The map SVG turned 90° clockwise (same drawing, swapped viewBox). */
function rotatedSvg(svg) {
  const m = /viewBox="([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+)"/.exec(svg);
  if (!m) return svg;
  const [x0, y0, w, h] = m.slice(1).map(Number);
  const open = svg.indexOf('>') + 1;
  return svg.slice(0, open).replace(m[0], `viewBox="${-(y0 + h)} ${x0} ${h} ${w}"`) + '<g transform="rotate(90)">' + svg.slice(open, svg.lastIndexOf('</svg>')) + '</g></svg>';
}
DLG.map = (d) => {
  const mp = CT.maps[d.map];
  const wide = mp.w > mp.h;
  return {
    title: mp.name, cls: 'full',
    body: `<div class="mapzoom" data-sk="mapzoom"><div class="mapbox ${d.rot ? 'rot' : ''}" data-map="${attr(d.map)}" style="width:${+d.zoom * 100}%">${d.rot ? rotatedSvg(mp.svg) : mp.svg}</div></div><div class="small muted pad">${esc(mp.notes || '')} Pinch or use − / + to zoom; tap a ruin for its name and size.</div>`,
    foot: `<button class="btn" data-act="map-zoom" data-d="-1" aria-label="Zoom out">−</button><b class="disp zoomv">${esc(Math.round(d.zoom * 100))}%</b><button class="btn" data-act="map-zoom" data-d="1" aria-label="Zoom in">+</button>${wide ? `<button class="btn" data-act="map-rot">${d.rot ? 'Upright' : 'Turn 90°'}</button>` : ''}<span class="grow"></span><button class="btn gold" data-act="close-dlg">Close</button>`,
  };
};
ACT['map-zoom'] = (el) => { const d = UI.dlg; d.zoom = Math.max(1, Math.min(4, d.zoom + +el.dataset.d * 0.5)); render(); };
ACT['map-rot'] = () => { UI.dlg.rot = !UI.dlg.rot; UI.dlg.zoom = 1; render(); };
// pinch zoom on the full-screen map: two pointers scale the map box; one pointer pans (native scrolling)
const PINCH = { pts: new Map(), d0: 0, z0: 1 };
function pinchDist() { const [a, b] = [...PINCH.pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y) || 1; }
document.addEventListener('pointerdown', (ev) => {
  if (!ev.target.closest || !ev.target.closest('.mapzoom') || !UI.dlg || UI.dlg.kind !== 'map') return;
  PINCH.pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  if (PINCH.pts.size === 2) { PINCH.d0 = pinchDist(); PINCH.z0 = UI.dlg.zoom; }
});
document.addEventListener('pointermove', (ev) => {
  if (!PINCH.pts.has(ev.pointerId)) return;
  PINCH.pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  if (PINCH.pts.size !== 2 || !UI.dlg || UI.dlg.kind !== 'map') return;
  const z = Math.max(1, Math.min(4, PINCH.z0 * pinchDist() / PINCH.d0));
  UI.dlg.zoom = Math.round(z * 100) / 100;
  const box = document.querySelector('.mapzoom .mapbox');
  if (box) box.style.width = UI.dlg.zoom * 100 + '%';
  const lab = document.querySelector('.dlg .zoomv');
  if (lab) lab.textContent = Math.round(UI.dlg.zoom * 100) + '%';
});
const pinchEnd = (ev) => { PINCH.pts.delete(ev.pointerId); };
document.addEventListener('pointerup', pinchEnd);
document.addEventListener('pointercancel', pinchEnd);
const fmtIn = (v) => String(Math.round(v * 100) / 100).replace(/\.0+$/, '') + '″';
function terrainInfo(mapId, i) {
  const t = CT.maps[mapId] && CT.maps[mapId].terrain[i];
  if (!t) return;
  const name = String(t.label || t.piece).replace(/\s*[\d.]+×[\d.]+$/, '');
  const turned = t.rot === 90 || t.rot === 270;
  toast(`${name}: ${fmtIn(turned ? t.h : t.w)} wide × ${fmtIn(turned ? t.w : t.h)} deep${t.rot ? ` (turned ${t.rot}°)` : ''} · top-left corner ${fmtIn(t.x)} from the left, ${fmtIn(t.y)} from the top`, 4500);
}

/* ---- army.js ---- */
/* Army tab: lists per owner, list builder, unit editor, datasheet, roster, play mode, Dark Vaults crafting. */
'use strict';

const ROLE_ORDER = ['Epic Hero', 'Character', 'Battleline', 'Infantry', 'Mounted', 'Beast', 'Monster', 'Vehicle', 'Dedicated Transport', 'Fortification'];
const roleRank = (r) => { const i = ROLE_ORDER.indexOf(r); return i < 0 ? 99 : i; };
const OWNER_FACTIONS = { custodes: ['AC'], tsons: ['TS'], ally2: ['CD', 'BA'] };

function entryLabel(list, e) {
  const u = D.u.get(e.unit);
  const rec = e.ru && findRU(e.ru);
  return (rec ? rec.ru.name + (rec.ru.name !== (u && u.name) ? ` (${u ? u.name : ''})` : '') : u ? u.name : e.unit) + (e.size > 1 ? ' ×' + e.size : '');
}
function sizeObj(list) { return Core.battleSize(list.points, D.sizes); }
function issuesOf(list) { return Core.checkList(D, list, S); }

// ------------------------------------------------------------------ top level
function viewArmy() {
  const a = UI.army;
  const list = curList();
  if (list && a.view === 'list') return viewList(list);
  if (list && a.view === 'add') return viewAdd(list);
  if (list && a.view === 'play') return viewPlay(list);
  const head = `<div class="ownerbar">${seg('owner', [['custodes', 'Custodes'], ['tsons', 'Thousand Sons'], ['ally2', 'Game 2 ally']], a.owner)}</div>
    <div class="row subnav">${seg('army-sub', [['lists', 'Lists'], ['roster', 'Roster']], a.view === 'roster' ? 'roster' : 'lists')}</div>`;
  return head + (a.view === 'roster' ? viewRoster(a.owner) : viewLists(a.owner));
}
ACT.owner = (el) => { UI.army.owner = el.dataset.v; UI.army.list = null; if (UI.army.view !== 'roster') UI.army.view = 'lists'; save(); render(); };
ACT['army-sub'] = (el) => { UI.army.view = el.dataset.v === 'roster' ? 'roster' : 'lists'; save(); render(); };

function viewLists(owner) {
  const lists = S.lists.filter((l) => l.owner === owner);
  let h = '';
  if (owner === 'ally2') {
    const f = Core.ally2Faction(CT.campaign, S.campaign.results);
    h += `<div class="note">${f ? `Game 2's second player brings <b>${esc(D.f[f].name)}</b> (${f === 'CD' ? 'with the Thousand Sons' : 'with the Custodes'}).` : 'The game 2 ally depends on game 1: Chaos Daemons join the Thousand Sons after a Custodes victory, Blood Angels join the Custodes after a Thousand Sons victory.'} Their roster units gain buffs in game 2 only.</div>`;
  }
  h += `<button class="btn gold wide" data-act="new-list">${ICON.plus} New list</button>`;
  if (!lists.length) return h + `<div class="empty">No ${esc(OWNER_NAME[owner])} lists yet.</div>`;
  for (const g of ['g1', 'g2', 'g3']) {
    const ls = lists.filter((l) => l.game === g);
    if (!ls.length) continue;
    const act = Core.activeList(S, owner, g);
    h += sect(GAME_NAME[g], ls.length > 1 ? '<span class="n">the active list is used by the battle helpers</span>' : '');
    h += ls.map((l) => {
      const p = Core.listPoints(D, l);
      const iss = issuesOf(l).filter((i) => i.lvl === 'error');
      return `<div class="card listcard ${ls.length > 1 && l === act ? 'active' : ''}"><button class="grow lc-main" data-act="open-list" data-id="${attr(l.id)}">
        <div class="row"><b class="disp lc-name grow">${esc(l.name)}</b><span class="pts ${p.total > l.points ? 'over' : ''}">${fmt(p.total)}<small>/${fmt(l.points)}</small></span></div>
        <div class="small muted">${esc(D.f[l.faction] ? D.f[l.faction].name : l.faction)} · ${esc(sizeObj(l).name)} · ${esc(plural(l.units.length, 'unit'))}${l.mission ? ' · ' + esc(missionName(l.mission)) : ''}</div>
        <div class="tags">${ls.length > 1 ? (l === act ? '<span class="tag gold">active</span>' : '<span class="tag">draft</span>') : ''}${iss.length ? `<span class="tag bad">${esc(iss.length)} to fix</span>` : '<span class="tag ok">legal</span>'}${l.detachments.map((d) => `<span class="tag">${esc(d)}</span>`).join('')}</div></button>
        <button class="iconbtn" data-act="list-menu" data-id="${attr(l.id)}" aria-label="List actions">${ICON.dots}</button></div>`;
    }).join('');
  }
  return h;
}

// ------------------------------------------------------------------ new list
ACT['new-list'] = () => {
  const owner = UI.army.owner;
  const r = S.campaign.results;
  let game = curGameId();
  if (owner === 'ally2') game = 'g2';
  const d = { owner, game };
  newListPresets(d, true);
  openDlg('newlist', d);
};
/** Missions a new list for game gi may be made for: only the current branch's once the earlier results exist;
 *  before that, every possible one (labelled with the result that leads to it). */
function missionChoices(gi) {
  const r = S.campaign.results;
  const known = Core.missionFor(CT.campaign, gi, r);
  if (known) return [known];
  const g = CT.campaign.games[gi];
  return Core.possibleMissions(CT.campaign, gi).filter((m) => Object.entries(g.mission).some(([k, v]) => v === m && k.startsWith(r)));
}
/** The result branch that leads to a mission, as text ("after a Custodes win in game 1"). */
function branchLabel(gi, mid) {
  const g = CT.campaign.games[gi];
  const keys = Object.keys(g.mission).filter((k) => g.mission[k] === mid);
  const w = (c) => (c === 'C' ? 'Custodes' : 'Thousand Sons');
  return keys.map((k) => k.split('').map((c, i) => `${w(c)} win game ${i + 1}`).join(', ')).join(' or ');
}
/** The game 2 ally faction a mission brings: Chaos Daemons in the C branch, Blood Angels in the T branch. */
function ally2For(mid) { const m = CT.missions[mid]; return m && m.branch === 'T' ? 'BA' : 'CD'; }
function newListPresets(d, setFaction) {
  const gi = +d.game.slice(1) - 1;
  const options = missionChoices(gi);
  if (!d.mission || !options.includes(d.mission)) d.mission = options[0];
  if (d.owner === 'ally2') d.faction = ally2For(d.mission);
  else if (setFaction || !d.faction) d.faction = OWNER_FACTIONS[d.owner][0];
  const mp = Core.missionPoints(CT.missions[d.mission], d.owner, d.faction);
  d.points = mp.points || 2000;
  d.start = mp.start;
  d.name = d.name && !d.autoName ? d.name : `${D.f[d.faction].name} · ${GAME_NAME[d.game]}`;
  d.autoName = true;
}
DLG.newlist = (d) => {
  const gi = +d.game.slice(1) - 1;
  const opts = missionChoices(gi);
  const known = Core.missionFor(CT.campaign, gi, S.campaign.results);
  const facs = d.owner === 'ally2' ? [d.faction] : d.owner === 'custodes' ? ['AC'] : ['TS'];
  const bs = Core.battleSize(d.points || 0, D.sizes);
  const mshort = (m) => missionName(m).replace(/^The Domus Tenebri — /, '');
  return {
    title: 'New ' + OWNER_NAME[d.owner] + ' list',
    body: `<label class="fld"><span>Game</span>${seg('nl-game', (d.owner === 'ally2' ? ['g2'] : ['g1', 'g2', 'g3']).map((g) => [g, GAME_NAME[g]]), d.game)}</label>
      <div class="fld"><span>Mission</span>${opts.length > 1 ? `<div class="col">${opts.map((m) => `<button class="opt ${m === d.mission ? 'on' : ''}" data-act="nl-mission" data-v="${attr(m)}"><span class="grow"><b class="disp">${esc(mshort(m))}</b><br><span class="small muted">if the ${esc(branchLabel(gi, m))}${d.owner === 'ally2' ? ` · ${esc(D.f[ally2For(m)].name)}` : ''}</span></span></button>`).join('')}</div><div class="small muted">Game ${esc(gi)} has not been played yet, so both branches are offered.</div>`
    : `<b class="disp">${esc(mshort(opts[0]))}</b>${known ? ' <span class="tag ok">current branch</span>' : ''}`}</div>
      <label class="fld"><span>Faction</span>${seg('nl-fac', facs.map((f) => [f, D.f[f].name]), d.faction)}${d.owner === 'ally2' ? '<span class="small muted"> (set by the branch: Chaos Daemons after a Custodes win, Blood Angels after a Thousand Sons win)</span>' : ''}</label>
      <label class="fld"><span>Name</span><input data-inp="dlg-f" data-f="name" value="${attr(d.name)}"></label>
      <div class="row"><label class="fld grow"><span>Points limit</span><input type="number" step="50" data-inp="dlg-f" data-f="points" data-num="1" value="${attr(d.points)}"></label>
      <label class="fld grow"><span>Starting on table</span><input type="number" step="50" data-inp="dlg-f" data-f="start" data-num="1" value="${d.start == null ? '' : attr(d.start)}" placeholder="all"></label></div>
      <div class="small muted">${esc(bs.name)}: ${esc(bs.dp)} DP, ${esc(bs.enhancements)} enhancements, ${esc(bs.unitLimit)} per datasheet.${d.start != null ? ` The rest (${fmt(d.points - d.start)} pts) starts in reserve.` : ''}</div>`,
    foot: `<button class="btn ghost" data-act="close-dlg">Cancel</button><button class="btn gold" data-act="nl-go">Create</button>`,
  };
};
ACT['nl-game'] = (el) => { UI.dlg.game = el.dataset.v; UI.dlg.mission = null; newListPresets(UI.dlg, true); render(); };
ACT['nl-mission'] = (el) => { UI.dlg.mission = el.dataset.v; newListPresets(UI.dlg, UI.dlg.owner === 'ally2'); render(); };
ACT['nl-fac'] = (el) => { UI.dlg.faction = el.dataset.v; newListPresets(UI.dlg, false); render(); };
ACT['nl-go'] = () => {
  const d = UI.dlg;
  const f = D.f[d.faction];
  const l = { id: Core.uid('l'), name: d.name || f.name, side: Core.sideOfOwner(d.owner, d.faction), faction: d.faction, owner: d.owner, game: d.game, mission: d.mission,
    points: +d.points || 2000, start: d.start === '' || d.start == null ? null : +d.start, detachments: [], units: [], created: Date.now() };
  // default detachment: the first one that fits
  const det = f.detachments.find((x) => x.dp <= Core.battleSize(l.points, D.sizes).dp);
  if (det) l.detachments.push(det.name);
  S.lists.push(l);
  ((S.active = S.active || {})[l.game] = S.active[l.game] || {})[l.owner] = l.id;   // the newest list is active
  UI.dlg = null; UI.army.list = l.id; UI.army.view = 'list';
  save(); render();
};

// ------------------------------------------------------------------ list menu
ACT['open-list'] = (el) => { UI.army.list = el.dataset.id; UI.army.view = 'list'; T.top = true; save(); render(); };
ACT['list-menu'] = (el) => openDlg('listmenu', { id: el.dataset.id });
DLG.listmenu = (d) => {
  const l = listById(d.id);
  if (!l) return { title: 'List', body: '<div class="empty">Gone.</div>' };
  const id = attr(l.id);
  const sameGame = S.lists.filter((x) => x.owner === l.owner && x.game === l.game).length;
  const isAct = Core.activeList(S, l.owner, l.game) === l;
  return {
    title: l.name,
    body: `<label class="fld"><span>Name</span><input data-inp="list-f" data-f="name" data-id="${id}" value="${attr(l.name)}"></label>
      <div class="row"><label class="fld grow"><span>Points limit</span><input type="number" step="50" data-inp="list-f" data-f="points" data-num="1" data-id="${id}" value="${attr(l.points)}"></label>
      <label class="fld grow"><span>Starting on table</span><input type="number" step="50" data-inp="list-f" data-f="start" data-num="1" data-id="${id}" value="${l.start == null ? '' : attr(l.start)}" placeholder="all"></label></div>
      <label class="fld"><span>Game</span>${seg('list-game', ['g1', 'g2', 'g3'].map((g) => [g, GAME_NAME[g]]), l.game, ` data-id="${id}"`)}</label>
      ${sameGame > 1 ? (isAct ? `<div class="note ok">This is the <b>active</b> ${esc(GAME_NAME[l.game])} list: the battle helpers (Weight of the Host, resummon, summons) use it.</div>` : `<button class="btn gold wide" data-act="list-active" data-id="${id}">Make this the active ${esc(GAME_NAME[l.game])} list</button>`) : ''}
      <div class="col"><button class="btn" data-act="list-export" data-id="${id}">Export as text</button><button class="btn" data-act="list-dup" data-id="${id}">Duplicate</button><button class="btn danger" data-act="list-del" data-id="${id}">Delete list</button></div>`,
    foot: `<button class="btn gold" data-act="close-dlg">Done</button>`,
  };
};
ACT['list-game'] = (el) => { const l = listById(el.dataset.id); l.game = el.dataset.v; save(); render(); };
ACT['list-active'] = (el) => {
  const l = listById(el.dataset.id);
  ((S.active = S.active || {})[l.game] = S.active[l.game] || {})[l.owner] = l.id;
  toast(`${l.name} is now the active ${GAME_NAME[l.game]} list`);
  save(); render();
};
ACT['list-dup'] = (el) => {
  const l = listById(el.dataset.id);
  const c = JSON.parse(JSON.stringify(l));
  c.id = Core.uid('l'); c.name = l.name + ' (copy)';
  const map = {};
  c.units = c.units.filter((e) => !e.extra);   // summoned / resummoned units belong to the battle, not the list
  c.created = Date.now();
  for (const e of c.units) { const n = Core.uid('e'); map[e.uid] = n; e.uid = n; e.ru = null; e.destroyed = false; e.onTable = !e.reserve; delete e.returned; }
  for (const e of c.units) if (e.leader) e.leader = map[e.leader] || null;
  S.lists.push(c); UI.dlg = null; save(); render();
  toast(Core.activeList(S, c.owner, c.game) === c ? 'List duplicated; the copy is now the active list' : 'List duplicated (roster links cleared)');
};
ACT['list-del'] = (el) => {
  const l = listById(el.dataset.id);
  confirmDlg('Delete list?', `<p>Delete <b>${esc(l.name)}</b>? Roster units and their buffs are kept.</p>`, 'Delete', () => {
    S.lists = S.lists.filter((x) => x.id !== l.id);
    if (UI.army.list === l.id) { UI.army.list = null; UI.army.view = 'lists'; }
  }, true);
};
ACT['list-export'] = (el) => openDlg('export', { id: el.dataset.id });
DLG.export = (d) => {
  const txt = Core.listText(D, listById(d.id), S);
  return { title: 'List for your opponent', body: `<pre class="export">${esc(txt)}</pre>`, foot: `<button class="btn" data-act="close-dlg">Close</button><button class="btn gold" data-act="copy-export">${ICON.copy} Copy</button>` };
};
ACT['copy-export'] = () => copyText(Core.listText(D, listById(UI.dlg.id), S));

// ------------------------------------------------------------------ list view
function viewList(list) {
  const f = D.f[list.faction];
  const p = Core.listPoints(D, list);
  const size = sizeObj(list);
  const iss = issuesOf(list);
  const errs = iss.filter((i) => i.lvl === 'error');
  const dp = list.detachments.reduce((a, n) => a + ((f.detachments.find((x) => x.name === n) || {}).dp || 0), 0);
  let h = `<div class="lhead">
    <div class="row"><button class="iconbtn" data-act="army-back" aria-label="Back">${ICON.back}</button>
      <div class="grow"><h1 class="disp one">${esc(list.name)}</h1><div class="small muted one">${esc(GAME_NAME[list.game])}${list.mission ? ' · ' + esc(missionName(list.mission).replace(/^The Domus Tenebri — /, '')) : ' · ' + esc(f.name)}</div></div>
      <span class="pts big ${p.total > list.points ? 'over' : ''}">${fmt(p.total)}<small>/${fmt(list.points)}</small></span>
      <button class="iconbtn" data-act="list-menu" data-id="${attr(list.id)}" aria-label="List actions">${ICON.dots}</button></div>
    <div class="ptsbar"><i style="width:${+Math.min(100, p.total / list.points * 100) || 0}%" class="${p.total > list.points ? 'over' : ''}"></i></div>
    <div class="row wrap stats"><span class="tag">${esc(size.name)}</span><span class="tag ${dp > size.dp ? 'bad' : ''}">DP ${esc(dp)}/${esc(size.dp)}</span>
      <span class="tag ${Core.enhancementUse(D, list).count > size.enhancements ? 'bad' : ''}">Enh ${esc(Core.enhancementUse(D, list).count)}/${esc(size.enhancements)}</span>${p.extra ? `<span class="tag blue">+${fmt(p.extra)} extra</span>` : ''}${errs.length ? `<span class="tag bad">⚠ ${esc(errs.length)} to fix</span>` : '<span class="tag ok">✓ legal</span>'}</div>`;
  if (list.start != null) {
    const pct = (x) => +Math.min(100, x / list.points * 100) || 0;
    h += `<div class="split"><div class="splitbar"><i class="on" style="width:${pct(p.onTable)}%"></i><i class="res" style="width:${pct(p.reserve)}%"></i><b class="mark" style="left:${pct(list.start)}%"></b></div>
      <div class="row small"><span class="${p.onTable > list.start ? 'bad' : ''}">On the battlefield <b>${fmt(p.onTable)}</b>/${fmt(list.start)}</span><span class="grow"></span><span>Reserve <b>${fmt(p.reserve)}</b>/${fmt(list.points - list.start)}</span></div></div>`;
  }
  h += `<div class="tools"><button class="btn small" data-act="dets">Detachments · ${list.detachments.length}</button>
      <button class="btn small gold" data-act="army-add">${ICON.plus} Add unit</button>
      <button class="btn small blue" data-act="army-play">${ICON.play} Play</button>
      <button class="btn small" data-act="list-export" data-id="${attr(list.id)}">Export</button></div>`;
  if (iss.length) h += `<details class="issues ${errs.length ? '' : 'okk'}" data-dk="issues" ${errs.length ? 'open' : ''}><summary>${errs.length ? `<span class="bad">⚠ ${esc(errs.length)} to fix</span>` : '<span class="ok">✓ Legal</span>'} ${iss.length - errs.length ? `<span class="warnc">${esc(plural(iss.length - errs.length, 'note'))}</span>` : ''}</summary><ul>${iss.map((i) => `<li class="${i.lvl === 'error' ? 'bad' : 'warnc'}">${i.uid ? `<button class="ilink" data-act="unit-edit" data-u="${attr(i.uid)}">${esc(i.msg)}</button>` : esc(i.msg)}</li>`).join('')}</ul></details>`;
  h += '</div>';

  if (!list.units.length) h += `<div class="empty">No units yet. <button class="btn gold" data-act="army-add">${ICON.plus} Add unit</button></div>`;
  const each = p.each;
  const groups = {};
  list.units.forEach((e, i) => { const u = D.u.get(e.unit); const r = u ? u.role : '?'; (groups[r] = groups[r] || []).push({ e, i, u }); });
  for (const role of Object.keys(groups).sort((a, b) => roleRank(a) - roleRank(b))) {
    h += sect(esc(role), `<span class="n">${esc(groups[role].length)}</span>`);
    h += groups[role].map(({ e, i, u }) => unitCard(list, e, u, each[i], iss)).join('');
  }
  if (list.game === 'g3' || UI.army.showVaults) h += vaultsSection(list);
  return h;
}
function unitCard(list, e, u, pts, iss) {
  const rec = e.ru && findRU(e.ru);
  const bad = iss.some((i) => i.uid === e.uid && i.lvl === 'error');
  const lead = e.leader && list.units.find((x) => x.uid === e.leader);
  const ledBy = list.units.filter((x) => x.leader === e.uid);
  const tags = [];
  if (e.warlord) tags.push('<span class="tag gold">Warlord</span>');
  if (e.enh) tags.push(`<span class="tag gold">${esc(e.enh)}</span>`);
  if (e.reserve) tags.push('<span class="tag blue">Reserve</span>');
  if (e.faction !== list.faction) tags.push(`<span class="tag">${esc(e.faction)} ally</span>`);
  if (e.returned && list.units.some((x) => x.uid === e.returned)) tags.push('<span class="tag">returned</span>');
  if (lead) tags.push(`<span class="tag">leads ${esc(unitName(lead.unit))}</span>`);
  if (ledBy.length) tags.push(`<span class="tag">led by ${ledBy.map((x) => esc(unitName(x.unit))).join(', ')}</span>`);
  if (e.extra) tags.push(`<span class="tag blue">${esc(e.extra)}</span>`);
  if (e.destroyed) tags.push('<span class="tag bad">destroyed</span>');
  if (rec && rec.ru.buffs.length) tags.push(`<span class="tag buff">✦ ${esc(rec.ru.buffs.length)}</span>`);
  if (rec && rec.ru.crafted) tags.push('<span class="tag buff">⚒ crafted</span>');
  return `<button class="card ucard ${bad ? 'bad' : ''} ${e.destroyed ? 'dead' : ''}" data-act="unit-edit" data-u="${attr(e.uid)}" id="u-${attr(e.uid)}">
    <div class="row"><div class="grow"><b class="disp un">${esc(u ? u.name : e.unit)}${e.size > 1 ? ` <small>×${esc(e.size)}</small>` : ''}</b>${ruLine(rec, u)}</div><span class="pts">${esc(pts)}</span></div>
    ${tags.length ? `<div class="tags">${tags.join('')}</div>` : ''}</button>`;
}
/** The roster-unit line under a unit name: its own name only when it differs from the datasheet, and its kills. */
function ruLine(rec, u, always) {
  if (!rec) return '';
  const parts = [];
  if (rec.ru.name !== (u && u.name)) parts.push(`“${esc(rec.ru.name)}”`);
  if (rec.ru.kills || always) parts.push(esc(plural(rec.ru.kills, 'kill')));
  return parts.length ? `<div class="ru">${parts.join(' · ')}</div>` : '';
}
ACT['army-back'] = () => { UI.army.view = UI.army.view === 'list' ? 'lists' : 'list'; if (UI.army.view === 'lists') UI.army.list = null; save(); render(); };
ACT['army-add'] = () => { UI.army.view = 'add'; T.top = true; save(); render(); };
ACT['army-play'] = () => { UI.army.view = 'play'; T.top = true; save(); render(); };

// ------------------------------------------------------------------ detachments
ACT.dets = () => openDlg('dets', {});
DLG.dets = () => {
  const list = curList();
  const f = D.f[list.faction];
  const size = sizeObj(list);
  const dp = list.detachments.reduce((a, n) => a + ((f.detachments.find((x) => x.name === n) || {}).dp || 0), 0);
  return {
    title: `Detachments · ${dp}/${size.dp} DP`,
    body: f.detachments.map((d) => {
      const on = list.detachments.includes(d.name);
      return `<div class="detrow ${on ? 'on' : ''}"><button class="grow det-main" data-act="det-toggle" data-v="${attr(d.name)}"><span class="chk">${on ? '✓' : ''}</span><span class="grow"><b class="disp">${esc(d.name)}</b><span class="small muted"> · ${esc(d.rule ? d.rule.name : '')}</span><br><span class="small">${d.dp} DP · ${esc(d.fd || '')}</span></span></button><button class="iconbtn" data-act="det-info" data-v="${attr(d.name)}" aria-label="Detachment rules">${ICON.info}</button></div>`;
    }).join('') + `<div class="small muted pad">${esc(size.name)} allows ${size.dp} DP. Enhancements must come from a chosen detachment.</div>`,
    foot: `<button class="btn gold" data-act="close-dlg">Done</button>`,
  };
};
ACT['det-toggle'] = (el) => {
  const list = curList();
  const n = el.dataset.v;
  if (list.detachments.includes(n)) list.detachments = list.detachments.filter((x) => x !== n);
  else list.detachments.push(n);
  save(); render();
};
ACT['det-info'] = (el) => openDlg('detinfo', { fid: curList().faction, name: el.dataset.v, back: 'dets' });
DLG.detinfo = (d) => {
  const det = D.f[d.fid].detachments.find((x) => x.name === d.name);
  return {
    title: det.name,
    body: `<div class="tags"><span class="tag">${det.dp} DP</span><span class="tag">${esc(det.fd || '')}</span></div>
      ${det.rule ? `<h3 class="disp">${esc(det.rule.name)}</h3><div class="rtext">${det.rule.text}</div>` : ''}
      ${sect('Enhancements')}${det.enhancements.map((e) => `<div class="ent"><div class="row"><b class="disp grow">${esc(e.name)}</b>${e.upgrade ? '<span class="tag blue">Upgrade</span>' : ''}<span class="pts">${e.pts}</span></div><div class="rtext small">${e.text}</div></div>`).join('')}
      ${sect('Stratagems')}${det.stratagems.map(stratHtml).join('')}`,
    foot: `${d.back ? `<button class="btn" data-act="dlg-back">Back</button>` : ''}<button class="btn gold" data-act="close-dlg">Close</button>`,
  };
};
ACT['dlg-back'] = () => { const b = UI.dlg.back; openDlg(b, UI.dlg.backData || {}); };

// ------------------------------------------------------------------ add units
function viewAdd(list) {
  const q = (UI.army.q || '').trim().toLowerCase();
  const L = Core.locks(D, S, list.owner, list.faction, list.game);
  const counts = {};
  for (const e of list.units) if (!e.extra) counts[e.unit] = (counts[e.unit] || 0) + 1;
  const size = sizeObj(list);
  let h = `<div class="lhead"><div class="row"><button class="iconbtn" data-act="army-back" aria-label="Back">${ICON.back}</button><h1 class="disp grow">Add units</h1><span class="pts">${fmt(Core.listPoints(D, list).total)}<small>/${fmt(list.points)}</small></span></div>
    <input class="search" type="search" placeholder="Search units…" data-inp="army-q" value="${attr(UI.army.q || '')}"></div>`;
  for (const src of Core.sources(D, list)) {
    let units = src.units.filter((u) => (S.settings.legends || !u.legends) && (!q || u.name.toLowerCase().includes(q) || u.keywords.some((k) => k.toLowerCase() === q)));
    if (!units.length) continue;
    units = units.slice().sort((a, b) => roleRank(a.role) - roleRank(b.role) || a.name.localeCompare(b.name));
    const a = src.ally;
    let note = '';
    if (a) {
      if (a.maxPts) note = `up to ${a.maxPts[size.name] != null ? a.maxPts[size.name] : a.maxPts.Onslaught} pts`;
      if (a.rule === 'Assigned Agents') note += (note ? ' · ' : '') + 'Assigned Agent prices';
      else if (a.max) note = `1 Titanic or up to ${a.max.orWarDogs || a.max.orArmigers} ${a.max.orWarDogs ? 'War Dogs' : 'Armigers'}`;
      else if (a.table) { const r = a.table[size.name] || a.table.Onslaught; note = Object.entries(r).map(([k, v]) => `${v} ${k.replace(' Units', '').toLowerCase()}`).join(', '); }
      if (a.noWarlord) note += ' · no Warlord';
      if (a.noEnhancements) note += ' · no enhancements';
    }
    h += `<details class="fold src" data-dk="src-${attr(src.fid)}" ${a && !q ? '' : 'open'}><summary>${sect(esc(a ? `${src.name} (${a.rule})` : src.name), `<span class="n">${units.length}</span>`)}</summary>${a ? `<div class="small muted allynote">${esc(note)}${a.excludeKeywords ? ' · not ' + esc(a.excludeKeywords.join('/')) : ''}</div>` : ''}`;
    let role = null;
    for (const u of units) {
      if (u.role !== role) { role = u.role; h += `<div class="rolehd">${esc(role)}</div>`; }
      const n = (counts[u.id] || 0) + 1;
      const fallen = L.fallen(u);
      const sizes = Core.unitSizes(u);
      h += `<div class="arow ${fallen ? 'fallen' : ''}"><button class="grow arow-main" data-act="sheet-unit" data-id="${attr(u.id)}"><b>${esc(u.name)}</b>${u.legends ? ' <span class="tag">Legends</span>' : ''}${u.campaignAdded ? ' <span class="tag blue">campaign</span>' : ''}${u.mustWarlord ? ' <span class="tag gold">Warlord</span>' : ''}${fallen ? ' <span class="tag bad">fallen</span>' : ''}${counts[u.id] ? ` <span class="tag">×${esc(counts[u.id])}</span>` : ''}<br><span class="small muted">${sizes.map((s) => `${s > 1 ? s + ': ' : ''}${esc(Core.unitPts(u, s, n, !!a))}`).join(' · ')} pts</span></button>
        <button class="addbtn" data-act="add-unit" data-id="${attr(u.id)}" ${fallen ? 'disabled' : ''} aria-label="Add ${attr(u.name)}">${ICON.plus}</button></div>`;
    }
    h += '</details>';
  }
  return h;
}
ACT['add-unit'] = (el) => {
  const list = curList();
  const u = D.u.get(el.dataset.id);
  const e = Core.newEntry(u);
  e.onTable = !e.reserve;
  if (u.mustWarlord && u.fid === list.faction) { for (const x of list.units) x.warlord = false; e.warlord = true; }
  else if (!list.units.some((x) => x.warlord) && u.character && u.fid === list.faction) e.warlord = true;
  list.units.push(e);
  save(); render();
  toast(`${u.name} added`, 1400);
};
ACT['sheet-unit'] = (el) => openDlg('sheet', { unit: el.dataset.id, add: true });

// ------------------------------------------------------------------ unit editor
ACT['unit-edit'] = (el) => {
  const list = curList();
  if (!list) return;
  if (UI.army.view === 'play') return;
  openDlg('unit', { uid: el.dataset.u });
};
function entryOf(d) { const l = curList(); return l && l.units.find((x) => x.uid === d.uid); }
DLG.unit = (d) => {
  const list = curList();
  const e = entryOf(d);
  if (!e) return { title: 'Unit', body: '<div class="empty">Gone.</div>' };
  const u = D.u.get(e.unit);
  const pts = Core.listPoints(D, list).each[list.units.indexOf(e)];
  const ally = Core.allyRule(D, list, e.faction);
  const iss = issuesOf(list).filter((i) => i.uid === e.uid);
  const V = Core.variants(u);
  let h = `<div class="row wrap"><span class="tag">${esc(u.role)}</span>${u.epic && u.role !== 'Epic Hero' ? '<span class="tag gold">Epic Hero</span>' : ''}${ally ? `<span class="tag">${esc(ally.rule)}</span>` : ''}${e.extra ? `<span class="tag blue">${esc(e.extra)}</span>` : ''}<span class="grow"></span><span class="pts big">${esc(pts)}</span></div>`;
  if (iss.length) h += `<ul class="uiss">${iss.map((i) => `<li class="${i.lvl === 'error' ? 'bad' : 'warnc'}">${esc(i.msg)}</li>`).join('')}</ul>`;

  // roster unit link
  const rus = rosterOf(list.owner).filter((r) => r.unit === u.id && (r.status !== 'dead' || r.id === e.ru) && !(list.game === 'g3' && r.ally) && (r.id === e.ru || !list.units.some((x) => x.ru === r.id)));
  const rec = e.ru && findRU(e.ru);
  h += `<div class="sub">Roster unit</div><div class="row"><select class="grow" data-inp="ru-link"><option value="">— none (not tracked) —</option>${rus.map((r) => `<option value="${attr(r.id)}" ${r.id === e.ru ? 'selected' : ''}>${esc(r.name)}${r.buffs.length ? ' ✦' + esc(r.buffs.length) : ''}${r.kills ? ' · ' + esc(plural(r.kills, 'kill')) : ''}${r.status === 'dead' ? ' (dead)' : ''}</option>`).join('')}</select></div>
    <div class="row"><input class="grow" placeholder="New roster unit name…" data-inp="dlg-f" data-f="ruName" value="${attr(d.ruName || '')}"><button class="btn small gold" data-act="ru-create">Create</button></div>
    ${rec ? `<div class="small buffline">${rec.ru.buffs.length ? '✦ ' + rec.ru.buffs.map((b) => esc(b.name)).join(' · ') : 'No buffs yet.'}${rec.ru.crafted ? ` · ⚒ ${esc(rec.ru.crafted.weapon)}` : ''}</div>` : '<div class="small muted">Link a roster unit to keep its kills, blessings or honours across games.</div>'}`;

  // size
  const sizes = Core.unitSizes(u);
  if (sizes.length > 1) {
    const n = list.units.filter((x) => x.unit === u.id && !x.extra).indexOf(e) + 1;
    h += `<div class="sub">Unit size</div><div class="chips">${sizes.map((s) => `<button class="chip ${s === e.size ? 'on' : ''}" data-act="u-size" data-v="${attr(s)}">${esc(s)} models · ${esc(Core.unitPts(u, s, n, Core.isAllied(list, e)))}</button>`).join('')}</div>`;
  }
  // model split
  const vs = V.list.filter((v) => Core.variantMax(v, e.size) > (v.min || 0));
  if (vs.length > 1) {
    h += `<div class="sub">Models</div>` + vs.map((v) => `<div class="vrow"><span class="grow small">${esc(v.name)}</span>${stepper('u-model', e.models[v.id] || 0, `data-v="${attr(v.id)}"`)}</div>`).join('');
  }
  // wargear
  let wg = '';
  for (const v of V.list) {
    if (!(e.models[v.id] > 0) || !(v.m.groups || []).length) continue;
    wg += `<div class="wgm"><div class="small muted">${esc(v.name)}${e.models[v.id] > 1 ? ' ×' + esc(e.models[v.id]) : ''}</div>`;
    v.m.groups.forEach((g, gi) => {
      const k = Core.optKey(v.id, gi);
      const sel = e.opts[k];
      const multi = g.toggle || (g.max || 1) > 1;
      const isOn = (id) => (Array.isArray(sel) ? sel.includes(id) : sel === id);
      wg += `<div class="wgg"><span class="small">${esc(g.name)}${g.min ? '' : ' <i class="muted">(optional)</i>'}</span><div class="chips" role="group">${g.options.map((o) => `<button class="chip ${isOn(o.id) ? 'on' : ''}" aria-pressed="${isOn(o.id) ? 'true' : 'false'}" data-act="u-opt" data-k="${attr(k)}" data-v="${attr(o.id)}" data-m="${multi ? 1 : 0}" data-min="${attr(g.min || 0)}">${isOn(o.id) ? '✓ ' : ''}${esc(o.name)}${o.pts ? ' +' + esc(o.pts) : ''}</button>`).join('')}</div></div>`;
    });
    wg += '</div>';
  }
  if (wg) h += `<div class="sub">Wargear</div><div class="small muted">A choice applies to every model of that kind.</div>${wg}`;

  // enhancement: every one this unit may take, with what it does
  const canEnh = !u.epic && !(ally && ally.noEnhancements);
  const allowed = Core.enhancementsFor(D, list, e);
  const cur = e.enh && !allowed.some((en) => en.name === e.enh) ? Core.findEnhancement(D, list, e.enh) : null;   // taken but no longer allowed
  const enhCard = (en, bad) => `<button class="opt enhopt ${en.name === e.enh ? 'on' : ''} ${bad ? 'bad' : ''}" data-act="u-enh" data-v="${attr(en.name)}" aria-pressed="${en.name === e.enh ? 'true' : 'false'}">
      <span class="grow"><span class="row"><b class="disp grow">${en.name === e.enh ? '✓ ' : ''}${esc(en.name)}</b>${en.upgrade ? '<span class="tag blue">Upgrade</span>' : ''}${en.onePerArmy ? '<span class="tag">one per army</span>' : ''}<span class="pts">${esc(en.pts)}</span></span>
      <span class="small rtext">${en.text}</span>${list.detachments.length > 1 ? `<span class="small muted">${esc(en.detachment)}</span>` : ''}${bad ? `<span class="small bad">${esc(bad)}</span>` : ''}</span></button>`;
  h += `<div class="sub">Enhancement</div>` + (canEnh ? (allowed.length || cur ? `<div class="col enhs"><button class="opt ${e.enh ? '' : 'on'}" data-act="u-enh" data-v=""><span class="grow">${e.enh ? '' : '✓ '}— none —</span></button>${cur ? enhCard(cur, Core.enhancementProblem(D, list, e, cur)) : ''}${allowed.map((en) => enhCard(en)).join('')}</div>` : '<div class="small muted">No enhancement from the chosen detachments fits this unit.</div>')
    : `<div class="small muted">${u.epic ? 'Epic Heroes cannot take enhancements.' : 'This ally cannot take enhancements.'}</div>`);
  // warlord, reserve
  h += `<div class="sub">Role in the battle</div><div class="row wrap">
    <button class="chip ${e.warlord ? 'on' : ''}" data-act="u-warlord">${e.warlord ? '✓ ' : ''}Warlord</button>
    ${seg('u-reserve', [['0', 'Starts on table'], ['1', 'Starts in reserve']], e.reserve ? '1' : '0')}</div>`;
  // leader
  if ((u.leads || []).length || (u.leadsKw || []).length) {
    const bgs = Core.leaderTargets(D, list, e);
    const cur = e.leader && !bgs.some((x) => x.uid === e.leader) ? list.units.find((x) => x.uid === e.leader) : null;
    h += `<div class="sub">Leader</div>` + (bgs.length || cur ? `<select data-inp="u-leader"><option value="">— not attached —</option>${(cur ? [cur] : []).concat(bgs).map((x) => `<option value="${attr(x.uid)}" ${x.uid === e.leader ? 'selected' : ''}>${esc(entryLabel(list, x))}${x === cur ? ' (not allowed)' : ''}</option>`).join('')}</select>` : '')
      + `<div class="small muted">Can lead: ${esc(leadsText(u))}.${bgs.length ? '' : ' None in the list.'}</div>`;
  }
  return {
    title: u.name, cls: 'sheet',
    body: h,
    foot: `<button class="btn danger" data-act="u-remove">Remove</button><button class="btn" data-act="u-dup">Copy</button><button class="btn" data-act="u-sheet">Datasheet</button><span class="grow"></span><button class="btn gold" data-act="close-dlg">Done</button>`,
  };
};
/** "Rubric Marines, Tzaangor Enlightened and any IMPERIUM BATTLELINE INFANTRY unit" */
function leadsText(u) {
  const parts = (u.leads || []).map((id) => unitName(id));
  const kw = (u.leadsKw || []).map((k) => `any ${k.join(' ').toUpperCase()} unit`);
  return parts.join(', ') + (parts.length && kw.length ? ' and ' : '') + kw.join(' or ');
}
ACT['u-enh'] = (el) => editE((e) => { e.enh = el.dataset.v || null; });
const editE = (fn) => { const e = entryOf(UI.dlg); if (!e) return; fn(e, D.u.get(e.unit), curList()); save(); render(); };
ACT['u-size'] = (el) => editE((e, u) => Core.resizeEntry(u, e, +el.dataset.v));
ACT['u-model'] = (el) => editE((e, u) => { e.models = Core.setModelCount(u, e.models, el.dataset.v, (e.models[el.dataset.v] || 0) + +el.dataset.d, e.size); });
ACT['u-opt'] = (el) => editE((e) => {
  const k = el.dataset.k, v = el.dataset.v;
  if (el.dataset.m === '1') {
    const cur = Array.isArray(e.opts[k]) ? e.opts[k].slice() : [];
    const i = cur.indexOf(v);
    if (i >= 0) { if (cur.length > +el.dataset.min) cur.splice(i, 1); } else cur.push(v);
    e.opts[k] = cur;
  } else e.opts[k] = e.opts[k] === v && +el.dataset.min === 0 ? null : v;
});
ACT['u-warlord'] = () => editE((e, u, l) => { const on = !e.warlord; for (const x of l.units) x.warlord = false; e.warlord = on; });
ACT['u-reserve'] = (el) => editE((e, u, l) => {
  e.reserve = el.dataset.v === '1'; e.onTable = !e.reserve;
  for (const x of l.units) if (x.leader === e.uid || e.leader === x.uid) { x.reserve = e.reserve; x.onTable = !e.reserve; }
});
ACT['u-dup'] = () => editE((e, u, l) => { const c = JSON.parse(JSON.stringify(e)); c.uid = Core.uid('e'); c.ru = null; c.warlord = false; c.enh = null; c.leader = null; l.units.splice(l.units.indexOf(e) + 1, 0, c); UI.dlg.uid = c.uid; });
/** Remove a unit, with an Undo toast. Removing a summoned / resummoned unit undoes the summon: its points go back. */
ACT['u-remove'] = () => {
  const e = entryOf(UI.dlg); const l = curList();
  if (!e || !l) return;
  const idx = l.units.indexOf(e);
  const led = l.units.filter((x) => x.leader === e.uid);
  const source = l.units.find((x) => x.returned === e.uid);
  const refund = undoSummon(e, source, 1);
  l.units = l.units.filter((x) => x !== e);
  for (const x of led) x.leader = null;
  UI.dlg = null; save(); render();
  const u = D.u.get(e.unit);
  toast(`${u ? u.name : 'Unit'} removed${refund ? ` (${refund})` : ''}`, 6000, { label: 'Undo', fn: () => {
    if (!listById(l.id) || l.units.includes(e)) return;
    l.units.splice(Math.min(idx, l.units.length), 0, e);
    for (const x of led) x.leader = e.uid;
    undoSummon(e, source, -1);
    save(); render();
  } });
};
/** Refund (dir 1) or re-charge (dir -1) the points of a summoned / resummoned entry. Returns a note or ''. */
function undoSummon(e, source, dir) {
  if (e.extra === 'Summoned' && e.cost) {
    const I = S.mech.incursion;
    I.bank = Math.max(0, I.bank + dir * e.cost); I.summoned = Math.max(0, I.summoned - dir * e.cost);
    if (dir > 0) log(`Daemonic Incursion: summon of ${unitName(e.unit)} undone, ${e.cost} pts back to the bank and the pool`);
    return `${e.cost} pts back to the Incursion bank and pool`;
  }
  if (e.extra === 'Resummoned' && e.cost) {
    S.mech.ascendant.bank = Math.max(0, S.mech.ascendant.bank + dir * e.cost);
    if (source) { if (dir > 0) delete source.returned; else source.returned = e.uid; }
    if (dir > 0) log(`Cycle of Change: return of ${unitName(e.unit)} undone, ${e.cost} pts back to the bank`);
    return `${e.cost} pts back to the Ascendant bank`;
  }
  return '';
}
ACT['u-sheet'] = () => { const e = entryOf(UI.dlg); if (e) openDlg('sheet', { unit: e.unit, uid: e.uid, ru: e.ru, back: 'unit', backData: { uid: e.uid } }); };
ACT['ru-create'] = () => editE((e, u, l) => {
  const name = (UI.dlg.ruName || '').trim() || u.name;
  const ru = Core.newRU(u, name, { ally: l.owner === 'ally2' && l.game === 'g2' });
  rosterOf(l.owner).push(ru);
  e.ru = ru.id; UI.dlg.ruName = '';
  log(`${OWNER_NAME[l.owner]}: new roster unit "${name}" (${u.name})`);
});

// ------------------------------------------------------------------ datasheet
DLG.sheet = (d) => {
  const u = D.u.get(d.unit);
  const list = curList();
  const e = d.uid && list ? list.units.find((x) => x.uid === d.uid) : null;
  const rec = d.ru ? findRU(d.ru) : null;
  const ru = rec && rec.ru;
  const side = rec ? sideOfRU(rec.owner, ru) : Core.SIDE_OF_FACTION[u.fid];
  const caps = tablesFor(side).rules.caps;
  let W = Core.unitWeapons(u, e);
  // the crafted weapon always shows, even when the current wargear does not include it
  let craftedMissing = false;
  if (ru && ru.crafted && ru.crafted.weapon && !W.some((x) => x.w.name === ru.crafted.weapon && (!ru.crafted.type || x.w.type === ru.crafted.type))) {
    const cw = Core.unitWeapons(u, null).find((x) => x.w.name === ru.crafted.weapon && (!ru.crafted.type || x.w.type === ru.crafted.type));
    if (cw) { W = W.concat([{ w: cw.w, count: 0 }]); craftedMissing = !!e; }
  }
  const en = e ? Core.entryEnhancement(D, list, e) : null;
  const A = Core.applyBuffs(u, W, ru ? ru.buffs : [], ru ? ru.crafted : null, caps, en ? en.effects : null);
  const cell = (v, ch) => `<td class="${ch ? 'chg' : ''}">${esc(v == null || v === '' ? '–' : v)}</td>`;
  let h = `<div class="row wrap"><span class="tag ${u.epic ? 'gold' : ''}">${esc(u.role)}</span>${u.epic && u.role !== 'Epic Hero' ? '<span class="tag gold">Epic Hero</span>' : ''}<span class="tag">${esc(D.f[u.fid].name)}</span>${u.baseSize ? `<span class="tag">${esc(u.baseSize)}</span>` : ''}${u.legends ? '<span class="tag">Legends</span>' : ''}</div>`;
  if (ru) h += `<div class="rucard"><b class="disp">“${esc(ru.name)}”</b> · ${esc(plural(ru.kills, 'kill'))}${ru.status === 'dead' ? ' · <span class="bad">dead</span>' : ''}${ru.buffs.length ? `<ul class="bufflist">${ru.buffs.map((b) => `<li><b>${esc(b.name)}</b> <span class="muted small">(${esc(b.table)} ${esc(b.roll)}${b.game ? ', ' + esc(b.game) : ''})</span><br><span class="small">${esc(b.text || '')}</span></li>`).join('')}</ul>` : ''}${ru.crafted && ru.crafted.weapon ? `<div class="small buffline">⚒ Dark Vaults: ${esc(ru.crafted.weapon)}, Overload ${esc(Core.craftCost(ru.crafted.mods, ru.crafted.type))} (highlighted below)</div>` : ''}${craftedMissing ? '<div class="small warnc">The crafted weapon is not in this unit\'s current wargear.</div>' : ''}${A.notes.length ? `<div class="small warnc">${esc(A.notes.join('; '))}</div>` : ''}</div>`;
  h += `<div class="tbl"><table class="prof"><thead><tr><th></th><th>M</th><th>T</th><th>Sv</th><th>inv</th><th>W</th><th>Ld</th><th>OC</th></tr></thead><tbody>${A.profiles.map((p) => `<tr><th>${esc(p.name)}</th>${['M', 'T', 'Sv', 'inv', 'W', 'Ld', 'OC'].map((k) => cell(p.stats[k], p.changed[k])).join('')}</tr>`).join('')}</tbody></table></div>`;
  for (const cls of ['Ranged', 'Melee']) {
    const ws = A.weapons.filter((x) => (cls === 'Melee') === /melee/i.test(x.w.type));
    if (!ws.length) continue;
    h += `<div class="sub">${cls} weapons</div><div class="tbl"><table class="wpn"><thead><tr><th></th><th>Rng</th><th>A</th><th>${cls === 'Melee' ? 'WS' : 'BS'}</th><th>S</th><th>AP</th><th>D</th></tr></thead><tbody>${ws.map((x) => {
      const w = x.w; const sk = cls === 'Melee' ? 'WS' : 'BS';
      return `<tr class="${x.crafted ? 'crafted' : ''} ${x.enh ? 'enhw' : ''}"><th>${esc(w.name)}${x.crafted ? ' ⚒' : ''}${x.enh ? ' ★' : ''}${e && x.count ? ` <small class="muted">×${esc(x.count)}</small>` : ''}</th>${cell(w.Range)}${cell(w.A, x.changed.A)}${cell(w[sk], x.changed[sk])}${cell(w.S, x.changed.S)}${cell(w.AP, x.changed.AP)}${cell(w.D, x.changed.D)}</tr>${w.Keywords && w.Keywords !== '-' ? `<tr class="kw ${x.crafted ? 'crafted' : ''}"><td colspan="7" class="${x.changed.Keywords ? 'chg' : ''}">${esc(w.Keywords)}</td></tr>` : ''}`;
    }).join('')}</tbody></table></div>`;
  }
  const extraRules = A.rules.length ? A.rules : [];
  h += `<div class="sub">Abilities</div><div class="tags">${(u.core || []).concat(extraRules).map((c) => `<span class="tag ${extraRules.includes(c) ? 'buff' : ''}">${esc(c)}</span>`).join('')}</div>`;
  // an ability a detachment hands out (Shadow Legion's Gloam Rot...) is dimmed unless the list has that detachment
  const dets = list ? Core.listDetachments(D, list).map((x) => x.name) : null;
  h += u.abilities.map((a) => {
    const off = a.det && !(dets && dets.includes(a.det));
    return `<div class="abil${off ? ' detoff' : ''}"><b class="disp">${esc(a.name)}</b>${a.det ? ` <span class="tag">${esc(a.det)} only</span>` : ''}<div class="small rtext">${a.text}</div></div>`;
  }).join('');
  h += A.abilities.map((a) => `<div class="abil buffab"><b class="disp">✦ ${esc(a.name)}</b><div class="small">${esc(a.text)}</div></div>`).join('');
  if (en) h += `<div class="abil enhab"><b class="disp">★ Enhancement: ${esc(en.name)}</b> <span class="small muted">${esc(en.detachment)} · ${esc(en.pts)} pts</span><div class="small rtext">${en.text}</div>${(en.effects || []).length ? '<div class="small muted">Its changes are highlighted above.</div>' : ''}</div>`;
  // wargear abilities: only for the options the unit has (a datasheet opened from the unit list shows its defaults)
  const wab = [];
  for (const so of Core.selectedOptions(u, e || Core.newEntry(u))) if (so.op.ability && !wab.some((x) => x.name === so.op.name)) wab.push({ name: so.op.name, text: so.op.ability });
  if (wab.length) h += `<div class="sub">Wargear abilities${e ? '' : ' (default wargear)'}</div>` + wab.map((a) => `<div class="abil"><b class="disp">${esc(a.name)}</b><div class="small">${esc(a.text)}</div></div>`).join('');
  if (u.damaged) h += `<div class="abil dmg"><b class="disp">Damaged: ${esc(u.damaged.w)} wounds remaining</b><div class="small rtext">${u.damaged.text}</div></div>`;
  if ((u.leads || []).length || (u.leadsKw || []).length) h += `<div class="small"><b>Leader:</b> can lead ${esc(leadsText(u))}</div>`;
  if (u.transport) h += `<div class="small"><b>Transport:</b> ${esc(u.transport)}</div>`;
  h += stratSection(u, list && (e || d.add) ? list : null);
  h += `<div class="small muted"><b>Composition:</b> ${esc(u.composition || '')}</div><div class="small muted"><b>Keywords:</b> ${esc(u.keywords.join(', '))} · <b>Faction:</b> ${esc((u.factionKeywords || []).join(', '))}</div>`;
  if (/^https:\/\/wahapedia\.ru\//.test(u.link || '')) h += `<a class="btn small wl" href="${attr(u.link)}" target="_blank" rel="noopener">Wahapedia ↗</a>`;
  return { title: u.name, cls: 'sheet', body: h, foot: `${d.back ? '<button class="btn" data-act="dlg-back">Back</button>' : ''}<span class="grow"></span><button class="btn gold" data-act="close-dlg">Close</button>` };
};

/** Stratagem markup (shared with the detachment info dialog). */
function stratHtml(s) {
  return `<details class="strat"><summary><b class="disp">${esc(s.name)}</b> <span class="tag">${esc(s.cp)}CP</span> <span class="small muted">${esc(s.type || '')}</span></summary><div class="small rtext">${s.when ? `<p><b>When:</b> ${s.when}</p>` : ''}${s.target ? `<p><b>Target:</b> ${s.target}</p>` : ''}${s.effect ? `<p><b>Effect:</b> ${s.effect}</p>` : ''}${s.restrictions ? `<p><b>Restrictions:</b> ${s.restrictions}</p>` : ''}</div></details>`;
}
/** The stratagems this unit can be targeted with: the list's detachments (or, without a list, every detachment of its
 *  faction) and the core stratagems. Collapsed by default. */
function stratSection(u, list) {
  const S0 = Core.stratagemsFor(D, list, u);
  const n = S0.groups.reduce((a, g) => a + g.strats.length, 0) + S0.core.length;
  if (!n) return '';
  let h = `<details class="fold strats" data-dk="strats"><summary>${sect('Stratagems', `<span class="n">${n}</span>`)}</summary>`;
  if (!list) h += '<div class="small muted">Not in a list: every detachment is shown. Open the unit from a list to see only that list\'s detachments.</div>';
  for (const g of S0.groups) h += `<div class="rolehd">${esc(g.name)}</div>` + g.strats.map(stratHtml).join('');
  if (list && !S0.groups.length) h += `<div class="small muted">No stratagem of ${list.detachments.length ? 'the chosen detachments' : 'a chosen detachment (none chosen)'} targets this unit.</div>`;
  h += `<div class="rolehd">Core</div>` + S0.core.map(stratHtml).join('');
  return h + '</details>';
}

// ------------------------------------------------------------------ roster
function viewRoster(owner) {
  const rus = rosterOf(owner);
  let h = '';
  if (!rus.length) return `<div class="empty">No roster units yet. Link or create them in a list's unit editor, or from play mode when a unit scores a kill.</div>`;
  const alive = rus.filter((r) => r.status !== 'dead');
  const dead = rus.filter((r) => r.status === 'dead');
  if (alive.length) h += sect('Active', `<span class="n">${alive.length}</span>`) + alive.map((r) => ruCard(owner, r)).join('');
  if (dead.length) h += sect('Fallen', `<span class="n">${dead.length}</span>`) + dead.map((r) => ruCard(owner, r)).join('');
  return h;
}
function ruCard(owner, r) {
  const u = D.u.get(r.unit);
  const locked = Core.isLockedRU(r, u);
  const inLists = S.lists.filter((l) => l.units.some((e) => e.ru === r.id));
  const id = attr(r.id);
  const dead = r.status === 'dead';
  return `<div class="card rucard2 ${dead ? 'dead' : ''}" id="ru-${id}">
    <div class="row"><div class="grow"><b class="disp un">${esc(r.name)}</b><div class="small muted">${r.name !== (u && u.name) ? esc(u ? u.name : r.unit) : ''}${r.ally ? ' · game 2 ally' : ''}${inLists.length ? ' · in ' + inLists.map((l) => esc(l.name)).join(', ') : ''}</div></div>
      ${dead ? `<span class="tag bad">${locked ? 'never to return' : 'dead'}${r.diedIn ? ' · ' + esc(r.diedIn) : ''}</span>` : '<span class="tag ok">active</span>'}</div>
    <div class="row wrap">${stepper('ru-kills', plural(r.kills, 'kill'), `data-id="${id}"`)}<span class="small muted">table: ${esc(Core.tableType(u, r.faction))}</span></div>
    <div class="chips">${r.buffs.map((b, i) => `<span class="chip buffchip" title="${attr(b.text || '')}">✦ ${esc(b.name)}${b.game ? ` <small>${esc(b.game.toUpperCase())}</small>` : ''}<button data-act="ru-buff-del" data-id="${id}" data-i="${i}" aria-label="Remove ${attr(b.name)}">×</button></span>`).join('')}</div>
    ${r.crafted ? `<div class="small buffline">⚒ ${esc(r.crafted.weapon)}: Overload ${esc(Core.craftCost(r.crafted.mods, r.crafted.type))}</div>` : ''}
    <div class="row wrap acts"><button class="btn small" data-act="ru-addbuff" data-id="${id}">+ Buff</button>
      <button class="btn small" data-act="ru-roll" data-id="${id}" ${dead ? 'disabled' : ''}>${ICON.dice} Roll</button>
      ${dead || r.ally ? '' : `<button class="btn small" data-act="craft" data-id="${id}">⚒ Vaults (G3)</button>`}
      <button class="btn small" data-act="ru-sheet" data-id="${id}">Datasheet</button>
      <button class="btn small" data-act="ru-rename" data-id="${id}" aria-label="Rename">${ICON.edit}</button>
      ${dead ? `<button class="btn small" data-act="ru-revive" data-id="${id}">Revive</button>` : `<button class="btn small danger" data-act="ru-dead" data-id="${id}">Mark dead</button>`}</div></div>`;
}
ACT['ru-kills'] = (el) => { const r = findRU(el.dataset.id).ru; r.kills = Math.max(0, r.kills + +el.dataset.d); save(); render(); };
ACT['ru-buff-del'] = (el) => {
  const r = findRU(el.dataset.id).ru; const b = r.buffs[+el.dataset.i];
  confirmDlg('Remove buff?', `<p>Remove <b>${esc(b.name)}</b> from ${esc(r.name)}? Use this to fix a mistake.</p>`, 'Remove', () => { r.buffs.splice(+el.dataset.i, 1); log(`${r.name}: ${b.name} removed`); }, true);
};
ACT['ru-roll'] = (el) => { buffSetRU('play', el.dataset.id); openDlg('buffroll', {}); };
ACT['ru-sheet'] = (el) => { const r = findRU(el.dataset.id).ru; openDlg('sheet', { unit: r.unit, ru: r.id }); };
ACT['ru-rename'] = (el) => { const r = findRU(el.dataset.id).ru; openDlg('rename', { id: r.id, name: r.name }); };
DLG.rename = (d) => ({ title: 'Rename', body: `<input data-inp="dlg-f" data-f="name" value="${attr(d.name)}">`, foot: '<button class="btn ghost" data-act="close-dlg">Cancel</button><button class="btn gold" data-act="rename-ok">Save</button>' });
ACT['rename-ok'] = () => { const r = findRU(UI.dlg.id).ru; const n = (UI.dlg.name || '').trim(); if (n) { log(`"${r.name}" renamed to "${n}"`); r.name = n; } closeDlg(); save(); };
ACT['ru-dead'] = (el) => openDlg('kill', { id: el.dataset.id, game: curGameId() });
DLG.kill = (d) => {
  const r = findRU(d.id).ru; const u = D.u.get(r.unit);
  const lock = (u && u.epic) || r.buffs.length;
  return { title: `Mark ${r.name} dead`, body: `<label class="fld"><span>Fell in</span>${seg('kill-game', ['g1', 'g2', 'g3'].map((g) => [g, GAME_NAME[g]]), d.game)}</label>${lock ? `<div class="note bad">${u && u.epic ? 'An Epic Hero' : 'A decorated unit'} that dies <b>never returns</b>: it goes on the memorial wall.</div>` : '<div class="note">It has no buffs, so a new roster unit of the same datasheet can be raised later.</div>'}`,
    foot: '<button class="btn ghost" data-act="close-dlg">Cancel</button><button class="btn danger" data-act="kill-ok">Mark dead</button>' };
};
ACT['kill-game'] = (el) => { UI.dlg.game = el.dataset.v; render(); };
ACT['kill-ok'] = () => { const r = findRU(UI.dlg.id).ru; r.status = 'dead'; r.diedIn = UI.dlg.game; log(`${r.name} (${unitName(r.unit)}) fell in ${GAME_NAME[r.diedIn]}`); closeDlg(); save(); };
ACT['ru-revive'] = (el) => {
  const r = findRU(el.dataset.id).ru;
  confirmDlg('Revive?', `<p>Undo the death of <b>${esc(r.name)}</b>?</p>`, 'Revive', () => { r.status = 'active'; r.diedIn = null; log(`${r.name}: death undone`); });
};
ACT['ru-addbuff'] = (el) => { const rec = findRU(el.dataset.id); openDlg('addbuff', { id: rec.ru.id, table: Core.tableType(D.u.get(rec.ru.unit), rec.ru.faction), roll: 1, game: curGameId() }); };
DLG.addbuff = (d) => {
  const rec = findRU(d.id); const side = sideOfRU(rec.owner, rec.ru);
  const tb = tablesFor(side);
  return { title: 'Add a buff by hand', body: `<div class="small muted">${esc(tb.name)} · ${esc(rec.ru.name)}</div>
    <div class="chips">${Object.keys(tb.tables).map((t) => `<button class="chip ${t === d.table ? 'on' : ''}" data-act="ab-table" data-v="${attr(t)}">${esc(t)}</button>`).join('')}</div>
    <div class="col">${tb.tables[d.table].map((e) => `<button class="opt ${e.roll === d.roll ? 'on' : ''}" data-act="ab-roll" data-v="${attr(e.roll)}">${die(e.roll)}<span class="grow"><b>${esc(e.name)}</b><br><span class="small muted">${esc(e.text)}</span></span></button>`).join('')}</div>
    <label class="fld"><span>Gained in</span>${seg('ab-game', ['g1', 'g2', 'g3'].map((g) => [g, GAME_NAME[g]]), d.game)}</label>`,
    foot: '<button class="btn ghost" data-act="close-dlg">Cancel</button><button class="btn gold" data-act="ab-ok">Add</button>' };
};
ACT['ab-table'] = (el) => { UI.dlg.table = el.dataset.v; render(); };
ACT['ab-roll'] = (el) => { UI.dlg.roll = +el.dataset.v; render(); };
ACT['ab-game'] = (el) => { UI.dlg.game = el.dataset.v; render(); };
ACT['ab-ok'] = () => {
  const d = UI.dlg; const rec = findRU(d.id); const tb = tablesFor(sideOfRU(rec.owner, rec.ru));
  const e = tb.tables[d.table].find((x) => x.roll === d.roll);
  rec.ru.buffs.push({ table: d.table, roll: e.roll, name: e.name, effect: e.effect, text: e.text, game: d.game, manual: true });
  log(`${rec.ru.name} gains ${e.name} (added by hand)`);
  closeDlg(); save();
};
DLG.buffroll = () => ({ title: 'Roll for the kill', body: buffRoller('play'), foot: '<button class="btn gold" data-act="close-dlg">Done</button>' });

// ------------------------------------------------------------------ play mode
function viewPlay(list) {
  const p = Core.listPoints(D, list);
  const each = Core.entryPoints(D, list);
  let onT = 0, res = 0, dead = 0;
  list.units.forEach((e, i) => { if (e.destroyed) dead += each[i]; else if (e.onTable) onT += each[i]; else res += each[i]; });
  let h = `<div class="lhead"><div class="row"><button class="iconbtn" data-act="play-back" aria-label="Back">${ICON.back}</button><div class="grow"><h1 class="disp">${esc(list.name)}</h1><div class="small muted">Play mode · ${esc(GAME_NAME[list.game])}</div></div><span class="pts">${fmt(p.total + p.extra)}</span></div>
    <div class="meters"><div class="meter"><small>On table</small><b>${fmt(onT)}</b></div><div class="meter"><small>Reserve</small><b>${fmt(res)}</b></div><div class="meter"><small>Destroyed</small><b>${fmt(dead)}</b></div></div></div>`;
  // attached units together: each bodyguard with its leaders above it, in one frame
  const idx = new Map(list.units.map((e, i) => [e, i]));
  const done = new Set();
  for (const e of list.units) {
    if (done.has(e)) continue;
    const bg = e.leader ? list.units.find((x) => x.uid === e.leader) : e;
    const grp = bg ? Core.attachedGroup(list, bg) : [e];
    if (grp.length > 1) {
      grp.forEach((x) => done.add(x));
      h += `<div class="pgroup"><div class="pglabel">Attached unit</div>${grp.map((x) => playCard(list, x, each[idx.get(x)])).join('')}</div>`;
    } else { done.add(e); h += playCard(list, e, each[idx.get(e)]); }
  }
  return h;
}
/** One play-mode card: the whole card opens the datasheet; status dropdown + kill button inside. */
function playCard(list, e, pts) {
  const u = D.u.get(e.unit);
  const rec = e.ru && findRU(e.ru);
  const st = e.destroyed ? 'dead' : e.onTable ? 'table' : 'res';
  const uidA = attr(e.uid);
  return `<div class="card pcard ${st}" id="p-${uidA}" data-act="play-sheet" data-u="${uidA}" role="button" tabindex="0" aria-label="${attr((u ? u.name : e.unit) + ' datasheet')}">
    <div class="row"><div class="grow"><b class="disp un">${esc(u ? u.name : e.unit)}${e.size > 1 ? ` <small>×${esc(e.size)}</small>` : ''}</b>${ruLine(rec, u, true)}</div>${e.enh ? `<span class="tag gold">★ ${esc(e.enh)}</span>` : ''}<span class="pts">${esc(pts)}</span></div>
    ${u ? defLine(list, e, rec) : ''}
    ${rec && rec.ru.buffs.length ? `<div class="small buffline">✦ ${rec.ru.buffs.map((b) => esc(b.name)).join(' · ')}</div>` : ''}
    <div class="row wrap pacts"><select class="pst" data-inp="play-st" data-u="${uidA}" aria-label="Status">${[['table', 'On table'], ['res', 'Reserve'], ['dead', 'Destroyed']].map(([v, l]) => `<option value="${v}" ${v === st ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <button class="btn small gold" data-act="play-kill" data-u="${uidA}" ${e.destroyed ? 'disabled' : ''}>${ICON.skull} Destroyed an enemy</button></div></div>`;
}
/** Movement + defensive profile: M 8" · T 7 · W 5 · 2+ 4++ 5* and tags such as -1D ranged, -1W if S>T. */
function defLine(list, e, rec) {
  const ru = rec && rec.ru;
  const side = rec ? sideOfRU(rec.owner, ru) : Core.sideOfOwner(list.owner, e.faction) || 'T';
  const d = Core.defence(D, list, e, ru, tablesFor(side).rules.caps);
  const ps = d.profiles.filter((p, i) => i === 0 || ['M', 'T', 'W', 'Sv', 'inv'].some((k) => p[k] !== d.profiles[0][k]));
  const c = (p, k, lab) => `<span class="dstat ${p.changed[k] ? 'chg' : ''}"><small>${lab}</small>${esc(p[k] || '–')}</span>`;
  const chip = (p, x) => {
    const chg = (x === p.Sv && p.changed.Sv) || (/^\d\+\+$/.test(x) && p.changed.inv);
    return `<b class="${chg ? 'chg' : ''}">${esc(x)}</b>`;
  };
  const rows = ps.map((p) => `<div class="defl">${ps.length > 1 ? `<span class="dname">${esc(p.name)}</span>` : ''}${c(p, 'M', 'M')}${c(p, 'T', 'T')}${c(p, 'W', 'W')}<span class="saves">${Core.saveChips(d, p).map((x) => chip(p, x)).join('')}</span></div>`).join('');
  const tags = d.tags.length ? `<div class="deftags">${d.tags.map((t) => `<span class="tag def" title="${attr(t.src || '')}">${esc(t.t)}</span>`).join('')}</div>` : '';
  return rows + tags;
}
ACT['play-back'] = () => { UI.army.view = 'list'; save(); render(); };
ACT['play-sheet'] = (el) => { const e = curList().units.find((x) => x.uid === el.dataset.u); if (e) openDlg('sheet', { unit: e.unit, uid: e.uid, ru: e.ru }); };
/** Status dropdown. On table <-> reserve moves the whole attached unit (except members already destroyed). */
function setPlayStatus(uidv, v) {
  const l = curList(); const e = l && l.units.find((x) => x.uid === uidv);
  if (!e) return;
  if (v === 'dead') markDestroyed(l, e, true);
  else {
    if (e.destroyed) markDestroyed(l, e, false);
    for (const x of Core.attachedGroup(l, e)) if (x === e || !x.destroyed) x.onTable = v === 'table';
  }
  save(); render();
}
function ensureRU(list, e) {
  let rec = e.ru && findRU(e.ru);
  if (rec) return rec.ru;
  const u = D.u.get(e.unit);
  const ru = Core.newRU(u, u.name, { ally: list.owner === 'ally2' && list.game === 'g2' });
  rosterOf(list.owner).push(ru);
  e.ru = ru.id;
  return ru;
}
/** Mark a list unit destroyed (or undo it), updating its roster unit and showing the "lost forever" notice. */
function markDestroyed(list, e, on, reason) {
  const u = D.u.get(e.unit);
  if (on) {
    if (e.destroyed) return;
    e.destroyed = true; e.onTable = false;
    let ru = e.ru && findRU(e.ru) ? findRU(e.ru).ru : null;
    if (!ru && u && u.epic) ru = ensureRU(list, e);
    if (ru) { ru.status = 'dead'; ru.diedIn = list.game; }
    log(`${GAME_NAME[list.game]}: ${ru ? ru.name : u.name} destroyed${reason ? ' (' + reason + ')' : ''}`);
    if (ru && Core.isLockedRU(ru, u)) {
      const names = UI.dlg && UI.dlg.kind === 'lost' ? UI.dlg.names : [];
      names.push({ name: ru.name, unit: u.name, epic: u.epic, buffs: ru.buffs.map((b) => b.name) });
      UI.dlg = { kind: 'lost', names };
    }
  } else {
    e.destroyed = false; e.onTable = true;
    const rec = e.ru && findRU(e.ru);
    if (rec && rec.ru.status === 'dead' && rec.ru.diedIn === list.game) { rec.ru.status = 'active'; rec.ru.diedIn = null; log(`${rec.ru.name}: back in the fight (destroyed undone)`); }
  }
}
DLG.lost = (d) => ({
  title: 'Lost forever',
  body: d.names.map((n) => `<div class="stone"><b class="disp">${esc(n.name)}</b><div class="small muted">${esc(n.unit)}${n.epic ? ' · Epic Hero' : ''}</div>${n.buffs.length ? `<div class="small buffline">✦ ${n.buffs.map(esc).join(' · ')}</div>` : ''}<div class="never">never to return</div></div>`).join('') +
    '<p class="small">It goes on the memorial wall and can never be taken again in this campaign.</p>',
  foot: '<button class="btn gold" data-act="close-dlg">So it is written</button>',
});
/** "Destroyed an enemy": nothing is recorded until the roll is made (or "count the kill only" is chosen). */
ACT['play-kill'] = (el) => {
  const l = curList(); const e = l && l.units.find((x) => x.uid === el.dataset.u);
  if (!e) return;
  const rec = e.ru && findRU(e.ru);
  const u = D.u.get(e.unit);
  const ally = rec ? rec.ru.ally : l.owner === 'ally2' && l.game === 'g2';
  if (ally && l.game !== 'g2') {
    const ru = ensureRU(l, e); ru.kills++;
    log(`${GAME_NAME[l.game]}: ${ru.name} destroyed an enemy unit (${plural(ru.kills, 'kill')})`);
    save(); render(); toast('Kill counted. Game 2 allies only gain buffs in game 2.'); return;
  }
  buffSetRU('play', rec ? rec.ru.id : '');
  const b = buffState('play');
  b.kill = { list: l.id, uid: e.uid };
  b.side = Core.sideOfOwner(l.owner, e.faction) || 'T';
  b.type = Core.tableType(u, e.faction);
  b.game = l.game;
  openDlg('buffroll', {});
};

// ------------------------------------------------------------------ Dark Vaults (game 3)
function vaultsSection(list) {
  const rows = list.units.filter((e) => !e.extra && !e.destroyed);
  return sect('The Dark Vaults (game 3)') + `<div class="card pad"><div class="small muted">Before game 3, any unit can craft one weapon. It gains Overload X, X = the cost.</div>${rows.map((e) => {
    const rec = e.ru && findRU(e.ru);
    const c = rec && rec.ru.crafted;
    return `<div class="rrow"><span class="grow">${esc(entryLabel(list, e))}${c ? `<br><span class="small buffline">⚒ ${esc(c.weapon)} · Overload ${esc(Core.craftCost(c.mods, c.type))}</span>` : ''}</span><button class="btn small" data-act="craft-e" data-u="${attr(e.uid)}">${c ? 'Edit' : 'Craft'}</button></div>`;
  }).join('')}</div>`;
}
ACT['craft-e'] = (el) => { const l = curList(); const e = l.units.find((x) => x.uid === el.dataset.u); const ru = ensureRU(l, e); save(); openCraft(ru.id, l.id, e.uid); };
ACT.craft = (el) => openCraft(el.dataset.id);
function openCraft(id, listId, euid) {
  const r = findRU(id).ru;
  const c = r.crafted ? JSON.parse(JSON.stringify(r.crafted)) : { weapon: '', type: '', mods: { A: 0, S: 0, AP: 0, D: 0, lethal: false, sustained: 0, dev: false, twin: false, torrent: false } };
  openDlg('craft', { id, c, list: listId || null, euid: euid || null });
}
DLG.craft = (d) => {
  const rec = findRU(d.id); const r = rec.ru; const u = D.u.get(r.unit);
  // the weapons this unit actually carries in the list it was opened from (else every weapon of the datasheet)
  const l = d.list && listById(d.list);
  const ent = l && l.units.find((x) => x.uid === d.euid);
  const ws = Core.unitWeapons(u, ent || null).filter((x) => !ent || x.count > 0);
  const c = d.c;
  if (c.weapon && !ws.some((x) => x.w.name === c.weapon && x.w.type === c.type)) {
    const old = Core.unitWeapons(u, null).find((x) => x.w.name === c.weapon && x.w.type === c.type);
    if (old) ws.push(old);
  }
  const w = ws.find((x) => x.w.name === c.weapon && x.w.type === c.type);
  const melee = w && /melee/i.test(w.w.type);
  const cost = Core.craftCost(c.mods, c.type);
  const opts = CT.tables.crafting.options;
  let prev = '';
  if (w) {
    const A = Core.applyBuffs(u, [w], r.buffs, Object.assign({}, c), tablesFor(sideOfRU(rec.owner, r)).rules.caps);
    const x = A.weapons[0]; const sk = melee ? 'WS' : 'BS';
    const cell = (k) => `<td class="${x.changed[k] ? 'chg' : ''}">${esc(x.w[k])}</td>`;
    const kws = Core.kwList(w.w.Keywords);
    const dupKw = [['lethal', 'Lethal Hits'], ['dev', 'Devastating Wounds'], ['twin', 'Twin-linked'], ['torrent', 'Torrent']].filter(([k, n]) => c.mods[k] && kws.some((q) => q.toLowerCase() === n.toLowerCase())).map(([, n]) => n);
    prev = `<div class="tbl"><table class="wpn"><thead><tr><th></th><th>Rng</th><th>A</th><th>${sk}</th><th>S</th><th>AP</th><th>D</th></tr></thead><tbody><tr class="crafted"><th>${esc(x.w.name)} ⚒</th><td>${esc(x.w.Range)}</td>${cell('A')}${cell(sk)}${cell('S')}${cell('AP')}${cell('D')}</tr><tr class="kw"><td colspan="7" class="chg">${esc(x.w.Keywords)}</td></tr></tbody></table></div>
      ${dupKw.length ? `<div class="note warn">The weapon already has ${esc(dupKw.join(', '))}: paying for it again adds nothing.</div>` : ''}`;
  }
  const step = (o) => `<div class="vrow"><span class="grow">${esc(o.label)} <span class="muted small">${esc(o.cost)}${o.perX ? '/X' : ''}</span></span>${stepper('cr-step', c.mods[o.id] || 0, `data-k="${attr(o.id)}"`)}</div>`;
  const tog = (o) => `<button class="chip ${c.mods[o.id] ? 'on' : ''}" data-act="cr-tog" data-k="${attr(o.id)}" ${o.rangedOnly && melee ? 'disabled' : ''}>${esc(o.label)} <small>${esc(o.cost)}</small></button>`;
  return {
    title: `Dark Vaults · ${r.name}`, cls: 'sheet',
    body: `<div class="small muted">${esc(u.name)} · game 3. One weapon profile, every model equipped with it.</div>
      <label class="fld"><span>Weapon</span><select data-inp="cr-weapon"><option value="">— choose —</option>${ws.map((x) => `<option value="${attr(x.w.name + '|' + x.w.type)}" ${x === w ? 'selected' : ''}>${esc(x.w.name)} (${/melee/i.test(x.w.type) ? 'melee' : 'ranged'})</option>`).join('')}</select></label>
      ${c.mods.sustained && w && /sustained hits/i.test(w.w.Keywords || '') ? '<div class="small muted">The weapon already has Sustained Hits: the crafted X is added to it (they stack).</div>' : ''}
      ${w ? opts.filter((o) => o.repeat).map(step).join('') + `<div class="chips">${opts.filter((o) => !o.repeat).map(tog).join('')}</div>` : ''}
      <div class="overload"><span class="disp">Overload</span><b>${esc(cost)}</b></div>${prev}
      <div class="small muted">${esc(CT.tables.crafting.overload)}</div>`,
    foot: `${r.crafted ? '<button class="btn danger" data-act="cr-clear">Remove</button>' : ''}<span class="grow"></span><button class="btn ghost" data-act="close-dlg">Cancel</button><button class="btn gold" data-act="cr-save" ${w ? '' : 'disabled'}>Save</button>`,
  };
};
ACT['cr-step'] = (el) => { const m = UI.dlg.c.mods; const k = el.dataset.k; m[k] = Math.max(0, Math.min(6, (m[k] || 0) + +el.dataset.d)); render(); };
ACT['cr-tog'] = (el) => { const m = UI.dlg.c.mods; m[el.dataset.k] = !m[el.dataset.k]; render(); };
ACT['cr-save'] = () => {
  const r = findRU(UI.dlg.id).ru; const c = UI.dlg.c;
  if (/melee/i.test(c.type)) c.mods.torrent = false;
  c.overload = Core.craftCost(c.mods, c.type);
  r.crafted = c;
  log(`Dark Vaults: ${r.name} crafts ${c.weapon} (Overload ${c.overload})`);
  closeDlg(); save();
};
ACT['cr-clear'] = () => { const r = findRU(UI.dlg.id).ru; r.crafted = null; log(`Dark Vaults: ${r.name}'s crafted weapon removed`); closeDlg(); save(); };

/* ---- main.js ---- */
/* Shell: render loop, event delegation, menu pages, import/export, service worker, start-up. */
'use strict';

const SCROLL = new Map();
const OPEN = new Map(); // details data-dk -> open?

function applyTheme() {
  const t = (S && S.settings.theme) || 'dark';
  if (t === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.content = getComputedStyle(document.documentElement).getPropertyValue('--panel').trim() || '#0c2a4a';
}
function mainKey() {
  if (UI.tab === 'army') return `army:${UI.army.owner}:${UI.army.view}:${UI.army.list || ''}`;
  if (UI.tab === 'mech') return 'mech:' + selMission().id;
  return 'story';
}
function topBar() {
  return `<header class="top"><div class="brand"><span class="sig">${SIGIL}</span><span><b>The Second Burning</b><small>of Prospero <i class="ver">v${esc(APP_VERSION)}</i></small></span></div>
    <button class="iconbtn" data-act="menu" aria-label="Menu">${ICON.menu}</button></header>`;
}
const SIGIL = '<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="29" fill="none" stroke="currentColor" stroke-width="2.5" opacity=".5"/><path d="M32 6v52" stroke="#c9a227" stroke-width="3"/><path d="M32 6l-4 8h8z" fill="#c9a227"/><path d="M17 32c4-7 9-10 15-10s11 3 15 10c-4 7-9 10-15 10s-11-3-15-10z" fill="none" stroke="#3d8fd6" stroke-width="3"/><circle cx="32" cy="32" r="4.5" fill="#3d8fd6"/></svg>';
function tabBar() {
  const t = (id, icon, label) => `<button class="${UI.tab === id ? 'on' : ''}" data-act="tab" data-v="${id}">${icon}<span>${label}</span></button>`;
  return `<nav class="tabs">${t('story', ICON.book, 'Story')}${t('mech', ICON.dice, 'Mechanics')}${t('army', ICON.shield, 'Army')}</nav>`;
}
function dialogHtml() {
  const d = UI.dlg;
  if (!d || !DLG[d.kind]) return '';
  let r;
  try { r = DLG[d.kind](d); } catch (e) { console.error(e); r = { title: 'Error', body: `<div class="note bad">${esc(e.message)}</div>` }; }
  return `<div class="ov" data-act="ov-bg"><div class="dlg ${r.cls || ''}" role="dialog" aria-label="${attr(r.title)}">
    <div class="dlg-h"><h3 class="disp">${esc(r.title)}</h3><button class="iconbtn" data-act="close-dlg" aria-label="Close">${ICON.close}</button></div>
    <div class="dlg-b" data-sk="dlg:${attr(d.kind)}:${attr(d.uid || d.id || d.unit || '')}">${r.body}</div>${r.foot ? `<div class="dlg-f">${r.foot}</div>` : ''}</div></div>`;
}
function render() {
  if (!D || !CT) return;
  // remember scroll positions, folds (however they were toggled: tap, keyboard or script) + focused input
  $app.querySelectorAll('[data-sk]').forEach((el) => SCROLL.set(el.dataset.sk, el.scrollTop));
  $app.querySelectorAll('details[data-dk]').forEach((d) => { if (d.open === (d.dataset.open0 === '1')) OPEN.delete(d.dataset.dk); else OPEN.set(d.dataset.dk, d.open); });
  const ae = document.activeElement;
  let focus = null;
  if (ae && ae.dataset && ae.dataset.inp && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) {
    focus = { sel: `[data-inp="${ae.dataset.inp}"]${ae.dataset.f ? `[data-f="${ae.dataset.f}"]` : ''}`, s: ae.selectionStart, e: ae.selectionEnd };
  }
  applyTheme();
  let view = '';
  try {
    view = UI.tab === 'army' ? viewArmy() : UI.tab === 'mech' ? viewMech() : viewStory();
  } catch (e) { console.error(e); view = `<div class="note bad">Something went wrong: ${esc(e.message)}</div>`; }
  const key = mainKey();
  $app.innerHTML = topBar() + `<main class="scroll tab-${UI.tab}" data-sk="${attr(key)}"><div class="page">${view}</div></main>` + tabBar() + dialogHtml();
  document.body.classList.toggle('has-dlg', !!UI.dlg);
  // restore
  $app.querySelectorAll('details[data-dk]').forEach((d) => { const k = d.dataset.dk; d.dataset.open0 = d.open ? '1' : ''; if (OPEN.has(k)) d.open = OPEN.get(k); });
  $app.querySelectorAll('[data-sk]').forEach((el) => {
    const k = el.dataset.sk;
    if ((T.top && el.tagName === 'MAIN') || (T.dlgTop && k.startsWith('dlg:'))) { el.scrollTop = 0; return; }
    if (SCROLL.has(k)) el.scrollTop = SCROLL.get(k);
  });
  T.top = false; T.dlgTop = false;
  if (focus) { const el = $app.querySelector(focus.sel); if (el) { el.focus(); try { el.setSelectionRange(focus.s, focus.e); } catch (e) { /* number inputs */ } } }
}

// ------------------------------------------------------------------ events
document.addEventListener('click', (ev) => {
  const ter = ev.target.closest && ev.target.closest('.ter');
  if (ter) {
    const box = ter.closest('[data-map]');
    if (box) { box.querySelectorAll('.ter.sel').forEach((x) => x.classList.remove('sel')); ter.classList.add('sel'); terrainInfo(box.dataset.map, +ter.dataset.i); return; }
  }
  const el = ev.target.closest('[data-act]');
  if (!el || el.disabled) return;
  // a form control inside a clickable card (play mode's status dropdown) works on its own
  const ctl = ev.target.closest('select, input, textarea, label');
  if (ctl && ctl !== el && el.contains(ctl)) return;
  const act = el.dataset.act;
  if (act === 'ov-bg') { if (ev.target === el) closeDlg(); return; }
  const fn = ACT[act];
  if (!fn) { console.warn('no action', act); return; }
  if (el.tagName === 'A') return;
  ev.preventDefault();
  try { fn(el, ev); } catch (e) { console.error(e); toast('Error: ' + e.message, 5000); }
});
const INP = {};
function onInput(ev, isChange) {
  const el = ev.target;
  const k = el.dataset && el.dataset.inp;
  if (!k || !INP[k]) return;
  const v = el.type === 'checkbox' ? el.checked : el.value;
  INP[k](el, v, isChange);
}
document.addEventListener('input', (ev) => onInput(ev, false));
document.addEventListener('change', (ev) => onInput(ev, true));
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && UI.dlg) closeDlg();
  // a div with role=button (play-mode card) answers Enter / Space like a button
  const t = ev.target;
  if ((ev.key === 'Enter' || ev.key === ' ') && t && t.getAttribute && t.getAttribute('role') === 'button' && t.dataset && t.dataset.act && ACT[t.dataset.act]) {
    ev.preventDefault();
    ACT[t.dataset.act](t, ev);
  }
});
window.addEventListener('beforeunload', () => S && save(true));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && S) save(true); });

INP.note = (el, v) => { S.campaign.notes[el.dataset.g] = v; save(); };
INP['play-st'] = (el, v, ch) => { if (ch) setPlayStatus(el.dataset.u, v); };
INP['buff-ru'] = (el, v, ch) => { if (ch) { buffSetRU(el.dataset.k, v); render(); } };
INP['lot-list'] = (el, v, ch) => { if (ch) { T.lot.list = v; T.lot.sel = {}; T.lot.res = null; render(); } };
INP['lot-sel'] = (el, v) => { T.lot.sel[el.dataset.u] = v; };
INP['inc-unit'] = (el, v, ch) => { if (ch) { T.inc.unit = v; T.inc.size = 0; render(); } };
INP['ov-ru'] = (el, v, ch) => { if (ch) { T.ov.ru = v; T.ov.res = null; render(); } };
INP['dlg-f'] = (el, v, ch) => {
  if (!UI.dlg) return;
  UI.dlg[el.dataset.f] = el.dataset.num ? (v === '' ? null : +v) : v;
  if (el.dataset.f === 'name') UI.dlg.autoName = false;
  if (ch && el.dataset.num) render();
};
INP['nl-mission'] = (el, v, ch) => { if (ch) { UI.dlg.mission = v; newListPresets(UI.dlg, UI.dlg.owner === 'ally2'); render(); } };
INP['list-f'] = (el, v, ch) => {
  const l = listById(el.dataset.id);
  if (!l) return;
  if (el.dataset.num) l[el.dataset.f] = v === '' ? null : +v; else l[el.dataset.f] = v;
  save();
  if (ch) render();
};
INP['army-q'] = (el, v) => { UI.army.q = v; render(); };
INP['u-leader'] = (el, v, ch) => { if (ch) editE((e) => { e.leader = v || null; }); };
INP['ru-link'] = (el, v, ch) => { if (ch) editE((e) => { e.ru = v || null; }); };
INP['cr-weapon'] = (el, v, ch) => { if (!ch) return; const i = v.lastIndexOf('|'); UI.dlg.c.weapon = i > 0 ? v.slice(0, i) : ''; UI.dlg.c.type = i > 0 ? v.slice(i + 1) : ''; render(); };
INP['imp-file'] = (el) => { const f = el.files && el.files[0]; if (f) f.text().then((t) => tryImport(t)); };
INP['imp-text'] = (el, v) => { if (UI.dlg) UI.dlg.text = v; };
INP['set-legends'] = (el, v) => { S.settings.legends = v; save(); render(); };

ACT.tab = (el) => { UI.tab = el.dataset.v; if (UI.tab === 'army' && UI.army.view === 'play' && !curList()) UI.army.view = 'lists'; save(); render(); };

// ------------------------------------------------------------------ menu pages
ACT.menu = () => openDlg('menu', {});
DLG.menu = () => ({
  title: 'Menu',
  body: `<div class="col menu">${[['settings', 'Settings'], ['data', 'Export / Import'], ['credits', 'Art credits'], ['about', 'About & sources']].map(([k, l]) => `<button class="opt" data-act="open-page" data-v="${k}"><span class="grow disp">${l}</span>›</button>`).join('')}</div>`,
});
ACT['open-page'] = (el) => openDlg(el.dataset.v, {});
DLG.settings = () => ({
  title: 'Settings',
  body: `<label class="fld"><span>Theme</span>${seg('set-theme', [['dark', 'Dark'], ['light', 'Light'], ['auto', 'System']], S.settings.theme)}</label>
    <label class="check"><input type="checkbox" data-inp="set-legends" ${S.settings.legends ? 'checked' : ''}><span>Show Legends datasheets</span></label>
    <div class="sub">Campaign</div>
    <div class="col"><button class="btn" data-act="reset-campaign">Restart the campaign (keep lists)</button><button class="btn danger" data-act="reset-all">Erase everything</button></div>
    <div class="small muted">Everything is saved on this device. Use Export / Import to back it up or move it to another phone.</div>`,
  foot: '<button class="btn gold" data-act="close-dlg">Done</button>',
});
ACT['set-theme'] = (el) => { S.settings.theme = el.dataset.v; save(); render(); };
ACT['reset-campaign'] = () => confirmDlg('Restart the campaign?', '<p>Results, twists, notes, the log, the dice helpers and all roster units (with their buffs and deaths) are cleared. Lists are kept but unlinked from roster units.</p>', 'Restart', () => {
  const fresh = Core.emptyState();
  S.campaign = fresh.campaign; S.rosters = fresh.rosters; S.mech = fresh.mech;
  for (const l of S.lists) for (const e of l.units) { e.ru = null; e.destroyed = false; e.onTable = !e.reserve; }
  for (const l of S.lists) l.units = l.units.filter((e) => !e.extra);
  log('Campaign restarted');
}, true);
ACT['reset-all'] = () => confirmDlg('Erase everything?', '<p>All lists, rosters and campaign progress on this device are deleted. This cannot be undone.</p>', 'Erase', () => {
  const th = S.settings.theme;
  S = Core.emptyState(); S.settings.theme = th;
  UI.army = { owner: 'custodes', view: 'lists', list: null, q: '', sub: 'lists' };
}, true);

DLG.data = (d) => ({
  title: 'Export / Import',
  body: `<div class="sub">Back up</div><div class="col"><button class="btn" data-act="exp-json">Download state (.json)</button><button class="btn gold" data-act="exp-link">Make a share link</button></div>
    ${d.link ? `<div class="sharelink"><textarea readonly rows="3">${esc(d.link)}</textarea><div class="row"><span class="small muted grow">${fmt(d.link.length)} characters${d.zip ? ', compressed' : ''}</span><button class="btn small" data-act="copy-link">${ICON.copy} Copy</button></div></div>` : ''}
    <div class="sub">Restore</div>
    <label class="btn filebtn">Upload a .json file<input type="file" accept=".json,application/json" data-inp="imp-file"></label>
    <textarea rows="3" data-inp="imp-text" placeholder="…or paste a share link, code or JSON">${esc(d.text || '')}</textarea>
    <button class="btn" data-act="imp-text">Import pasted text</button>
    <div class="small muted">Importing replaces everything on this device (you are asked first).</div>`,
  foot: '<button class="btn gold" data-act="close-dlg">Done</button>',
});
ACT['exp-json'] = () => download(`second-burning-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(S, null, 1));
ACT['exp-link'] = async () => {
  const code = await encodeState(S);
  UI.dlg.link = location.origin + location.pathname + '#import=' + code;
  UI.dlg.zip = code[0] === 'z';
  render();
};
ACT['copy-link'] = () => copyText(UI.dlg.link);
ACT['imp-text'] = () => tryImport((UI.dlg && UI.dlg.text) || '');

async function encodeState(s) {
  const bytes = new TextEncoder().encode(JSON.stringify(s));
  if (typeof CompressionStream !== 'undefined') {
    try {
      const out = await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer();
      return 'z' + Core.toB64url(new Uint8Array(out));
    } catch (e) { /* fall through */ }
  }
  return 'j' + Core.toB64url(bytes);
}
async function decodeState(code) {
  code = code.trim();
  const m = code.match(/#import=([A-Za-z0-9_-]+)/);
  if (m) code = m[1];
  if (code.startsWith('{')) return JSON.parse(code);
  if (!/^[zj][A-Za-z0-9_-]+$/.test(code)) throw new Error('not a share code');
  const kind = code[0];
  const bytes = Core.fromB64url(code.slice(1));
  if (kind === 'z') {
    if (typeof DecompressionStream === 'undefined') throw new Error('this browser cannot read compressed codes');
    let out;
    try { out = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer(); } catch (e) { throw new Error('the compressed data is cut off or corrupt'); }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(out));
  }
  if (kind === 'j') return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  throw new Error('unknown code format');
}
async function tryImport(text) {
  let raw;
  const t = String(text || '').trim();
  if (!t) { toast('Nothing to import: paste a share link, a code or a saved .json file.', 4000); return; }
  try { raw = await decodeState(t); } catch (e) {
    const json = t.startsWith('{');
    openDlg('importerr', { msg: json ? 'The pasted text is not complete JSON.' : 'This share code is incomplete or damaged. It was probably cut off when it was copied or sent.', detail: e && e.message });
    return;
  }
  if (!Core.validState(raw)) { openDlg('importerr', { msg: 'That is not a Second Burning save: the campaign, lists or rosters are missing.' }); return; }
  const s = Core.migrate(raw);   // normalised: only known fields, safe values
  const r = s.campaign.results;
  confirmDlg('Replace everything?', `<p>Import a campaign with <b>${esc(r.length)}</b> result${r.length === 1 ? '' : 's'}${r ? ` (${esc(r)})` : ''}, <b>${esc(s.lists.length)}</b> list${s.lists.length === 1 ? '' : 's'} and <b>${esc(Core.OWNERS.reduce((a, o) => a + s.rosters[o].units.length, 0))}</b> roster units?</p><p>This replaces the campaign on this device.</p>`, 'Import', () => {
    S = s;
    Core.repairState(D, S);
    UI.army.list = null; UI.army.view = 'lists';
    log('State imported');
    toast('Imported');
  }, true);
}
DLG.importerr = (d) => ({
  title: 'Could not import',
  body: `<div class="note bad">${esc(d.msg)}</div><p class="small">Copy the <b>whole</b> link or code again (it is long) and paste it, or use the downloaded .json file instead.</p>${d.detail ? `<p class="small muted">Details: ${esc(d.detail)}</p>` : ''}`,
  foot: '<button class="btn gold" data-act="close-dlg">OK</button>',
});

DLG.credits = () => {
  const art = CT.art || [];
  return {
    title: 'Art credits',
    body: art.length ? art.map((a) => `<div class="credit"><img src="${attr(a.file)}" alt="" loading="lazy"><div><b>${esc(a.title || a.file)}</b><div class="small">${esc(a.artist || 'Unknown artist')}</div><div class="small muted">${esc(a.licence || a.license || '')}</div>${/^https?:\/\//.test(a.source || '') ? `<a class="small srclink" href="${attr(a.source)}" target="_blank" rel="noopener">Source ↗</a>` : ''}</div></div>`).join('')
      : '<div class="empty small">No artwork is bundled yet.</div>',
    foot: '<button class="btn gold" data-act="close-dlg">Close</button>',
  };
};
DLG.about = () => ({
  title: 'About & sources',
  body: `<div class="prose"><p><b>${esc(CT.campaign.title)}</b> is a three-game Warhammer 40,000 (11th edition) narrative campaign: Adeptus Custodes against the Thousand Sons, with Chaos Daemons or Blood Angels joining in game 2.</p>
    <p>This app tracks the story, the branching missions, blessings and honours, losses, and builds and checks army lists. It works offline once loaded and can be installed to the home screen.</p>
    <h3>Sources</h3><ul>
    <li>Points, units, wargear, detachments and stratagems: the <a href="https://github.com/IRONBUILT-LLC/ironbuilt-data" target="_blank" rel="noopener">Iron Built</a> community dataset (BSData-derived).</li>
    <li>Detachment points, leaders, Legends status, army rules and datasheet links: <a href="https://wahapedia.ru/wh40k11ed/" target="_blank" rel="noopener">Wahapedia</a> (11th edition).</li>
    <li>Twist cards: the Warhammer 40,000 Mission Deck 2026–27.</li></ul>
    <p class="small muted">Version ${esc(APP_VERSION)}<br>Data: ${esc(D.index.version)}<br>App build: ${esc(BUILD)}</p>
    <p class="small muted">Unofficial and non-commercial. Warhammer 40,000, Adeptus Custodes, Thousand Sons and all associated names are trademarks of Games Workshop Ltd. Artwork belongs to its creators (see Art credits).</p></div>`,
  foot: '<button class="btn gold" data-act="close-dlg">Close</button>',
});

// ------------------------------------------------------------------ service worker
let swReload = false;
function registerSW() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    const offer = (w) => toast('New version — reload', 0, { label: 'Reload', fn: () => { swReload = true; w.postMessage('skip'); } });
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => { if (nw.state === 'installed' && navigator.serviceWorker.controller) offer(nw); });
    });
    setInterval(() => reg.update().catch(() => {}), 60 * 60 * 1000);
  }).catch((e) => console.warn('service worker', e));
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (swReload) location.reload(); });
}

// ------------------------------------------------------------------ start
function checkImportHash() {
  const m = location.hash.match(/#import=([A-Za-z0-9_-]+)/);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  tryImport(m[1]);
}
async function fetchJSON(p) { const r = await fetch(p); if (!r.ok) throw new Error(p + ': ' + r.status); return r.json(); }
async function start() {
  S = loadState();
  applyTheme();
  try {
    const [idx, content] = await Promise.all([fetchJSON('data/index.json'), fetchJSON('content.json')]);
    const files = await Promise.all(idx.factions.map((f) => fetchJSON('data/' + f.file)));
    const fac = {};
    idx.factions.forEach((f, i) => { fac[f.id] = files[i]; });
    D = Core.makeData(idx, fac);
    CT = content;
  } catch (e) {
    $app.innerHTML = `<div class="boot"><h1 class="disp">The Second Burning</h1><p class="bad">Could not load the campaign data: ${esc(e.message)}</p><p class="small">Connect once to download it; after that the app works offline.</p></div>`;
    registerSW();
    return;
  }
  if (Core.repairState(D, S)) save();
  if (UI.army.list && !curList()) { UI.army.list = null; UI.army.view = 'lists'; }
  render();
  registerSW();
  checkImportHash();
  window.addEventListener('hashchange', checkImportHash);
  window.__tsb = { get S() { return S; }, UI, D: () => D, CT: () => CT, render, ACT, T, Core };
}
start();
