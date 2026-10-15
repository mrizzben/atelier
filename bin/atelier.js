#!/usr/bin/env node
// atelier CLI — the front door for agents that prefer a shell to a protocol.
//
// Every command is a thin wrapper over src/api/index.js, so the CLI, the MCP
// server and the HTTP server can never disagree about what a tool does.
//
//   atelier mcp                                   MCP server on stdio
//   atelier serve [--port 7373] [--demo] [--cwd]  viewer + HTTP API
//   atelier run <tool> [--json '{}']              call one tool, print JSON
//   atelier demo                                  build the demo flat and report
//   atelier build --out DIR [--demo] [--level]    write the full document set
//   atelier help | --help | --version
//
// Exit codes: 0 ok, 1 failure, 2 usage error. Output is compact by default and
// machine-readable with --json, because both humans and agents read this.

import { Session, call, toolNames } from '../src/api/index.js';

const VERSION = '0.1.0';
const isTTY = process.stdout.isTTY;

// ------------------------------------------------------------------- args
function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split('=');
      if (inline !== undefined) flags[k] = inline;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    } else if (a.startsWith('-') && a.length === 2) {
      flags[a.slice(1)] = true;
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

const num = (v, d) => (v === undefined || v === true ? d : Number(v));

function out(data, flags) {
  if (flags.json || !isTTY) process.stdout.write(JSON.stringify(data, null, flags.json === true ? 1 : 0) + '\n');
  else process.stdout.write(render(data) + '\n');
}

/** Compact human rendering: key: value lines, tables for arrays of rows. */
function render(data, indent = '') {
  if (data === null || data === undefined) return `${indent}(none)`;
  if (Array.isArray(data)) {
    if (!data.length) return `${indent}(empty)`;
    if (typeof data[0] !== 'object') return indent + data.join(', ');
    return data.map((row) => render(row, indent)).join('\n');
  }
  if (typeof data !== 'object') return indent + String(data);
  return Object.entries(data)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => {
      if (v === null || typeof v !== 'object') return `${indent}${k}: ${v}`;
      if (Array.isArray(v) && v.length && typeof v[0] === 'object') return `${indent}${k}[${v.length}]:\n${render(v, indent + '  ')}`;
      if (Array.isArray(v)) return `${indent}${k}: [${v.join(', ')}]`;
      return `${indent}${k}:\n${render(v, indent + '  ')}`;
    })
    .join('\n');
}

function die(code, message, hint) {
  process.stderr.write(`atelier: ${message}\n`);
  if (hint) process.stderr.write(`  hint: ${hint}\n`);
  process.exit(code);
}

function makeSession(flags) {
  const cwd = typeof flags.cwd === 'string' ? flags.cwd : process.cwd();
  if (flags.demo) return Session.demo({ cwd });
  if (flags.file) {
    return new Session({ cwd, model: undefined, readOnly: false });
  }
  return new Session({ cwd });
}

const HELP = `atelier ${VERSION} — agent-native architectural modeller

USAGE
  atelier <command> [options]

COMMANDS
  mcp                       Serve the Model Context Protocol on stdio.
  serve                     Serve the viewer and HTTP API.
      --port <n>            Port (default 7373, 0 picks a free one)
      --demo                Start with the demo flat loaded
      --cwd <dir>           Root the session resolves relative paths against
  run <tool> [--json <obj>] Call one tool and print its result.
                            e.g. atelier run view.budget --json '{}'
  demo                      Build the demo flat and report stats, budget, audit.
  build                     Write the whole document set.
      --out <dir>           Output directory (required)
      --demo                Use the demo flat instead of an empty document
      --level <id>          Restrict to one storey
      --scale <1:N>         Drawing scale, e.g. --scale 50 for 1:50
      --paper <A3>          Sheet size
  tools                     List every tool with its description.
  help                      This text.  --version  Print the version.

EXAMPLES
  atelier demo
  atelier run wall.add --json '{"path":[[0,0],[6000,0]],"thickness":200}'
  atelier run view.svg --json '{"kind":"plan","path":"out/plan.svg","scale":0.02}'
  atelier build --demo --out out --scale 75
  claude mcp add atelier -- node $(pwd)/bin/atelier.js mcp

No GPU is required for anything except the browser viewer.`;

// ------------------------------------------------------------------ commands
async function cmdMcp(session) {
  const { serveStdio } = await import('../src/server/mcp.js');
  await serveStdio({ session, version: VERSION });
}

async function cmdServe(flags) {
  const { createHttpServer } = await import('../src/server/http.js');
  const session = makeSession(flags);
  const server = createHttpServer({ session });
  const port = num(flags.port, 7373);
  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(port, '127.0.0.1', res);
  });
  const addr = server.address();
  process.stdout.write(`atelier serving on http://127.0.0.1:${addr.port}\n`);
  process.stdout.write(`  viewer        http://127.0.0.1:${addr.port}/\n`);
  process.stdout.write(`  model json    http://127.0.0.1:${addr.port}/api/model\n`);
  process.stdout.write(`  gpu packet    http://127.0.0.1:${addr.port}/api/packet\n`);
  process.stdout.write(`  plan svg      http://127.0.0.1:${addr.port}/api/plan.svg?scale=0.02\n`);
  process.stdout.write(`  POST tools    http://127.0.0.1:${addr.port}/api/tools/<name>\n`);
  process.stdout.write(`  MCP over HTTP http://127.0.0.1:${addr.port}/api/mcp\n`);
  process.stdout.write('  Ctrl-C to stop\n');
}

