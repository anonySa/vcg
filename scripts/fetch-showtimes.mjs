#!/usr/bin/env node
/**
 * "Now in cinemas" for the film panel → cinemas.json (Showtimes API, free plan).
 *
 *  - how many showings each film has right now in AT, DE, GB and US
 *  - today's and tomorrow's showtimes in Vienna, with booking links and OV / OmU
 *
 * Free plan: non-commercial use only, 200 requests a week, 50 results a page,
 * 1 request a second. MAX_REQUESTS keeps a daily run (7 × 24 = 168) under that
 * and leaves room for a manual one. Switzerland isn't covered by the API.
 *
 * Needs data.json (run fetch-data.mjs first) and SHOWTIMES_TOKEN. Without the
 * token it does nothing, and the page simply shows no showtimes.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const TOKEN = process.env.SHOWTIMES_TOKEN;
if (!TOKEN) { console.log('SHOWTIMES_TOKEN is not set, skipping showtimes.'); process.exit(0); }

const API          = 'https://api.showtimes-api.com/v5';
const ROOT         = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_REQUESTS = 24;
const COUNTRIES    = ['AT', 'DE', 'GB', 'US'];
const CITY         = { country: 'AT', tz: 'Europe/Vienna', latitude: 48.2082, longitude: 16.3738, radius_km: 15 };

let used = 0;
async function get(path, params) {
  if (used >= MAX_REQUESTS) return null;                         // today's share is spent
  if (used) await new Promise(res => setTimeout(res, 1100));     // 1 request a second
  used++;
  const r = await fetch(`${API}${path}?${new URLSearchParams({ per_page: '50', ...params })}`, {
    headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/json' }, signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`Showtimes API ${r.status} ${path}`);   // incl. 429: keep the last good file
  return r.json();
}

const dayIn = (tz, plus) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(Date.now() + plus * 864e5));
const webLink = u => /^https?:\/\//.test(u || '') ? u : '';
/* "cineplexx_at" + "Millennium City" → "Cineplexx Millennium City". Only for real brands (the API also
   lists ticketing systems as chains) and only where the name alone is just a place. */
const BRANDS = { cineplexx: 'Cineplexx', hollywood_megaplex: 'Hollywood Megaplex' };
function cinemaName(c) {
  const brand = BRANDS[(c.chain || '').replace(/_[a-z]{2}$/, '')];
  if (!brand || c.name.toLowerCase().includes(brand.toLowerCase()) || /kino|cinema|ceenema|studio|artis/i.test(c.name)) return c.name;
  return brand + ' ' + c.name;
}
/* Original version tags as Austrian cinemas use them; '' when dubbed, German or unknown */
function versionTag(show, original) {
  const audio = show.audio_languages || [], subs = show.subtitle_languages || [];
  if (!original || original === 'deu' || !audio.includes(original) || audio.includes('deu')) return '';
  return subs.includes('deu') ? 'OmU' : subs.includes('eng') ? 'OmeU' : 'OV';
}

const { releases } = JSON.parse(await readFile(join(ROOT, 'data.json'), 'utf8'));
const soon = dayIn(CITY.tz, 14);                                 // started, or close enough for previews
const idsFor = c => releases
  .filter(f => { const d = f.dates[c] || (c === 'AT' ? f.dates.DE : null); return d && d <= soon; })
  .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
  .slice(0, 50)                                                  // the API takes 50 films per request
  .map(f => f.id.replace('tmdb', '')).join(',');

const counts = {}, films = {};
for (const c of COUNTRIES) {
  counts[c] = {};
  const ids = idsFor(c); if (!ids) continue;
  const res = await get('/films', { country: c, tmdb_id: ids });
  (res ? res.data : []).forEach(f => {
    if (!f.tmdb_id) return;
    if (f.showtimes_count) counts[c]['tmdb' + f.tmdb_id] = f.showtimes_count;
    if (c === CITY.country) films[f.id] = { id: 'tmdb' + f.tmdb_id, original: f.original_language };
  });
}

const near = { country: CITY.country, latitude: CITY.latitude, longitude: CITY.longitude, radius_km: CITY.radius_km };
const cinemas = {}, days = {};
const list = await get('/cinemas', near);
(list ? list.data : []).forEach(c => { cinemas[c.id] = { name: cinemaName(c), link: webLink(c.link) }; });

for (const plus of [0, 1]) {
  const day = dayIn(CITY.tz, plus), shows = [];
  let cursor = null, complete = false;
  do {
    const res = await get('/showtimes', { ...near, tmdb_id: idsFor(CITY.country), from: day, to: dayIn(CITY.tz, plus + 1), ...(cursor ? { cursor } : {}) });
    if (!res) break;
    res.data.forEach(s => {
      if (!cinemas[s.cinema_id] || s.sold_out) return;
      s.film_ids.filter(id => films[id]).forEach(id =>
        shows.push([films[id].id, s.cinema_id, s.starts_at, versionTag(s, films[id].original), webLink(s.booking_link) || webLink(s.listing_page_link)]));
    });
    cursor = res.meta && res.meta.next_cursor;
    complete = !cursor;
  } while (cursor);
  days[day] = { complete, shows };
}

await writeFile(join(ROOT, 'cinemas.json'), JSON.stringify({ generated_at: new Date().toISOString(), counts, vienna: { cinemas, days } }));
console.log(`Showtimes: ${used} requests, ${Object.keys(cinemas).length} Vienna cinemas, ` +
  Object.entries(days).map(([d, x]) => `${d}: ${x.shows.length}${x.complete ? '' : ' (cut off)'}`).join(', '));
