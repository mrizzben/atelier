// The HTTP + SSE surface: the viewer's backend, and a plain HTTP door onto the
// same tool registry the CLI and the MCP server use.
//
// Design rules (why it looks like this):
//   * READ endpoints answer with flat JSON. A browser fetch should not have to
//     unwrap {ok,data} to read a triangle count. POST /api/tools/<name> returns
//     the api.call() envelope verbatim, because that is the contract agents
//     already know from MCP and the CLI.
//   * Nothing may throw out of the request handler. A malformed body, an unknown
//     route or a crashing tool is a JSON 4xx/5xx, never a dead socket: agents
//     drive this server and their error reporting is our error reporting.
//   * No console output. stdout may be the MCP protocol channel (see mcp.js), and
//     a stray log line there corrupts every client.
//   * GET /api/events is the point of the whole project: an agent edits the
//     document, the human's tab redraws. A subscriber gets the current revision
//     immediately, then one `model` event per change, with a comment heartbeat in
//     between. The poller runs only while at least one browser is listening — an
//     idle server costs nothing — and closing the server always takes it down.
//
// ponytail: the SSE revision key hashes the whole serialized document each tick.
// Ceiling: a 10k-entity model costs one JSON stringify per poll per server.
// Upgrade path: keep the key as `entities.length + journal.seq`, which the model
// already maintains, and drop the hash.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { call } from '../api/index.js';
import { buildModel } from '../core/build.js';
import { GPU_BUDGET, checkBudget, packetToBase64, tessellate } from '../core/tessellate.js';
import { drawingToSVG, plan } from '../core/draw.js';
import { createServer as createMcpServer } from './mcp.js';

const VIEWER_DIR = resolve(import.meta.dirname, '../../viewer');
const SKILLS_DIR = resolve(import.meta.dirname, '../../skills');
const MAX_BODY = 16 * 1024 * 1024;
// How stale the browser view may be behind an agent edit. This is server CPU
// (serialise + hash) traded for latency, and it is the only timer in the module.
const DEFAULT_POLL_MS = 250;

/** Static assets are an allow-list: the viewer needs three files and nothing else. */
const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/viewer.js', ['viewer.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);

// Permissive on purpose: the server only ever binds to localhost (bin/atelier.js
// owns listen()), and agents call it from other origins — a browser tab on a
// different port, a fetch() from a tool, a node script. A token dance would only
// break tooling that has no origin to authenticate with.
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization',
  'access-control-max-age': '600',
};

function send(res, status, body, headers = {}) {
  if (res.headersSent) { res.end(); return; } // an SSE stream: never re-head it
  const payload = body === undefined || body === null ? '' : String(body);
  res.writeHead(status, { ...CORS, 'content-length': Buffer.byteLength(payload), ...headers });
  if (res.req?.method === 'HEAD') { res.end(); return; }
  res.end(payload);
}

