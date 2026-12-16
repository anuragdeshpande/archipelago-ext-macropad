import { timingSafeEqual } from 'node:crypto';
import { initDatabase, getDatabase, DatabaseService } from './src/db';
import { PluginLoader } from './src/plugin-loader';
import { ActionRunner } from './src/action-runner';
import { getCatalog } from './src/catalog';
import type { FlowNode } from './src/flow';

const authToken = (process.env.BUNDECK_AUTH_TOKEN || '').trim();
if (!authToken) {
  console.error('[bundeck-headless] BUNDECK_AUTH_TOKEN is required');
  process.exit(2);
}

const startedAt = Date.now();
const requestedPort = Number(process.env.BUNDECK_PORT ?? 0);
const bindPort = Number.isFinite(requestedPort) && requestedPort >= 0 ? requestedPort : 0;
const idleTimeoutMs = Math.max(0, Number(process.env.BUNDECK_IDLE_TIMEOUT_MS ?? 0) || 0);
const parentPid = Number(process.env.BUNDECK_PARENT_PID ?? 0);

function isAuthorized(req: Request): boolean {
  const header = req.headers.get('authorization') || '';
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return false;
  const candidate = Buffer.from(header.slice(prefix.length), 'utf8');
  const expected = Buffer.from(authToken, 'utf8');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function extractTileState(result: any): Record<string, unknown> | null {
  if (!result || typeof result !== 'object') return null;
  const r = result.result && typeof result.result === 'object' ? result.result : result;
  let nested: Record<string, any> | null =
    r?.data && typeof r.data === 'object' ? r.data : null;
  if (!nested && typeof r?.body === 'string') {
    const trimmed = r.body.trim();
    if (trimmed.startsWith('{') && trimmed.length <= 16_384) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') nested = parsed;
      } catch {}
    }
  }
  const src = (key: string) =>
    typeof r[key] === 'string'
      ? r[key]
      : nested && typeof nested[key] === 'string'
        ? nested[key]
        : null;
  const label = src('label') ?? src('title');
  const sublabel = src('sublabel') ?? src('message');
  const badge = src('badge') ?? src('discreteState') ?? src('state');
  const icon = src('icon');
  const accentHex = src('accentHex') ?? src('color');
  if (!label && !sublabel && !badge && !icon && !accentHex) return null;
  return { label, sublabel, badge, icon, accentHex };
}

if (process.env.BUNDECK_VERBOSE !== '1') {
  console.log = (...args: unknown[]) => {
    console.error(...args);
  };
}

await initDatabase();
const db = new DatabaseService();
const pluginLoader = new PluginLoader();
await pluginLoader.loadAllPlugins();
const actionRunner = new ActionRunner(pluginLoader);

let server: ReturnType<typeof Bun.serve> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let parentTimer: ReturnType<typeof setInterval> | null = null;
let shuttingDown = false;

function shutdown(code = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  if (idleTimer) clearTimeout(idleTimer);
  if (parentTimer) clearInterval(parentTimer);
  try { actionRunner.dispose(); } catch {}
  try { pluginLoader.dispose(); } catch {}
  try { server?.stop(true); } catch {}
  try { getDatabase().close(); } catch {}
  process.exit(code);
}

function bumpIdleTimer(): void {
  if (idleTimeoutMs <= 0) return;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => shutdown(0), idleTimeoutMs);
  (idleTimer as { unref?: () => void }).unref?.();
}

if (Number.isInteger(parentPid) && parentPid > 1) {
  parentTimer = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      shutdown(0);
    }
  }, 5000);
  (parentTimer as { unref?: () => void }).unref?.();
}

