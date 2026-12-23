// Builds tenders.json from the UK government's Find a Tender service.
// If anything looks wrong it stops, so the site keeps the last good list.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const BASE = 'https://www.find-tender.service.gov.uk';
const CPV = ['90910000', '90911000', '90911200', '90919000', '90919200', '90919300'];
const REGION = { UKC: 'North East', UKD: 'North West', UKE: 'Yorkshire and the Humber', UKF: 'East Midlands', UKG: 'West Midlands', UKH: 'East of England', UKI: 'London', UKJ: 'South East', UKK: 'South West', UKL: 'Wales', UKM: 'Scotland', UKN: 'Northern Ireland' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(path) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(BASE + path, { headers: { 'User-Agent': 'mopboard.co.uk tender list (hello@mopboard.co.uk)' }, signal: AbortSignal.timeout(30000) });
    if (r.ok) return r.text();
    if (r.status !== 429 && r.status < 500) throw Error(`${r.status} ${path}`);
    await sleep((Number(r.headers.get('retry-after')) || 30) * 1000 + 2000);
  }
  throw Error(`gave up on ${path}`);
}

export function toItem(pack, now = Date.now()) {
  const rel = pack.releases.filter(r => r.tender).sort((a, b) => b.date.localeCompare(a.date))[0];
  if (!rel) return null;
  const t = rel.tender, first = t.expressionOfInterestDeadline, end = t.tenderPeriod?.endDate || first;
  if (t.status !== 'active' || !end || Date.parse(end) <= now) return null;
  if (first && Date.parse(first) <= now) return null;
  const items = t.items || [], place = items.flatMap(i => i.deliveryAddresses || []);
  if (place.some(a => a.country && a.country !== 'GB')) return null;
  if (!place.some(a => a.region) && /british council|foreign, commonwealth/i.test(rel.buyer?.name || '')) return null;
  const codes = [t.classification?.id, ...items.flatMap(i => [i.classification?.id, ...(i.additionalClassifications || []).map(c => c.id)])].filter(Boolean);
  if (!codes.some(c => /^909[12]/.test(c))) return null;
  if (codes.some(c => !/^(909|85142|9072)/.test(c)) && !/clean|convenience/i.test(t.title)) return null;
  const v = t.value || {}, gross = v.amountGross > 1000 ? v.amountGross : null, net = v.amount > 1000 ? v.amount : null;
  const buyer = rel.parties?.find(p => p.roles?.includes('buyer'));
  return {
    id: rel.ocid, notice: rel.id, buyer: (rel.buyer?.name || buyer?.name || '').trim(),
    title: t.title.replace(/\s+/g, ' ').trim(),
    town: buyer?.address?.locality || '', postcode: buyer?.address?.postalCode || '',
    regions: [...new Set(place.map(a => REGION[(a.region || '').slice(0, 3)]).filter(Boolean))],
    value: (v.currency || 'GBP') === 'GBP' ? (gross ?? net ?? null) : null, vat: gross != null,
    closes: end, first: first || null, questions: t.enquiryPeriod?.endDate || null,
    sme: (t.lots || []).some(l => l.suitability?.sme)
  };
}

