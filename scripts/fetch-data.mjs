#!/usr/bin/env node
/**
 * 31mm snapshot builder.
 *
 * Fetches DACH + UK + US theatrical release dates from TMDB and writes
 * a static data.json that the site loads, plus details.json (synopsis,
 * cast, trailers, streaming, similar films) that the page loads only when
 * someone opens a film. German trailers come from KinoCheck (no key).
 * The TMDB token is read from
 * the TMDB_TOKEN environment variable and NEVER ends up in the output —
 * so data.json is safe to publish.
 *
 * Run locally:   TMDB_TOKEN=xxxx node scripts/fetch-data.mjs
 * In CI:         token comes from a GitHub Actions secret.
 *
 * Node 18+ required (uses global fetch).
 *
 * ── Deploy (GitHub Pages) ─────────────────────────────────────────────
 * 1. Push to GitHub (public repo → free Pages + Actions).
 * 2. Settings → Secrets and variables → Actions → new secret
 *      name  TMDB_TOKEN   value  <your TMDB read access token>
 * 3. Settings → Pages → Source: Deploy from branch `main`, folder `/`.
 * 4. Actions → "Update data.json" → Run workflow (seeds fresh data once).
 * After that the workflow refreshes data.json daily at 04:17 UTC.
 */
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const TMDB_TOKEN = process.env.TMDB_TOKEN;
if (!TMDB_TOKEN) {
  console.error('ERROR: TMDB_TOKEN environment variable is not set.');
  process.exit(1);
}

const TMDB_BASE    = 'https://api.themoviedb.org/3';
const MAX_PAGES    = 5;                       // top ~100 by popularity per region
const REGION_CODES = ['DE', 'AT', 'CH', 'GB', 'US'];
const EXCL_LANG    = new Set(['hi','te','ta','ml','kn','bn','mr','pa']); // South-Asian
// New films by these studios aren't covered by the Austrian nonstop Kinoabo; 20th Century and Searchlight are
const DISNEY       = /^(Walt Disney|Disney|Pixar|Marvel Studios|Lucasfilm)/;
const ROOT         = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_PATH     = join(ROOT, 'data.json');
const DETAILS_PATH = join(ROOT, 'details.json');
const KINOCHECK    = 'https://api.kinocheck.com/movies';   // free, 1,000 requests a day without a key

async function tmdbGet(path, params) {
  let url = TMDB_BASE + path;
  if (params) {
    const qs = new URLSearchParams(params).toString();
    if (qs) url += '?' + qs;
  }
  for (let attempt = 1; attempt <= 4; attempt++) {
    const r = await fetch(url, {
      headers: { Authorization: 'Bearer ' + TMDB_TOKEN, Accept: 'application/json' },
    });
    if (r.ok) return r.json();
    if (r.status === 429) {                   // rate limited → back off and retry
      const wait = (Number(r.headers.get('retry-after')) || attempt) * 1000;
      await new Promise(res => setTimeout(res, wait));
      continue;
    }
    throw new Error('TMDB ' + r.status + ' ' + path);
  }
  throw new Error('TMDB rate-limited (gave up): ' + path);
}

function windowDates() {
  const now   = new Date();
  const start = new Date(now); start.setDate(start.getDate() - 21);   // site shows the last 14 days, plus a week of slack
  const end   = new Date(now); end.setDate(end.getDate() + 182);
  const iso = d => d.toISOString().slice(0, 10);
  return { start: iso(start), end: iso(end) };
}

async function runBatched(items, n, worker) {
  const out = [];
  for (let i = 0; i < items.length; i += n) {
    out.push(...await Promise.all(items.slice(i, i + n).map(worker)));
    process.stdout.write(`\r  detail ${Math.min(i + n, items.length)}/${items.length}`);
  }
  process.stdout.write('\n');
  return out;
}

