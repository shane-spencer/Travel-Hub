// trip-sync.js - keeps IG shots, the trip planner and the itinerary matched to the active trip.
// Load it as the last thing in index.html, just before </body>:
//   <script src="/trip-sync.js"></script>
(function () {
  'use strict';

  // ---- Safety check: these all come from index.html ----
  const missing = [];
  const need = (name, ok) => { if (!ok) missing.push(name); };
  need('STATE', typeof STATE !== 'undefined');
  need('TRIPS', typeof TRIPS !== 'undefined');
  need('SHOTS_DB', typeof SHOTS_DB !== 'undefined');
  need('REGION_MAP', typeof REGION_MAP !== 'undefined');
  need('selCountries', typeof selCountries !== 'undefined');
  need('cDays', typeof cDays !== 'undefined');
  need('activeRegion', typeof activeRegion !== 'undefined');
  need('shotF', typeof shotF !== 'undefined');
  ['st', 'si', 'updateUI', 'renderPipeline', 'initPlanner', 'renderLegs', 'parseText']
    .forEach((f) => need(f, typeof window[f] === 'function'));
  if (missing.length) {
    const b = document.createElement('div');
    b.style.cssText = 'position:fixed;bottom:0;left:0;right:0;background:#e05a4e;color:#fff;padding:10px 16px;font-size:13px;z-index:9999';
    b.textContent = 'trip-sync.js could not start. Missing from index.html: ' + missing.join(', ');
    document.body.appendChild(b);
    return;
  }

  // ---- Helpers ----
  const $ = (id) => document.getElementById(id);
  const load = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch (e) { return {}; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const setKey = (list) => [...list].sort().join('|');
  const total = (days) => Object.values(days).reduce((a, b) => a + b, 0);

  function toast(msg) {
    let t = $('ts-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'ts-toast';
      t.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);max-width:90vw;background:#1e1e21;border:1px solid #8fb89a;color:#f0ede8;border-radius:10px;padding:12px 18px;font-size:13px;z-index:9999';
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.style.display = 'block';
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.style.display = 'none'; }, 5000);
  }
  const loading = (msg) => `<div style="padding:14px 0"><div class="dots"><span></span><span></span><span></span></div><p style="font-size:12px;color:var(--text2);margin-top:8px">${esc(msg)}</p></div>`;
  const problem = (msg, fn) => `<div style="padding:14px 0"><p style="font-size:12px;color:var(--red);margin-bottom:10px">${esc(msg)}</p><button class="primary" onclick="${fn}">Try again</button></div>`;

  // ---- Trips and their countries ----
  const ALIAS = { KG: 'Kyrgyzstan', TJ: 'Tajikistan', KZ: 'Kazakhstan', UZ: 'Uzbekistan', 'St. Vincent': 'Saint Vincent', 'St. Kitts': 'Saint Kitts', 'St. Lucia': 'Saint Lucia' };
  const DEFAULT_DAYS = { Kyrgyzstan: 7, Tajikistan: 6, Kazakhstan: 4, Uzbekistan: 9 };
  const tripCountries = (t) => t.countries.split(',').map((c) => c.trim()).filter(Boolean).map((c) => ALIAS[c] || c);
  const tripById = (id) => TRIPS.find((t) => t.id === id);
  const tripMatching = (list) => TRIPS.find((t) => setKey(tripCountries(t)) === setKey(list));
  const defaultDays = (list) => Object.fromEntries(list.map((c) => [c, DEFAULT_DAYS[c] || 7]));

  // Sri Lanka + Maldives had no region in the planner
  if (!REGION_MAP['South Asia']) {
    REGION_MAP['South Asia'] = ['Sri Lanka', 'Maldives', 'India', 'Nepal', 'Bhutan', 'Bangladesh', 'Pakistan'];
    const rb = $('region-btns');
    if (rb) {
      const b = document.createElement('button');
      b.className = 'rbtn';
      b.textContent = 'South Asia';
      b.onclick = () => window.selRegion('South Asia', b);
      rb.appendChild(b);
    }
  }

  // ---- Saved itineraries: one per trip, so switching never overwrites another ----
  const itins = load('tih_itins');
  const hasLegs = (it) => !!(it && Array.isArray(it.data) && it.data.length);

  function fileItinerary(it) {
    const list = it.countries && it.countries.length ? it.countries : [...new Set(it.data.map((l) => l.country))];
    const days = it.days && Object.keys(it.days).length ? it.days
      : it.data.reduce((d, l) => { d[l.country] = (d[l.country] || 0) + (parseInt(l.duration, 10) || 1); return d; }, {});
    const match = tripMatching(list);
    const id = match ? match.id : 'custom';
    itins[id] = { type: 'gen', data: it.data, countries: [...list], days: { ...days } };
    save('tih_itins', itins);
    return id;
  }
  // Carry over the one itinerary the old version kept
  if (hasLegs(STATE.savedItin) && !localStorage.getItem('tih_itins')) fileItinerary(STATE.savedItin);

  function activeCountries() {
    const t = tripById(STATE.activeTrip);
    if (t) return tripCountries(t);
    const c = itins.custom;
    return c ? c.countries : [...selCountries];
  }

  // ---- AI call ----
  async function askJSON(prompt, maxTokens) {
    const r = await fetch('/api/claude', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
    });
    let data;
    try { data = await r.json(); } catch (e) { throw new Error('The AI service did not answer in time (status ' + r.status + ').'); }
    if (!r.ok || data.error) {
      const e = data.error || {};
      throw new Error('AI error: ' + (e.message || (typeof e === 'string' ? e : 'status ' + r.status)));
    }
    const text = ((data.content || []).find((b) => b.type === 'text') || {}).text || '';
    const a = text.indexOf('['), z = text.lastIndexOf(']');
    if (a < 0 || z < a) throw new Error('The AI reply was not in the expected format.');
    try { return JSON.parse(text.slice(a, z + 1)); } catch (e) { throw new Error('The AI reply was cut short or not in the expected format.'); }
  }
  const PROFILE = 'Traveler: Black man from Barbados, 70+ countries, solo, not a foodie, loves city energy and dramatic nature, people-in-frame storyteller, bold colour and street art, atmospheric night shots, drone photographer, goes beyond tourist highlights.';

  // ---- IG shots ----
  const shotCache = load('tih_shots');
  const shotErr = {}, shotBusy = {};
  const BADGE = { colour: 'Bold colour', architecture: 'Architecture', nature: 'Nature', atmospheric: 'Atmospheric', aerial: 'Aerial/drone' };
  const TINT = { colour: ['rgba(200,169,110,.15)', '#c8a96e'], architecture: ['rgba(91,143,212,.15)', '#5b8fd4'], nature: ['rgba(143,184,154,.15)', '#8fb89a'], atmospheric: ['rgba(100,80,200,.15)', '#9b8fd4'], aerial: ['rgba(143,184,154,.15)', '#8fb89a'] };

  function builtInShots(list) {
    for (const set of Object.values(SHOTS_DB)) {
      const have = new Set(set.map((s) => s.country));
      if (list.length && list.every((c) => have.has(c))) return set.filter((s) => list.includes(s.country));
    }
    return null;
  }

  async function makeShots(list) {
    const key = setKey(list);
    if (!list.length || shotBusy[key]) return;
    shotBusy[key] = true;
    delete shotErr[key];
    window.renderShots();
    try {
      const n = Math.max(6, Math.min(10, list.length * 3));
      const out = await askJSON(`You are a travel photography advisor. ${PROFILE}\n\nTrip: ${list.join(', ')}.\nSuggest ${n} Instagram shots at real, specific places, spread evenly across every country listed, with a mix of all five types. Respect local drone and photography rules.\n\nReturn ONLY a valid JSON array (no markdown): [{"name":"shot name","country":"exactly as listed above","city":"city or area","type":"colour|architecture|nature|atmospheric|aerial","desc":"2 sentences","timing":"best time and why","swatches":["#hex","#hex","#hex"],"outfit":"one sentence of outfit advice for this backdrop"}]`, 4000);
      if (!out.length) throw new Error('The AI returned no shots.');
      shotCache[key] = out;
      save('tih_shots', shotCache);
    } catch (e) { shotErr[key] = e.message; }
    delete shotBusy[key];
    window.renderShots();
  }

  window.tsRetryShots = () => makeShots(activeCountries());

  window.renderShots = function () {
    const box = $('shot-list');
    if (!box) return;
    const list = activeCountries(), key = setKey(list);
    const builtIn = builtInShots(list);
    const shots = builtIn || shotCache[key];
    if (shotBusy[key]) { box.innerHTML = loading('Finding shots for ' + list.join(', ') + '...'); return; }
    if (!shots) {
      if (shotErr[key]) { box.innerHTML = problem(shotErr[key], 'tsRetryShots()'); return; }
      const page = $('page-shotguide');
      if (list.length && page && page.classList.contains('active')) makeShots(list);
      else box.innerHTML = '';
      return;
    }
    const cards = shots.filter((s) => shotF === 'all' || s.type === shotF).map((s) => {
      const tint = TINT[s.type] || ['rgba(255,255,255,.05)', '#9a9690'];
      const sw = (s.sw || s.swatches || []).filter((c) => /^#[0-9a-f]{3,8}$/i.test(c)).map((c) => `<div class="swatch" style="background:${c}"></div>`).join('');
      const ph = (show) => `<div class="shot-img-ph"${show ? '' : ' style="display:none"'}><i class="ti ti-photo"></i></div>`;
      const img = s.img ? `<img class="shot-img" src="${esc(s.img)}" alt="${esc(s.name)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">${ph(false)}` : ph(true);
      return `<div class="shot-card">${img}<div class="shot-body">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:6px">
          <div class="shot-name">${esc(s.name)}</div>
          <span class="pill" style="background:${tint[0]};color:${tint[1]};border-color:${tint[1]};font-size:10px">${esc(s.badge || BADGE[s.type] || s.type)}</span>
        </div>
        <div class="shot-loc">${esc(s.country)} · ${esc(s.city)}</div>
        <div class="shot-desc">${esc(s.desc)}</div>
        <div style="margin-top:4px"><span class="timing-pill"><i class="ti ti-clock" style="font-size:10px;vertical-align:-1px;margin-right:3px"></i>${esc(s.timing)}</span></div>
        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:6px"><span style="font-size:10px;color:var(--text3)">Outfit:</span>${sw}<span style="font-size:11px;color:var(--text2)">${esc(s.outfit)}</span></div>
      </div></div>`;
    }).join('');
    box.innerHTML = (cards || '<p style="font-size:12px;color:var(--text3);padding:16px 0">No shots for this filter.</p>')
      + (builtIn ? '' : '<button style="margin-top:12px" onclick="tsRetryShots()">Suggest different shots</button>');
  };

  // ---- Itinerary ----
  let itinBusy = null; // countries being built right now
  let itinRun = 0;

  function showItinerary(it, note) {
    const out = $('itin-output'), legs = $('itin-legs');
    if (hasLegs(it)) { out.style.display = 'block'; window.renderLegs(it.data, legs); }
    else if (note) { out.style.display = 'block'; legs.innerHTML = note; }
    else { out.style.display = 'none'; legs.innerHTML = ''; }
  }

  const clean = (s) => String(s == null ? '' : s).replace(/[<>]/g, '');
  const COLORS = ['#c8a96e', '#8fb89a', '#5b8fd4', '#e05a4e', '#9b8fd4', '#5bbfa8'];

  // One request per country, side by side: quicker, and long trips don't hit the time limit
  async function buildLeg(route, i) {
    const leg = route[i];
    const prompt = `${PROFILE}\n\nFull route: ${route.map((r) => `${r.country} (days ${r.from}-${r.to})`).join(' then ')}.\nPlan ONLY the ${leg.country} leg: days ${leg.from} to ${leg.to}, ${leg.n} days. Realistic travel times, a sensible route that starts near the previous country and ends near the next, local hidden gems, photo and drone opportunities.\n\nReturn ONLY a valid JSON array with one object (no markdown): [{"flag":"flag emoji","cities":"City1 · City2","photoTip":"3 key photo opportunities","schedule":[{"day":"${leg.from}","content":"specific activities, max 40 words"}]}]\nUse trip day numbers ${leg.from} to ${leg.to}. Group days where it makes sense.`;
    let last;
    for (let tries = 0; tries < 2; tries++) {
      try {
        const o = (await askJSON(prompt, 4000))[0];
        if (!o || !Array.isArray(o.schedule) || !o.schedule.length) throw new Error('The AI returned an empty plan for ' + leg.country + '.');
        return {
          country: leg.country, flag: clean(o.flag), days: leg.from === leg.to ? `Day ${leg.from}` : `Days ${leg.from}–${leg.to}`, duration: leg.n,
          cities: clean(o.cities), color: COLORS[i % COLORS.length], photoTip: clean(o.photoTip),
          schedule: o.schedule.map((s) => ({ day: clean(s.day), content: clean(s.content) })),
        };
      } catch (e) { last = e; if (/^AI error/.test(e.message)) break; }
    }
    throw last;
  }

  window.generateItinerary = async function () {
    if (!selCountries.length) { alert('Select at least one country.'); return; }
    const list = [...selCountries];
    const days = Object.fromEntries(list.map((c) => [c, Math.max(1, parseInt(cDays[c], 10) || 7)]));
    const run = ++itinRun;
    itinBusy = setKey(list);
    showItinerary(null, loading(`Building a ${total(days)}-day itinerary for ${list.join(', ')}...`));
    let from = 1;
    const route = list.map((country) => { const n = days[country]; const r = { country, n, from, to: from + n - 1 }; from += n; return r; });
    let it = null, err = null;
    try { it = { type: 'gen', data: await Promise.all(route.map((_, i) => buildLeg(route, i))), countries: list, days }; }
    catch (e) { err = e; }
    if (it) fileItinerary(it);          // always keep it, even if you have switched trips since
    if (run !== itinRun) return;        // a newer request owns the screen
    itinBusy = null;
    if (setKey(list) !== setKey(selCountries)) return;
    if (it) { STATE.savedItin = it; si(); showItinerary(it); }
    else showItinerary(null, problem(err.message, 'generateItinerary()'));
  };

  // ---- Point the planner at the active trip ----
  function syncPlanner() {
    const t = tripById(STATE.activeTrip);
    const saved = itins[t ? t.id : 'custom'];
    if (!t && !saved) return null;
    const list = t ? tripCountries(t) : saved.countries;
    const days = saved ? saved.days : defaultDays(list);
    selCountries = [...list];
    cDays = Object.fromEntries(list.map((c) => [c, days[c] || 7]));
    const best = Object.keys(REGION_MAP)
      .map((r) => [r, list.filter((c) => REGION_MAP[r].includes(c)).length])
      .sort((a, b) => b[1] - a[1])[0];
    if (best && best[1]) {
      activeRegion = best[0];
      document.querySelectorAll('#region-btns .rbtn').forEach((b) => b.classList.toggle('sel', b.textContent.trim() === activeRegion));
    }
    window.initPlanner();
    if (hasLegs(saved)) { STATE.savedItin = saved; si(); }
    showItinerary(saved);
    customLink();
    return saved || null;
  }

  // A way back to an itinerary that isn't one of the pipeline trips
  function customLink() {
    let b = $('ts-custom');
    const c = itins.custom;
    if (!c || STATE.activeTrip === 'custom') { if (b) b.remove(); return; }
    if (!b) {
      b = document.createElement('button');
      b.id = 'ts-custom';
      b.style.marginBottom = '12px';
      b.onclick = () => activate('custom');
      const out = $('itin-output');
      out.parentNode.insertBefore(b, out);
    }
    b.textContent = 'Switch to my custom trip: ' + c.countries.join(' + ');
  }

  function activate(id) {
    STATE.activeTrip = id;
    st();
    itinRun++; itinBusy = null;
    const saved = syncPlanner();
    $('pl-locked').innerHTML = '';
    $('pl-flex').innerHTML = '';
    window.renderPipeline();
    window.updateUI();
    const list = activeCountries();
    const needShots = !builtInShots(list) && !shotCache[setKey(list)];
    const needItin = !hasLegs(saved);
    if (needShots) makeShots(list); else window.renderShots();
    if (needItin) window.generateItinerary();
    const t = tripById(id);
    toast((t ? t.name : list.join(' + ')) + ' is your next trip.' + (needShots || needItin ? ' Building its ' + [needShots && 'IG shots', needItin && 'itinerary'].filter(Boolean).join(' and ') + ' now.' : ''));
  }
  window.setTripActive = activate;

  // "Set as my next trip" in the planner
  window.setAsActive = function () {
    if (!hasLegs(STATE.savedItin) || itinBusy) { alert(itinBusy ? 'Your itinerary is still being built.' : 'Build an itinerary first.'); return; }
    if (STATE.savedItin.countries && setKey(STATE.savedItin.countries) !== setKey(selCountries)) { alert('You changed the countries. Press Generate itinerary first.'); return; }
    activate(fileItinerary(STATE.savedItin));
  };

  // "Format with AI" for a pasted or uploaded itinerary
  const originalParse = window.parseText;
  window.parseText = async function (...args) {
    const before = STATE.savedItin;
    itinRun++; itinBusy = null;
    await originalParse.apply(this, args);
    if (STATE.savedItin === before) return;
    if (!hasLegs(STATE.savedItin)) { STATE.savedItin = before; si(); $('itin-legs').innerHTML = '<p style="font-size:12px;color:var(--red);padding:12px 0">The AI could not format that itinerary. Please try again.</p>'; return; }
    const it = itins[fileItinerary(STATE.savedItin)];
    selCountries = [...it.countries];
    cDays = { ...it.days };
    window.initPlanner();
    customLink();
  };

  // ---- Start: line everything up with the trip that is already active ----
  syncPlanner();
  window.updateUI();
  window.renderShots();
})();