async function cmdRun(positional, flags) {
  const tool = positional[0];
  if (!tool) die(2, 'run needs a tool name', 'atelier tools');
  let args = {};
  if (typeof flags.json === 'string') {
    try {
      args = JSON.parse(flags.json);
    } catch (e) {
      die(2, `--json is not valid JSON: ${e.message}`);
    }
  }
  const session = makeSession(flags);
  if (flags.file) {
    const load = await call('model.load', { path: flags.file }, session);
    if (!load.ok) die(1, `could not load ${flags.file}: ${load.error.message}`);
  }
  const res = await call(tool, args, session);
  if (!res.ok) {
    out({ ok: false, error: res.error }, { ...flags, json: flags.json !== undefined || !isTTY });
    process.exit(1);
  }
  out(res.data, flags);
}

async function cmdDemo(flags) {
  const session = Session.demo({ cwd: typeof flags.cwd === 'string' ? flags.cwd : process.cwd() });
  const report = {};

  const validate = await call('model.validate', {}, session);
  report.validation = { errors: validate.data.errors.length, warnings: validate.data.warnings.length };

  const stats = await call('model.stats', {}, session);
  report.model = { entities: stats.data.entities, byKind: stats.data.byKind };

  const budget = await call('view.budget', {}, session);
  report.gpu = {
    ok: budget.data.ok,
    triangles: budget.data.stats.triangles,
    drawCalls: budget.data.stats.drawCalls,
    vertexBytes: budget.data.stats.bytes,
    over: budget.data.over,
  };

  const plan = await call('view.plan', { level: 'L1' }, session);
  report.plan = { ...plan.data.counts, dims: plan.data.dims.length };

  const q = await call('report.quantity', {}, session);
  report.quantities = {
    rooms: q.data.rooms,
    floor_area_m2: q.data.floor_area_m2,
    doors: q.data.doors,
    windows: q.data.windows,
    glazing_to_floor_ratio: q.data.glazing_to_floor_ratio,
    volumes_m3: q.data.volumes_m3,
  };

  const audit = await call('audit.standards', {}, session);
  report.audit = { counts: audit.data.counts, findings: audit.data.issues.map((i) => `${i.severity}: ${i.message}`) };

  out(report, flags);
  if (!budget.data.ok) die(1, 'model exceeds the small-GPU budget');
  if (validate.data.errors.length) die(1, 'model has validation errors');
}

async function cmdBuild(flags) {
  if (typeof flags.out !== 'string') die(2, 'build needs --out <dir>');
  const session = makeSession(flags);
  const res = await call('export.all', {
    dir: flags.out,
    level: typeof flags.level === 'string' ? flags.level : undefined,
    scale: flags.scale !== undefined ? 1 / num(flags.scale, 50) : undefined,
    paper: typeof flags.paper === 'string' ? flags.paper : undefined,
  }, session);
  if (!res.ok) die(1, `export failed: ${res.error.message}`);
  out(res.data, flags);
  if (res.data.failures.length) {
    process.stderr.write(`atelier: ${res.data.failures.length} artefact(s) failed:\n`);
    for (const f of res.data.failures) process.stderr.write(`  ${f.what}: ${f.error.message}\n`);
    process.exit(1);
  }
}

async function cmdTools(flags) {
  const { describe } = await import('../src/api/index.js');
  const tools = describe();
  if (flags.json || !isTTY) return out({ count: tools.length, tools: tools.map((t) => ({ name: t.name, description: t.description })) }, flags);
  process.stdout.write(`${tools.length} tools\n\n`);
  for (const t of tools) process.stdout.write(`${t.name.padEnd(22)} ${t.description}\n`);
}

// -------------------------------------------------------------------- main
async function main(argv) {
  const { flags, positional } = parseArgs(argv);
  const cmd = positional.shift();

  if (flags.version || cmd === 'version') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (!cmd || cmd === 'help' || flags.help) {
    process.stdout.write(HELP + '\n');
    return;
  }

  switch (cmd) {
    case 'mcp': return cmdMcp(makeSession(flags));
    case 'serve': return cmdServe(flags);
    case 'run': return cmdRun(positional, flags);
    case 'demo': return cmdDemo(flags);
    case 'build': return cmdBuild(flags);
    case 'tools': return cmdTools(flags);
    default:
      die(2, `unknown command ${JSON.stringify(cmd)}`, 'atelier help');
  }
}

main(process.argv.slice(2)).catch((e) => {
  if (e && e.code === 'ERR_MODULE_NOT_FOUND') {
    die(1, `a module is missing: ${e.message}`, 'the viewer/HTTP server may not be installed yet; use `atelier demo` or `atelier mcp`');
  }
  process.stderr.write(`atelier: ${e?.stack ?? e}\n`);
  process.exit(1);
});