/* German trailer from KinoCheck; null when it has none or doesn't answer */
async function kinocheckTrailer(tmdbId) {
  try {
    const r = await fetch(`${KINOCHECK}?tmdb_id=${tmdbId}&language=de&categories=Trailer`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return null;
    const v = (await r.json()).trailer;
    return v && v.language === 'de' && YT_ID.test(v.youtube_video_id || '') ? { yt: v.youtube_video_id, kc: v.url || 'https://kinocheck.de/' } : null;
  } catch { return null; }
}
const YT_ID = /^[\w-]{6,20}$/;
/* Best TMDB video in one language: official trailers first, then any trailer, then teasers */
function tmdbTrailer(videos, lang) {
  const score = v => (v.type === 'Trailer' ? 2 : 0) + (v.official ? 1 : 0);
  const v = videos
    .filter(v => v.site === 'YouTube' && v.iso_639_1 === lang && ['Trailer', 'Teaser'].includes(v.type) && YT_ID.test(v.key || ''))
    .sort((a, b) => score(b) - score(a))[0];
  return v ? { yt: v.key } : null;
}
/* Everything the detail panel shows; empty fields are left out to keep the file small */
async function filmDetails(id, d, trDe, inDach) {
  const out = {};
  const textDe = trDe.map(x => (x.data && x.data.overview || '').trim()).find(Boolean);
  if (d.overview) out.text = d.overview.trim();
  if (textDe) out.text_de = textDe;

  const cast = ((d.credits && d.credits.cast) || []).slice(0, 8).map(c => c.character ? [c.name, c.character] : [c.name]);
  if (cast.length) out.cast = cast;

  const videos = (d.videos && d.videos.results) || [];
  const de = (inDach && await kinocheckTrailer(id)) || tmdbTrailer(videos, 'de');
  const en = tmdbTrailer(videos, 'en');
  if (de) out.trailer_de = de;
  if (en) out.trailer = en;

  const prov = (d['watch/providers'] && d['watch/providers'].results) || {}, watch = {};
  REGION_CODES.forEach(rc => {
    const p = prov[rc]; if (!p) return;
    const names = (...lists) => [...new Set(lists.flatMap(l => l || []).map(x => x.provider_name))];
    const stream = names(p.flatrate, p.free, p.ads), rent = names(p.rent, p.buy);
    if (stream.length || rent.length) watch[rc] = { stream, rent, link: p.link || '' };
  });
  if (Object.keys(watch).length) out.watch = watch;

  const similar = ((d.recommendations && d.recommendations.results) || []).filter(m => m.poster_path).slice(0, 6)
    .map(m => ({ id: m.id, title: m.title, year: (m.release_date || '').slice(0, 4), poster: m.poster_path }));
  if (similar.length) out.similar = similar;
  return out;
}

async function build() {
  const { start, end } = windowDates();
  console.log(`Window: ${start} → ${end}`);

  // 1. Genre map
  const gdata = await tmdbGet('/genre/movie/list', { language: 'en-US' });
  const genreMap = {};
  (gdata.genres || []).forEach(g => { genreMap[g.id] = g.name; });

  // 2. Discover across all tracked regions, deduplicated by id
  const discover = [];
  const seen = new Set();
  for (const region of REGION_CODES) {
    let page = 1;
    while (page <= MAX_PAGES) {
      const data = await tmdbGet('/discover/movie', {
        region,
        'release_date.gte': start,
        'release_date.lte': end,
        with_release_type:  '2|3',
        sort_by:            'popularity.desc',
        language:           'en-US',
        page:               String(page),
      });
      const results = data.results || [];
      if (!results.length) break;
      for (const m of results) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          discover.push({
            id:            m.id,
            genre_ids:     m.genre_ids || [],
            poster_path:   m.poster_path || '',
            backdrop_path: m.backdrop_path || '',
            popularity:    m.popularity || 0,
          });
        }
      }
      if (page >= (data.total_pages || 1)) break;
      page++;
    }
    console.log(`  discovered ${region}: ${discover.length} unique so far`);
  }

  const details = {};
  // 3. Per-movie detail (theatrical dates + certs + director + genres + German title)
  const enriched = await runBatched(discover, 8, async ({ id, genre_ids, poster_path, backdrop_path, popularity }) => {
    try {
      const d = await tmdbGet('/movie/' + id, {
        append_to_response: 'release_dates,credits,translations,videos,watch/providers,recommendations',
        include_video_language: 'de,en',
        language:           'en-US',
      });
      if (EXCL_LANG.has(d.original_language)) return null;

      const countries = (d.release_dates && d.release_dates.results) || [];
      const pickDate = entry => {
        if (!entry) return { date: null, cert: '' };
        const rd = (entry.release_dates || []).find(x => x.type === 2 || x.type === 3);
        return rd && rd.release_date
          ? { date: rd.release_date.slice(0, 10), cert: rd.certification || '' }
          : { date: null, cert: '' };
      };
      const picks = {};
      REGION_CODES.forEach(rc => { picks[rc] = pickDate(countries.find(c => c.iso_3166_1 === rc)); });

      const anyInWindow = REGION_CODES.some(rc => {
        const dt = picks[rc].date;
        return dt && dt >= start && dt <= end;
      });
      if (!anyInWindow) return null;

      const crew = (d.credits && d.credits.crew) || [];
      const dir  = crew.find(c => c.job === 'Director');

      let genres = genre_ids.map(gid => genreMap[gid]).filter(Boolean);
      if (!genres.length) genres = (d.genres || []).map(g => g.name);

      // German title (DE first, then AT/CH); TMDB leaves it empty when it matches the original
      const trDe = ((d.translations && d.translations.translations) || []).filter(x => x.iso_639_1 === 'de');
      const trPick = trDe.find(x => x.iso_3166_1 === 'DE') || trDe.find(x => x.data && x.data.title);
      const titleDe = (trPick && trPick.data && trPick.data.title || '').trim();

      const dates = {}, certs = {};
      REGION_CODES.forEach(rc => { dates[rc] = picks[rc].date; certs[rc] = picks[rc].cert; });

      details['tmdb' + id] = await filmDetails(id, d, trDe, !!(dates.DE || dates.AT || dates.CH));

      return {
        id:         'tmdb' + id,
        dates,
        certs,
        title:      d.title || '',
        ...(titleDe && titleDe !== d.title ? { title_de: titleDe } : {}),
        ...((d.production_companies || []).some(c => DISNEY.test(c.name)) ? { disney: true } : {}),
        genre:      genres,
        director:   dir ? dir.name : '',
        runtime:    d.runtime ? String(d.runtime) : '',
        poster:     poster_path || d.poster_path || '',
        backdrop:   backdrop_path || d.backdrop_path || '',
        popularity,
      };
    } catch {
      return null;
    }
  });

  const releases = enriched.filter(Boolean).sort((a, b) => {
    const ad = a.dates.DE || a.dates.AT || a.dates.CH || a.dates.GB || a.dates.US || '';
    const bd = b.dates.DE || b.dates.AT || b.dates.CH || b.dates.GB || b.dates.US || '';
    return ad.localeCompare(bd);
  });

  const out = {
    generated_at: new Date().toISOString(),
    fetched_at:   Date.now(),
    window:       { start, end },
    count:        releases.length,
    releases,
  };
  await writeFile(OUT_PATH, JSON.stringify(out));
  await writeFile(DETAILS_PATH, JSON.stringify({ generated_at: out.generated_at, films: details }));
  const n = k => Object.values(details).filter(x => x[k]).length;
  console.log(`Wrote ${releases.length} releases → ${OUT_PATH}`);
  console.log(`Details: ${n('text')} synopses (${n('text_de')} German), ${n('trailer_de')} German + ${n('trailer')} English trailers, ${n('watch')} streaming, ${n('similar')} similar`);
}

build().catch(err => { console.error(err); process.exit(1); });
