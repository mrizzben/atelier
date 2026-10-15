// Viewer + HTTP surface. No browser, localhost only: this drives the real server
// on port 0 and asserts exactly the contract the viewer's renderer depends on —
// the packet layout, the draw-call ceiling, the budget, the SSE push, and that
// the viewer source itself keeps the small-GPU promises it makes.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { createHttpServer } from '../src/server/http.js';
import { Session } from '../src/api/index.js';

const ROOT = resolve(import.meta.dirname, '..');
const JSON_HEADERS = { 'content-type': 'application/json' };

async function listen(session, opts = {}) {
  const server = createHttpServer({ session, version: '0.1.0-test', ...opts });
  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', res);
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

/** Bounded SSE read: `chunks` reads at most, so a silent stream fails instead of hanging. */
async function readUntil(reader, decoder, pattern, chunks) {
  let seen = '';
  for (let i = 0; i < chunks && !pattern.test(seen); i++) {
    const chunk = await reader.read();
    if (chunk.done) break;
    seen += decoder.decode(chunk.value, { stream: true });
  }
  return seen;
}

async function shutdown(server) {
  server.closeAllConnections?.();
  server.closeIdleConnections?.();
  await new Promise((res) => server.close(res));
}

let server;
let base;

before(async () => {
  ({ server, base } = await listen(Session.demo()));
});

after(async () => {
  await shutdown(server);
});

// --------------------------------------------------------------- read surface
test('http: /api/model serves the live atelier/1 document', async () => {
  const res = await fetch(`${base}/api/model`);
  assert.equal(res.status, 200);
  const doc = await res.json();
  assert.equal(doc.format, 'atelier/1');
  assert.equal(doc.entities.length, 40);
  assert.ok(doc.tags.some((t) => t.id === 'A-WALL-EXTR'));
});

test('http: /api/stats is the model.stats tool output', async () => {
  const res = await fetch(`${base}/api/stats`);
  assert.equal(res.status, 200);
  const stats = await res.json();
  assert.equal(stats.entities, 40);
  assert.deepEqual(stats.byKind, { wall: 8, opening: 10, slab: 1, space: 5, instance: 16 });
  assert.equal(stats.budget.ok, true);
  assert.ok(stats.geometry.drawCalls <= 64);
});

test('http: /api/packet is one interleaved buffer that fits the GPU budget', async () => {
  const res = await fetch(`${base}/api/packet`);
  assert.equal(res.status, 200);
  const packet = await res.json();

  assert.equal(packet.stride, 24);
  assert.deepEqual(packet.offsets, { position: 0, normal: 12, color: 16, surface: 20 });
  assert.ok(packet.count > 0, 'the demo flat has vertices');

  const vertices = Buffer.from(packet.vertices, 'base64');
  const indices = Buffer.from(packet.indices, 'base64');
  assert.equal(vertices.length, packet.stride * packet.count, 'stride x count is the whole vertex buffer');
  assert.equal(indices.length % 4, 0, 'uint32 indices');
  assert.equal(indices.length, packet.stats.indices * 4);
  assert.equal(indices.length / 4, packet.stats.triangles * 3, 'three indices per triangle');

  assert.equal(packet.batches.length, packet.stats.drawCalls, 'one drawElements per batch');
  assert.ok(packet.stats.drawCalls <= 64, `draw calls ${packet.stats.drawCalls} exceed the 64-draw ceiling`);
  assert.equal(packet.budget.ok, true);
  assert.deepEqual(packet.budget.over, []);
  assert.equal(packet.limits.drawCalls, 64);
  assert.equal(packet.limits.triangles, 250000);
  assert.ok(packet.stats.bytes <= packet.limits.vramBytes);

  // Batching is by (tag, transparent): tag identity is baked into the vertex
  // colours, which is what removes per-object uniforms from the renderer.
  const keys = new Set(packet.batches.map((b) => `${b.tag}|${b.transparent ? 1 : 0}`));
  assert.equal(keys.size, packet.batches.length);
  assert.ok(packet.batches.every((b) => b.indexCount > 0 && b.indexStart % 3 === 0));
  assert.ok(packet.batches.some((b) => b.tag === 'A-WALL-EXTR'), 'the shell walls are their own batch');
});

test('http: /api/tags lists every tag with its visibility', async () => {
  const res = await fetch(`${base}/api/tags`);
  assert.equal(res.status, 200);
  const { tags } = await res.json();
  const wall = tags.find((t) => t.id === 'A-WALL-EXTR');
  assert.ok(wall, 'A-WALL-EXTR is in the tag list');
  assert.equal(typeof wall.visible, 'boolean');
  assert.match(wall.color, /^#[0-9a-fA-F]{6}$/);
});

test('http: /api/plan.svg is the GPU-free drawing path', async () => {
  const res = await fetch(`${base}/api/plan.svg?scale=1:75&paper=A3&cutHeight=1200`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^image\/svg\+xml/);
  const svg = await res.text();
  assert.ok(svg.startsWith('<svg'), 'the body is an SVG document');
  assert.ok(svg.includes('</svg>'));
  assert.ok(svg.length > 5000, 'a plan, not an empty sheet');
});

test('http: /api/skills/<name> reads a skill pack and refuses to escape the repo', async () => {
  const missing = await fetch(`${base}/api/skills/no-such-skill`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).ok, false);

  const traversal = await fetch(`${base}/api/skills/..%2f..%2f..%2fetc%2fpasswd`);
  assert.equal(traversal.status, 400);
  const body = await traversal.text();
  assert.ok(!body.includes('root:'), 'a traversal attempt must never reach the filesystem');

  // A real skill pack, discovered rather than hard-coded so a rename in the
  // skills lane cannot break this endpoint's test.
  const listed = await fetch(`${base}/api/tools/skill.list`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
  const names = (await listed.json()).data.skills.map((s) => s.name);
  if (names.length) {
    const pack = await fetch(`${base}/api/skills/${encodeURIComponent(names[0])}`);
    assert.equal(pack.status, 200);
    assert.match(pack.headers.get('content-type'), /^application\/json/);
    const read = await pack.json();
    assert.equal(read.name, names[0]);
    assert.ok(read.markdown.length > 100, 'the pack is real markdown, not a stub');
  }
});

test('http: static viewer assets are served with the right types', async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.match(await page.text(), /<canvas id="view"/);

  const js = await fetch(`${base}/viewer.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  const css = await fetch(`${base}/styles.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
});

// -------------------------------------------------------------- agent surface
test('http: POST /api/tools/<name> runs a tool and returns its envelope', async () => {
  const res = await fetch(`${base}/api/tools/help`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(body.data.groups.modelling.includes('wall.add'));

  const unknown = await fetch(`${base}/api/tools/nope.not_a_tool`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.code, 'unknown_tool');
});

test('http: POST /api/mcp answers one JSON-RPC frame', async () => {
  const frame = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test' } } };
  const res = await fetch(`${base}/api/mcp`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(frame) });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.jsonrpc, '2.0');
  assert.equal(body.id, 1);
  assert.equal(body.result.protocolVersion, '2024-11-05');
  assert.equal(body.result.serverInfo.name, 'atelier');

  const tools = await fetch(`${base}/api/mcp`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
  assert.ok((await tools.json()).result.tools.some((t) => t.name === 'atelier.wall.add'));
});

test('http: a malformed request is a 400 and never takes the server down', async () => {
  const bad = await fetch(`${base}/api/tools/help`, { method: 'POST', headers: JSON_HEADERS, body: '{ this is not json' });
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.ok, false);
  assert.equal(badBody.error.code, 'bad_request');

  const badRpc = await fetch(`${base}/api/mcp`, { method: 'POST', headers: JSON_HEADERS, body: 'nope' });
  assert.equal(badRpc.status, 400);
  assert.equal((await badRpc.json()).error.code, -32700);

  const badPath = await fetch(`${base}/api/tools/`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
  assert.equal(badPath.status, 400);

  const gone = await fetch(`${base}/api/nothing-here`);
  assert.equal(gone.status, 404);
  assert.equal((await gone.json()).ok, false);

  // ...and the server is still answering.
  const alive = await fetch(`${base}/api/stats`);
  assert.equal(alive.status, 200);
  assert.equal((await alive.json()).entities, 40);
});

test('http: CORS is permissive so agents can drive this from anywhere on localhost', async () => {
  const preflight = await fetch(`${base}/api/packet`, { method: 'OPTIONS', headers: { origin: 'http://localhost:5173' } });
  assert.ok([200, 204].includes(preflight.status));
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);
});

// -------------------------------------------------------------------- SSE
test('http: /api/events pushes the model when an agent edits it', async () => {
  // Own server: this test mutates a document, and the shared demo session must
  // stay the fixture every other test asserts against.
  const own = await listen(Session.demo(), { pollMs: 100 });
  const controller = new AbortController();
  let reader = null;
  try {
    const res = await fetch(`${own.base}/api/events`, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);

    reader = res.body.getReader();
    const decoder = new TextDecoder();
    const first = await readUntil(reader, decoder, /"entities":40/, 3);
    assert.match(first, /event: model/, 'the first frame arrives without waiting for a change');
    assert.match(first, /"entities":40/, 'a subscriber gets the current revision immediately');

    // The whole point of the project: an agent edits, the human sees it.
    const added = await fetch(`${own.base}/api/tools/wall.add`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ from: [20000, 20000], to: [26000, 20000], thickness: 200 }),
    });
    assert.equal(added.status, 200);
    assert.equal((await added.json()).ok, true);

    const pushed = await readUntil(reader, decoder, /"entities":41/, 8);
    assert.match(pushed, /"entities":41/, 'the edit must be pushed without the browser asking');
  } finally {
    controller.abort();
    try {
      await reader?.cancel();
    } catch { /* the stream is being torn down anyway */ }
    await shutdown(own.server);
  }
});

