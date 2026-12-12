// Lead capture + Sierra Interactive CRM delivery + static assets for the Assumable Mortgage Finder.
// POST /api/lead: (1) stores the lead durably in KV (binding LEADS) FIRST, (2) then syncs it to Sierra CRM
// in the background (secret SIERRA_API_KEY) and records the Sierra result on the KV record.
const ALLOWED_ORIGINS = new Set([
  'https://assumable-loan-finder.portlandrealestate-guide.workers.dev',
  'https://assumablemortgages.portlandrealestate.guide',
  'https://pdxdirtdog.github.io',
]);
const SIERRA_BASE = 'https://api.sierrainteractivedev.com';
const SIERRA_AGENT = { agentUserId: 4510, agentUserEmail: 'kevin@pdxhomehunter.com' };
const PARTNER_LINK = 'https://assumablemortgages.portlandrealestate.guide/';
const TRIGGERS = new Set(['dpa_unlock', 'streetview_unlock']);
const WA_CITIES = new Set(['vancouver', 'camas', 'washougal', 'battle ground', 'ridgefield', 'la center', 'woodland']);
const ID_RE = /^AM\d{5}$/;
const clip = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const pt = (d) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(d).replace(',', '');

function corsHeaders(origin) {
  return origin && ALLOWED_ORIGINS.has(origin)
    ? { 'access-control-allow-origin': origin, vary: 'Origin' }
    : { vary: 'Origin' };
}
function json(o, status, origin, extra) {
  return new Response(JSON.stringify(o), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...corsHeaders(origin), ...(extra || {}) },
  });
}