function buildCatalogPayload() {
  const { entries } = getCatalog();
  const manifestById = new Map<string, any>();
  for (const plugin of actionRunner.getNativePlugins()) {
    try {
      const m = plugin.getManifest();
      if (m?.id) manifestById.set(String(m.id), m);
    } catch {}
  }

  const plugins = entries.map((p) => ({
    id: p.id,
    name: p.name,
    version: p.version,
    category: p.category,
    description: p.description ?? '',
    actionCount: p.actions.length,
  }));
  const actions = entries.flatMap((p) => {
    const rawActions: any[] = Array.isArray(manifestById.get(p.id)?.actions)
      ? manifestById.get(p.id).actions
      : [];
    return p.actions.map((a) => {
      const raw = rawActions.find((item) => item?.id === a.id);
      return {
        id: `${p.id}.${a.id}`,
        type: `${p.id}.${a.id}`,
        pluginId: p.id,
        pluginName: p.name,
        actionId: a.id,
        name: a.name,
        category: p.category,
        description: a.description ?? '',
        dynamic: Boolean(raw?.dynamic),
        states: raw?.states ?? null,
        schema: raw?.schema ?? null,
      };
    });
  });
  return { plugins, actions };
}

server = Bun.serve({
  hostname: '127.0.0.1',
  port: bindPort,
  async fetch(req) {
    if (!isAuthorized(req)) {
      return json({ error: 'unauthorized' }, 401);
    }
    bumpIdleTimer();

    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    try {
      if (method === 'GET' && path === '/health') {
        const cat = buildCatalogPayload();
        return json({
          ok: true,
          pid: process.pid,
          uptimeMs: Date.now() - startedAt,
          pluginCount: cat.plugins.length,
          actionCount: cat.actions.length,
        });
      }

      if (method === 'GET' && path === '/api/v1/catalog') {
        return json(buildCatalogPayload());
      }

      const settingsMatch = path.match(/^\/api\/v1\/plugins\/([^/]+)\/settings$/);
      if (settingsMatch) {
        const pluginId = decodeURIComponent(settingsMatch[1]);
        if (method === 'GET') {
          return json({ pluginId, settings: db.getPluginSettings(pluginId) });
        }
        if (method === 'PUT') {
          const body = (await req.json().catch(() => ({}))) as Record<string, any>;
          const values = body?.settings && typeof body.settings === 'object' ? body.settings : body;
          db.setPluginSettings(pluginId, values ?? {});
          return json({ ok: true, pluginId, settings: db.getPluginSettings(pluginId) });
        }
      }

      if (method === 'POST' && path === '/api/v1/actions/execute') {
        const body = (await req.json().catch(() => ({}))) as any;
        const action = body?.action;
        if (!action || typeof action.type !== 'string' || !action.type.trim()) {
          return json({ error: 'action.type is required' }, 400);
        }
        const ctx = { ...(body?.context ?? {}), timestamp: Date.now() };
        const res = await actionRunner.executeAction(action, ctx);
        return json({
          success: res.success !== false,
          result: res.result ?? null,
          error: res.error ?? null,
          duration: res.duration ?? 0,
          tileState: extractTileState(res),
        });
      }

      if (method === 'POST' && path === '/api/v1/flows/execute') {
        const body = (await req.json().catch(() => ({}))) as any;
        const nodes = Array.isArray(body?.nodes) ? (body.nodes as FlowNode[]) : [];
        const ctx = { ...(body?.context ?? {}), timestamp: Date.now() };
        const timeout = typeof body?.timeoutMs === 'number' ? body.timeoutMs : undefined;
        const res = await actionRunner.runFlowNodes('flow', 'headless', nodes, ctx, { timeout });
        return json(res);
      }

      if (method === 'GET' && path === '/api/v1/variables') {
        return json({ variables: db.getVariables() });
      }

      const varMatch = path.match(/^\/api\/v1\/variables\/([^/]+)$/);
      if (varMatch && method === 'PUT') {
        const name = decodeURIComponent(varMatch[1]);
        const body = (await req.json().catch(() => ({}))) as any;
        const updated = db.setVariable(name, body?.value ?? null, body?.type ?? null);
        return json({ ok: true, variable: updated });
      }

      if (method === 'POST' && path === '/api/v1/admin/shutdown') {
        setTimeout(() => shutdown(0), 25);
        return json({ ok: true });
      }

      return json({ error: 'not_found' }, 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return json({ error: message }, 500);
    }
  },
});

bumpIdleTimer();
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

const initialCatalog = buildCatalogPayload();
process.stdout.write(
  JSON.stringify({
    ready: true,
    port: server.port,
    pid: process.pid,
    plugins: initialCatalog.plugins.length,
    actions: initialCatalog.actions.length,
  }) + '\n',
);
