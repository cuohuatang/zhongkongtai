/**
 * A local MCP server that hands a model's tool calls back to Harness.
 *
 * An agent CLI started for a bot (lib/cli-agents.mjs) gets the Harness tools of
 * that request as one MCP server on 127.0.0.1. When the CLI calls a tool, the
 * call is held open here: Harness runs the tool in its own loop (its sandbox,
 * approvals and session log), and the result is written back as the MCP answer.
 *
 * Each run has its own path and bearer token; nothing listens until the first
 * run opens, and only the loopback interface is bound.
 *
 * @module @kadaliao/dsh-bots/lib/cli-bridge
 */

import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const MAX_BODY = 16 * 1024 * 1024;
const KEEPALIVE_MS = 20_000;
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const same = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('request too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * @param {{log?: (line: string) => void, keepaliveMs?: number}} [io]
 */
export function createToolBridge(io = {}) {
  /** @type {Map<string, {token: string, tools: object[], onCall: Function, open: Set<import('node:http').ServerResponse>}>} */
  const runs = new Map();
  let server;
  let listening;

  function listen() {
    if (listening) return listening;
    server = createServer((req, res) => {
      handle(req, res).catch((error) => {
        io.log?.(`tool bridge: ${error?.message ?? error}`);
        if (!res.headersSent) res.writeHead(500).end();
        else res.end();
      });
    });
    server.unref?.();
    listening = new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
    return listening;
  }

  async function handle(req, res) {
    const m = /^\/mcp\/([a-f0-9]{24})$/.exec(String(req.url ?? '').split('?')[0]);
    const run = m ? runs.get(m[1]) : undefined;
    const auth = String(req.headers.authorization ?? '');
    if (!run || !same(auth, `Bearer ${run.token}`)) {
      res.writeHead(run ? 401 : 404).end();
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200).end();
      return;
    }
    if (req.method !== 'POST') {
      // No server-initiated stream: everything is an answer to a POST.
      res.writeHead(405, { allow: 'POST, DELETE' }).end();
      return;
    }
    let msg;
    try {
      msg = JSON.parse(await readBody(req));
    } catch {
      res.writeHead(400).end();
      return;
    }
    const list = Array.isArray(msg) ? msg : [msg];
    const calls = list.filter((x) => x?.method === 'tools/call' && x.id !== undefined);
    const answers = [];
    for (const x of list) {
      if (!x || typeof x !== 'object' || x.id === undefined || typeof x.method !== 'string') continue;
      if (x.method === 'tools/call') continue;
      answers.push(answer(run, x));
    }
    if (calls.length === 0) {
      if (answers.length === 0) {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(msg) ? answers : answers[0]));
      return;
    }
    // A tool call can wait for minutes (an approval, a long command): answer as a stream so the
    // client sees headers at once, and keep the connection alive until the result is in.
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send = (body) => res.write(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
    for (const a of answers) send(a);
    const beat = setInterval(() => res.write(': keepalive\n\n'), io.keepaliveMs ?? KEEPALIVE_MS);
    beat.unref?.();
    run.open.add(res);
    const done = () => {
      clearInterval(beat);
      run.open.delete(res);
    };
    res.on('close', done);
    await Promise.all(
      calls.map(async (x) => {
        let result;
        try {
          const meta = x.params?._meta ?? {};
          result = await run.onCall({
            name: String(x.params?.name ?? ''),
            args: x.params?.arguments ?? {},
            toolUseId: typeof meta['claudecode/toolUseId'] === 'string' ? meta['claudecode/toolUseId'] : undefined,
          });
        } catch (error) {
          result = { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true };
        }
        if (!res.writableEnded) send({ jsonrpc: '2.0', id: x.id, result });
      }),
    );
    done();
    res.end();
  }

  function answer(run, x) {
    const ok = (result) => ({ jsonrpc: '2.0', id: x.id, result });
    if (x.method === 'initialize') {
      const asked = String(x.params?.protocolVersion ?? '');
      return ok({ protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: 'harness', version: '1' } });
    }
    if (x.method === 'ping') return ok({});
    if (x.method === 'tools/list') return ok({ tools: run.tools });
    return { jsonrpc: '2.0', id: x.id, error: { code: -32601, message: `method not found: ${x.method}` } };
  }

  return {
    /**
     * Serve `tools` to one run. `onCall({name, args, toolUseId})` resolves to the MCP result.
     * @param {{tools: {name: string, description: string, inputSchema: object}[], onCall: (call: {name: string, args: object, toolUseId?: string}) => Promise<{content: object[], isError?: boolean}>}} run
     */
    async open({ tools, onCall }) {
      const port = await listen();
      const id = randomBytes(12).toString('hex');
      const token = randomBytes(24).toString('hex');
      const entry = { token, tools, onCall, open: new Set() };
      runs.set(id, entry);
      return {
        url: `http://127.0.0.1:${port}/mcp/${id}`,
        token,
        close() {
          runs.delete(id);
          for (const res of entry.open) res.destroy();
        },
      };
    },
    close() {
      for (const entry of runs.values()) for (const res of entry.open) res.destroy();
      runs.clear();
      server?.close();
      server = undefined;
      listening = undefined;
    },
  };
}
