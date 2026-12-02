// Actualiza data/orcid.json desde la API pública de ORCID (+ Crossref para autores/revista y OpenAlex para citas).
// Se ejecuta a diario en GitHub Actions (Node 20+, sin dependencias). Si algo falla, conserva el archivo anterior.
import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = async (p) => JSON.parse(await readFile(new URL(p, root), 'utf8'));
const write = (p, o) => writeFile(new URL(p, root), JSON.stringify(o, null, 2) + '\n');
const ORCID = '0000-0002-4562-6491';
const MAILTO = 'mcolome17' + '@' + 'uasd.edu.do'; // identifica las consultas ante Crossref/OpenAlex
const now = new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJSON(url, headers = {}) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': `academic-site (mailto:${MAILTO})`, ...headers } });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return await r.json();
    } catch (e) {
      if (i === 2) throw e;
      await sleep(1500 * (i + 1));
    }
  }
}

// ---------- ORCID (+ Crossref + OpenAlex) ----------
async function updateOrcid() {
  const data = await getJSON(`https://pub.orcid.org/v3.0/${ORCID}/works`, { Accept: 'application/json' });
  if (!data || !Array.isArray(data.group)) throw new Error('ORCID sin datos');

  // Caché de enriquecimientos previos para no repetir consultas a Crossref
  let prev = {};
  try { for (const w of (await read('data/orcid.json')).works || []) if (w.doi) prev[w.doi] = w; } catch {}

  const works = [];
  for (const g of data.group) {
    const s = g['work-summary']?.[0];
    if (!s) continue;
    const ids = [...(g['external-ids']?.['external-id'] || []), ...(s['external-ids']?.['external-id'] || [])];
    const doiId = ids.find((x) => x['external-id-type'] === 'doi');
    const doi = doiId ? String(doiId['external-id-value']).toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '') : null;
    const w = {
      title: s.title?.title?.value || '(sin título)',
      year: Number(s['publication-date']?.year?.value) || null,
      journal: s['journal-title']?.value || null,
      type: s.type || null,
      doi,
      url: doi ? `https://doi.org/${doi}` : s.url?.value || null,
      authors: null,
      citations: null,
    };
    if (doi) {
      const cached = prev[doi];
      if (cached?.authors && cached._enriched && Date.now() - Date.parse(cached._enriched) < 30 * 864e5) {
        Object.assign(w, { authors: cached.authors, journal: w.journal || cached.journal, _enriched: cached._enriched });
      } else {
        try {
          const cr = await getJSON(`https://api.crossref.org/works/${encodeURIComponent(doi)}?mailto=${MAILTO}`);
          const m = cr?.message;
          if (m) {
            const a = (m.author || []).map((x) => [x.family, (x.given || '').split(/[\s-]+/).map((n) => n[0]).join('')].filter(Boolean).join(' '));
            w.authors = a.length > 6 ? a.slice(0, 6).join(', ') + ', et al.' : a.join(', ');
            w.journal = w.journal || m['container-title']?.[0] || null;
            w._enriched = now;
          }
          await sleep(200);
        } catch (e) { console.warn('Crossref:', doi, e.message); }
      }
    }
    works.push(w);
  }

  // Métricas y citas por obra desde OpenAlex (abierto y gratuito)
  let metrics = null;
  try {
    const au = await getJSON(`https://api.openalex.org/authors/orcid:${ORCID}?mailto=${MAILTO}`);
    if (au) {
      metrics = { works: au.works_count, citations: au.cited_by_count, h_index: au.summary_stats?.h_index ?? null, i10_index: au.summary_stats?.i10_index ?? null, source: 'OpenAlex' };
      const ox = await getJSON(`https://api.openalex.org/works?filter=author.id:${au.id.split('/').pop()}&per-page=200&select=doi,cited_by_count&mailto=${MAILTO}`);
      const byDoi = Object.fromEntries((ox?.results || []).filter((r) => r.doi).map((r) => [r.doi.replace('https://doi.org/', '').toLowerCase(), r.cited_by_count]));
      for (const w of works) if (w.doi && byDoi[w.doi] != null) w.citations = byDoi[w.doi];
    }
  } catch (e) { console.warn('OpenAlex:', e.message); }

  // Quitar duplicados por DOI o título y ordenar
  const seen = new Set();
  const uniq = works.filter((w) => { const k = w.doi || w.title.toLowerCase().replace(/\W+/g, ''); if (seen.has(k)) return false; seen.add(k); return true; });
  uniq.sort((a, b) => (b.year || 0) - (a.year || 0) || a.title.localeCompare(b.title));
  if (!uniq.length) throw new Error('ORCID devolvió 0 obras; se conserva la versión anterior');
  await write('data/orcid.json', { updated: now, orcid: ORCID, metrics, works: uniq });
  console.log(`ORCID: ${uniq.length} obras`);
}


try { await updateOrcid(); }
catch (e) { console.error('ORCID:', e.message, '— se conservan los datos anteriores'); }
