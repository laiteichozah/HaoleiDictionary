// Dictionary snapshot (F1): the complete APPROVED dictionary as one gzip JSON file in R2, so the app can
// bootstrap in a single download (and the maintainers can rebuild the bundled database without scraping).
//
//   GET /api/snapshot                        -> { version, data_updated_at, entries, bytes, sha256, url }
//   GET /api/snapshot/snapshot-vN.json.gz    -> the file (immutable, ranges, ETag = its sha256)
//   scheduled() every 5 minutes              -> runSnapshotTick(): builds the next version when the data changed
//
// DESIGNED FOR THE WORKERS FREE PLAN. One invocation may use only 10 ms of CPU and 50 subrequests (D1 queries
// and R2 calls both count), so nothing here ever processes the whole dictionary in one run:
//
//   * A build is a sequence of small CHUNKS (default 100 entries). Each cron run writes at most one chunk, as an
//     independent gzip member, to build/vN/part-NNNNN.gz. A gzip file may be a concatenation of members and every
//     decoder (Java's GZIPInputStream, gunzip, zlib) reads it as one stream, so no run ever recompresses the
//     whole file. The JSON is cut at entry boundaries: header + entries... + "]}".
//   * One later run MERGES the parts (a byte copy, no compression), hashes the result with SHA-256, writes
//     snapshot-vN.json.gz and marks the version ready. Only then does GET /api/snapshot point at it.
//   * State lives in the D1 table `snapshots` (migration 016), so every run is resumable and idempotent.
//   * A Worker cannot measure its own CPU time, so the job adapts instead: if a run never finished (it was killed
//     for exceeding the CPU limit), the next run halves the chunk size.
//   * A lease stops two runs from working on the same build; every run stays far below 50 subrequests
//     (a test enforces this, including the merge of the maximum number of parts).
//   * The ceiling on Free is chunk * SNAPSHOT_MAX_PARTS (100 * 36 = 3,600 entries by default; raise both, e.g. on
//     the Paid plan). Beyond it the build fails cleanly with `too_many_parts` and backs off; the app then keeps
//     using /api/updates. Today the dictionary has 10 approved entries.
//
// The snapshot is consistent for SYNC purposes: `data_updated_at` is the change clock when the build STARTED, so
// the app continues with GET /api/updates?since=<data_updated_at>; edits made while the build ran are re-sent
// (idempotent upserts by id), never missed.
//
// Gated per feature: without the SNAPSHOTS R2 binding (or before migration 016) the cron run does nothing and the
// two routes answer 503; every other route is unaffected.

import { apiError, jsonResponse } from './http.mjs';
import { asIso, dataUpdatedAt, loadCategoryIds, loadMeanings, query } from './sync.mjs';

// Layout of the snapshot FILE. Bump it when the file's content changes: the job then rebuilds once even though the
// data did not change. 1 = until categories existed; 2 = entries carry categories:[ids]; 3 = every meaning carries
// translations:[...] (the Mara words of that sense).
export const SNAPSHOT_FORMAT = 3;

const MIN_CHUNK = 1;
const LEASE_MS = 4 * 60_000;          // cron fires every 5 minutes, so a dead run's lease has expired by the next one
const STALL_MS = 24 * 3600_000;       // a build that cannot finish in a day is abandoned
const FAIL_BACKOFF_MS = 6 * 3600_000;
const FILE_NAME = /^snapshot-v([1-9]\d{0,8})\.json\.gz$/;

/** Tunables (Worker variables, all optional). */
export function snapshotConfig(env) {
  const num = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : d; };
  return {
    chunk: num(env.SNAPSHOT_CHUNK, 100, MIN_CHUNK, 1000),                 // entries per run
    maxParts: num(env.SNAPSHOT_MAX_PARTS, 36, 1, 900),                    // 36 parts + a few D1 calls < 50 subrequests
    minIntervalMs: num(env.SNAPSHOT_MIN_INTERVAL_MIN, 30, 0, 1440) * 60_000,
    keep: num(env.SNAPSHOT_KEEP_PREVIOUS, 3, 0, 20),                      // versions kept besides the latest
  };
}

