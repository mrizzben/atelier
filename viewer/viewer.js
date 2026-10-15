// atelier viewer — the small-GPU constraint, made measurable.
//
// This file is the proof of the performance claim, so the rules are explicit:
//   * ONE interleaved ARRAY_BUFFER uploaded straight from the base64 packet, and
//     ONE ELEMENT_ARRAY_BUFFER. Nothing is decoded into objects, rebuilt, re-indexed
//     or re-uploaded per frame — the packet the server tessellated IS the GPU state.
//   * ONE drawElements per entry in batches[] (the server already sorted them into
//     (tag, transparent) groups and baked tag identity into the vertex colours).
//     No per-object uniforms, ever, for any reason.
//   * No idle render loop. requestAnimationFrame is called from requestFrame()
//     only, which is called only when the camera, the model or a control changed.
//     An open tab with nobody touching it costs the GPU exactly zero.
//   * Flat shading from the packet's int8 normal, one directional light plus an
//     ambient term. No shadow map, no texture, no post-processing, 4x MSAA.
//   * The section plane is ONE uniform vec4 and a discard. No stencil, no cap
//     geometry, no second pass.
//
// The vertex layout constants below are the wire contract from
// src/core/tessellate.js. They are asserted against the packet, never assumed:
// a stride change on the server must fail loudly here, not silently shear the
// geometry.

const STRIDE_BYTES = 24;
const OFFSET_CONTRACT = { position: 0, normal: 12, color: 16, surface: 20 };

const FOV_DEG = 35;
const EDGE_BIAS_MM = 2;                 // pushes the wireframe off the face it belongs to
const EDGE_COLOR = [0.08, 0.09, 0.11];
const LIGHT = [0.42, -0.36, 0.83];      // towards the sun, world space (Z up)
const UP = [0, 0, 1];
const MIN_RATIO = 0.5;
const MAX_RATIO = 2.0;

const $ = (id) => document.getElementById(id);
const el = {
  canvas: $('view'),
  fps: $('fps'), tris: $('tris'), draws: $('draws'), res: $('res'),
  budgetOk: $('budget-ok'), budgetWarning: $('budget-warning'),
  edges: $('edges'), pixelRatio: $('pixel-ratio'), pixelRatioValue: $('pixel-ratio-value'),
  sectionAxis: $('section-axis'), sectionOffset: $('section-offset'),
  sectionOffsetValue: $('section-offset-value'), sectionFlip: $('section-flip'),
  tags: $('tags'), status: $('status'),
  planToggle: $('plan-toggle'), planClose: $('plan-close'), planPanel: $('plan-panel'), planImage: $('plan-image'),
  noGpu: $('no-gpu'), noGpuReason: $('no-gpu-reason'), noGpuPlan: $('no-gpu-plan'),
};

// --------------------------------------------------------------------- state
const state = {
  packet: null,
  batches: [],
  triangles: 0,
  limits: null,
  edges: false,
  pixelRatio: 1,
  section: { axis: 'off', offset: 0, flip: false },
  bounds: { min: [0, 0, 0], max: [0, 0, 0], center: [0, 0, 0], radius: 5000 },
  framed: false,
  draws: 0,
  frameTimes: [],
  lastFrameAt: 0,
};

const camera = { target: [0, 0, 0], distance: 20000, azimuth: 225, elevation: 30 };

const VIEWS = {
  top: { azimuth: () => camera.azimuth, elevation: 89.5 },
  iso: { azimuth: () => 225, elevation: 30 },
  front: { azimuth: () => 270, elevation: 0 },
  right: { azimuth: () => 0, elevation: 0 },
};

// ------------------------------------------------------------------ no GPU
function showNoGpu(reason) {
  el.noGpu.hidden = false;
  el.noGpuReason.textContent = reason ?? '';
  el.canvas.style.display = 'none';
  el.status.textContent = 'no WebGL2 — the GPU-free drawing path is still available';
}

