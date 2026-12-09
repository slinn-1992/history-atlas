// build: 1777300000
// History Atlas — external data loaders
// Fetches additional events and artifacts from public APIs at runtime.
// All loaders cache to localStorage to avoid repeated requests.
//
// Exposes:
//   window.ExternalLoaders.wikidata.loadEvents(opts)       -> Promise<Event[]>
//   window.ExternalLoaders.met.loadArtifacts(opts)         -> Promise<Event[]>
//   window.ExternalLoaders.smithsonian.loadArtifacts(opts) -> Promise<Event[]>
//   window.ExternalLoaders.loadAll(opts)                   -> Promise<{events, artifacts}>
//
// Event shape (matches window.HISTORY_EVENTS items):
//   { id, year, lat, lon, cat, title, desc, source, qid?, url?, image?, artist? }

(function () {
  'use strict';

  const CACHE_PREFIX = 'history-atlas:';
  const CACHE_VERSION = 'v9';
  const DEFAULT_TTL_DAYS = 30;

  // ---------------------------------------------------------------------------
  // Cache helpers — localStorage with TTL and quota-aware writes.
  // ---------------------------------------------------------------------------

  function cacheKey(name) { return CACHE_PREFIX + CACHE_VERSION + ':' + name; }

  function cacheGet(name, ttlDays) {
    if (ttlDays == null) ttlDays = DEFAULT_TTL_DAYS;
    try {
      const raw = localStorage.getItem(cacheKey(name));
      if (!raw) return null;
      const blob = JSON.parse(raw);
      if (!blob || typeof blob !== 'object') return null;
      const ageMs = Date.now() - (blob.t || 0);
      if (ageMs > ttlDays * 86400000) return null;
      return blob.v;
    } catch (e) { return null; }
  }

  function cacheSet(name, value) {
    try {
      localStorage.setItem(cacheKey(name), JSON.stringify({ t: Date.now(), v: value }));
      return true;
    } catch (e) {
      try {
        const keys = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.indexOf(CACHE_PREFIX) === 0) keys.push(k);
        }
        if (keys.length) localStorage.removeItem(keys[0]);
        localStorage.setItem(cacheKey(name), JSON.stringify({ t: Date.now(), v: value }));
        return true;
      } catch (e2) { return false; }
    }
  }

  function cacheClear() {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.indexOf(CACHE_PREFIX) === 0) keys.push(k);
    }
    keys.forEach(function (k) { localStorage.removeItem(k); });
    return keys.length;
  }

  // ---------------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------------

  // Gazetteer lookup that handles both [lat,lon] array and {lat,lon} object shapes.
  function gazLookup(name) {
    const gaz = window.GAZETTEER || {};
    const norm = window.normalizePlace || function (s) { return String(s || '').toLowerCase().trim(); };
    if (!name) return null;
    const key = norm(name);
    const hit = gaz[key];
    if (!hit) return null;
    if (Array.isArray(hit)) return { lat: hit[0], lon: hit[1] };
    if (typeof hit === 'object') return { lat: hit.lat, lon: hit.lon };
    return null;
  }

  // Try many sub-strings of a place string against the gazetteer.
  // "Naples, Italy" -> ['Naples, Italy', 'Naples', 'Italy'] — returns first hit.
  function fuzzyGazLookup(raw) {
    if (!raw) return null;
    const parts = String(raw).split(/,|;|\||\/|\(|\)/).map(function (s) { return s.trim(); }).filter(Boolean);
    const probes = [raw].concat(parts);
    for (const p of probes) {
      const hit = gazLookup(p);
      if (hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lon)) {
        return { lat: hit.lat, lon: hit.lon, matched: p };
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Wikidata SPARQL — bulk historical events with coordinates and dates.
  // ---------------------------------------------------------------------------


  // =========================================================================
  // Rate-limit detection and dynamic concurrency auto-tuning
  // =========================================================================
  let _rlActiveWorkers = 4;  // current allowed concurrency (auto-tuned)
  let _rlBackoffUntil = 0;   // epoch ms — workers pause until this time

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const WIKIDATA_ENDPOINT = 'https://query.wikidata.org/sparql';
  // QLever's Wikidata mirror — same SPARQL, dramatically faster on huge
  // subclass walks. Used as last-resort fallback when WDQS aborts even on
  // a single-year shard.
  const QLEVER_ENDPOINT = 'https://qlever.dev/api/wikidata';

  // QLever doesn't implement Wikidata's `SERVICE wikibase:label { ... }`
  // extension and 400s on queries that include it. Swap it for an OPTIONAL
  // rdfs:label clause which QLever supports natively.
  // Standard Wikidata PREFIX declarations required by QLever (not pre-registered).
  const WIKIDATA_PREFIXES = [
    'PREFIX wd: <http://www.wikidata.org/entity/>',
    'PREFIX wdt: <http://www.wikidata.org/prop/direct/>',
    'PREFIX wikibase: <http://wikiba.se/ontology#>',
    'PREFIX p: <http://www.wikidata.org/prop/>',
    'PREFIX ps: <http://www.wikidata.org/prop/statement/>',
    'PREFIX pq: <http://www.wikidata.org/prop/qualifier/>',
    'PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>',
    'PREFIX owl: <http://www.w3.org/2002/07/owl#>',
    'PREFIX schema: <http://schema.org/>',
  ].join('\n') + '\n';

  function rewriteForQlever(sparql) {
    // Strip the entire SERVICE/OPTIONAL label clause — QLever's strict parser
    // dislikes Wikidata-specific label-service syntax and FILTER(LANG()) on
    // optional rdfs:label patterns. Also remove ?eventLabel from SELECT.
    // Prepend required Wikidata PREFIX declarations (QLever no longer pre-registers them).
    let q = WIKIDATA_PREFIXES + sparql.replace(
      /\s*SERVICE\s+wikibase:label\s*\{[^}]*\}\s*/i,
      '\n'
    );
    q = q.replace(/SELECT\s+([^W]+?)\sWHERE/i, function (_m, vars) {
      const cleaned = vars.split(/\s+/).filter(v => v && v !== '?eventLabel').join(' ');
      return 'SELECT ' + cleaned + ' WHERE';
    });
    return q;
  }

  // Known-massive subclass trees. WDQS times out walking these even at
  // single-year resolution; QLever finishes them in seconds. For these
  // classes, runShardedSparql tries QLever first, WDQS only as a fallback.
  const QLEVER_FIRST = new Set([
    'Q486972',  // human settlement (millions of villages worldwide)
    'Q515',     // city
    'Q1370598', // place of worship
    'Q24398318',// religious building
    'Q44539',   // temple
    'Q317557',  // mosque
    'Q15275719',// recurring sporting event
    'Q4197743', // sports competition
    'Q207449',  // song
    'Q1802963', // piece of music
    'Q108',     // magazine
    'Q182832'   // work of art
  ]);

  // Wall-clock budget per (class x outer-shard). When exceeded, skip rest of
  // splits for that shard and move on. Without this, one bad class can hog
  // the entire run.
  const SHARD_BUDGET_MS = 90000;


  // NOTE: avoid catchall classes like Q1656682 (event) or Q1190554 (occurrence) —
  // their P279* subclass trees include most of Wikidata, which always times
  // out the SPARQL endpoint. Stick to specific subclasses.
  const WIKIDATA_BUCKETS = [
    { cat: 'war',         classes: ['Q178561', 'Q198', 'Q831663', 'Q645883', 'Q2334719', 'Q1066186', 'Q3199915', 'Q124734'],
                          note: 'battle, war, military operation, siege, rebellion, armed conflict' },
    { cat: 'disaster',    classes: ['Q3839081', 'Q8065', 'Q7944', 'Q168983', 'Q44424', 'Q484622', 'Q63100', 'Q3839139'],
                          note: 'disaster, earthquake, flood, fire, volcanic eruption, tsunami, epidemic, famine' },
    { cat: 'politics',    classes: ['Q40231', 'Q7944461', 'Q3024240', 'Q898712', 'Q3505847', 'Q175331', 'Q49773', 'Q47217'],
                          note: 'election, coup, assassination, treaty, protest, demonstration, social movement' },
    { cat: 'exploration', classes: ['Q40520120', 'Q2627975', 'Q2607936', 'Q1499085', 'Q1262889'],
                          note: 'expedition, voyage, archaeological discovery' },
    { cat: 'founding',    classes: ['Q19692233', 'Q28564', 'Q2624897', 'Q5164676', 'Q15916867', 'Q486972', 'Q515', 'Q1370598', 'Q24398318'],
                          note: 'founding, city establishment, dynasty, historical period, human settlement, city, place of worship, religious building (huge subtrees handled by recursive shard-split + QLever fallback)' },
    { cat: 'religion',    classes: ['Q105674487', 'Q2288144', 'Q3685827', 'Q1191573', 'Q3196867', 'Q3375722'],
                          note: 'religious gathering, synod, council, canonization, pilgrimage' },
    { cat: 'culture',     classes: ['Q182832', 'Q108', 'Q207449', 'Q1802963', 'Q4197743', 'Q132241', 'Q1457376', 'Q15275719'],
                          note: 'work of art, magazine, song, piece of music, sports competition, festival, exhibition, recurring sporting event' },
    { cat: 'science',     classes: ['Q11471', 'Q3001412', 'Q12136'],
                          note: 'scientific event, conference, congress' },
    { cat: 'other',       classes: ['Q13418847', 'Q124714'],
                          note: 'historical event, incident (specific subclasses only)' }
  ];

  // Single class, single time window. Keeps each query light so Wikidata
  // doesn't hit its 60s server-side timeout.
  function buildSparqlOne(classId, yearLo, yearHi, limit) {
    return [
      'SELECT ?event ?eventLabel ?date ?coord WHERE {',
      '  ?event wdt:P31/wdt:P279* wd:' + classId + ' .',
      '  ?event wdt:P585 ?date .',
      '  ?event wdt:P625 ?coord .',
      '  FILTER(YEAR(?date) >= ' + yearLo + ' && YEAR(?date) < ' + yearHi + ') .',
      '  SERVICE wikibase:label { bd:serviceParam wikibase:language "en" . }',
      '}',
      'LIMIT ' + (limit || 600)
    ].join('\n');
  }

  // Lighter fallback: no subclass expansion (P279*), direct instance only.
  function buildSparqlDirect(classId, yearLo, yearHi, limit) {
    return [
      'SELECT ?event ?eventLabel ?date ?coord WHERE {',
      '  ?event wdt:P31 wd:' + classId + ' .',
      '  ?event wdt:P585 ?date .',
      '  ?event wdt:P625 ?coord .',
      '  FILTER(YEAR(?date) >= ' + yearLo + ' && YEAR(?date) < ' + yearHi + ') .',
      '  SERVICE wikibase:label { bd:serviceParam wikibase:language "en" . }',
      '}',
      'LIMIT ' + (limit || 600)
    ].join('\n');
  }

  // Inception-date variant — for things that were *founded* rather than
  // happened on a date: cities, dynasties, institutions, kingdoms. These
  // typically use P571 (inception) or P580 (start time) instead of P585
  // (point in time), so the standard query misses them entirely.
  function buildSparqlInception(classId, yearLo, yearHi, limit) {
    // Full P31/P279* subclass walk so we don't miss subtypes. Timeouts are
    // handled at a higher level by recursive time-shard splitting.
    return [
      'SELECT ?event ?eventLabel ?date ?coord WHERE {',
      '  ?event wdt:P31/wdt:P279* wd:' + classId + ' .',
      '  ?event wdt:P625 ?coord .',
      '  { ?event wdt:P571 ?date . }',
      '    UNION',
      '  { ?event wdt:P580 ?date . FILTER NOT EXISTS { ?event wdt:P571 ?_ . } }',
      '  FILTER(YEAR(?date) >= ' + yearLo + ' && YEAR(?date) < ' + yearHi + ') .',
      '  SERVICE wikibase:label { bd:serviceParam wikibase:language "en" . }',
      '}',
      'LIMIT ' + (limit || 600)
    ].join('\n');
  }

  // Buckets where inception/start-time queries are useful. Picks the bucket
  // categories whose typical members are founded rather than scheduled.
  // Wide subclass trees (Q486972 human settlement, Q515 city, Q1370598 place
  // of worship, Q24398318 religious building, Q44539 temple) are now handled
  // by recursive time-shard splitting + QLever fallback — no class is dropped.
  const INCEPTION_BUCKETS = [
    { cat: 'founding',    classes: ['Q15916867', 'Q5164676', 'Q3024240'],
                          note: 'foundation/establishment, city founding event, historical period' },
    { cat: 'politics',    classes: ['Q6256', 'Q3624078', 'Q179164', 'Q133156', 'Q12277'],
                          note: 'country, sovereign state, republic, monarchy, kingdom' },
    { cat: 'religion',    classes: ['Q44539', 'Q317557'],
                          note: 'temple, mosque (church/place-of-worship trees removed — too broad)' },
    { cat: 'culture',     classes: ['Q33506', 'Q7075'],
                          note: 'museum, library' }
  ];

  // Five shards instead of three so each query stays within Wikidata's 60s
  // server-side timeout and a single dense century doesn't get truncated.
  const TIME_SHARDS = [
    { lo: -4000, hi: 500 },   // ancient (sparse, but big span)
    { lo: 500,   hi: 1200 },  // early/high medieval
    { lo: 1200,  hi: 1600 },  // late medieval / early modern
    { lo: 1600,  hi: 1900 },  // modern
    { lo: 1900,  hi: 2030 }   // contemporary
  ];

  function parseCoord(s) {
    const m = /Point\(([-0-9.]+)\s+([-0-9.]+)\)/.exec(s);
    if (!m) return null;
    return { lon: parseFloat(m[1]), lat: parseFloat(m[2]) };
  }

  // Run an arbitrary SPARQL query against any endpoint with a hard timeout.
  async function runSparqlAt(endpoint, sparql, timeoutMs) {
    if (timeoutMs == null) timeoutMs = 25000;
    const url = endpoint + '?format=json&query=' + encodeURIComponent(sparql);
    const ctl = new AbortController();
    const timer = setTimeout(function () { ctl.abort(); }, timeoutMs);
    try {
      const r = await fetch(url, { signal: ctl.signal });
      if (!r.ok) {
        // Rate-limit detection: 429 (Too Many Requests) or 503 (Service Unavailable)
        if (r.status === 429 || r.status === 503) {
          const retryAfterHeader = r.headers.get('Retry-After');
          const retryAfter = retryAfterHeader ? parseInt(retryAfterHeader, 10) : 10;
          const err = new Error('rate-limited');
          err.rateLimited = true;
          err.retryAfter = retryAfter;
          throw err;
        }
        let body = '';
        try { body = (await r.text()).slice(0, 400); } catch (_) {}
        throw new Error('SPARQL HTTP ' + r.status + ' ' + endpoint + ' :: ' + body);
      }
      return await r.json();
    } finally { clearTimeout(timer); }
  }
  async function runSparql(sparql, timeoutMs) {
    return runSparqlAt(WIKIDATA_ENDPOINT, sparql, timeoutMs);
  }

  // Recursive sharder. If a query aborts or returns exactly LIMIT rows
  // (truncation), split the time window in half and retry both halves —
  // down to single-year resolution. Has a wall-clock budget per outer call
  // so a bad class can't dominate the run, and tries QLever first for
  // known-massive subclass trees that always blow WDQS budgets.
  async function runShardedSparql(buildFn, classId, lo, hi, limit, opts) {
    opts = opts || {};
    const minWidth = opts.minWidth || 1;
    const directFn = opts.directFn || null;
    const onProgress = opts.onProgress || null;
    const tag = opts.tag || '';
    const out = [];
    const seenIds = new Set();
    const startedAt = Date.now();
    const budgetMs = opts.budgetMs || SHARD_BUDGET_MS;
    let lastReportAt = 0;
    let budgetExhausted = false;
    let cacheHits = 0;
    let networkFetches = 0;

    function absorb(rows) {
      for (const row of rows) {
        const u = row.event && row.event.value;
        if (!u || seenIds.has(u)) continue;
        seenIds.add(u);
        out.push(row);
      }
      // Throttle progress reports so we don't spam the UI.
      const now = Date.now();
      if (onProgress && now - lastReportAt > 800) {
        lastReportAt = now;
        onProgress({ stage: 'progress', classId: classId, count: out.length, elapsed: now - startedAt });
      }
    }

    async function tryWdqs(lo2, hi2, useDirect) {
      const sparql = useDirect && directFn
        ? directFn(classId, lo2, hi2, limit)
        : buildFn(classId, lo2, hi2, limit);
      const json = await runSparqlAt(WIKIDATA_ENDPOINT, sparql);
      return (json.results && json.results.bindings) || [];
    }
    async function tryQlever(lo2, hi2) {
      const sparql = rewriteForQlever(buildFn(classId, lo2, hi2, limit));
      const json = await runSparqlAt(QLEVER_ENDPOINT, sparql, 30000);
      return (json.results && json.results.bindings) || [];
    }

    async function attempt(lo2, hi2) {
      if (budgetExhausted) return;
      if (Date.now() - startedAt > budgetMs) {
        budgetExhausted = true;
        if (onProgress) onProgress({ stage: 'budget', classId: classId, shardRange: lo2 + '..' + hi2, elapsed: Date.now() - startedAt });
        return;
      }
      const subKey = 'sparql:' + classId + ':' + lo2 + '_' + hi2 + (tag ? ':' + tag : '');
      const cached = cacheGet(subKey, 30);
      if (cached && Array.isArray(cached)) {
        cacheHits++;
        if (onProgress) onProgress({ stage: 'shard-cached', classId: classId, shardRange: lo2 + '..' + hi2, count: cached.length });
        absorb(cached);
        return;
      }

      let rows = null;
      const useQleverFirst = QLEVER_FIRST.has(classId);

      if (useQleverFirst) {
        try {
          rows = await tryQlever(lo2, hi2);
          if (onProgress) onProgress({ stage: 'qlever', classId: classId, shardRange: lo2 + '..' + hi2, count: rows.length });
        } catch (e) { /* fall through to WDQS */ }
      }
      if (rows === null) {
        try { rows = await tryWdqs(lo2, hi2, false); } catch (e) { /* fall through */ }
      }
      const narrow = (hi2 - lo2) <= Math.max(minWidth * 4, 4);
      if (rows === null && narrow && directFn) {
        try { rows = await tryWdqs(lo2, hi2, true); } catch (e) { }
      }
      if (rows === null && narrow && !useQleverFirst) {
        try {
          rows = await tryQlever(lo2, hi2);
          if (onProgress) onProgress({ stage: 'qlever', classId: classId, shardRange: lo2 + '..' + hi2, count: rows.length });
        } catch (e) { }
      }

      if (rows === null) {
        if (hi2 - lo2 > minWidth) {
          const mid = Math.floor((lo2 + hi2) / 2);
          if (onProgress) onProgress({ stage: 'split', classId: classId, shardRange: lo2 + '..' + hi2, mid: mid, reason: 'timeout' });
          await attempt(lo2, mid);
          await attempt(mid, hi2);
        } else if (onProgress) {
          onProgress({ stage: 'skipped', classId: classId, shardRange: lo2 + '..' + hi2 });
        }
        return;
      }
      const truncated = rows.length >= limit;
      if (truncated && hi2 - lo2 > minWidth) {
        const mid = Math.floor((lo2 + hi2) / 2);
        if (onProgress) onProgress({ stage: 'split', classId: classId, shardRange: lo2 + '..' + hi2, mid: mid, reason: 'truncated' });
        await attempt(lo2, mid);
        await attempt(mid, hi2);
        return;
      }
      networkFetches++;
      cacheSet(subKey, rows);
      absorb(rows);
    }
    await attempt(lo, hi);
    if (onProgress) onProgress({ stage: 'resume-summary', cacheHits: cacheHits, networkFetches: networkFetches });
    return out;
  }

  async function wikidataLoadEvents(opts) {
    opts = opts || {};
    const force = !!opts.force;
    const buckets = opts.buckets || WIKIDATA_BUCKETS;
    const inceptionBuckets = opts.includeInception !== false
      ? (opts.inceptionBuckets || INCEPTION_BUCKETS)
      : [];
    const perClassPerShardLimit = opts.perClassPerShardLimit || 1200;
    const onProgress = opts.onProgress;
    // Cache key includes inception flag so toggling it triggers a fresh fetch.
    const cacheName = 'wikidata-events' + (inceptionBuckets.length ? '-inc' : '');

    if (!force) {
      const cached = cacheGet(cacheName);
      if (cached && Array.isArray(cached) && cached.length) {
        if (onProgress) onProgress({ stage: 'cached', count: cached.length });
        return cached;
      }
    }

    const results = [];
    const seen = new Set();
    let lastSaveAt = Date.now();


    function absorbRows(rows, bucketCat) {
      const startLen = results.length;
      for (const row of rows) {
        const qidUri = row.event && row.event.value;
        if (!qidUri) continue;
        const qid = qidUri.split('/').pop();
        if (seen.has(qid)) continue;
        seen.add(qid);
        const coord = parseCoord(row.coord && row.coord.value || '');
        if (!coord) continue;
        const dateStr = row.date && row.date.value;
        if (!dateStr) continue;
        const yMatch = /^(-?\d+)-/.exec(dateStr);
        if (!yMatch) continue;
        const year = parseInt(yMatch[1], 10);
        if (!Number.isFinite(year) || year < -4000 || year > 2030) continue;
        let title = (row.eventLabel && row.eventLabel.value) || '';
        if (!title || /^Q\d+$/.test(title)) {
          // Fallback synthetic title for rows where labels were skipped
          // (e.g. QLever responses). The atlas can backfill real labels later.
          title = 'Wikidata ' + qid;
        }
        results.push({
          id: 'wd-' + qid,
          year: year, lat: coord.lat, lon: coord.lon,
          cat: bucketCat,
          title: title,
          desc: '',
          source: 'wikidata',
          qid: qid,
          url: 'https://www.wikidata.org/wiki/' + qid
        });
      }
      return results.slice(startLen);
    }

    // Build a flat job list: every (bucket, class, shard) triple, for both
    // the main P585 pass and the inception P571/P580 pass. Then process with
    // a small worker pool so several SPARQL endpoints run concurrently.
    const jobs = [];
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i];
      for (let ci = 0; ci < b.classes.length; ci++) {
        for (let si = 0; si < TIME_SHARDS.length; si++) {
          jobs.push({
            kind: 'main',
            buildFn: buildSparqlOne, directFn: buildSparqlDirect,
            bucket: b.cat, bucketIndex: i, bucketCount: buckets.length + inceptionBuckets.length,
            classId: b.classes[ci], classIndex: ci, classCount: b.classes.length,
            shard: TIME_SHARDS[si], shardIndex: si, shardCount: TIME_SHARDS.length,
            tag: b.cat
          });
        }
      }
    }
    for (let i = 0; i < inceptionBuckets.length; i++) {
      const b = inceptionBuckets[i];
      const classes = b.classes || [];
      for (let ci = 0; ci < classes.length; ci++) {
        for (let si = 0; si < TIME_SHARDS.length; si++) {
          jobs.push({
            kind: 'inception',
            buildFn: buildSparqlInception, directFn: null,
            bucket: b.cat + ' (inception)', bucketIndex: buckets.length + i, bucketCount: buckets.length + inceptionBuckets.length,
            classId: classes[ci], classIndex: ci, classCount: classes.length,
            shard: TIME_SHARDS[si], shardIndex: si, shardCount: TIME_SHARDS.length,
            tag: b.cat + '-inc'
          });
        }
      }
    }

    const PARALLEL = opts.concurrency || 4;
    let nextJob = 0;
    let jobsDone = 0;
    let successfulJobs = 0;

    async function worker() {
      while (true) {
        // Rate-limit backoff: wait until _rlBackoffUntil time has passed
        if (Date.now() < _rlBackoffUntil) {
          const waitMs = _rlBackoffUntil - Date.now();
          if (waitMs > 0) await sleep(waitMs);
        }

        // Check if this worker should run (dynamic concurrency cap)
        // Count how many workers are currently active
        const activeWorkers = PARALLEL - (workers.length - activeWorkerCount);
        if (activeWorkers > _rlActiveWorkers) {
          // Too many workers active; back off briefly
          await sleep(100);
          continue;
        }

        const idx = nextJob++;
        if (idx >= jobs.length) return;
        const job = jobs[idx];
        if (onProgress) onProgress({
          stage: 'fetching',
          bucket: job.bucket,
          index: job.bucketIndex, total: job.bucketCount,
          classId: job.classId, classIndex: job.classIndex, classCount: job.classCount,
          shardIndex: job.shardIndex, shardCount: job.shardCount,
          shardRange: job.shard.lo + '..' + job.shard.hi,
          jobIndex: idx, jobTotal: jobs.length
        });
        try {
          const rows = await runShardedSparql(
            job.buildFn, job.classId, job.shard.lo, job.shard.hi, perClassPerShardLimit,
            { directFn: job.directFn, onProgress: onProgress, tag: job.tag }
          );
          const fresh = absorbRows(rows, job.kind === 'inception' ? job.bucket.replace(' (inception)', '') : job.bucket);
          // Hand new rows to the app as they arrive, so the map fills in
          // during the (long) full sweep instead of only at the very end.
          if (fresh.length && onProgress) onProgress({ stage: 'partial', rows: fresh, count: results.length });
          if (results.length && Date.now() - lastSaveAt > 10000) {
            cacheSet(cacheName, results);
            lastSaveAt = Date.now();
            if (onProgress) onProgress({ stage: 'saved', count: results.length });
          }
          // Successful job: restore worker capacity by 1 (up to max)
          successfulJobs++;
          _rlActiveWorkers = Math.min(4, _rlActiveWorkers + 1);
        } catch (e) {
          // Rate-limit error: reduce concurrency and backoff
          if (e.rateLimited) {
            _rlBackoffUntil = Date.now() + e.retryAfter * 1000;
            _rlActiveWorkers = Math.max(1, _rlActiveWorkers - 1);
            if (onProgress) onProgress({
              stage: 'rate-limited',
              endpoint: job.endpoint || 'wdqs',
              retryAfter: e.retryAfter,
              workers: _rlActiveWorkers
            });
            // Re-queue the job at the front to retry
            jobs.splice(nextJob, 0, job);
          } else {
            // Non-rate-limit error: report normally
            if (onProgress) onProgress({
              stage: 'error',
              bucket: job.bucket, classId: job.classId,
              shardRange: job.shard.lo + '..' + job.shard.hi,
              error: String(e)
            });
          }
        }
        jobsDone++;
      }
    }

    const workers = [];
    let activeWorkerCount = 0;
    for (let w = 0; w < PARALLEL; w++) {
      workers.push(worker());
      activeWorkerCount++;
    }
    await Promise.all(workers);

    // -------------------------------------------------------------------
    // Label backfill: rows that came back via QLever (or any path that
    // skipped labels) have placeholder titles like "Wikidata Q486972".
    // Fetch real English labels in batches via WDQS using VALUES — a
    // label-only query is fast even for 100 QIDs at once.
    // -------------------------------------------------------------------
    const placeholders = results.filter(r => /^Wikidata Q\d+$/.test(r.title));
    if (placeholders.length) {
      if (onProgress) onProgress({ stage: 'labels-start', count: placeholders.length });
      const BATCH = 100;
      const byQid = new Map();
      for (const r of placeholders) byQid.set(r.qid, r);
      const qids = Array.from(byQid.keys());
      let done = 0;
      for (let i = 0; i < qids.length; i += BATCH) {
        const slice = qids.slice(i, i + BATCH);
        const values = slice.map(q => 'wd:' + q).join(' ');
        const sparql = [
          'SELECT ?event ?label WHERE {',
          '  VALUES ?event { ' + values + ' }',
          '  ?event rdfs:label ?label .',
          '  FILTER(LANG(?label) = "en")',
          '}'
        ].join('\n');
        try {
          const json = await runSparqlAt(WIKIDATA_ENDPOINT, sparql, 30000);
          const rows = (json.results && json.results.bindings) || [];
          for (const row of rows) {
            const u = row.event && row.event.value;
            if (!u) continue;
            const qid = u.split('/').pop();
            const lbl = row.label && row.label.value;
            const r = byQid.get(qid);
            if (r && lbl) r.title = lbl;
          }
        } catch (e) {
          // best-effort: keep placeholders on failure
          console.warn('[ExternalLoaders] label backfill batch failed:', e);
        }
        done += slice.length;
        if (onProgress) onProgress({ stage: 'labels-progress', done: done, total: qids.length });
      }
      if (onProgress) onProgress({ stage: 'labels-done', count: placeholders.length });
      // Re-cache with patched titles so we don't have to re-resolve next run.
      cacheSet(cacheName, results);
    }

    cacheSet(cacheName, results);
    if (onProgress) onProgress({ stage: 'done', count: results.length });
    return results;
  }

  // ---------------------------------------------------------------------------
  // The Met Open Access — public collection API.
  // Met records often only populate `country` or `culture`, so we try many
  // fields and split comma-separated strings through the gazetteer.
  // ---------------------------------------------------------------------------

  // The Met blocks browser-origin requests with HTTP 403 + missing CORS headers.
  // When running through our local serve.js (which proxies /met-api/* to the
  // real upstream and adds CORS), use the proxy. Otherwise fall back to direct
  // (which will fail in modern browsers but lets unit tests run).
  const MET_ENDPOINT = (typeof location !== 'undefined' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1'))
    ? '/met-api'
    : 'https://collectionapi.metmuseum.org/public/collection/v1';
  // The Met retired /v1/search on 2026-10-01. Its replacement, /v1.1/search,
  // takes the same filters but pages results (default 100; we ask for 500).
  // Object lookups stay on /v1/objects.
  const MET_SEARCH_ENDPOINT = (typeof location !== 'undefined' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1'))
    ? '/met-search'
    : 'https://collectionapi.metmuseum.org/public/collection/v1.1';

  async function metSearch(query, opts) {
    opts = opts || {};
    const params = new URLSearchParams();
    params.set('q', query);
    params.set('limit', String(opts.limit || 500));
    params.set('hasImages', 'true');
    if (opts.geoLocation) params.set('geoLocation', opts.geoLocation);
    if (opts.dateBegin != null) params.set('dateBegin', String(opts.dateBegin));
    if (opts.dateEnd != null) params.set('dateEnd', String(opts.dateEnd));
    const r = await fetch(MET_SEARCH_ENDPOINT + '/search?' + params.toString());
    if (!r.ok) throw new Error('Met search HTTP ' + r.status);
    return r.json();
  }

  async function metObject(objectID) {
    const r = await fetch(MET_ENDPOINT + '/objects/' + objectID);
    if (!r.ok) throw new Error('Met object HTTP ' + r.status);
    return r.json();
  }

  function resolveMetPlace(obj) {
    const fields = [
      obj.city, obj.country, obj.state, obj.county, obj.region,
      obj.subregion, obj.locale, obj.locus, obj.excavation,
      obj.culture, obj.dynasty, obj.period
    ];
    for (const f of fields) {
      const hit = fuzzyGazLookup(f);
      if (hit) return hit;
    }
    return null;
  }

  function metParseYear(obj) {
    if (typeof obj.objectBeginDate === 'number' && obj.objectBeginDate !== 0) return obj.objectBeginDate;
    if (typeof obj.objectEndDate === 'number' && obj.objectEndDate !== 0) return obj.objectEndDate;
    const m = /(-?\d{3,4})/.exec(obj.objectDate || '');
    if (m) return parseInt(m[1], 10);
    return null;
  }

  // Geo-driven Met loader. Met objects rarely have city-level place fields,
  // but the search API supports geoLocation=<Country>, which directly returns
  // objects already tagged to that region. We then fall back to the requested
  // country's coordinates when the object's own fields don't resolve.
  const MET_GEO_COUNTRIES = [
    'Egypt', 'Greece', 'Italy', 'Turkey', 'Iran', 'Iraq', 'Syria',
    'Israel', 'India', 'China', 'Japan', 'Korea', 'Thailand', 'Vietnam',
    'Indonesia', 'Mexico', 'Peru', 'Colombia', 'France', 'England',
    'Germany', 'Spain', 'Russia', 'Ethiopia', 'Nigeria'
  ];

  // Sleep helper used by the Met throttle.
  function metSleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  // Throttled fetch with exponential backoff. The Met fronts their API with a
  // CDN that returns 429/503 (without CORS headers, so the browser shows it as
  // a CORS error) once burst limits are hit. Slowing down keeps us under.
  async function metFetch(url, attempt) {
    attempt = attempt || 0;
    try {
      const r = await fetch(url);
      if (r.status === 429 || r.status === 503) {
        throw new Error('Met HTTP ' + r.status);
      }
      return r;
    } catch (e) {
      if (attempt >= 2) throw e;
      // 1.5s, then 4s
      await metSleep(attempt === 0 ? 1500 : 4000);
      return metFetch(url, attempt + 1);
    }
  }

  async function metLoadArtifacts(opts) {
    opts = opts || {};
    const force = !!opts.force;
    const countries = opts.countries || MET_GEO_COUNTRIES;
    const maxPerCountry = opts.maxPerCountry || 50;
    const requestGapMs = opts.requestGapMs || 250;
    const onProgress = opts.onProgress;
    const cacheName = 'met-geo-' + countries.length + 'x' + maxPerCountry;

    if (!force) {
      const cached = cacheGet(cacheName);
      if (cached && Array.isArray(cached) && cached.length) {
        if (onProgress) onProgress({ stage: 'cached', count: cached.length });
        return cached;
      }
    }

    const results = [];
    const seen = new Set();
    let totalFetched = 0;
    let consecutiveErrors = 0;

    for (let ci = 0; ci < countries.length; ci++) {
      // If the CDN is hammering us, give up gracefully rather than hammer back.
      if (consecutiveErrors >= 4) {
        if (onProgress) onProgress({
          stage: 'aborted',
          reason: 'too many consecutive errors; CDN likely rate-limiting',
          country: countries[ci]
        });
        break;
      }

      const country = countries[ci];
      const fallback = gazLookup(country);
      if (onProgress) onProgress({
        stage: 'searching',
        country: country,
        index: ci, total: countries.length
      });

      let ids = [];
      try {
        const params = new URLSearchParams();
        params.set('q', '*');
        params.set('geoLocation', country);
        params.set('hasImages', 'true');
        params.set('limit', String(Math.max(maxPerCountry, 100)));
        const r = await metFetch(MET_SEARCH_ENDPOINT + '/search?' + params.toString());
        if (!r.ok) throw new Error('Met search HTTP ' + r.status);
        const j = await r.json();
        ids = (j.objectIDs || []).slice(0, maxPerCountry);
        consecutiveErrors = 0;
      } catch (e) {
        consecutiveErrors++;
        if (onProgress) onProgress({
          stage: 'error', country: country,
          error: String(e),
          consecutiveErrors: consecutiveErrors
        });
        await metSleep(1000);
        continue;
      }

      // Sequential object fetches with a small gap between each.
      // CONCURRENCY=1 is intentional — bursting object fetches is what
      // tips the CDN over the rate limit.
      let countryFetched = 0;
      let countryNotFound = 0;
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        await metSleep(requestGapMs);
        let obj = null;
        try {
          const r = await metFetch(MET_ENDPOINT + '/objects/' + id);
          if (r.ok) {
            const body = await r.json();
            // serve.js translates upstream Met 404s into 200 + {_notFound:true}
            // so the browser console stays clean. Treat that as a silent skip.
            if (body && body._notFound) {
              countryNotFound++;
              consecutiveErrors = 0;
            } else {
              obj = body;
              consecutiveErrors = 0;
            }
          } else if (r.status === 404) {
            // Direct 404 (no proxy) — silent skip too.
            countryNotFound++;
          } else {
            // Other non-OK statuses (5xx, 429) DO count as errors.
            consecutiveErrors++;
            if (consecutiveErrors >= 6) break;
          }
        } catch (e) {
          consecutiveErrors++;
          if (consecutiveErrors >= 6) break;
        }
        totalFetched++;
        if (!obj) continue;
        if (seen.has(obj.objectID)) continue;
        seen.add(obj.objectID);

        const year = metParseYear(obj);
        if (year == null) continue;

        let place = resolveMetPlace(obj);
        if (!place) place = fallback;
        if (!place) continue;

        results.push({
          id: 'met-' + obj.objectID,
          year: year, lat: place.lat, lon: place.lon,
          cat: 'culture',
          title: obj.title || obj.objectName || ('Met object ' + obj.objectID),
          desc: [obj.objectName, obj.culture, obj.period, obj.medium]
            .filter(Boolean).join(' \u00b7 '),
          source: 'met',
          url: obj.objectURL,
          image: obj.primaryImageSmall || obj.primaryImage || null,
          artist: obj.artistDisplayName || null,
          medium: obj.medium || null,
          period: obj.period || obj.dynasty || obj.reign || null,
          country: country
        });

        // Update progress every 5 objects so the UI feels alive.
        if (onProgress && (i % 5 === 0 || i === ids.length - 1)) {
          onProgress({
            stage: 'fetching',
            country: country,
            fetched: totalFetched,
            placed: results.length
          });
        }
      }
    }

    // Cache even partial results — better than refetching from zero next time.
    if (results.length) cacheSet(cacheName, results);
    if (onProgress) onProgress({ stage: 'done', count: results.length });
    return results;
  }

  // ---------------------------------------------------------------------------
  // Wikipedia GeoSearch — densifies coverage by querying articles near a set of
  // historical city/region centroids and pulling each article's first sentence
  // and (if present) parsed founding/event year.
  // ---------------------------------------------------------------------------

  const WIKI_ENDPOINT = 'https://en.wikipedia.org/w/api.php';

  // 60 historically-significant centroids spanning every continent and era.
  // Each is queried with a 50km radius for nearby articles.
  const WIKI_GEO_SEEDS = [
    { name: 'Rome',         lat: 41.9028, lon: 12.4964 },
    { name: 'Athens',       lat: 37.9838, lon: 23.7275 },
    { name: 'Constantinople', lat: 41.0082, lon: 28.9784 },
    { name: 'Alexandria',   lat: 31.2001, lon: 29.9187 },
    { name: 'Cairo',        lat: 30.0444, lon: 31.2357 },
    { name: 'Jerusalem',    lat: 31.7683, lon: 35.2137 },
    { name: 'Baghdad',      lat: 33.3152, lon: 44.3661 },
    { name: 'Damascus',     lat: 33.5138, lon: 36.2765 },
    { name: 'Mecca',        lat: 21.3891, lon: 39.8579 },
    { name: 'Isfahan',      lat: 32.6539, lon: 51.6660 },
    { name: 'Samarkand',    lat: 39.6270, lon: 66.9750 },
    { name: 'Delhi',        lat: 28.7041, lon: 77.1025 },
    { name: 'Varanasi',     lat: 25.3176, lon: 82.9739 },
    { name: 'Bangkok',      lat: 13.7563, lon: 100.5018 },
    { name: 'Angkor',       lat: 13.4125, lon: 103.8670 },
    { name: 'Hanoi',        lat: 21.0285, lon: 105.8542 },
    { name: 'Beijing',      lat: 39.9042, lon: 116.4074 },
    { name: 'Xi\'an',        lat: 34.3416, lon: 108.9398 },
    { name: 'Nanjing',      lat: 32.0603, lon: 118.7969 },
    { name: 'Shanghai',     lat: 31.2304, lon: 121.4737 },
    { name: 'Kyoto',        lat: 35.0116, lon: 135.7681 },
    { name: 'Nara',         lat: 34.6851, lon: 135.8048 },
    { name: 'Tokyo',        lat: 35.6762, lon: 139.6503 },
    { name: 'Seoul',        lat: 37.5665, lon: 126.9780 },
    { name: 'London',       lat: 51.5074, lon: -0.1278 },
    { name: 'Paris',        lat: 48.8566, lon: 2.3522 },
    { name: 'Madrid',       lat: 40.4168, lon: -3.7038 },
    { name: 'Cordoba',      lat: 37.8882, lon: -4.7794 },
    { name: 'Lisbon',       lat: 38.7223, lon: -9.1393 },
    { name: 'Amsterdam',    lat: 52.3676, lon: 4.9041 },
    { name: 'Berlin',       lat: 52.5200, lon: 13.4050 },
    { name: 'Vienna',       lat: 48.2082, lon: 16.3738 },
    { name: 'Prague',       lat: 50.0755, lon: 14.4378 },
    { name: 'Moscow',       lat: 55.7558, lon: 37.6173 },
    { name: 'Saint Petersburg', lat: 59.9311, lon: 30.3609 },
    { name: 'Kyiv',         lat: 50.4501, lon: 30.5234 },
    { name: 'Stockholm',    lat: 59.3293, lon: 18.0686 },
    { name: 'Carthage',     lat: 36.8585, lon: 10.3306 },
    { name: 'Timbuktu',     lat: 16.7666, lon: -3.0026 },
    { name: 'Aksum',        lat: 14.1303, lon: 38.7172 },
    { name: 'Great Zimbabwe', lat: -20.2680, lon: 30.9314 },
    { name: 'Cape Town',    lat: -33.9249, lon: 18.4241 },
    { name: 'Lagos',        lat: 6.5244, lon: 3.3792 },
    { name: 'Tenochtitlan', lat: 19.4326, lon: -99.1332 },
    { name: 'Cuzco',        lat: -13.5319, lon: -71.9675 },
    { name: 'Tikal',        lat: 17.2220, lon: -89.6237 },
    { name: 'Cahokia',      lat: 38.6553, lon: -90.0623 },
    { name: 'Boston',       lat: 42.3601, lon: -71.0589 },
    { name: 'New York',     lat: 40.7128, lon: -74.0060 },
    { name: 'Philadelphia', lat: 39.9526, lon: -75.1652 },
    { name: 'Washington',   lat: 38.9072, lon: -77.0369 },
    { name: 'Mexico City',  lat: 19.4326, lon: -99.1332 },
    { name: 'Lima',         lat: -12.0464, lon: -77.0428 },
    { name: 'Buenos Aires', lat: -34.6037, lon: -58.3816 },
    { name: 'Rio de Janeiro', lat: -22.9068, lon: -43.1729 },
    { name: 'Sydney',       lat: -33.8688, lon: 151.2093 },
    { name: 'Tehran',       lat: 35.6892, lon: 51.3890 },
    { name: 'Babylon',      lat: 32.5364, lon: 44.4208 },
    { name: 'Ur',           lat: 30.9626, lon: 46.1031 },
    { name: 'Persepolis',   lat: 29.9354, lon: 52.8916 }
  ];

  async function wikiGeoSearch(lat, lon, radiusM, limit) {
    const params = new URLSearchParams();
    params.set('action', 'query');
    params.set('format', 'json');
    params.set('origin', '*');
    params.set('list', 'geosearch');
    params.set('gscoord', lat + '|' + lon);
    params.set('gsradius', String(radiusM || 10000));
    params.set('gslimit', String(limit || 50));
    const r = await fetch(WIKI_ENDPOINT + '?' + params.toString());
    if (!r.ok) throw new Error('Wiki geosearch HTTP ' + r.status);
    const j = await r.json();
    return (j.query && j.query.geosearch) || [];
  }

  async function wikiPageExtracts(pageIds) {
    if (!pageIds.length) return {};
    const params = new URLSearchParams();
    params.set('action', 'query');
    params.set('format', 'json');
    params.set('origin', '*');
    params.set('prop', 'extracts|pageprops|info');
    params.set('exintro', '1');
    params.set('explaintext', '1');
    params.set('inprop', 'url');
    params.set('pageids', pageIds.join('|'));
    const r = await fetch(WIKI_ENDPOINT + '?' + params.toString());
    if (!r.ok) throw new Error('Wiki extract HTTP ' + r.status);
    const j = await r.json();
    return (j.query && j.query.pages) || {};
  }

  // Try to extract a year from the first sentence of a Wikipedia extract.
  // Looks for patterns like "founded in 1492", "established 800 BC",
  // "built around 200 AD", or a leading "(1066–1087)" date range.
  function wikiParseYear(extract) {
    if (!extract) return null;
    const text = extract.slice(0, 500);

    // Pattern: "in 1492" / "in 800 BC" / "around AD 200"
    const m1 = /\b(?:in|around|circa|c\.)\s+(\d{1,4})\s*(BC|BCE|AD|CE)?/i.exec(text);
    if (m1) {
      let y = parseInt(m1[1], 10);
      const era = (m1[2] || '').toUpperCase();
      if (era === 'BC' || era === 'BCE') y = -y;
      if (Math.abs(y) <= 4000) return y;
    }
    // Pattern: leading "(1066-1087)" or "(800 BC – 600 BC)"
    const m2 = /\((-?\d{2,4})\s*(?:BC|BCE)?\s*[\u2013\-]/i.exec(text);
    if (m2) {
      let y = parseInt(m2[1], 10);
      if (/BC|BCE/i.test(m2[0])) y = -Math.abs(y);
      if (Math.abs(y) <= 4000) return y;
    }
    // Pattern: "founded in the 12th century"
    const m3 = /\b(\d{1,2})(?:st|nd|rd|th)\s+century\s*(BC|BCE)?/i.exec(text);
    if (m3) {
      const c = parseInt(m3[1], 10);
      const era = (m3[2] || '').toUpperCase();
      let y = (c - 1) * 100 + 50;
      if (era === 'BC' || era === 'BCE') y = -y;
      return y;
    }
    return null;
  }

  // Heuristic: skip articles that aren't really historical events / sites.
  // Reject obvious modern-only content (subway stations, sports venues built post-1900, etc.)
  // by requiring at least the words "history", "founded", "built", "established",
  // "ancient", "medieval", "century", "AD", "BC", "ruler", "king", "queen",
  // "emperor", "war", "battle", "treaty", "dynasty", or a parsed historical year.
  function wikiLooksHistorical(extract, year) {
    if (year != null && year < 1900) return true;
    if (!extract) return false;
    return /\b(history|founded|built|established|ancient|medieval|century|AD|BC|ruler|king|queen|emperor|empress|war|battle|treaty|dynasty|kingdom|empire|republic|civilization)\b/i.test(extract);
  }

  async function wikipediaLoadEvents(opts) {
    opts = opts || {};
    const force = !!opts.force;
    const seeds = opts.seeds || WIKI_GEO_SEEDS;
    const radiusM = opts.radiusM || 30000;
    const perSeed = opts.perSeed || 30;
    const onProgress = opts.onProgress;
    const cacheName = 'wiki-geo-' + seeds.length + 'x' + perSeed + 'r' + radiusM;

    if (!force) {
      const cached = cacheGet(cacheName);
      if (cached && Array.isArray(cached) && cached.length) {
        if (onProgress) onProgress({ stage: 'cached', count: cached.length });
        return cached;
      }
    }

    const results = [];
    const seen = new Set();

    for (let i = 0; i < seeds.length; i++) {
      const s = seeds[i];
      if (onProgress) onProgress({
        stage: 'searching', seed: s.name, index: i, total: seeds.length
      });

      let nearby;
      try {
        nearby = await wikiGeoSearch(s.lat, s.lon, radiusM, perSeed);
      } catch (e) {
        if (onProgress) onProgress({
          stage: 'error', seed: s.name, error: String(e)
        });
        continue;
      }
      if (!nearby.length) continue;

      // Batch extract requests in groups of 20 page IDs.
      const pageIds = nearby.map(function (n) { return n.pageid; })
                            .filter(function (id) { return !seen.has(id); });
      if (!pageIds.length) continue;

      const BATCH = 20;
      for (let bi = 0; bi < pageIds.length; bi += BATCH) {
        const batch = pageIds.slice(bi, bi + BATCH);
        let pages;
        try {
          pages = await wikiPageExtracts(batch);
        } catch (e) { continue; }

        const byId = {};
        for (const n of nearby) byId[n.pageid] = n;

        for (const pid of Object.keys(pages)) {
          const page = pages[pid];
          if (!page || page.missing) continue;
          if (seen.has(page.pageid)) continue;
          seen.add(page.pageid);

          const geo = byId[page.pageid];
          if (!geo) continue;
          const year = wikiParseYear(page.extract);
          if (year == null) continue;
          if (!wikiLooksHistorical(page.extract, year)) continue;

          // Skip lists, indexes, etc.
          if (/^(List of|Index of|Outline of)/i.test(page.title)) continue;

          results.push({
            id: 'wp-' + page.pageid,
            year: year,
            lat: geo.lat, lon: geo.lon,
            cat: 'other',
            title: page.title,
            desc: (page.extract || '').slice(0, 200),
            source: 'wikipedia',
            url: page.fullurl || ('https://en.wikipedia.org/?curid=' + page.pageid),
            seed: s.name
          });
        }
        if (onProgress) onProgress({
          stage: 'fetching', seed: s.name,
          index: i, total: seeds.length,
          placed: results.length
        });
      }
    }

    cacheSet(cacheName, results);
    if (onProgress) onProgress({ stage: 'done', count: results.length });
    return results;
  }

  // ---------------------------------------------------------------------------
  // Smithsonian Open Access — public DEMO_KEY works for low-volume use.
  // When served from localhost we proxy through /si-api/* (set up in serve.js)
  // to dodge any CORS surprises and to centralize the API key.
  // ---------------------------------------------------------------------------

  const SMITHSONIAN_DEMO_KEY = 'DEMO_KEY';
  const SMITHSONIAN_ENDPOINT = (typeof location !== 'undefined' &&
    (location.hostname === 'localhost' || location.hostname === '127.0.0.1'))
    ? '/si-api'
    : 'https://api.si.edu/openaccess/api/v1.0';
  let smithsonianApiKey = SMITHSONIAN_DEMO_KEY;

  // Track rate-limit hits across queries so we can stop early instead of
  // burning the rest of the loop on guaranteed-fail requests.
  let smithsonianRateLimited = false;
  function smithsonianSleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  async function smithsonianSearch(query, page, rows) {
    if (page == null) page = 0;
    if (rows == null) rows = 50;
    const params = new URLSearchParams();
    params.set('q', query);
    params.set('rows', String(rows));
    params.set('start', String(page * rows));
    params.set('api_key', smithsonianApiKey || SMITHSONIAN_DEMO_KEY);
    const r = await fetch(SMITHSONIAN_ENDPOINT + '/search?' + params.toString());
    if (r.status === 429 || r.status === 403) {
      // data.gov caps DEMO_KEY at ~30 req/hr; once hit, every subsequent
      // request 403s too. Surface this distinctly so the loop can bail out
      // and the UI can tell the user to plug in their own api.data.gov key.
      smithsonianRateLimited = true;
      const err = new Error('Smithsonian HTTP ' + r.status + ' (rate-limited; try a personal api.data.gov key)');
      err.rateLimited = true;
      err.status = r.status;
      throw err;
    }
    if (!r.ok) throw new Error('Smithsonian HTTP ' + r.status);
    return r.json();
  }

  // Pull the Voyager 3D viewer URL from a row, if any. Smithsonian exposes 3D
  // models as online_media items with type "3D Images" and a viewer URL that
  // points at 3d.si.edu/viewer/ ... or 3d-api.si.edu.
  function smithsonianExtractVoyagerUrl(row) {
    try {
      const c = row.content || {};
      const om = (c.descriptiveNonRepeating && c.descriptiveNonRepeating.online_media) || {};
      const media = om.media || [];
      for (const m of media) {
        const t = (m.type || '').toLowerCase();
        if (t.indexOf('3d') >= 0) {
          // Look for the Voyager viewer URL inside resources/usage.
          const candidates = [];
          if (m.content) candidates.push(m.content);
          if (m.guid) candidates.push(m.guid);
          if (Array.isArray(m.resources)) {
            for (const r of m.resources) {
              if (r && r.url) candidates.push(r.url);
              if (r && r.label && /viewer|voyager|3d/i.test(r.label) && r.url) candidates.push(r.url);
            }
          }
          for (const u of candidates) {
            if (typeof u === 'string' && /3d-api\.si\.edu|3d\.si\.edu/.test(u)) return u;
          }
          // If we know it's 3D but no explicit viewer URL, build the embed URL
          // from the row id (works for many Voyager-published items).
          if (row.id) {
            return 'https://3d-api.si.edu/voyager/' + encodeURIComponent(row.id);
          }
        }
      }
      return null;
    } catch (e) { return null; }
  }

  function smithsonianExtractImage(row) {
    try {
      const c = row.content || {};
      const om = (c.descriptiveNonRepeating && c.descriptiveNonRepeating.online_media) || {};
      const media = om.media || [];
      for (const m of media) {
        if (m.thumbnail) return m.thumbnail;
        if (m.content && /\.(jpg|jpeg|png)/i.test(m.content)) return m.content;
      }
      return null;
    } catch (e) { return null; }
  }

  function smithsonianParseRow(row) {
    try {
      const c = row.content || {};
      const desc = c.descriptiveNonRepeating || {};
      const indexed = c.indexedStructured || {};
      const freetext = c.freetext || {};
      const title = desc.title && desc.title.content;
      if (!title) return null;

      let year = null;
      if (Array.isArray(indexed.date) && indexed.date.length) {
        const m = /(-?\d{3,4})/.exec(indexed.date[0]);
        if (m) year = parseInt(m[1], 10);
      }
      if (year == null && Array.isArray(freetext.date)) {
        for (const d of freetext.date) {
          const m = /(-?\d{3,4})/.exec(d.content || '');
          if (m) { year = parseInt(m[1], 10); break; }
        }
      }
      // 3D scans are often modern artifacts of older subjects; fall back to a
      // sentinel year so the marker still places on the map at "modern".
      if (year == null) year = 1900;

      let lat = null, lon = null, placeLabel = null;
      const geos = desc.geoLocation || [];
      for (const g of geos) {
        const points = g && g.points;
        if (points && points.point) {
          lat = parseFloat(points.point.latitude && points.point.latitude.content);
          lon = parseFloat(points.point.longitude && points.point.longitude.content);
          if (Number.isFinite(lat) && Number.isFinite(lon)) {
            placeLabel = (g.L2 && g.L2.content) || (g.L3 && g.L3.content) || null;
            break;
          }
        }
      }
      if (!Number.isFinite(lat)) {
        const candidates = [];
        for (const g of geos) {
          if (g && g.content) candidates.push(g.content);
          if (g && g.L2 && g.L2.content) candidates.push(g.L2.content);
          if (g && g.L3 && g.L3.content) candidates.push(g.L3.content);
        }
        for (const cand of candidates) {
          const hit = fuzzyGazLookup(cand);
          if (hit) { lat = hit.lat; lon = hit.lon; placeLabel = cand; break; }
        }
      }
      // For 3D models without geo, drop on the National Mall so they at least
      // appear somewhere clickable.
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        lat = 38.8893; lon = -77.0260; placeLabel = placeLabel || 'Smithsonian, Washington DC';
      }

      const voyager = smithsonianExtractVoyagerUrl(row);
      const image = smithsonianExtractImage(row);
      const recordLink = desc.record_link || null;

      return {
        id: 'si-' + (row.id || row.url || title).toString().replace(/\W+/g, '').slice(0, 60),
        year: year, lat: lat, lon: lon,
        cat: 'culture',
        title: title,
        desc: [
          (indexed.object_type && indexed.object_type[0]) || '',
          placeLabel || '',
          (indexed.culture && indexed.culture[0]) || ''
        ].filter(Boolean).join(' · '),
        source: voyager ? 'smithsonian-3d' : 'smithsonian',
        url: recordLink,
        image: image,
        voyager: voyager
      };
    } catch (e) { return null; }
  }

  async function smithsonianLoadArtifacts(opts) {
    opts = opts || {};
    const force = !!opts.force;
    // Smaller default query set: data.gov caps DEMO_KEY at 30 req/hr.
    // 6 queries x 1 page = 6 requests, leaves headroom for the 3D loader.
    const queries = opts.queries || [
      'sculpture', 'painting', 'pottery', 'mask', 'manuscript', 'jewelry'
    ];
    const pagesPerQuery = opts.pagesPerQuery || 1;
    const requestGapMs = opts.requestGapMs || 200;
    const onProgress = opts.onProgress;
    const cacheName = 'smithsonian-artifacts-' + queries.length + 'q-' + pagesPerQuery + 'p';

    if (!force) {
      const cached = cacheGet(cacheName);
      if (cached && Array.isArray(cached) && cached.length) {
        if (onProgress) onProgress({ stage: 'cached', count: cached.length });
        return cached;
      }
    }

    smithsonianRateLimited = false;
    const results = [];
    const seen = new Set();
    let totalRowsSeen = 0, totalRowsParsed = 0;
    let rateLimitedAt = null;
    outer: for (const q of queries) {
      for (let p = 0; p < pagesPerQuery; p++) {
        if (smithsonianRateLimited) { rateLimitedAt = q; break outer; }
        if (onProgress) onProgress({ stage: 'fetching', query: q, page: p });
        try {
          await smithsonianSleep(requestGapMs);
          const res = await smithsonianSearch(q, p);
          const rows = (res && res.response && res.response.rows) || [];
          totalRowsSeen += rows.length;
          if (rows.length === 0 && p === 0) {
            console.warn('[Smithsonian] no rows for query "' + q + '" — full response:', res);
          }
          let pageParsed = 0;
          for (const row of rows) {
            const ev = smithsonianParseRow(row);
            if (!ev) continue;
            pageParsed++;
            if (seen.has(ev.id)) continue;
            seen.add(ev.id);
            results.push(ev);
          }
          totalRowsParsed += pageParsed;
        } catch (e) {
          if (onProgress) onProgress({
            stage: 'error', query: q,
            error: String(e),
            rateLimited: !!e.rateLimited
          });
          console.warn('[Smithsonian] fetch failed for "' + q + '" page ' + p + ':', e);
          if (e.rateLimited) { rateLimitedAt = q; break outer; }
        }
      }
    }

    console.log('[Smithsonian] queries:', queries.length, 'pages each:', pagesPerQuery,
      'rows seen:', totalRowsSeen, 'parsed:', totalRowsParsed, 'unique placed:', results.length,
      rateLimitedAt ? '(rate-limited at "' + rateLimitedAt + '")' : '');
    // Don't poison the cache with empty results. If we got nothing, leave the
    // cache untouched so the next attempt actually re-fetches.
    if (results.length) cacheSet(cacheName, results);
    if (onProgress) onProgress({
      stage: 'done',
      count: results.length,
      rateLimited: !!rateLimitedAt
    });
    return results;
  }

  // 3D-only loader. Smithsonian indexes 3D items with online_media_type:"3D Images".
  // Returns artifact records with refs.voyager set so the inspector can embed them.
  async function smithsonian3DLoadModels(opts) {
    opts = opts || {};
    const force = !!opts.force;
    const pages = opts.pages || 3;     // 3 * 50 = 150 candidates
    const rows = opts.rows || 50;
    const onProgress = opts.onProgress;
    const cacheName = 'smithsonian-3d-models';

    if (!force) {
      const cached = cacheGet(cacheName);
      if (cached && Array.isArray(cached) && cached.length) {
        if (onProgress) onProgress({ stage: 'cached', count: cached.length });
        return cached;
      }
    }

    smithsonianRateLimited = false;
    const q = '3D';
    const results = [];
    const seen = new Set();
    let rateLimited = false;
    for (let p = 0; p < pages; p++) {
      if (onProgress) onProgress({ stage: 'fetching', query: q, page: p });
      try {
        await smithsonianSleep(200);
        const res = await smithsonianSearch(q, p, rows);
        const rs = (res.response && res.response.rows) || [];
        if (!rs.length) break;
        for (const row of rs) {
          const ev = smithsonianParseRow(row);
          if (!ev || !ev.voyager) continue;       // 3D-only
          if (seen.has(ev.id)) continue;
          seen.add(ev.id);
          results.push(ev);
        }
      } catch (e) {
        if (onProgress) onProgress({
          stage: 'error', query: q,
          error: String(e),
          rateLimited: !!e.rateLimited
        });
        if (e.rateLimited) { rateLimited = true; }
        break;
      }
    }
    // Same anti-poison rule: don't cache an empty list.
    if (results.length) cacheSet(cacheName, results);
    if (onProgress) onProgress({ stage: 'done', count: results.length, rateLimited: rateLimited });
    return results;
  }

  // Allow the page to swap in a personal api.data.gov key. DEMO_KEY is hard-
  // capped at ~30 req/hr globally, so users running into the cap need their
  // own key. The UI calls window.ExternalLoaders.smithsonian.setApiKey('...').
  function smithsonianSetApiKey(key) {
    if (typeof key === 'string' && key.trim()) smithsonianApiKey = key.trim();
    else smithsonianApiKey = SMITHSONIAN_DEMO_KEY;
    smithsonianRateLimited = false;
    return smithsonianApiKey;
  }

  // ---------------------------------------------------------------------------
  // Convenience: load everything enabled.
  // ---------------------------------------------------------------------------

  async function loadAll(opts) {
    opts = opts || {};
    const enableWikidata = opts.enableWikidata !== false;
    const enableMet = opts.enableMet !== false;
    const enableWikipedia = opts.wikipedia !== false;
    const enableSmithsonian = opts.smithsonian === true;
    const enableSmithsonian3D = opts.smithsonian3d === true;
    const out = {};

    if (enableWikidata) {
      try {
        out.wikidata = await wikidataLoadEvents(opts.wikidataOpts || {});
      } catch (e) {
        console.warn('[ExternalLoaders] wikidata failed:', e);
        out.wikidata = [];
      }
    }
    if (enableMet) {
      try {
        out.met = await metLoadArtifacts(opts.metOpts || {});
      } catch (e) {
        console.warn('[ExternalLoaders] met failed:', e);
        out.met = [];
      }
    }
    if (enableWikipedia) {
      try {
        out.wikipedia = await wikipediaLoadEvents(opts.wikipediaOpts || {});
      } catch (e) {
        console.warn('[ExternalLoaders] wikipedia failed:', e);
        out.wikipedia = [];
      }
    }
    if (enableSmithsonian) {
      try {
        out.smithsonian = await smithsonianLoadArtifacts(opts.smithsonianOpts || {});
      } catch (e) {
        console.warn('[ExternalLoaders] smithsonian failed:', e);
        out.smithsonian = [];
      }
    }
    if (enableSmithsonian3D) {
      try {
        out.smithsonian3d = await smithsonian3DLoadModels(opts.smithsonian3dOpts || {});
      } catch (e) {
        console.warn('[ExternalLoaders] smithsonian 3d failed:', e);
        out.smithsonian3d = [];
      }
    }
    if (opts.persistMemory !== false) {
      const all = [].concat(
        out.wikidata || [], out.met || [], out.wikipedia || [],
        out.smithsonian || [], out.smithsonian3d || []
      );
      try {
        out._memory = await memoryStore(all);
      } catch (e) { }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // MemPalace bridge — local persistent cache via serve.js /memory endpoints.
  // No-ops cleanly when the bridge is absent.
  // ---------------------------------------------------------------------------

  const MEMORY_BASE = (typeof location !== 'undefined' &&
                       (location.hostname === 'localhost' || location.hostname === '127.0.0.1'))
    ? '/memory' : null;
  let memoryAvailable = null;

  async function memoryProbe() {
    if (memoryAvailable !== null) return memoryAvailable;
    if (!MEMORY_BASE) { memoryAvailable = false; return false; }
    try {
      const r = await fetch(MEMORY_BASE + '/health');
      const j = await r.json();
      memoryAvailable = !!(j && j.ok);
    } catch (e) { memoryAvailable = false; }
    return memoryAvailable;
  }

  async function memoryStore(records) {
    if (!records || !records.length) return { stored: 0, skipped: true };
    if (!(await memoryProbe())) return { stored: 0, skipped: true };
    try {
      const CHUNK = 200;
      let stored = 0;
      for (let i = 0; i < records.length; i += CHUNK) {
        const slice = records.slice(i, i + CHUNK);
        const r = await fetch(MEMORY_BASE + '/store', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ records: slice })
        });
        const j = await r.json();
        stored += (j && j.stored) || 0;
      }
      return { stored: stored, skipped: false };
    } catch (e) { return { stored: 0, skipped: true, error: String(e) }; }
  }

  async function memorySearch(query, opts) {
    if (!(await memoryProbe())) return [];
    opts = opts || {};
    const params = new URLSearchParams();
    params.set('q', query || '');
    if (opts.wing) params.set('wing', opts.wing);
    if (opts.limit) params.set('limit', String(opts.limit));
    try {
      const r = await fetch(MEMORY_BASE + '/search?' + params.toString());
      const j = await r.json();
      const hits = (j && (j.hits || j.results || j.items)) || [];
      const out = [];
      for (const h of hits) {
        const c = h && (h.content || h.text || h.value);
        if (!c) continue;
        try {
          const obj = typeof c === 'string' ? JSON.parse(c) : c;
          if (obj && obj.id) out.push(obj);
        } catch (_) { }
      }
      return out;
    } catch (e) { return []; }
  }

  // ---------------------------------------------------------------------------
  // Entity spotlight -- load all located/dated events for a single Wikidata class
  // on demand, without shard splitting or budget caps. Good for focused queries.
  // ---------------------------------------------------------------------------
  async function wikidataLoadEntityEvents(qid, opts) {
    opts = opts || {};
    const limit = opts.limit || 2000;
    const onProgress = opts.onProgress || null;
    const WDQS = 'https://query.wikidata.org/sparql';
    const WIKIDATA_PREFIXES = [
      'PREFIX wd: <http://www.wikidata.org/entity/>',
      'PREFIX wdt: <http://www.wikidata.org/prop/direct/>',
      'PREFIX wikibase: <http://wikiba.se/ontology#>',
      'PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>',
      'PREFIX schema: <http://schema.org/>',
    ].join('\n');

    // Try P31/P279* (instance/subclass) with P585 (point in time) + P625 (coords)
    const sparql = `${WIKIDATA_PREFIXES}
SELECT ?event ?eventLabel ?date ?coord WHERE {
  ?event wdt:P31/wdt:P279* wd:${qid} .
  ?event wdt:P585 ?date .
  ?event wdt:P625 ?coord .
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} LIMIT ${limit}`;

    if (onProgress) onProgress({ stage: 'start', qid });
    let rows = [];
    try {
      const url = WDQS + '?format=json&query=' + encodeURIComponent(sparql);
      const res = await fetch(url, {
        headers: { 'Accept': 'application/sparql-results+json', 'User-Agent': 'HistoryAtlas/1.0' },
        signal: AbortSignal.timeout(30000)
      });
      if (!res.ok) throw new Error('WDQS ' + res.status);
      const json = await res.json();
      const bindings = (json.results && json.results.bindings) || [];
      for (const b of bindings) {
        const qidMatch = b.event && b.event.value && b.event.value.match(/Q\d+$/);
        if (!qidMatch) continue;
        const evQid = qidMatch[0];
        const dateVal = b.date && b.date.value;
        const year = dateVal ? parseInt(dateVal.slice(0, 5), 10) : null;
        if (year == null || !Number.isFinite(year)) continue;
        const coordVal = b.coord && b.coord.value; // "Point(lon lat)"
        const coordMatch = coordVal && coordVal.match(/Point\(([-.0-9]+)\s+([-.0-9]+)\)/);
        if (!coordMatch) continue;
        const lon = Number(coordMatch[1]), lat = Number(coordMatch[2]);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const title = (b.eventLabel && b.eventLabel.value && !b.eventLabel.value.startsWith('Q'))
          ? b.eventLabel.value : ('Wikidata ' + evQid);
        rows.push({ id: 'wd-spotlight-' + evQid, title, lat, lon, year, cat: 'other', source: 'wikidata', refs: { qid: evQid, url: 'https://www.wikidata.org/wiki/' + evQid } });
      }
      if (onProgress) onProgress({ stage: 'done', qid, count: rows.length });
    } catch (err) {
      if (onProgress) onProgress({ stage: 'error', qid, error: err.message });
      console.warn('[spotlight] WDQS failed for', qid, err);
    }
    return rows;
  }

  async function eonetLoadEvents(opts) {
    opts = opts || {};
    const categories = opts.categories || ['wildfires','volcanoes','earthquakes','floods','severeStorms'];
    const days = opts.days || 30;
    const onProgress = opts.onProgress;
    const cacheKey = 'eonet-v1-' + categories.join(',') + '-' + days;
    const CACHE_TTL = 1; // 1 day

    const cached = cacheGet(cacheKey, CACHE_TTL);
    if (cached && Array.isArray(cached) && cached.length) {
      if (onProgress) onProgress({ stage: 'cached', count: cached.length });
      return cached;
    }

    const catParam = categories.join(',');
    const url = `https://eonet.gsfc.nasa.gov/api/v3/events?status=all&days=${days}&category=${catParam}&limit=500`;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('EONET HTTP ' + resp.status);
    const data = await resp.json();

    const CAT_MAP = { wildfires:'disaster', volcanoes:'disaster', earthquakes:'disaster', floods:'disaster', severeStorms:'disaster', drought:'disaster', dustHaze:'other', landslides:'disaster', snow:'other', tempExtremes:'other', waterColor:'other', seaLakeIce:'other', manmade:'other' };

    const results = [];
    for (const ev of (data.events || [])) {
      const geo = ev.geometry && ev.geometry[ev.geometry.length - 1];
      if (!geo || !geo.coordinates) continue;
      const [lon, lat] = geo.coordinates;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const year = geo.date ? new Date(geo.date).getFullYear() : new Date().getFullYear();
      const cats = (ev.categories || []).map(c => c.id);
      const cat = CAT_MAP[cats[0]] || 'disaster';
      results.push({
        id: 'eonet-' + ev.id,
        year, lat, lon, cat,
        title: ev.title || 'EONET Event',
        desc: (ev.categories || []).map(c => c.title).join(', '),
        source: 'eonet',
        url: ev.sources && ev.sources[0] ? ev.sources[0].url : null
      });
    }

    if (results.length) cacheSet(cacheKey, results);
    if (onProgress) onProgress({ stage: 'done', count: results.length });
    return results;
  }

  async function usgsEarthquakeLoadEvents(opts) {
    opts = opts || {};
    const minMag = opts.minMag || 4.5;
    const period = opts.period || 'week'; // 'day','week','month'
    const onProgress = opts.onProgress;
    const cacheKey = 'usgs-quakes-v1-' + minMag + '-' + period;
    const CACHE_TTL = 0.5; // 12 hours

    const cached = cacheGet(cacheKey, CACHE_TTL);
    if (cached && Array.isArray(cached) && cached.length) {
      if (onProgress) onProgress({ stage: 'cached', count: cached.length });
      return cached;
    }

    const magStr = minMag >= 4.5 ? (minMag >= 7 ? 'significant' : '4.5') : '2.5';
    const url = `https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/${magStr}_${period}.geojson`;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('USGS HTTP ' + resp.status);
    const data = await resp.json();

    const results = [];
    for (const f of (data.features || [])) {
      const [lon, lat, depth] = f.geometry.coordinates;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const p = f.properties;
      const year = p.time ? new Date(p.time).getFullYear() : new Date().getFullYear();
      results.push({
        id: 'usgs-' + f.id,
        year, lat, lon,
        cat: 'disaster',
        title: `M${p.mag} – ${p.place || 'Unknown'}`,
        desc: `Magnitude ${p.mag}, depth ${Math.round(depth || 0)}km`,
        source: 'usgs-quakes',
        url: p.url || null
      });
    }

    if (results.length) cacheSet(cacheKey, results);
    if (onProgress) onProgress({ stage: 'done', count: results.length });
    return results;
  }

  async function gvpLoadEruptions(opts) {
    opts = opts || {};
    const onProgress = opts.onProgress;
    const cacheKey = 'gvp-eruptions-v1';
    const cached = cacheGet(cacheKey, 1);
    if (cached && cached.length) { if (onProgress) onProgress({stage:'cached', count:cached.length}); return cached; }
    const NOTABLE_ERUPTIONS = [
      {id:'gvp-vesuvius-79',     title:'Eruption of Vesuvius',          year:79,    lat:40.821,  lon:14.426,  cat:'disaster', desc:'Destroyed Pompeii and Herculaneum', source:'gvp'},
      {id:'gvp-tambora-1815',    title:'Mount Tambora Eruption',        year:1815,  lat:-8.25,   lon:117.98,  cat:'disaster', desc:'Largest eruption in recorded history; caused Year Without Summer', source:'gvp'},
      {id:'gvp-krakatoa-1883',   title:'Krakatoa Eruption',             year:1883,  lat:-6.102,  lon:105.423, cat:'disaster', desc:'Massive explosion heard 5000 km away', source:'gvp'},
      {id:'gvp-pinatubo-1991',   title:'Mount Pinatubo Eruption',       year:1991,  lat:15.13,   lon:120.35,  cat:'disaster', desc:'Second largest 20th-century eruption', source:'gvp'},
      {id:'gvp-eyjafjallajokull',title:'Eyjafjallajokull Eruption',     year:2010,  lat:63.63,   lon:-19.62,  cat:'disaster', desc:'Disrupted European air travel for weeks', source:'gvp'},
      {id:'gvp-tonga-2022',      title:'Hunga Tonga Eruption',          year:2022,  lat:-20.55,  lon:-175.38, cat:'disaster', desc:'Largest eruption of 21st century; caused global tsunami', source:'gvp'},
      {id:'gvp-kilauea-2023',    title:'Kilauea Eruption',              year:2023,  lat:19.421,  lon:-155.287,cat:'disaster', desc:"Ongoing eruption in Halemauma'u crater", source:'gvp'},
      {id:'gvp-santorini-1620bce',title:'Minoan Eruption of Santorini', year:-1620, lat:36.404,  lon:25.396,  cat:'disaster', desc:'May have contributed to collapse of Minoan civilization', source:'gvp'},
      {id:'gvp-etna-2021',       title:'Mount Etna Eruption',           year:2021,  lat:37.748,  lon:14.999,  cat:'disaster', desc:'Spectacular lava fountains', source:'gvp'},
      {id:'gvp-stromboli',       title:'Stromboli Ongoing Activity',    year:2023,  lat:38.789,  lon:15.213,  cat:'disaster', desc:'Continuously active since antiquity', source:'gvp'},
    ];
    cacheSet(cacheKey, NOTABLE_ERUPTIONS);
    if (onProgress) onProgress({stage:'done', count:NOTABLE_ERUPTIONS.length});
    return NOTABLE_ERUPTIONS;
  }

  // ---------------------------------------------------------------------------
  // Public surface
  // ---------------------------------------------------------------------------
  window.ExternalLoaders = {
    loadAll: loadAll,
    wikidata: { loadEvents: wikidataLoadEvents, loadEntityEvents: wikidataLoadEntityEvents },
    met: { loadArtifacts: metLoadArtifacts },
    wikipedia: { loadEvents: wikipediaLoadEvents },
    smithsonian: {
      loadArtifacts: smithsonianLoadArtifacts,
      load3DModels: smithsonian3DLoadModels,
      setApiKey: smithsonianSetApiKey,
      get apiKey() { return smithsonianApiKey; },
      set apiKey(v) { smithsonianSetApiKey(v); }
    },
    eonet: { loadEvents: eonetLoadEvents },
    usgsQuakes: { loadEvents: usgsEarthquakeLoadEvents },
    gvp: { loadEruptions: gvpLoadEruptions },
    cache: { clear: cacheClear },
    memory: { probe: memoryProbe, search: memorySearch, store: memoryStore }
  };
})();