/** Pull the vertex-layout contract the viewer declares in its own source. */
function viewerContract(js) {
  const stride = Number(/STRIDE_BYTES\s*=\s*(\d+)/.exec(js)?.[1]);
  const block = /OFFSET_CONTRACT\s*=\s*\{([^}]*)\}/.exec(js)?.[1] ?? '';
  const offsets = {};
  for (const m of block.matchAll(/(\w+)\s*:\s*(\d+)/g)) offsets[m[1]] = Number(m[2]);
  return { stride, offsets };
}

// ------------------------------------------------------------ viewer source
test('viewer: the renderer files exist and keep the small-GPU promises', async () => {
  const html = await readFile(resolve(ROOT, 'viewer/index.html'), 'utf8');
  const js = await readFile(resolve(ROOT, 'viewer/viewer.js'), 'utf8');
  const css = await readFile(resolve(ROOT, 'viewer/styles.css'), 'utf8');
  assert.ok(html.length > 500 && js.length > 4000 && css.length > 500);

  // The GPU-free path is a first-class feature, linked from the shell itself.
  assert.match(html, /\/api\/plan\.svg/, 'the page points at the GPU-free plan');
  assert.match(html, /<canvas id="view"/);
  assert.match(html, /webgl2|WebGL2/i, 'the no-WebGL2 branch is in the markup');
  assert.match(html, /\/viewer\.js/);

  // ONE interleaved buffer, layout read from the packet, 24-byte stride asserted.
  assert.match(js, /STRIDE_BYTES\s*=\s*24/);
  assert.match(js, /packet\.stride/, 'the stride comes from the packet, not from a guess');
  assert.match(js, /packet\.offsets/);
  assert.match(js, /gl\.bufferData\(gl\.ARRAY_BUFFER/);
  assert.match(js, /gl\.bufferData\(gl\.ELEMENT_ARRAY_BUFFER/);
  assert.match(js, /Uint32Array/, 'uint32 indices, uploaded as-is');
  assert.match(js, /drawElements\(gl\.TRIANGLES, b\.indexCount/, 'one drawElements per batch');
  assert.match(js, /for \(const b of state\.batches\)/);
  assert.match(js, /webgl2/);
  assert.match(js, /powerPreference/);
  assert.match(js, /uniform vec4 uSection/, 'the section plane is a single uniform vec4');
  assert.match(js, /discard/);
  assert.match(js, /gl\.LINES/, 'edge mode reuses the same index buffer');
  assert.match(js, /EventSource\('\/api\/events'\)/, 'the view subscribes to agent edits');
  assert.match(js, /devicePixelRatio/, 'the pixel ratio is applied through devicePixelRatio');
  assert.match(js, /budget\.over|budget\?\.over/);

  // The shader's attribute declarations and the pointer calls must add up to the
  // stride the server sends, or the geometry would shear instead of fail loudly.
  const contract = viewerContract(js);
  const packet = await (await fetch(`${base}/api/packet`)).json();
  assert.equal(contract.stride, packet.stride, 'the declared stride is the served stride');
  assert.deepEqual(contract.offsets, packet.offsets, 'the declared offsets are the served offsets');
  assert.match(js, /in vec3 aPos/);
  assert.match(js, /in vec4 aNormal/);
  assert.match(js, /in vec4 aColor/);
  assert.match(js, /in vec2 aSurface/);
  assert.deepEqual(
    [...js.matchAll(/vertexAttribPointer\((attribs\.\w+), (\d+), (gl\.\w+), (true|false), s, o\.(\w+)\)/g)].map((m) => [m[1], Number(m[2]), m[3], m[4], m[5]]),
    [
      ['attribs.pos', 3, 'gl.FLOAT', 'false', 'position'],
      ['attribs.normal', 4, 'gl.BYTE', 'true', 'normal'],
      ['attribs.color', 4, 'gl.UNSIGNED_BYTE', 'true', 'color'],
      ['attribs.surface', 2, 'gl.UNSIGNED_BYTE', 'true', 'surface'],
    ],
    'every attribute is described by the packet, in the packet stride',
  );
  const declared = contract.offsets.position + 12 + 4 + 4 + 2;
  assert.ok(declared <= contract.stride, `the layout fits the ${contract.stride}-byte stride`);

  // No idle loop: rAF is requested on change only, and there is no timer driving
  // frames behind our back.
  assert.match(js, /requestAnimationFrame/);
  assert.ok(!js.includes('setInterval'), 'a setInterval render loop would burn the integrated GPU while idle');
  assert.ok(!js.includes('setTimeout'), 'frames must be scheduled by requestFrame(), not by a timer');
  assert.ok(!/while\s*\(\s*true\s*\)/.test(js));
});