function splitName(name) {
  const parts = name.replace(/\s+/g, ' ').trim().split(' ');
  const firstName = parts.shift() || '';
  const lastName = parts.join(' ');
  return { firstName, lastName };
}
function inferState(city, zip) {
  const c = String(city || '').trim().toLowerCase();
  if (String(zip || '').startsWith('986') || WA_CITIES.has(c)) return 'WA';
  return 'OR';
}
function tagsFor(rec) {
  if (rec.type === 'seller_inquiry') return ['assumable-mortgage-finder', 'assumable-seller-inquiry'];
  if (rec.type === 'seller_optout') return ['assumable-mortgage-finder', 'assumable-opt-out'];
  if (rec.type === 'custom_search_alert') return ['assumable-mortgage-finder', 'custom-search-alert', 'off-market-probate-alert'];
  if (rec.type === 'dpa_help') return ['assumable-mortgage-finder', 'dpa-help-request', 'down-payment-assistance'];
  const t = rec.type === 'outreach' ? 'assumable-outreach' : rec.trigger === 'dpa_unlock' ? 'assumable-dpa-unlock' : 'assumable-streetview-unlock';
  return ['assumable-mortgage-finder', t];
}
function homeLine(h) {
  return [h.id, h.city, h.zip, h.rate != null ? h.rate + '%' : '', h.loanType].filter((x) => x !== '' && x != null).join(' / ');
}
function buildSierra(rec) {
  if (rec.type === 'seller_inquiry' || rec.type === 'seller_optout') {
    const { firstName, lastName } = splitName(rec.name || '');
    const optout = rec.type === 'seller_optout';
    const lines = ['Source: Assumable Mortgage Finder (assumablemortgages.portlandrealestate.guide)', 'Type: ' + (optout ? 'Homeowner opt-out request' : 'Homeowner / seller inquiry'), 'Received (PT): ' + rec.receivedAtPT, 'Property address or reference ID: ' + rec.refId];
    if (rec.name) lines.push('Name: ' + rec.name);
    if (rec.email) lines.push('Email: ' + rec.email);
    if (rec.phone) lines.push('Phone: ' + rec.phone);
    if (rec.message) lines.push('Message: ' + rec.message);
    if (optout) lines.push('Request: remove this home from the outreach list.');
    const ref = rec.refId.length > 60 ? rec.refId.slice(0, 57) + '...' : rec.refId;
    return { firstName, lastName, city: '', zip: '', summary: (optout ? 'Assumable Finder (opt-out) \u2014 ' : 'Assumable Finder (seller inquiry) \u2014 ') + ref, note: lines.join('\n'), tags: tagsFor(rec), leadType: 2 };
  }
  if (rec.type === 'dpa_help') {
    const { firstName, lastName } = splitName(rec.name);
    const lines = ['Source: Assumable Mortgage Finder (assumablemortgages.portlandrealestate.guide)', 'Type: ' + DPA_HELP_SOURCE, 'Received (PT): ' + rec.receivedAtPT, 'Name: ' + rec.name, 'Email: ' + rec.email, 'Phone: ' + rec.phone, 'Target area / county: ' + (rec.county || '(not selected)'), 'Notes: ' + (rec.message || '(none)'), 'Request: walk me through Portland DPAL, OHCS DPA / Flex Lending and DevNW and help sort out which programs I qualify for.'];
    const summary = DPA_HELP_SOURCE + (rec.county ? ' \u2014 ' + rec.county : '');
    return { firstName, lastName, city: rec.county === 'Portland city limits' ? 'Portland' : '', zip: '', summary, note: lines.join('\n'), tags: tagsFor(rec), leadType: 1 };
  }
  if (rec.type === 'custom_search_alert') {
    const { firstName, lastName } = splitName(rec.name);
    const alertText = rec.alerts.map((a) => CS_ALERT_LABELS[a] || a).join('; ');
    const f = rec.activeFilters || {};
    const filterText = Object.keys(f).map((k) => f[k]).join(', ');
    const lines = ['Source: Assumable Mortgage Finder (assumablemortgages.portlandrealestate.guide)', 'Type: Custom search + off-market/probate alert request', 'Received (PT): ' + rec.receivedAtPT, 'Name: ' + rec.name, 'Email: ' + rec.email];
    if (rec.phone) lines.push('Phone: ' + rec.phone);
    lines.push('Alerts requested: ' + alertText);
    lines.push('Criteria (target areas, budget, must-haves): ' + (rec.criteria || '(none entered)'));
    lines.push('Active search filters: ' + (filterText || '(none)'));
    const brief = rec.criteria || filterText;
    const summary = 'Assumable Finder (custom search alert)' + (brief ? ' \u2014 ' + (brief.length > 70 ? brief.slice(0, 67) + '...' : brief) : '');
    let city = '', zip = '';
    const loc = String(f.loc || '').trim();
    if (/^\d{5}$/.test(loc)) zip = loc; else if (loc) city = loc.slice(0, 60);
    return { firstName, lastName, city, zip, summary, note: lines.join('\n'), tags: tagsFor(rec), leadType: 1 };
  }
  const { firstName, lastName } = splitName(rec.name);
  const trigger = rec.type === 'outreach' ? 'outreach' : rec.trigger;
  let city = '', zip = '', summary = 'Assumable Finder (' + trigger + ')';
  const lines = ['Source: Assumable Mortgage Finder (assumablemortgages.portlandrealestate.guide)', 'Trigger: ' + trigger, 'Received (PT): ' + rec.receivedAtPT];
  if (rec.type === 'unlock') {
    const p = rec.property;
    if (p) {
      city = p.city || ''; zip = p.zip || '';
      summary += ' \u2014 ' + [[city, zip].filter(Boolean).join(' '), p.rate != null ? p.rate + '%' : ''].filter(Boolean).join(', ');
      lines.push('Property ID: ' + p.id, 'City: ' + city, 'ZIP: ' + zip, 'Rate: ' + (p.rate != null ? p.rate + '%' : ''), 'Loan Type: ' + (p.loanType || ''));
    } else {
      lines.push('Unlocked the 2026 Oregon & Portland assistance guide (no specific property).');
    }
  } else {
    const n = rec.ids.length;
    summary += ' \u2014 ' + n + ' home' + (n === 1 ? '' : 's');
    lines.push('Property count: ' + n, 'Property IDs: ' + rec.ids.join(', '));
    if (rec.homes && rec.homes.length) {
      lines.push('Homes:', ...rec.homes.map((h) => ' - ' + homeLine(h)));
      const first = rec.homes[0];
      city = first.city || ''; zip = first.zip || '';
    }
    if (rec.plan) lines.push('Financing plan: ' + rec.plan);
    if (rec.note) lines.push('Notes: ' + rec.note);
  }
  return { firstName, lastName, city, zip, summary, note: lines.join('\n'), tags: tagsFor(rec) };
}

