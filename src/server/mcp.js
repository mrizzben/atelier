// MCP server (Model Context Protocol) over stdio.
//
// Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout, exactly as the MCP
// stdio transport specifies. STDOUT IS THE PROTOCOL CHANNEL — a single stray
// console.log corrupts the stream for every client, so all logging goes to stderr.
//
// Implemented surface: initialize, notifications/initialized, ping, tools/list,
// tools/call, resources/list, resources/read, prompts/list (empty).
//
// Hand-rolled on purpose: the protocol here is a few hundred lines and a
// dependency would be the only runtime dependency in the whole project.

import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Session, describe, call, toolNames } from '../api/index.js';

export const PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18'];
export const SERVER_NAME = 'atelier';

const TOOL_PREFIX = 'atelier.';
const SKILLS_DIR = () => resolve(import.meta.dirname, '../../skills');

const log = (...args) => process.stderr.write(`[atelier-mcp] ${args.join(' ')}\n`);

/** Strip the namespace an MCP client sees, so both `model.query` and `atelier.model.query` work. */
function toolKey(name) {
  const n = String(name ?? '');
  return n.startsWith(TOOL_PREFIX) ? n.slice(TOOL_PREFIX.length) : n.replace(/^atelier_/, '');
}

const textContent = (obj) => [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1) }];

function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } };
}

/**
 * One MCP server bound to one session.
 * Returns a `handle(msg) -> response|null` function; null means "notification,
 * do not reply", which JSON-RPC requires.
 */
export function createServer({ session = Session.demo(), version = '0.1.0' } = {}) {
  let initialized = false;
  let clientProtocol = PROTOCOL_VERSION;

  async function listSkills() {
    try {
      const entries = await readdir(SKILLS_DIR(), { withFileTypes: true });
      const out = [];
      for (const e of entries) {
        if (e.isDirectory()) out.push({ name: e.name, file: resolve(SKILLS_DIR(), e.name, 'SKILL.md') });
        else if (e.name.endsWith('.md')) out.push({ name: e.name.replace(/\.md$/, ''), file: resolve(SKILLS_DIR(), e.name) });
      }
      return out;
    } catch {
      return [];
    }
  }

  async function readSkill(name) {
    for (const s of await listSkills()) {
      if (s.name === name) {
        try {
          return await readFile(s.file, 'utf8');
        } catch (e) {
          throw new Error(`skill ${name} is unreadable: ${e.message}`);
        }
      }
    }
    throw new Error(`no skill named ${JSON.stringify(name)}`);
  }

  async function handle(msg) {
    const { id, method, params } = msg ?? {};
    const isNotification = id === undefined || id === null;

    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        clientProtocol = SUPPORTED_PROTOCOLS.includes(requested) ? requested : PROTOCOL_VERSION;
        initialized = true;
        log(`initialize from ${params?.clientInfo?.name ?? 'unknown'} (protocol ${clientProtocol})`);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientProtocol,
            capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
            serverInfo: { name: SERVER_NAME, version },
            instructions:
              'Agent-native architectural modeller for architects, interior designers and building designers. ' +
              'All lengths are millimetres internally but accept "3.2m", "320 cm" or "10\'6\\"". ' +
              'Start with the `help` tool for the vocabulary, then `skill.list` and `skill.read` for domain guidance. ' +
              'Read with model.query, write with model.patch or the higher-level tools; every write is an atomic, undoable patch. ' +
              'view.svg, view.plan and every export work without a GPU; view.budget reports the small-GPU budget.',
          },
        };
      }

      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'notifications/roots/list_changed':
        return null;

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: describe().map((t) => ({
              name: t.name.startsWith(TOOL_PREFIX) ? t.name : TOOL_PREFIX + t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            })),
          },
        };

      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments ?? {};
        const key = toolKey(name);
        if (!toolNames().includes(key)) {
          return rpcError(id, -32602, `unknown tool ${JSON.stringify(name)}`, { hint: `call tools/list; ${toolNames().length} tools available` });
        }
        const res = await call(key, args, session);
        // Tool-level failures are NOT protocol errors: they are actionable content
        // the agent must be able to read, per MCP.
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: res.ok === false,
            content: textContent(res.ok === false ? { error: res.error } : res.data),
          },
        };
      }

      case 'resources/list': {
        const skills = await listSkills();
        const resources = [
          {
            uri: 'atelier://model',
            name: 'Current model',
            description: 'The live atelier/1 document. Read it to see every entity at once; prefer model.query for large models.',
            mimeType: 'application/json',
          },
          {
            uri: 'atelier://schema',
            name: 'Document schema and catalog',
            description: 'Tags, materials, component catalog, storeys and units.',
            mimeType: 'application/json',
          },
          {
            uri: 'atelier://budget',
            name: 'Small-GPU budget report',
            description: 'Triangles, draw calls and VRAM for the current model against the small-GPU limits.',
            mimeType: 'application/json',
          },
          ...skills.map((s) => ({
            uri: `atelier://skills/${s.name}`,
            name: `Skill: ${s.name}`,
            description: `Domain guidance pack ${s.name}`,
            mimeType: 'text/markdown',
          })),
        ];
        return { jsonrpc: '2.0', id, result: { resources } };
      }

      case 'resources/read': {
        const uri = String(params?.uri ?? '');
        if (uri === 'atelier://model') {
          return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'application/json', text: session.model.serialize(true) }] } };
        }
        if (uri === 'atelier://schema') {
          const r = await call('model.describe', { detail: 'full' }, session);
          return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(r.data, null, 1) }] } };
        }
        if (uri === 'atelier://budget') {
          const r = await call('view.budget', {}, session);
          return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(r.data, null, 1) }] } };
        }
        if (uri.startsWith('atelier://skills/')) {
          const name = uri.slice('atelier://skills/'.length);
          try {
            const text = await readSkill(name);
            return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'text/markdown', text }] } };
          } catch (e) {
            return rpcError(id, -32602, e.message, { hint: 'call resources/list' });
          }
        }
        return rpcError(id, -32602, `unknown resource ${JSON.stringify(uri)}`, { hint: 'call resources/list' });
      }

      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: [] } };

      default:
        if (isNotification) return null;
        return rpcError(id, -32601, `method not found: ${JSON.stringify(method)}`);
    }
  }

  return { handle, get initialized() { return initialized; }, session };
}

/**
 * Serve MCP on stdio until stdin closes.
 * @returns {Promise<void>}
 */
export async function serveStdio({ session = Session.demo(), version = '0.1.0' } = {}) {
  const server = createServer({ session, version });
  let buffer = '';
  const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

  await new Promise((resolvePromise) => {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', async (chunk) => {
      buffer += chunk;
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (e) {
          out(rpcError(null, -32700, `parse error: ${e.message}`));
          continue;
        }
        try {
          const res = await server.handle(msg);
          if (res) out(res);
        } catch (e) {
          log(`handler crash: ${e.stack ?? e.message}`);
          if (msg.id !== undefined) out(rpcError(msg.id, -32603, `internal error: ${e.message}`));
        }
      }
    });
    process.stdin.on('end', resolvePromise);
    process.stdin.on('error', resolvePromise);
  });
  log('stdin closed, exiting');
}