// Place photos come from Wikimedia Commons, with the author and licence kept.
const UA = { 'User-Agent': 'mopboard.co.uk tender list (hello@mopboard.co.uk)' };
const BAD = /\b(map|plan|logo|plaque|grave|cemetery|memorial|war|crash|bus|train|locomotive|tram|portrait|interior|boys?|girls?|people|pupils?|children|students?|team|bird|flower|fungus|insect|coin|painting|engraving|drawing|poster|statue|toilet|1[5-9]\d\d)\b/i;
const text = h => String(h || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#0?39;|&quot;/g, "'").replace(/\s+/g, ' ').trim();
async function commons(q) {
  const r = await fetch('https://commons.wikimedia.org/w/api.php?format=json&action=query&prop=imageinfo&iiprop=url|extmetadata|mime|size&iiurlwidth=640&' + q, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw Error('commons ' + r.status);
  await sleep(700);
  return Object.values((await r.json()).query?.pages || {});
}
const core = b => b.replace(/\(.*?\)/g, '').replace(/\b(the|of|and|c of e|ltd|limited|multi|academy trust|academies trust|trust|council|district|borough|town|city|catholic|voluntary)\b/gi, ' ').replace(/[^\w' ]/g, ' ').replace(/\s+/g, ' ').trim();
function pick(pages, buyer, near) {
  const key = core(buyer).toLowerCase(), words = key.split(' ').filter(w => w.length > 3);
  return pages.map(p => {
    const i = p.imageinfo?.[0], m = i?.extmetadata || {}, t = p.title.replace(/^File:|\.\w+$/g, '').replace(/ - geograph.*$/i, '').replace(/_/g, ' ').trim(), lic = text(m.LicenseShortName?.value);
    if (!i || i.mime !== 'image/jpeg' || i.width < 600 || i.width / i.height < 1.1 || BAD.test(t) || !/^(CC BY|CC0|Public domain)/i.test(lic)) return null;
    const hits = words.filter(w => t.toLowerCase().includes(w)).length, named = words.length > 0 && hits === words.length;
    let s = named ? 100 : hits * 12;
    if (/school|college|academy|council|civic|town hall|library/i.test(t)) s += 25;
    if (/street|road|high st|church|centre|market|building|house/i.test(t)) s += 8;
    if (!near && !named) return null;
    return { s, photo: { src: i.thumburl, page: i.descriptionurl, title: t, by: text(m.Artist?.value).slice(0, 60) || 'Unknown', lic, near: !named } };
  }).filter(Boolean).sort((a, b) => b.s - a.s)[0]?.photo || null;
}
async function photo(it, fixed) {
  if (fixed === null) return null;
  if (fixed) { const f = pick(await commons('titles=' + encodeURIComponent(fixed.file)), it.buyer, true); return f && { ...f, title: fixed.title || f.title, near: fixed.near ?? f.near }; }
  const byName = pick(await commons('generator=search&gsrnamespace=6&gsrlimit=30&gsrsearch=' + encodeURIComponent('"' + core(it.buyer) + '"')), it.buyer, false);
  if (byName) return byName;
  if (!it.postcode) return null;
  const g = await fetch('https://api.postcodes.io/postcodes/' + encodeURIComponent(it.postcode), { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!g.ok) return null;
  const { latitude, longitude } = (await g.json()).result;
  for (const radius of [500, 1500, 4000]) {
    const f = pick(await commons(`generator=geosearch&ggscoord=${latitude}|${longitude}&ggsradius=${radius}&ggslimit=50&ggsnamespace=6`), it.buyer, true);
    if (f) return f;
  }
  return null;
}
const readJson = (f, d) => existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d;

async function main() {
  const ids = new Set();
  for (const c of CPV) for (let p = 1; p <= 6; p++) {
    const found = [...(await get(`/search/opportunities?filters.status=tender&filters.cpv-codes=${c}&sort=newest&page=${p}`)).matchAll(/\/procurement\/(ocds-h6vhtk-[0-9a-z]+)/g)].map(m => m[1]);
    const before = ids.size; found.forEach(i => ids.add(i));
    await sleep(1500);
    if (new Set(found).size < 20 || ids.size === before) break;
  }
  if (ids.size < 5) throw Error(`only ${ids.size} tenders found`);
  const items = [];
  for (const id of ids) {
    const it = toItem(JSON.parse(await get(`/api/1.0/ocdsReleasePackages/${id}`)));
    if (it) items.push(it);
    await sleep(2500);
  }
  if (items.length < 3) throw Error(`only ${items.length} usable tenders`);
  const old = Object.fromEntries(readJson('tenders.json', { items: [] }).items.map(i => [i.id, i.photo])), fixed = readJson('photos.json', {});
  for (const it of items) {
    try { it.photo = it.id in fixed ? await photo(it, fixed[it.id]) : old[it.id] || await photo(it); }
    catch (e) { console.log('no photo', it.id, e.message); it.photo = old[it.id] || null; }
  }
  items.sort((a, b) => (a.first || a.closes).localeCompare(b.first || b.closes));
  writeFileSync('tenders.json', JSON.stringify({ updated: new Date().toISOString(), items }, null, 1) + '\n');
  console.log(`${items.length} of ${ids.size} tenders written`);
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await main();