async function sierraFetch(env, path, init) {
  return fetch(SIERRA_BASE + path, {
    ...init,
    headers: {
      'Sierra-ApiKey': env.SIERRA_API_KEY,
      'Sierra-OriginatingSystemName': 'AssumableMortgageFinder',
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(10000),
  });
}
const readJson = async (res) => { const t = await res.text(); try { return { j: JSON.parse(t), t }; } catch { return { j: null, t }; } };
const pickId = (j) => (j && (j.leadId || j.id || (j.data && (j.data.leadId || j.data.id)))) || null;

async function syncSierra(env, rec) {
  if (!env.SIERRA_API_KEY) return { skipped: 'no_api_key', at: new Date().toISOString() };
  if (!rec.email) return { skipped: 'no_email', at: new Date().toISOString() };
  const s = buildSierra(rec);
  const email = rec.email;
  try {
    const look = await sierraFetch(env, '/leads/get/' + encodeURIComponent(email), { method: 'GET' });
    const lk = await readJson(look);
    if (look.status !== 200 && look.status !== 404) return { action: 'lookup_failed', status: look.status, error: lk.t.slice(0, 200), at: new Date().toISOString() };
    const exists = look.status === 200 && !(lk.j && lk.j.success === false);
    if (exists) {
      const body = { tags: s.tags, note: s.note };
      if (rec.phone) body.phone = rec.phone;
      if (s.firstName) body.firstName = s.firstName;
      if (s.lastName) body.lastName = s.lastName;
      const res = await sierraFetch(env, '/leads/' + encodeURIComponent(email), { method: 'PUT', body: JSON.stringify(body) });
      const o = await readJson(res);
      return { action: 'updated', status: res.status, ok: res.ok, leadId: pickId(lk.j) || pickId(o.j), error: res.ok ? undefined : o.t.slice(0, 200), at: new Date().toISOString() };
    }
    const body = { firstName: s.firstName, email, source: 'Assumable Mortgage Finder', tags: s.tags, assignTo: SIERRA_AGENT, leadType: s.leadType || 1, leadStatus: 'New', sendRegistrationEmail: false, shortSummary: s.summary, note: s.note, partnerLink: PARTNER_LINK };
    if (s.lastName) body.lastName = s.lastName;
    if (rec.phone) body.phone = rec.phone;
    if (s.city) body.city = s.city;
    if (s.zip) body.zip = s.zip;
    if (s.city || s.zip) body.state = inferState(s.city, s.zip);
    const res = await sierraFetch(env, '/leads', { method: 'POST', body: JSON.stringify(body) });
    const o = await readJson(res);
    return { action: 'created', status: res.status, ok: res.ok, leadId: pickId(o.j), error: res.ok ? undefined : o.t.slice(0, 200), at: new Date().toISOString() };
  } catch (e) {
    return { action: 'error', error: String(e && e.message ? e.message : e).slice(0, 200), at: new Date().toISOString() };
  }
}

async function deliver(env, key, rec) {
  const sierra = await syncSierra(env, rec);
  try { await env.LEADS.put(key, JSON.stringify({ ...rec, sierra }), { metadata: { type: rec.type, email: rec.email, at: rec.receivedAt, sierra: sierra.action || sierra.skipped || 'unknown' } }); } catch {}
  if (env.LEAD_WEBHOOK_URL) { try { await fetch(env.LEAD_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...rec, sierra }) }); } catch {} }
}