// Pinned to the tiny partial index from migration 016 (approved English rows only): each chunk reads just its slice
// instead of scanning 121k pending entries. `query()` falls back to un-pinned SQL if the index does not exist yet.
export const SQL = {
  page: `
    SELECT e.concept_id AS id, e.id AS en_entry_id, e.headword AS english_word,
           COALESCE(mr.headword, '') AS mara_word, e.updated_at AS updated_at
    FROM entries e INDEXED BY idx_entries_approved_concept
    LEFT JOIN entries mr INDEXED BY idx_entries_concept_id ON mr.concept_id = e.concept_id AND mr.language_id = 2
    WHERE e.status = 'approved' AND e.language_id = 1 AND e.concept_id > ?1
    ORDER BY e.concept_id
    LIMIT ?2`,
};

const partKey = (version, i) => `build/v${version}/part-${String(i).padStart(5, '0')}.gz`;
const finalKey = (version) => `snapshot-v${version}.json.gz`;
const iso = (ms) => new Date(ms).toISOString();
const log = (env, rec) => { if (env.LOG_REQUESTS !== '0') console.log(JSON.stringify({ event: 'snapshot', ...rec })); };

async function gzip(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function sha256Hex(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

// ── building the entries of one chunk ───────────────────────────────────────────
export async function toEntries(db, page) {
  if (!page.length) return [];
  const ids = JSON.stringify(page.map((r) => r.en_entry_id));
  const meaningsByEntry = await loadMeanings(db, page);                    // meanings (+ids), examples, synonyms, antonyms
  const categoryIds = await loadCategoryIds(db, page);                      // category ids per entry
  const firstPerEntry = async (sql) => {
    const { results } = await db.prepare(sql).bind(ids).all();
    const map = new Map();
    for (const r of results) if (!map.has(r.entry_id)) map.set(r.entry_id, r);
    return map;
  };
  const notes = await firstPerEntry(`SELECT entry_id, grammar_note, usage_note FROM meanings
    WHERE entry_id IN (SELECT value FROM json_each(?1)) ORDER BY entry_id, display_order, id`);
  const pronunciations = await firstPerEntry(`SELECT entry_id, ipa, audio_url, accent FROM pronunciations
    WHERE entry_id IN (SELECT value FROM json_each(?1)) ORDER BY entry_id, is_default DESC, id`);
  const etymologies = await firstPerEntry(`SELECT entry_id, origin_language, origin_word, description FROM etymologies
    WHERE entry_id IN (SELECT value FROM json_each(?1)) ORDER BY entry_id, id`);

  return page.map((r) => {
    const meanings = meaningsByEntry.get(r.en_entry_id) || [];
    const n = notes.get(r.en_entry_id);
    const p = pronunciations.get(r.en_entry_id);
    const y = etymologies.get(r.en_entry_id);
    return {
      id: r.id,
      english_word: r.english_word,
      mara_word: r.mara_word,
      part_of_speech: meanings.length ? meanings[0].part_of_speech : null,
      pronunciation: p ? { ipa: p.ipa ?? null, audio_url: p.audio_url ?? null, accent: p.accent ?? null } : null,
      alternative_spellings: [],                                           // reserved: no source column exists yet
      etymology: y ? { origin_language: y.origin_language ?? null, origin_word: y.origin_word ?? null, description: y.description ?? null } : null,
      grammar: n ? n.grammar_note ?? null : null,                          // the primary sense's grammar note
      notes: n ? n.usage_note ?? null : null,                              // the primary sense's usage note
      updated_at: asIso(r.updated_at),
      meanings,
      categories: categoryIds.get(r.en_entry_id) || [],
    };
  });
}

// ── the cron job ────────────────────────────────────────────────────────────────

/**
 * One cron run. Never throws: returns { action, ... } where action is one of
 *   disabled | migration_required | idle | throttled | backoff | busy | chunk | published | failed | error
 * @param {object} env
 * @param {number} [now]  injectable clock (tests)
 */
export async function runSnapshotTick(env, now = Date.now()) {
  if (!env.SNAPSHOTS) return { action: 'disabled' };
  const cfg = snapshotConfig(env);
  const db = env.DB;
  try {
    let b = await db.prepare("SELECT * FROM snapshots WHERE status = 'building' ORDER BY version DESC LIMIT 1").first();

    if (!b) {
      const decision = await shouldStart(db, cfg, now);
      if (decision.action) return decision;
      b = await startBuild(db, cfg, decision.dataUpdatedAt, now);          // inserted already holding the lease
      if (!b) return { action: 'busy' };
    } else {
      if (Date.parse(b.created_at) < now - STALL_MS) return await failBuild(env, b, 'stalled: the build did not finish within 24 hours', now);
      b = await acquireLease(db, b, now);
      if (!b) return { action: 'busy' };
    }

    const result = b.all_chunks_done ? await mergeParts(env, cfg, b, now) : await buildChunk(env, cfg, b, now);
    log(env, { ...result });
    return result;
  } catch (err) {
    if (/no such (table|column)/i.test(err && err.message)) return { action: 'migration_required' };
    // Leave in_flight = 1 on purpose: the next run sees an unfinished attempt and halves the chunk.
    console.error('[snapshot] run failed:', err && err.message);
    return { action: 'error', error: String(err && err.message) };
  }
}

async function shouldStart(db, cfg, now) {
  const last = await db.prepare("SELECT version, data_updated_at, finished_at, format FROM snapshots WHERE status = 'ready' ORDER BY version DESC LIMIT 1").first();
  const current = await dataUpdatedAt(db);
  // nothing changed (neither the data nor the layout of the file)
  if (last && last.data_updated_at === current && last.format === SNAPSHOT_FORMAT) return { action: 'idle', version: last.version };
  if (last && now - Date.parse(last.finished_at) < cfg.minIntervalMs) return { action: 'throttled', version: last.version };
  const failed = await db.prepare("SELECT version, finished_at FROM snapshots WHERE status = 'failed' ORDER BY version DESC LIMIT 1").first();
  if (failed && (!last || failed.version > last.version) && now - Date.parse(failed.finished_at) < FAIL_BACKOFF_MS) {
    return { action: 'backoff', version: failed.version };
  }
  return { dataUpdatedAt: current };
}

/** Starts the next version (at most one build exists at a time) and returns it with the lease already held. */
async function startBuild(db, cfg, dataUpdated, now) {
  return db.prepare(`
    INSERT INTO snapshots (version, status, data_updated_at, chunk_size, in_flight, lease_until, created_at, format)
    SELECT v, 'building', ?1, ?2, 1, ?3, ?4, ?5 FROM (SELECT COALESCE(MAX(version), 0) + 1 AS v FROM snapshots)
    WHERE NOT EXISTS (SELECT 1 FROM snapshots WHERE status = 'building')
    RETURNING *`).bind(dataUpdated, cfg.chunk, iso(now + LEASE_MS), iso(now), SNAPSHOT_FORMAT).first();
}

/** Takes the lease unless another run holds it. An attempt that never finished (in_flight = 1) halves the chunk. */
async function acquireLease(db, b, now) {
  return db.prepare(`
    UPDATE snapshots
    SET lease_until = ?1,
        chunk_size = CASE WHEN in_flight = 1 THEN MAX(?4, chunk_size / 2) ELSE chunk_size END,
        in_flight = 1
    WHERE version = ?2 AND status = 'building' AND (lease_until IS NULL OR lease_until < ?3)
    RETURNING *`).bind(iso(now + LEASE_MS), b.version, iso(now), MIN_CHUNK).first();
}

async function buildChunk(env, cfg, b, now) {
  const db = env.DB;
  const size = b.chunk_size;
  const rows = await query(db, SQL.page, [b.after_id, size + 1]);        // one extra row tells us whether this is the last chunk
  const hasMore = rows.length > size;
  const page = hasMore ? rows.slice(0, size) : rows;
  const isFirst = b.parts === 0;
  const isLast = !hasMore;

  if (!isLast && b.parts + 2 > cfg.maxParts) {
    return failBuild(env, b, `too_many_parts: more than ${cfg.maxParts} parts of ${size} entries; raise SNAPSHOT_CHUNK / SNAPSHOT_MAX_PARTS (Workers Paid) or approve fewer entries per build`, now);
  }

  const entries = await toEntries(db, page);
  // JSON is cut at entry boundaries: header | entry,entry,... | ,entry,... | ]}
  const header = `{"version":${b.version},"data_updated_at":${JSON.stringify(b.data_updated_at)},"entries":[`;
  const body = JSON.stringify(entries).slice(1, -1);
  const text = (isFirst ? header : (page.length ? ',' : '')) + body + (isLast ? ']}' : '');
  const gz = await gzip(text.normalize('NFC'));                           // Mara text stays Unicode NFC

  if (isFirst && isLast) return publish(env, cfg, b, gz, entries.length, now);   // small dictionary: done in one run

  await env.SNAPSHOTS.put(partKey(b.version, b.parts), gz);               // idempotent: a retry overwrites the same part
  const next = Math.min(cfg.chunk, Math.max(size + 1, Math.ceil(size * 1.25)));  // grow back after a halving
  const updated = await db.prepare(`
    UPDATE snapshots
    SET after_id = ?1, parts = parts + 1, part_sizes = ?2, entries = entries + ?3, all_chunks_done = ?4,
        in_flight = 0, lease_until = NULL, chunk_size = ?5
    WHERE version = ?6 AND status = 'building' AND parts = ?7`)
    .bind(page.length ? page[page.length - 1].id : b.after_id, b.part_sizes ? `${b.part_sizes},${gz.length}` : String(gz.length),
      entries.length, isLast ? 1 : 0, next, b.version, b.parts).run();
  if (!updated.meta.changes) return { action: 'busy', version: b.version };
  return { action: 'chunk', version: b.version, part: b.parts, entries: entries.length, done: isLast };
}

/** All chunks are written: join them (a byte copy) and publish. */
async function mergeParts(env, cfg, b, now) {
  const buffers = [];
  let total = 0;
  for (let i = 0; i < b.parts; i++) {
    const object = await env.SNAPSHOTS.get(partKey(b.version, i));
    if (!object) return failBuild(env, b, `missing_part: ${partKey(b.version, i)}`, now);
    const bytes = new Uint8Array(await object.arrayBuffer());
    buffers.push(bytes);
    total += bytes.length;
  }
  const expected = b.part_sizes.split(',').filter(Boolean).reduce((sum, n) => sum + Number(n), 0);
  if (total !== expected) return failBuild(env, b, `part_size_mismatch: ${total} != ${expected}`, now);
  const file = new Uint8Array(total);
  let offset = 0;
  for (const bytes of buffers) { file.set(bytes, offset); offset += bytes.length; }
  return publish(env, cfg, b, file, b.entries, now);
}

async function publish(env, cfg, b, file, entryCount, now) {
  const db = env.DB;
  const sha256 = await sha256Hex(file);
  const key = finalKey(b.version);
  await env.SNAPSHOTS.put(key, file, {
    httpMetadata: { contentType: 'application/gzip' },
    customMetadata: { version: String(b.version), data_updated_at: b.data_updated_at || '', sha256 },
  });
  const done = await db.prepare(`
    UPDATE snapshots SET status = 'ready', bytes = ?1, sha256 = ?2, r2_key = ?3, entries = ?4,
      in_flight = 0, lease_until = NULL, error = NULL, finished_at = ?5
    WHERE version = ?6 AND status = 'building'`).bind(file.length, sha256, key, entryCount, iso(now), b.version).run();
  if (!done.meta.changes) return { action: 'busy', version: b.version };
  await cleanup(env, cfg, b);
  return { action: 'published', version: b.version, entries: entryCount, bytes: file.length };
}

/** Best effort: temporary parts and versions older than the latest + N previous. Failure here never fails the build. */
async function cleanup(env, cfg, b) {
  try {
    if (b.parts > 0) await env.SNAPSHOTS.delete(Array.from({ length: b.parts }, (_, i) => partKey(b.version, i)));
    const { results } = await env.DB.prepare("SELECT version, r2_key FROM snapshots WHERE status = 'ready' ORDER BY version DESC").all();
    const old = results.slice(1 + cfg.keep);
    if (old.length) {
      await env.SNAPSHOTS.delete(old.map((r) => r.r2_key));
      await env.DB.prepare("UPDATE snapshots SET status = 'pruned' WHERE version IN (SELECT value FROM json_each(?1))")
        .bind(JSON.stringify(old.map((r) => r.version))).run();
    }
  } catch (err) {
    console.error('[snapshot] cleanup failed:', err && err.message);
  }
}

async function failBuild(env, b, reason, now) {
  await env.DB.prepare(`UPDATE snapshots SET status = 'failed', error = ?1, in_flight = 0, lease_until = NULL, finished_at = ?2
    WHERE version = ?3 AND status = 'building'`).bind(reason, iso(now), b.version).run();
  try {
    if (b.parts > 0) await env.SNAPSHOTS.delete(Array.from({ length: b.parts }, (_, i) => partKey(b.version, i)));
  } catch { /* leftovers are harmless and unreachable */ }
  console.error('[snapshot] build failed:', reason);
  return { action: 'failed', version: b.version, reason };
}

// ── HTTP ────────────────────────────────────────────────────────────────────────

const unavailable = (headers) => apiError('The dictionary snapshot is not available on this server.', 503, headers, { code: 'snapshot_unavailable' });
const notReady = (headers) => apiError('No snapshot has been built yet. Use /api/updates to sync instead.', 404, headers, { code: 'snapshot_not_ready' });
const dbProblem = (err, headers) => (/no such table/i.test(err.message)
  ? apiError('This feature is not available yet.', 503, headers, { code: 'migration_required' })
  : apiError('Database error', 500, headers, { code: 'database_error', details: err.message }));

// GET /api/snapshot
export async function handleSnapshotInfo(request, env, corsHeaders) {
  if (!env.SNAPSHOTS) return staticSnapshotInfo(request, env, corsHeaders);
  try {
    const row = await env.DB.prepare(
      "SELECT version, data_updated_at, entries, bytes, sha256 FROM snapshots WHERE status = 'ready' ORDER BY version DESC LIMIT 1").first();
    if (!row) return notReady(corsHeaders);
    return jsonResponse({
      version: row.version, data_updated_at: row.data_updated_at, entries: row.entries, bytes: row.bytes, sha256: row.sha256,
      url: `${new URL(request.url).origin}/api/snapshot/${finalKey(row.version)}`,
    }, 200, { ...corsHeaders, 'Cache-Control': 'public, max-age=300' });
  } catch (err) {
    return dbProblem(err, corsHeaders);
  }
}

/** Parses a single `bytes=a-b` / `bytes=a-` / `bytes=-n` range. null = ignore the header; 'unsatisfiable' = 416. */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start; let end;
  if (m[1] === '') { const n = Number(m[2]); if (n === 0) return 'unsatisfiable'; start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (start >= size || start > end) return 'unsatisfiable';
  return { offset: start, length: end - start + 1 };
}

const matchesTag = (header, tag) => !!header && (header.trim() === '*' || header.split(',').some((t) => t.trim().replace(/^W\//, '') === tag));

// GET|HEAD /api/snapshot/snapshot-vN.json.gz
export async function handleSnapshotFile(request, env, corsHeaders, name) {
  const match = FILE_NAME.exec(name);
  if (!match) return apiError('Not found', 404, corsHeaders, { code: 'not_found' });
  if (!env.SNAPSHOTS) return staticSnapshotFile(request, env, corsHeaders, name);
  try {
    const row = await env.DB.prepare('SELECT status, bytes, sha256, r2_key FROM snapshots WHERE version = ?1').bind(Number(match[1])).first();
    if (!row || (row.status !== 'ready' && row.status !== 'pruned')) return apiError('Not found', 404, corsHeaders, { code: 'not_found' });
    if (row.status === 'pruned') return apiError('This snapshot version has been removed; use GET /api/snapshot for the current one.', 410, corsHeaders, { code: 'snapshot_pruned' });

    const etag = `"${row.sha256}"`;
    const headers = { ...corsHeaders, 'Cache-Control': 'public, max-age=31536000, immutable', ETag: etag, 'Accept-Ranges': 'bytes' };
    if (matchesTag(request.headers.get('If-None-Match'), etag)) return new Response(null, { status: 304, headers });

    headers['Content-Type'] = 'application/gzip';
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers: { ...headers, 'Content-Length': String(row.bytes) } });

    const range = parseRange(request.headers.get('Range'), row.bytes);
    if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${row.bytes}` } });
    const object = await env.SNAPSHOTS.get(row.r2_key, range ? { range } : undefined);
    if (!object) return apiError('The snapshot file is missing from storage.', 500, corsHeaders, { code: 'snapshot_missing' });
    if (range) {
      return new Response(object.body, { status: 206, headers: {
        ...headers, 'Content-Length': String(range.length), 'Content-Range': `bytes ${range.offset}-${range.offset + range.length - 1}/${row.bytes}` } });
    }
    return new Response(object.body, { status: 200, headers: { ...headers, 'Content-Length': String(row.bytes) } });
  } catch (err) {
    return dbProblem(err, corsHeaders);
  }
}

// Static-asset alternative: the Worker runs first, and only the existing API routes expose
// an approved snapshot. A missing or invalid manifest never falls back to a D1 full scan.
const STATIC_MAX_BYTES = 25 * 1024 * 1024;
export async function staticManifest(env) {
  if (!env.STATIC_SNAPSHOTS) return null;
  try {
    const response = await env.STATIC_SNAPSHOTS.fetch(new Request('https://assets.local/snapshot-manifest.json'));
    if (!response.ok) return null;
    const m = await response.json();
    if (!Number.isInteger(m.version) || m.version<1 || m.version>999999999 ||
        !Number.isInteger(m.bytes) || m.bytes<1 || m.bytes>STATIC_MAX_BYTES ||
        !Number.isInteger(m.entries) || m.entries<1 || !/^[a-f0-9]{64}$/.test(m.sha256||'') ||
        typeof m.data_updated_at!=='string' || !Number.isFinite(Date.parse(m.data_updated_at))) return null;
    return {version:m.version, data_updated_at:m.data_updated_at, entries:m.entries, bytes:m.bytes, sha256:m.sha256};
  } catch { return null; }
}
async function staticSnapshotInfo(request,env,corsHeaders) {
  const m=await staticManifest(env);
  if(!m)return unavailable(corsHeaders);
  return jsonResponse({...m,url:new URL(request.url).origin+'/api/snapshot/'+finalKey(m.version)},200,
    {...corsHeaders,'Cache-Control':'private, max-age=300'});
}
// Cloudflare static assets currently return 200 even for Range. Stream only the requested bytes.
function slicedBody(body,offset,length) {
  const reader=body.getReader();let skip=offset,remaining=length;
  return new ReadableStream({
    async pull(controller) {
      try{
        while(remaining>0){
          const part=await reader.read();
          if(part.done){controller.error(new Error('Truncated snapshot asset'));return;}
          const bytes=part.value;
          if(skip>=bytes.length){skip-=bytes.length;continue;}
          const out=bytes.subarray(skip,Math.min(bytes.length,skip+remaining));skip=0;
          remaining-=out.length;controller.enqueue(out);
          if(remaining===0){controller.close();await reader.cancel();}return;
        }
      }catch(e){controller.error(e);}
    },
    cancel(reason){return reader.cancel(reason);}
  });
}
async function staticSnapshotFile(request,env,corsHeaders,name) {
  const m=await staticManifest(env);
  if(!m)return unavailable(corsHeaders);
  if(name!==finalKey(m.version))return apiError('Snapshot version not available. Fetch the current manifest.',404,corsHeaders,{code:'not_found'});
  const etag='"'+m.sha256+'"';
  const headers={...corsHeaders,'Cache-Control':'private, max-age=31536000, immutable',ETag:etag,'Accept-Ranges':'bytes','Content-Type':'application/gzip'};
  if(matchesTag(request.headers.get('If-None-Match'),etag))return new Response(null,{status:304,headers});
  if(request.method==='HEAD')return new Response(null,{status:200,headers:{...headers,'Content-Length':String(m.bytes)}});
  const ifRange=request.headers.get('If-Range');
  const range=ifRange&&ifRange!==etag?null:parseRange(request.headers.get('Range'),m.bytes);
  if(range==='unsatisfiable')return new Response(null,{status:416,headers:{...headers,'Content-Range':'bytes */'+m.bytes}});
  let asset;
  try{asset=await env.STATIC_SNAPSHOTS.fetch(new Request('https://assets.local/'+name,{headers:{'Accept-Encoding':'identity'}}));}
  catch{return unavailable(corsHeaders);}
  const len=asset.headers.get('Content-Length');
  if(!asset.ok||!asset.body||(len!==null&&Number(len)!==m.bytes)||asset.headers.has('Content-Encoding'))return unavailable(corsHeaders);
  if(range)return new Response(slicedBody(asset.body,range.offset,range.length),{status:206,headers:{...headers,'Content-Length':String(range.length),'Content-Range':'bytes '+range.offset+'-'+(range.offset+range.length-1)+'/'+m.bytes}});
  return new Response(asset.body,{status:200,headers:{...headers,'Content-Length':String(m.bytes)}});
}
