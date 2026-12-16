import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface ServerProc {
  proc: ReturnType<typeof Bun.spawn>;
  port: number;
  token: string;
  dataDir: string;
}

const spawned: ServerProc[] = [];

async function startHeadlessServer(): Promise<ServerProc> {
  const dataDir = mkdtempSync(join(tmpdir(), 'bundeck-headless-test-'));
  const token = `test-token-${crypto.randomUUID()}`;
  const proc = Bun.spawn(['bun', 'run', join(import.meta.dir, 'headless-server.ts')], {
    env: {
      ...process.env,
      BUNDECK_AUTH_TOKEN: token,
      BUNDECK_DATA_DIR: dataDir,
      BUNDECK_PORT: '0',
      BUNDECK_IDLE_TIMEOUT_MS: '60000',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + 10_000;
  let readyPayload: { port: number; plugins: number; actions: number } | null = null;

  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    for (const line of buf.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed.ready === true && typeof parsed.port === 'number') {
          readyPayload = parsed;
          break;
        }
      } catch {}
    }
    if (readyPayload) break;
  }
  reader.releaseLock();

  if (!readyPayload) {
    const errText = await new Response(proc.stderr).text().catch(() => '');
    proc.kill();
    throw new Error(`headless-server failed to start: stdout=${buf} stderr=${errText}`);
  }

  const handle = { proc, port: readyPayload.port, token, dataDir };
  spawned.push(handle);
  return handle;
}

afterAll(() => {
  for (const s of spawned) {
    try { s.proc.kill(); } catch {}
    try { rmSync(s.dataDir, { recursive: true, force: true }); } catch {}
  }
});

describe('bundeck-engine headless-server', () => {
  test('enforces Bearer auth, serves >=60 plugins, executes HTTP/Flow/Vars, and shuts down cleanly', async () => {
    const srv = await startHeadlessServer();
    const base = `http://127.0.0.1:${srv.port}`;

    // 1. Unauthenticated / wrong-token requests must be rejected with 401
    const unauth = await fetch(`${base}/health`);
    expect(unauth.status).toBe(401);
    const wrong = await fetch(`${base}/api/v1/catalog`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(wrong.status).toBe(401);

    const authHeaders = {
      authorization: `Bearer ${srv.token}`,
      'content-type': 'application/json',
    };

    // 2. Health & catalog report >= 60 built-in plugins
    const health = await (await fetch(`${base}/health`, { headers: authHeaders })).json() as any;
    expect(health.ok).toBe(true);
    expect(health.pluginCount).toBeGreaterThanOrEqual(60);
    expect(health.actionCount).toBeGreaterThan(100);

    const catalog = await (await fetch(`${base}/api/v1/catalog`, { headers: authHeaders })).json() as any;
    expect(catalog.plugins.some((p: any) => p.id === 'obs')).toBe(true);
    expect(catalog.actions.some((a: any) => a.type === 'http.http')).toBe(true);

    // 3. Spin up an ephemeral local HTTP target and invoke BunDeck's real `http.http` plugin action
    let receivedBody: any = null;
    const targetServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        receivedBody = await req.json().catch(() => null);
        return new Response(JSON.stringify({ badge: 'LIVE', label: 'Synced' }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    try {
      const execRes = await (
        await fetch(`${base}/api/v1/actions/execute`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            action: {
              type: 'http.http',
              parameters: {
                url: `http://127.0.0.1:${targetServer.port}/hook`,
                method: 'POST',
                body: { source: 'macropad-e2e' },
              },
            },
            context: { buttonId: 'k1', source: 'bundeck-test' },
          }),
        })
      ).json() as any;
      expect(execRes.success).toBe(true);
      expect(receivedBody).toEqual({ source: 'macropad-e2e' });
      expect(execRes.tileState?.badge).toBe('LIVE');
      expect(execRes.tileState?.label).toBe('Synced');
    } finally {
      targetServer.stop(true);
    }

    // 4. Variables & Flow execution
    const varPut = await fetch(`${base}/api/v1/variables/deckMode`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ value: 'studio', type: 'txt' }),
    });
    expect(varPut.status).toBe(200);

    const flowRes = await (
      await fetch(`${base}/api/v1/flows/execute`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          nodes: [
            { kind: 'set-var', name: 'flowCounter', expr: '42' },
            { kind: 'action', type: 'utility.delay', parameters: { ms: 5 } },
          ],
          context: { buttonId: 'k2' },
        }),
      })
    ).json() as any;
    expect(flowRes.success).toBe(true);
    expect(flowRes.results.length).toBe(2);

    // 5. Graceful shutdown
    const shut = await fetch(`${base}/api/v1/admin/shutdown`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(shut.status).toBe(200);
    const exitCode = await srv.proc.exited;
    expect(exitCode).toBe(0);
  });
});