async function handleSeller(b, type, req, env, ctx, origin) {
  const name = clip(b.name, 120), email = clip(b.email, 160).toLowerCase(), phone = clip(b.phone, 40);
  const refId = clip(b.refId, 240) || clip(b.address, 240);
  const message = clip(b.message, 1500);
  if (!refId) return json({ ok: false, error: 'address_or_ref_required' }, 400, origin);
  if (email && !/^\S+@\S+\.\S+$/.test(email)) return json({ ok: false, error: 'bad_email' }, 400, origin);
  if (type === 'seller_inquiry') {
    if (!name) return json({ ok: false, error: 'name_required' }, 400, origin);
    const phoneOk = phone.replace(/\D/g, '').length >= 10;
    if (!email && !phoneOk) return json({ ok: false, error: 'email_or_phone_required' }, 400, origin);
  }
  const now = new Date();
  const rec = { type, receivedAt: now.toISOString(), receivedAtPT: pt(now), name, email, phone, refId, message, country: req.cf && req.cf.country ? req.cf.country : '' };
  const key = 'lead:' + String(now.getTime()).padStart(13, '0') + ':' + crypto.randomUUID().slice(0, 8);
  rec.id = key;
  await env.LEADS.put(key, JSON.stringify(rec), { metadata: { type, email, at: rec.receivedAt } });
  if (email) ctx.waitUntil(deliver(env, key, rec));
  else { rec.sierra = { skipped: 'no_email', at: now.toISOString() }; await env.LEADS.put(key, JSON.stringify(rec), { metadata: { type, email, at: rec.receivedAt, sierra: 'skipped' } }); }
  return json({ ok: true, id: key }, 200, origin);
}


const DPA_HELP_SOURCE = 'Down Payment Assistance Help (Assumable Loan Finder)';
const DPA_COUNTIES = new Set(['Portland city limits', 'Multnomah County', 'Clackamas County', 'Washington County', 'Other Oregon']);
const CS_ALERT_LABELS = { assumable: 'Assumable low-rate loan matches', offmarket: 'Off-market & pre-market homes', probate: 'Probate & estate opportunities' };
const CS_FILTER_KEYS = ['loc', 'rate', 'val', 'loan', 'beds', 'county', 'baths', 'sqft', 'lot', 'yr', 'bal', 'gap', 'share', 'built', 'sort'];
function cleanFilters(o) {
  const out = {};
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  for (const k of CS_FILTER_KEYS) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 120);
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = String(v);
  }
  return out;
}
async function handleCustomSearch(b, req, env, ctx, origin) {
  const name = clip(b.name, 120), email = clip(b.email, 160).toLowerCase(), phone = clip(b.phone, 40);
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) return json({ ok: false, error: 'name_email_required' }, 400, origin);
  if (phone.replace(/\D/g, '').length < 10) return json({ ok: false, error: 'phone_required' }, 400, origin);
  const alerts = Array.isArray(b.alerts) ? [...new Set(b.alerts.map(String).filter((a) => a in CS_ALERT_LABELS))] : [];
  const now = new Date();
  const rec = { type: 'custom_search_alert', receivedAt: now.toISOString(), receivedAtPT: pt(now), name, email, phone, alerts: alerts.length ? alerts : Object.keys(CS_ALERT_LABELS), criteria: clip(b.criteria, 1500), activeFilters: cleanFilters(b.activeFilters), country: req.cf && req.cf.country ? req.cf.country : '' };
  const key = 'lead:' + String(now.getTime()).padStart(13, '0') + ':' + crypto.randomUUID().slice(0, 8);
  rec.id = key;
  await env.LEADS.put(key, JSON.stringify(rec), { metadata: { type: rec.type, email, at: rec.receivedAt } });
  ctx.waitUntil(deliver(env, key, rec));
  return json({ ok: true, id: key }, 200, origin);
}