const json = (res, status, body, headers = {}) =>
  send(res, status, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8', ...headers });

const error = (res, status, code, message, hint) =>
  json(res, status, { ok: false, error: { code, message, ...(hint ? { hint } : {}) } });

async function readBody(req, limit = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const e = new Error(`request body larger than ${limit} bytes`);
      e.status = 413;
      e.code = 'payload_too_large';
      throw e;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** '' -> {} ; '{...}' -> the object; anything else throws a 400-shaped error. */
function parseJsonBody(text, { allowEmpty = true } = {}) {
  const trimmed = text.trim();
  if (!trimmed) {
    if (allowEmpty) return {};
    const e = new Error('an empty body is not a JSON-RPC frame');
    e.status = 400;
    e.code = 'bad_request';
    throw e;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected a JSON object');
    return parsed;
  } catch (e) {
    const err = new Error(`body is not a JSON object: ${e.message}`);
    err.status = 400;
    err.code = 'bad_request';
    throw err;
  }
}

/** '0.02' and '1:75' (the CLI convention) both mean the same drawing scale. */
function parseScale(v) {
  if (v === null || v === '') return 1 / 50;
  const m = /^1\s*:\s*([\d.]+)$/.exec(String(v).trim());
  if (m) return 1 / Number(m[1]);
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 1 / 50;
  return n <= 1 ? n : 1 / n;
}

const num = (v, dflt) => {
  if (v === null || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
};

/**
 * A revision key that changes whenever the document changes, computed from a
 * cheap scan rather than a deep compare.
 */
/** Cheap revision key: entity count, serialized size, and a hash of the bytes. */
function revision(model) {
  const text = model.serialize();
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return { key: `${model.doc.entities.length}:${text.length}:${(hash >>> 0).toString(36)}`, entities: model.doc.entities.length, bytes: text.length };
}

/**
 * Create the atelier HTTP server. Binding is the caller's job (bin/atelier.js).
 * @param {{session: import('../api/index.js').Session, version?: string, pollMs?: number}} opts
 */
export function createHttpServer({ session, version = '0.1.0', pollMs = DEFAULT_POLL_MS } = {}) {
  if (!session) throw new Error('createHttpServer({ session }) needs a Session from src/api/index.js');

  const mcp = createMcpServer({ session, version });
  /** Open SSE responses, keyed by the response object itself. */
  const streams = new Set();
  let poller = null;
  let lastKey = null;

  // ------------------------------------------------------------ SSE plumbing
  const frame = (rev) => `event: model\ndata: ${JSON.stringify({ revision: rev.key, entities: rev.entities, bytes: rev.bytes, dirty: session.dirty })}\n\n`;

  const tryWrite = (res, text) => {
    if (res.writableEnded || res.destroyed) return false;
    try {
      res.write(text);
      return true;
    } catch {
      return false;
    }
  };

  function stopPolling() {
    if (poller) clearInterval(poller);
    poller = null;
    // The next subscriber must get a fresh snapshot rather than inheriting the
    // revision of a stream that is already gone.
    lastKey = null;
  }

  const dropStream = (res) => {
    streams.delete(res);
    try { res.end(); } catch { /* peer already gone */ }
    if (streams.size === 0) stopPolling();
  };

  function tick() {
    let rev;
    try {
      rev = revision(session.model);
    } catch {
      return; // a half-written document must not kill the poller
    }
    if (rev.key === lastKey) {
      // Heartbeat as a comment: keeps proxies and the browser from timing out
      // without waking the viewer's renderer.
      for (const res of [...streams]) if (!tryWrite(res, ': ping\n\n')) dropStream(res);
      return;
    }
    lastKey = rev.key;
    const text = frame(rev);
    for (const res of [...streams]) if (!tryWrite(res, text)) dropStream(res);
  }

  function subscribe(req, res) {
    res.writeHead(200, {
      ...CORS,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    streams.add(res);
    // Subscribe means "show me now", not "show me the next change": a viewer that
    // connects to an idle document must still receive its current state, and a test
    // must not have to race a timer to see the first frame.
    const rev = revision(session.model);
    tryWrite(res, frame(rev));
    lastKey = rev.key;
    if (!poller) {
      poller = setInterval(tick, pollMs);
      // Never hold the process (or a test runner) open just for a heart-beat.
      poller.unref?.();
    }
    const done = () => { if (streams.has(res)) dropStream(res); };
    req.on('close', done);
    req.on('error', done);
    res.on('close', done);
    res.on('error', done);
  }

  // ------------------------------------------------------------------ routes
  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    if (req.method === 'OPTIONS') return send(res, 204, null, { 'content-length': 0 });

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (path === '/favicon.ico') return send(res, 204, null);
      const file = STATIC.get(path);
      if (file) {
        try {
          const text = await readFile(join(VIEWER_DIR, file[0]), 'utf8');
          // no-cache: this is a development surface, a stale viewer.js is a lie.
          return send(res, 200, text, { 'content-type': file[1], 'cache-control': 'no-cache' });
        } catch (e) {
          return error(res, 500, 'viewer_missing', `cannot read viewer/${file[0]}: ${e.message}`);
        }
      }
      if (path === '/api/model') return json(res, 200, session.model.doc, { 'cache-control': 'no-store' });
      if (path === '/api/stats') {
        const r = await call('model.stats', {}, session);
        return r.ok ? json(res, 200, r.data, { 'cache-control': 'no-store' }) : json(res, 500, r);
      }
      if (path === '/api/packet') {
        const { faces } = buildModel(session.model);
        const packet = tessellate(faces, session.model.doc);
        const out = packetToBase64(packet);
        out.budget = checkBudget(packet.stats);
        out.limits = GPU_BUDGET;
        return json(res, 200, out, { 'cache-control': 'no-store' });
      }
      if (path === '/api/tags') {
        const tags = (session.model.doc.tags ?? []).map((t) => ({
          id: t.id, name: t.name ?? t.id, color: t.color ?? '#808080', visible: t.visible !== false,
        }));
        return json(res, 200, { tags }, { 'cache-control': 'no-store' });
      }
      if (path === '/api/plan.svg') {
        const dr = plan(session.model, {
          level: url.searchParams.get('level') ?? undefined,
          cutHeight: num(url.searchParams.get('cutHeight'), 1200),
        });
        const svg = drawingToSVG(dr, {
          paper: (url.searchParams.get('paper') || 'A3').toUpperCase(),
          scale: parseScale(url.searchParams.get('scale')),
          project: session.model.doc.project?.name ?? '',
        });
        return send(res, 200, svg, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' });
      }
      if (path.startsWith('/api/skills/')) return json(res, 200, await skill(session, path.slice('/api/skills/'.length)));
      if (path === '/api/events') return subscribe(req, res);
      return error(res, 404, 'not_found', `no route for ${req.method} ${path}`, 'try / , /api/packet, /api/tags, /api/plan.svg, /api/events');
    }

    if (req.method === 'POST') {
      const body = await readBody(req);

      if (path === '/api/mcp') {
        let frame;
        try {
          frame = parseJsonBody(body, { allowEmpty: false });
        } catch (e) {
          // JSON-RPC is explicit about a parse failure, so answer in its dialect.
          return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: e.message } });
        }
        const reply = await mcp.handle(frame);
        if (reply === null) return send(res, 204, null);
        return json(res, 200, reply, { 'cache-control': 'no-store' });
      }

      if (path.startsWith('/api/tools/')) {
        const name = decodeURIComponent(path.slice('/api/tools/'.length));
        if (!name) return error(res, 400, 'bad_request', 'the tool name is missing');
        const args = parseJsonBody(body);
        const result = await call(name, args, session);
        const status = result.ok === false && result.error?.code === 'unknown_tool' ? 404 : 200;
        return json(res, status, result, { 'cache-control': 'no-store' });
      }

      return error(res, 404, 'not_found', `no route for POST ${path}`, 'try /api/tools/<name> or /api/mcp');
    }

    return error(res, 405, 'method_not_allowed', `${req.method} is not supported here`, 'GET, POST or OPTIONS');
  }

  /** A skill pack as markdown. The name may address skills/<n>/SKILL.md or skills/<n>.md. */
  async function skill(sess, rawName) {
    const name = decodeURIComponent(rawName);
    if (!name || name.includes('..') || name.includes('\\') || name.includes('\0') || name.startsWith('/')) {
      const e = new Error(`unusable skill name ${JSON.stringify(name)}`);
      e.status = 400;
      e.code = 'bad_request';
      throw e;
    }
    for (const candidate of [join(SKILLS_DIR, name, 'SKILL.md'), join(SKILLS_DIR, `${name}.md`), join(sess.cwd, 'skills', name, 'SKILL.md')]) {
      if (!resolve(candidate).startsWith(SKILLS_DIR + sep) && !resolve(candidate).startsWith(resolve(sess.cwd) + sep)) continue;
      try {
        const text = await readFile(candidate, 'utf8');
        return { name, path: candidate, markdown: text };
      } catch { /* try the next candidate */ }
    }
    const e = new Error(`no skill named ${JSON.stringify(name)}`);
    e.status = 404;
    e.code = 'skill_not_found';
    throw e;
  }

  const server = createServer((req, res) => {
    route(req, res).catch((e) => {
      if (res.headersSent || res.writableEnded) { res.destroy?.(); return; } // an SSE stream lost its peer
      error(res, e.status ?? 500, e.code ?? 'server_error', e.message ?? String(e));
    });
  });

  // Closing the server must take the poller and every open stream with it. A
  // leaked interval keeps a test runner (or a CLI process) alive forever, which
  // is exactly the kind of bug this module cannot afford.
  server.on('close', () => {
    stopPolling();
    for (const res of [...streams]) {
      streams.delete(res);
      try { res.end(); } catch { /* peer already gone */ }
    }
  });

  return server;
}