// ------------------------------------------------------------------ matrices
function perspective(fovDeg, aspect, near, far) {
  const f = 1 / Math.tan((fovDeg * Math.PI) / 360);
  const nf = 1 / (near - far);
  return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0];
}

function lookAt(eye, target, up) {
  const z = normalize([eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]]);
  const x = normalize(cross(up, z));
  const y = cross(z, x);
  return [
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -dot(x, eye), -dot(y, eye), -dot(z, eye), 1,
  ];
}

/** out = a * b, column-major, no allocation. */
function multiply(a, b, out) {
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function normalize(v) {
  const n = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
}

function eyeOf() {
  const el_ = (camera.elevation * Math.PI) / 180;
  const ce = Math.cos(el_);
  return [
    camera.target[0] + camera.distance * ce * Math.cos((camera.azimuth * Math.PI) / 180),
    camera.target[1] + camera.distance * ce * Math.sin((camera.azimuth * Math.PI) / 180),
    camera.target[2] + camera.distance * Math.sin(el_),
  ];
}

// ------------------------------------------------------------------- shaders
const VERTEX_SRC = `#version 300 es
in vec3 aPos;
in vec4 aNormal;    // int8x4, normalised -> [-1,1]; flat shading reads it directly
in vec4 aColor;     // uint8x4, normalised — tag/material identity is already baked in
in vec2 aSurface;   // uint8x2 roughness, metallic

uniform mat4 uViewProj;
uniform float uBias;  // mm along the normal; non-zero only in the edge pass

out vec3 vWorld;
out vec3 vNormal;
out vec3 vColor;
out float vRough;
out float vMetal;

void main() {
  vec3 p = aPos + aNormal.xyz * uBias;
  vWorld = p;
  vNormal = aNormal.xyz;
  vColor = aColor.rgb;
  vRough = aSurface.x;
  vMetal = aSurface.y;
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

const FRAGMENT_SRC = `#version 300 es
precision highp float;

in vec3 vWorld;
in vec3 vNormal;
in vec3 vColor;
in float vRough;
in float vMetal;

uniform vec3 uLight;     // towards the light, world space
uniform vec3 uEye;
uniform vec4 uSection;   // xyz = plane normal, w = offset; (0,0,0,0) means "no section"
uniform float uFlat;     // 1.0 = edge pass: one flat colour, unlit
uniform vec3 uEdgeColor;

out vec4 fragColor;

void main() {
  // Section: a single uniform vec4, one discard. Everything on the wrong side of
  // the plane is gone, so a cut is a cut in the geometry as rendered.
  if (dot(uSection.xyz, vWorld) + uSection.w < 0.0) discard;
  if (uFlat > 0.5) { fragColor = vec4(uEdgeColor, 1.0); return; }

  vec3 n = normalize(vNormal);
  vec3 l = normalize(uLight);
  float diff = max(dot(n, l), 0.0);

  // One directional light plus ambient. No shadow map, no textures, no second
  // pass: an integrated GPU is fill-rate and bandwidth limited, not shader limited.
  vec3 albedo = vColor * vColor;                        // sRGB -> linear (gamma 2, cheap)
  vec3 h = normalize(l + normalize(uEye - vWorld));
  float spec = pow(max(dot(n, h), 0.0), mix(96.0, 8.0, vRough)) * (1.0 - vRough) * (0.3 + 0.7 * vMetal);
  vec3 col = albedo * (0.34 + 0.66 * diff) + mix(vec3(1.0), albedo, vMetal) * spec;
  fragColor = vec4(sqrt(col), 1.0);                     // linear -> sRGB
}`;

// ---------------------------------------------------------------- GL plumbing
let gl = null;
let program = null;
let attribs = null;
let uniforms = null;
let vao = null;
let vbo = null;
let ibo = null;
const viewProj = new Float32Array(16);

function compile(type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`shader did not compile: ${log}`);
  }
  return sh;
}

function bootGl() {
  gl = el.canvas.getContext('webgl2', {
    alpha: false,
    depth: true,
    stencil: false,          // the section plane needs no stencil
    antialias: true,         // the driver's default sample count, at most 4x
    preserveDrawingBuffer: false,
    // Ask for the integrated GPU: the Intel HD 530 is the hardware the budget is
    // written against, so that is the GPU the viewer should be judged on.
    powerPreference: 'low-power',
  });
  if (!gl) return false;

  const vs = compile(gl.VERTEX_SHADER, VERTEX_SRC);
  const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SRC);
  program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`program did not link: ${gl.getProgramInfoLog(program)}`);

  attribs = {
    pos: gl.getAttribLocation(program, 'aPos'),
    normal: gl.getAttribLocation(program, 'aNormal'),
    color: gl.getAttribLocation(program, 'aColor'),
    surface: gl.getAttribLocation(program, 'aSurface'),
  };
  uniforms = {};
  for (const name of ['uViewProj', 'uLight', 'uEye', 'uSection', 'uFlat', 'uEdgeColor', 'uBias']) {
    uniforms[name] = gl.getUniformLocation(program, name);
  }

  vao = gl.createVertexArray();
  vbo = gl.createBuffer();
  ibo = gl.createBuffer();

  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  // Deliberately no face culling: an interior designer puts the camera inside a
  // room, and a culled wall would simply vanish.
  gl.disable(gl.CULL_FACE);
  return true;
}

/** Attribute pointers from the packet's own stride/offsets, checked against the contract. */
function configureVertexLayout(packet) {
  const s = packet.stride;
  const o = packet.offsets ?? {};
  if (s !== STRIDE_BYTES) {
    throw new Error(`packet stride is ${s} bytes, the viewer is written for ${STRIDE_BYTES} — server and viewer disagree about the vertex layout`);
  }
  for (const [key, offset] of Object.entries(OFFSET_CONTRACT)) {
    if (o[key] !== offset) throw new Error(`packet offset ${key} is ${o[key]}, expected ${offset}`);
  }
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.enableVertexAttribArray(attribs.pos);
  gl.vertexAttribPointer(attribs.pos, 3, gl.FLOAT, false, s, o.position);
  gl.enableVertexAttribArray(attribs.normal);
  gl.vertexAttribPointer(attribs.normal, 4, gl.BYTE, true, s, o.normal);
  gl.enableVertexAttribArray(attribs.color);
  gl.vertexAttribPointer(attribs.color, 4, gl.UNSIGNED_BYTE, true, s, o.color);
  gl.enableVertexAttribArray(attribs.surface);
  gl.vertexAttribPointer(attribs.surface, 2, gl.UNSIGNED_BYTE, true, s, o.surface);
}

function decodeBase64(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Upload the whole model. Called once per model change, never per frame. */
function uploadPacket(packet) {
  const vertices = decodeBase64(packet.vertices ?? '');
  const indices = decodeBase64(packet.indices ?? '');
  const expected = packet.stride * packet.count;
  if (vertices.byteLength !== expected) {
    throw new Error(`packet declares ${packet.count} vertices at ${packet.stride} bytes, decoded ${vertices.byteLength}`);
  }
  if (indices.byteLength % 4 !== 0) throw new Error(`index data is ${indices.byteLength} bytes, not a multiple of 4`);

  configureVertexLayout(packet);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(indices.buffer, 0, indices.byteLength / 4), gl.STATIC_DRAW);

  state.packet = packet;
  state.batches = packet.batches ?? [];
  state.triangles = packet.stats?.triangles ?? 0;
  state.limits = packet.limits ?? null;
  // Reading positions for the camera is not a rebuild: the buffer is already on the
  // GPU and this is the only place the viewer needs to know how big the model is.
  state.bounds = boundsOf(new Float32Array(vertices.buffer, 0, packet.count * (packet.stride / 4)));
  updateBudget(packet);
}

function boundsOf(floats) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i + 2 < floats.length; i += STRIDE_BYTES / 4) {
    for (let a = 0; a < 3; a++) {
      const v = floats[i + a];
      if (v < min[a]) min[a] = v;
      if (v > max[a]) max[a] = v;
    }
  }
  if (!Number.isFinite(min[0])) return { min: [0, 0, 0], max: [0, 0, 0], center: [0, 0, 0], radius: 5000 };
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const radius = Math.max(1000, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
  return { min, max, center, radius };
}

// ---------------------------------------------------------------------- draw
function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const scale = dpr * state.pixelRatio;
  const w = Math.max(1, Math.round(el.canvas.clientWidth * scale));
  const h = Math.max(1, Math.round(el.canvas.clientHeight * scale));
  if (el.canvas.width === w && el.canvas.height === h) return false;
  el.canvas.width = w;
  el.canvas.height = h;
  return true;
}

function sectionVector() {
  const { axis, offset, flip } = state.section;
  if (axis === 'off') return [0, 0, 0, 0]; // dot(vec3(0), p) + 0 is never < 0: nothing is discarded
  const s = flip ? -1 : 1;
  const n = axis === 'x' ? [1, 0, 0] : axis === 'y' ? [0, 1, 0] : [0, 0, 1];
  return [n[0] * s, n[1] * s, n[2] * s, -offset * s];
}

function draw() {
  if (!gl || !state.packet) return;

  const now = performance.now();
  // A gap longer than a second means the previous burst ended: do not average
  // frames from before the pause into the fps the user sees.
  if (state.lastFrameAt && now - state.lastFrameAt > 1000) state.frameTimes.length = 0;
  if (state.lastFrameAt) {
    state.frameTimes.push(now - state.lastFrameAt);
    if (state.frameTimes.length > 30) state.frameTimes.shift();
  }
  state.lastFrameAt = now;

  resizeCanvas();
  const eye = eyeOf();
  const aspect = el.canvas.width / Math.max(1, el.canvas.height);
  const near = Math.max(2, camera.distance * 0.01);
  const far = camera.distance + state.bounds.radius * 8 + 2000;
  multiply(
    perspective(FOV_DEG, aspect, near, far),
    lookAt(eye, camera.target, UP),
    viewProj,
  );

  gl.viewport(0, 0, el.canvas.width, el.canvas.height);
  gl.clearColor(0.16, 0.17, 0.19, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.useProgram(program);
  gl.bindVertexArray(vao);

  gl.uniformMatrix4fv(uniforms.uViewProj, false, viewProj);
  gl.uniform3fv(uniforms.uLight, normalize(LIGHT));
  gl.uniform3fv(uniforms.uEye, eye);
  gl.uniform4fv(uniforms.uSection, sectionVector());
  gl.uniform3fv(uniforms.uEdgeColor, EDGE_COLOR);

  // ---- shaded pass: exactly one drawElements per batch, no per-object uniforms
  gl.uniform1f(uniforms.uFlat, 0);
  gl.uniform1f(uniforms.uBias, 0);
  let blended = false;
  state.draws = 0;
  for (const b of state.batches) {
    const wantBlend = b.transparent === true;
    if (wantBlend !== blended) {
      blended = wantBlend;
      // Transparent batches come last (the server sorted them) and must not write
      // depth. ponytail: the packet's colour alpha is currently always 255
      // (tessellate.js hardcodes it), so a glass material is opaque until the
      // packet carries material alpha in that byte. Ceiling: no true glazing.
      // Upgrade: pack round(material.alpha * 255) into the colour alpha when
      // tessellating, then transparency needs no viewer change at all.
      if (blended) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
      } else {
        gl.disable(gl.BLEND);
        gl.depthMask(true);
      }
    }
    gl.drawElements(gl.TRIANGLES, b.indexCount, gl.UNSIGNED_INT, b.indexStart * 4);
    state.draws++;
  }
  if (blended) {
    gl.disable(gl.BLEND);
    gl.depthMask(true);
  }

  // ---- edge pass (optional): the same index buffer as GL_LINES, biased along the
  // normal so the lines win the depth test against the faces they outline.
  // ponytail: line rasterisation of triangle indices draws the triangulation, so a
  // quad shows its diagonal. Ceiling: an architect sees the mesh, not the design
  // edges. Upgrade: have build.js/tessellate.js emit a quad-aware edge index range
  // per batch, then this loop draws real edges with no diagonal artefacts.
  if (state.edges && state.batches.length) {
    gl.uniform1f(uniforms.uFlat, 1);
    gl.uniform1f(uniforms.uBias, EDGE_BIAS_MM);
    for (const b of state.batches) {
      gl.drawElements(gl.LINES, b.indexCount, gl.UNSIGNED_INT, b.indexStart * 4);
      state.draws++;
    }
    gl.uniform1f(uniforms.uFlat, 0);
    gl.uniform1f(uniforms.uBias, 0);
  }

  updateHud();
}

/** Coalesced on-demand frame. The ONLY caller of requestAnimationFrame. */
let framePending = false;
function requestFrame() {
  if (framePending) return;
  framePending = true;
  requestAnimationFrame(() => {
    framePending = false;
    draw();
  });
}

// ----------------------------------------------------------------------- HUD
function updateHud() {
  const fps = state.frameTimes.length >= 2
    ? Math.round(1000 / (state.frameTimes.reduce((a, b) => a + b, 0) / state.frameTimes.length))
    : null;
  el.fps.textContent = fps === null ? '—' : String(fps);
  el.tris.textContent = String(state.triangles);
  el.draws.textContent = String(state.draws);
  const dpr = window.devicePixelRatio || 1;
  el.res.textContent = `${el.canvas.width}×${el.canvas.height} (dpr ${dpr} × ${state.pixelRatio})`;
}

function updateBudget(packet) {
  const s = packet.stats ?? {};
  const lim = packet.limits ?? {};
  el.budgetOk.textContent =
    `budget: ${s.triangles}/${lim.triangles} tris · ${s.drawCalls}/${lim.drawCalls} draws · ` +
    `${Math.round((s.bytes ?? 0) / 1024)}/${Math.round((lim.vramBytes ?? 0) / 1048576)} MB · stride ${packet.stride} B`;
  const over = packet.budget?.over ?? [];
  el.budgetWarning.hidden = over.length === 0;
  if (over.length) {
    // Name the offending metric — a generic "too big" is useless to the person
    // who has to fix it.
    el.budgetWarning.textContent = `over the small-GPU budget: ${over.map((o) => `${o.metric} ${o.value} > ${o.limit}`).join('; ')}`;
  }
}

// -------------------------------------------------------------------- loading
const getJson = async (url) => {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${url} → ${res.status} ${body?.error?.message ?? ''}`.trim());
  return body;
};