async function handleDpaHelp(b, req, env, ctx, origin) {
  const name = clip(b.name, 120), email = clip(b.email, 160).toLowerCase(), phone = clip(b.phone, 40);
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) return json({ ok: false, error: 'name_email_required' }, 400, origin);
  if (phone.replace(/\D/g, '').length < 10) return json({ ok: false, error: 'phone_required' }, 400, origin);
  const county = DPA_COUNTIES.has(b.county) ? b.county : '';
  const now = new Date();
  const rec = { type: 'dpa_help', receivedAt: now.toISOString(), receivedAtPT: pt(now), name, email, phone, county, message: clip(b.message, 1500), country: req.cf && req.cf.country ? req.cf.country : '' };
  const key = 'lead:' + String(now.getTime()).padStart(13, '0') + ':' + crypto.randomUUID().slice(0, 8);
  rec.id = key;
  await env.LEADS.put(key, JSON.stringify(rec), { metadata: { type: rec.type, email, at: rec.receivedAt } });
  ctx.waitUntil(deliver(env, key, rec));
  return json({ ok: true, id: key }, 200, origin);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname !== '/api/lead') return env.ASSETS.fetch(req);
    const origin = req.headers.get('origin');
    if (req.method === 'OPTIONS') {
      if (!origin || !ALLOWED_ORIGINS.has(origin)) return new Response(null, { status: 403, headers: { vary: 'Origin' } });
      return new Response(null, { status: 204, headers: { ...corsHeaders(origin), 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'Content-Type', 'access-control-max-age': '86400' } });
    }
    if (req.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405, origin, { allow: 'POST, OPTIONS' });
    if (origin && !ALLOWED_ORIGINS.has(origin)) return json({ ok: false, error: 'forbidden' }, 403, null);
    const raw = await req.text();
    if (raw.length > 12000) return json({ ok: false, error: 'too_large' }, 413, origin);
    let b;
    try { b = JSON.parse(raw); } catch { return json({ ok: false, error: 'bad_json' }, 400, origin); }
    if (!b || typeof b !== 'object') return json({ ok: false, error: 'bad_body' }, 400, origin);
    const type = b.type === 'outreach' ? 'outreach' : b.type === 'unlock' ? 'unlock' : b.type === 'seller_inquiry' ? 'seller_inquiry' : b.type === 'seller_optout' ? 'seller_optout' : null;
    if (b.type === 'custom_search_alert') return handleCustomSearch(b, req, env, ctx, origin);
    if (b.type === 'dpa_help') return handleDpaHelp(b, req, env, ctx, origin);
    if (type === 'seller_inquiry' || type === 'seller_optout') return handleSeller(b, type, req, env, ctx, origin);
    if (!type) return json({ ok: false, error: 'bad_type' }, 400, origin);
    const name = clip(b.name, 120), email = clip(b.email, 160).toLowerCase(), phone = clip(b.phone, 40);
    if (!name || !/^\S+@\S+\.\S+$/.test(email)) return json({ ok: false, error: 'name_email_required' }, 400, origin);
    const now = new Date();
    const rec = { type, receivedAt: now.toISOString(), receivedAtPT: pt(now), name, email, phone, country: req.cf && req.cf.country ? req.cf.country : '' };
    if (type === 'unlock') {
      const trigger = TRIGGERS.has(b.trigger) ? b.trigger : null;
      if (!trigger) return json({ ok: false, error: 'bad_trigger' }, 400, origin);
      rec.trigger = trigger;
      const p = b.property;
      rec.property = p && typeof p === 'object' && ID_RE.test(String(p.id)) ? { id: String(p.id), city: clip(p.city, 60), zip: clip(String(p.zip || ''), 10), rate: Number.isFinite(+p.rate) ? +p.rate : null, loanType: clip(p.loanType, 20) } : null;
    } else {
      rec.ids = Array.isArray(b.ids) ? b.ids.map(String).filter((x) => ID_RE.test(x)).slice(0, 100) : [];
      rec.homes = Array.isArray(b.homes) ? b.homes.filter((h) => h && ID_RE.test(String(h.id))).slice(0, 100).map((h) => ({ id: String(h.id), city: clip(h.city, 60), zip: clip(String(h.zip || ''), 10), rate: Number.isFinite(+h.rate) ? +h.rate : null, loanType: clip(h.loanType, 20) })) : [];
      rec.plan = clip(b.plan, 80);
      rec.note = clip(b.note, 1500);
    }
    const key = 'lead:' + String(now.getTime()).padStart(13, '0') + ':' + crypto.randomUUID().slice(0, 8);
    rec.id = key;
    // 1) Durable capture first: the lead is never lost even if Sierra is down.
    await env.LEADS.put(key, JSON.stringify(rec), { metadata: { type, email, at: rec.receivedAt } });
    // 2) Deliver to Sierra CRM in the background and record the result on the KV record.
    ctx.waitUntil(deliver(env, key, rec));
    return json({ ok: true, id: key }, 200, origin);
  },
};