async function loadPacket() {
  const packet = await getJson('/api/packet');
  uploadPacket(packet);
  if (!state.framed && packet.count > 0) fitCamera();
  // The section slider spans the model it will cut, so it is re-ranged on every
  // model change, not just once at startup.
  updateSectionRange();
}

function fitCamera() {
  camera.target = [...state.bounds.center];
  camera.distance = (state.bounds.radius / Math.tan((FOV_DEG * Math.PI) / 360)) * 1.35;
  state.framed = true;
}

async function loadTags() {
  const { tags } = await getJson('/api/tags');
  el.tags.textContent = '';
  for (const tag of tags ?? []) {
    const row = document.createElement('label');
    row.className = `tag-row${tag.visible ? '' : ' hidden'}`;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = tag.visible;
    box.addEventListener('change', () => void setTagVisible(tag.id, box.checked));
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = tag.color;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = `${tag.id} · ${tag.name}`;
    row.append(box, swatch, name);
    el.tags.append(row);
  }
}

async function postTool(name, args) {
  const res = await fetch(`/api/tools/${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(args ?? {}),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.ok === false) throw new Error(`${name}: ${body?.error?.message ?? res.status}`);
  return body;
}

/** Serialised reload: an agent editing in a burst must not stack up fetches. */
let chain = Promise.resolve();
function reload() {
  chain = chain
    .then(async () => {
      await loadPacket();
      await loadTags();
      requestFrame();
    })
    .catch((e) => {
      el.status.textContent = `error: ${e.message}`;
    });
  return chain;
}

async function setTagVisible(id, visible) {
  // Visibility lives in the document, not in the viewer: writes go through the
  // same tag.set tool an agent would call, so the 3D view, the plan and every
  // export agree. The change then arrives back through /api/events.
  await postTool('tag.set', { id, visible });
  // The SSE stream will also announce this change; reloading here as well is the
  // price of the UI still working on a machine where SSE is blocked.
  await reload();
}

// ------------------------------------------------------------------ old GPU
function connectEvents() {
  const source = new EventSource('/api/events');
  source.addEventListener('open', () => {
    el.status.textContent = 'live — an agent edit appears here';
  });
  source.addEventListener('model', (event) => {
    let info = null;
    try {
      info = JSON.parse(event.data);
    } catch {
      info = null; // a future server may send a different payload; the reload is what matters
    }
    const at = new Date().toLocaleTimeString();
    el.status.textContent = `live — model ${info?.entities ?? '?'} entities, updated ${at}`;
    // Including the snapshot frame the server sends on connect: one redundant
    // fetch at startup is cheaper than a race that could miss the first edit.
    void reload();
  });
  source.addEventListener('error', () => {
    el.status.textContent = 'reconnecting to /api/events…';
  });
}

// ------------------------------------------------------------------> controls
function orbitCommand(dx, dy) {
  camera.azimuth -= dx * 0.35;
  camera.elevation = Math.max(-89, Math.min(89, camera.elevation + dy * 0.35));
}

function panCamera(dx, dy) {
  const eye = eyeOf();
  const forward = normalize(sub(camera.target, eye));
  const right = normalize(cross(forward, UP));
  const up = cross(right, forward);
  // mm per pixel at the target plane, so a drag tracks the cursor exactly
  const perPixel = (2 * camera.distance * Math.tan((FOV_DEG * Math.PI) / 360)) / Math.max(1, el.canvas.clientHeight);
  camera.target = [
    camera.target[0] - (right[0] * dx - up[0] * dy) * perPixel,
    camera.target[1] - (right[1] * dx - up[1] * dy) * perPixel,
    camera.target[2] - (right[2] * dx - up[2] * dy) * perPixel,
  ];
}

function zoomCamera(deltaY) {
  const limit = state.bounds.radius * 12;
  camera.distance = Math.max(state.bounds.radius * 0.05, Math.min(limit, camera.distance * Math.exp(deltaY * 0.0012)));
}

function setView(name) {
  const view = VIEWS[name];
  if (!view) return;
  camera.azimuth = view.azimuth();
  camera.elevation = view.elevation;
  requestFrame();
}

function updateSectionRange() {
  const axis = state.section.axis;
  const enabled = axis !== 'off';
  el.sectionOffset.disabled = !enabled;
  el.sectionFlip.disabled = !enabled;
  if (!enabled) {
    el.sectionOffsetValue.textContent = 'off';
    return;
  }
  const i = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  const lo = Math.floor(state.bounds.min[i] / 50) * 50;
  const hi = Math.ceil(state.bounds.max[i] / 50) * 50;
  el.sectionOffset.min = String(Math.min(lo, hi - 50));
  el.sectionOffset.max = String(Math.max(hi, lo + 50));
  el.sectionOffset.step = '50';
  state.section.offset = Math.max(Number(el.sectionOffset.min), Math.min(Number(el.sectionOffset.max), state.section.offset));  el.sectionOffset.value = String(state.section.offset);
  el.sectionOffsetValue.textContent = `${Math.round(state.section.offset)} mm`;
}

function wireControls() {
  for (const button of document.querySelectorAll('[data-view]')) {
    button.addEventListener('click', () => setView(button.dataset.view));
  }

  el.edges.addEventListener('change', () => {
    state.edges = el.edges.checked;
    requestFrame();
  });

  el.pixelRatio.addEventListener('input', () => {
    state.pixelRatio = Math.max(MIN_RATIO, Math.min(MAX_RATIO, Number(el.pixelRatio.value) || 1));
    el.pixelRatioValue.textContent = `${state.pixelRatio.toFixed(1)}×`;
    // Fill rate traded for sharpness: the buffer is rebuilt at the new backing
    // size and the model is NOT re-uploaded.
    resizeCanvas();
    requestFrame();
  });

  el.sectionAxis.addEventListener('change', () => {
    state.section.axis = el.sectionAxis.value;
    state.section.offset = state.section.axis === 'off' ? 0 : state.bounds.center[el.sectionAxis.value === 'x' ? 0 : el.sectionAxis.value === 'y' ? 1 : 2];
    updateSectionRange();
    requestFrame();
  });
  el.sectionOffset.addEventListener('input', () => {
    state.section.offset = Number(el.sectionOffset.value);
    el.sectionOffsetValue.textContent = `${Math.round(state.section.offset)} mm`;
    requestFrame();
  });
  el.sectionFlip.addEventListener('change', () => {
    state.section.flip = el.sectionFlip.checked;
    requestFrame();
  });

  el.planToggle.addEventListener('click', () => {
    el.planPanel.hidden = !el.planPanel.hidden;
    if (!el.planPanel.hidden) refreshPlan();
  });
  el.planClose.addEventListener('click', () => { el.planPanel.hidden = true; });

  // ---- mouse: orbit, pan, zoom
  let drag = null;
  el.canvas.addEventListener('pointerdown', (event) => {
    el.canvas.setPointerCapture?.(event.pointerId);
    drag = { x: event.clientX, y: event.clientY, pan: event.button === 1 || event.button === 2 || event.shiftKey };
    el.canvas.classList.add('dragging');
  });
  el.canvas.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (drag.pan) panCamera(dx, dy);
    else orbitCommand(dx, dy);
    requestFrame();
  });
  const endDrag = () => {
    drag = null;
    el.canvas.classList.remove('dragging');
  };
  el.canvas.addEventListener('pointerup', endDrag);
  el.canvas.addEventListener('pointercancel', endDrag);
  el.canvas.addEventListener('contextmenu', (event) => event.preventDefault());
  el.canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    zoomCamera(event.deltaY);
    requestFrame();
  }, { passive: false });

  // ---- keyboard: the standard views, and edges
  window.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    switch (event.key.toLowerCase()) {
      case 't': setView('top'); break;
      case 'i': setView('iso'); break;
      case 'f': setView('front'); break;
      case 'r': setView('right'); break;
      case 'e':
        el.edges.checked = !el.edges.checked;
        state.edges = el.edges.checked;
        requestFrame();
        break;
      default: break;
    }
  });

  new ResizeObserver(() => {
    resizeCanvas();
    requestFrame();
  }).observe(el.canvas);
  window.addEventListener('resize', () => {
    resizeCanvas();
    requestFrame();
  });
}

function refreshPlan() {
  // Cache-busted because the drawing is derived: the same URL must show the
  // model as it is now.
  el.planImage.src = `/api/plan.svg?scale=1:75&paper=A3&cutHeight=1200&v=${Date.now()}`;
}

// ----------------------------------------------------------------------- boot
async function main() {
  if (!bootGl()) {
    showNoGpu('getContext("webgl2") returned null — the driver may be too old, blocklisted, or running in software.');
    return;
  }
  wireControls();
  el.pixelRatioValue.textContent = `${state.pixelRatio.toFixed(1)}×`;
  updateSectionRange();
  try {
    await reload();
  } catch (e) {
    showNoGpu(e.message);
    return;
  }
  draw();          // the frame after load
  connectEvents(); // ...and every frame after an agent edit
}

main().catch((e) => {
  showNoGpu(e.message);
  console.error(e);
});
