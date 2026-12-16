/**
 * system-apps.ts — escáner de aplicaciones instaladas (reutilizable).
 *
 * Windows (orden StartMenu > Registry > PATH):
 * - Menús inicio (`*.lnk` de ProgramData + %APPDATA%), resolviendo destino
 *   con WScript.Shell en una sola llamada PowerShell.
 * - `HKLM\SOFTWARE\...\Uninstall` (DisplayName/DisplayIcon vía `reg query`).
 * - `*.exe` de primer nivel en %PATH%.
 * Unix: `.desktop` (linux) / `/Applications/*.app` (macOS).
 *
 * Caché en memoria de 60 s (el escaneo spawnea procesos y recorre disco).
 * Límite 200, filtro `q` case-insensitive sobre nombre+ruta.
 */

export interface SystemApp {
  /** Ruta ejecutable (o destino del .lnk). Es el `value` de la opción. */
  path: string;
  /** Nombre visible. Es el `label` de la opción. */
  name: string;
  /** Origen: 'startmenu' | 'registry' | 'path' | 'desktop' | 'applications'. */
  source: string;
}

export interface SystemAppQuery {
  q?: string;
  limit?: number;
}

const CACHE_TTL_MS = 60_000;
const DEFAULT_LIMIT = 200;

let cache: { at: number; apps: SystemApp[] } | null = null;

/** Solo tests: limpia la caché del escáner. */
export function __resetSystemAppsCacheForTests(): void {
  cache = null;
}

async function runCmd(cmd: string[], timeoutMs = 30_000): Promise<{ exitCode: number; stdout: string }> {
  try {
    const proc = Bun.spawn({ windowsHide: true, cmd, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* noop */ } }, timeoutMs);
    try {
      const stdout = await new Response(proc.stdout).text();
      await proc.exited;
      return { exitCode: proc.exitCode ?? 1, stdout };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { exitCode: 1, stdout: '' };
  }
}

async function listFilesRecursive(root: string, ext: string, maxFiles = 600): Promise<string[]> {
  const { readdir, stat } = await import('node:fs/promises');
  const path = await import('node:path');
  const out: string[] = [];
  const stack: string[] = [root];
  try {
    while (stack.length > 0 && out.length < maxFiles) {
      const dir = stack.pop()!;
      let entries: string[] = [];
      try {
        entries = await readdir(dir);
      } catch {
        continue;
      }
      for (const e of entries) {
        if (out.length >= maxFiles) break;
        const full = path.join(dir, e);
        let st: any = null;
        try {
          st = await stat(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) stack.push(full);
        else if (st.isFile() && e.toLowerCase().endsWith(ext)) out.push(full);
      }
    }
  } catch {
    /* best-effort */
  }
  return out;
}

/** Resuelve destinos de .lnk en lote (una solapowershell, límite de entradas). */
async function resolveLnkTargets(lnkPaths: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const slice = lnkPaths.slice(0, 400);
  if (slice.length === 0) return map;
  if (process.platform !== 'win32') return map;
  const { writeFile, unlink } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  // Lista por fichero temporal: evita problemas de escape/arg-length.
  const listFile = path.join(tmpdir(), `bundeck-lnk-${Date.now()}-${Math.floor(Math.random() * 1e6)}.txt`);
  const psFile = `${listFile}.ps1`;
  try {
    await writeFile(listFile, slice.join('\n'), 'utf8');
    const script = [
      `$list = Get-Content -LiteralPath ${JSON.stringify(listFile)};`,
      `$sh = New-Object -ComObject WScript.Shell;`,
      `foreach ($p in $list) {`,
      `  try { $t = $sh.CreateShortcut($p).TargetPath;`,
      `    if ($t) { Write-Output ($p + '|' + $t) } } catch {} }`,
    ].join('\n');
    await writeFile(psFile, script, 'utf8');
    const out = await runCmd(
      ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile],
      30_000,
    );
    if (out.exitCode === 0) {
      for (const line of out.stdout.split('\n')) {
        const idx = line.indexOf('|');
        if (idx > 0) {
          const lnk = line.slice(0, idx).trim();
          const target = line.slice(idx + 1).trim();
          if (lnk && target) map.set(lnk, target);
        }
      }
    }
  } catch {
    /* best-effort: los .lnk sin resolver se omiten */
  } finally {
    try { await unlink(listFile); } catch { /* noop */ }
    try { await unlink(psFile); } catch { /* noop */ }
  }
  return map;
}

async function scanWindowsStartMenu(): Promise<SystemApp[]> {
  const path = await import('node:path');
  const appData = process.env.APPDATA ?? '';
  const programData = process.env.ProgramData ?? 'C:\\ProgramData';
  const roots = [
    path.join(programData, 'Microsoft', 'Windows', 'Start Menu'),
    ...(appData ? [path.join(appData, 'Microsoft', 'Windows', 'Start Menu')] : []),
  ];
  const lnks: string[] = [];
  for (const r of roots) {
    const found = await listFilesRecursive(r, '.lnk');
    lnks.push(...found);
    if (lnks.length >= 600) break;
  }
  const targets = await resolveLnkTargets(lnks);
  const apps: SystemApp[] = [];
  for (const lnk of lnks) {
    const target = targets.get(lnk);
    if (!target) continue;
    const name = path.basename(lnk, '.lnk');
    apps.push({ path: target, name, source: 'startmenu' });
  }
  return apps;
}

async function scanWindowsRegistry(): Promise<SystemApp[]> {
  const apps: SystemApp[] = [];
  const keys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  for (const key of keys) {
    const out = await runCmd(['reg', 'query', key, '/s'], 20_000);
    if (out.exitCode !== 0 || !out.stdout.trim()) continue;
    // Bloques separados por línea en blanco; dentro `DisplayName    REG_SZ    X`.
    const blocks = out.stdout.split(/\r?\n\r?\n/);
    for (const b of blocks) {
      const nameM = /^[ \t]*DisplayName[ \t]+REG_\w+[ \t]+(.+?)\s*$/im.exec(b);
      if (!nameM) continue;
      const name = nameM[1].trim();
      if (!name) continue;
      const iconM = /^[ \t]*DisplayIcon[ \t]+REG_\w+[ \t]+(.+?)\s*$/im.exec(b);
      let iconPath = (iconM?.[1] ?? '').trim();
      // DisplayIcon puede ser "exe,0": quedarse con el ejecutable.
      const exeM = /^("?[^",]+\.(?:exe|bat|cmd|com|msi))"?/i.exec(iconPath);
      if (exeM) iconPath = exeM[1].replace(/^"|"$/g, '');
      if (!iconPath || !/\.(exe|bat|cmd|com)$/i.test(iconPath)) continue;
      apps.push({ path: iconPath, name, source: 'registry' });
      if (apps.length >= 400) break;
    }
  }
  return apps;
}

async function scanWindowsPath(): Promise<SystemApp[]> {
  const path = await import('node:path');
  const { readdir } = await import('node:fs/promises');
  const rawPath = process.env.Path ?? process.env.PATH ?? '';
  const apps: SystemApp[] = [];
  const seen = new Set<string>();
  for (const dir of rawPath.split(';').map((s) => s.trim()).filter(Boolean)) {
    try {
      const entries = await readdir(dir);
      for (const e of entries) {
        if (!e.toLowerCase().endsWith('.exe')) continue;
        const full = path.join(dir, e);
        const key = full.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        apps.push({ path: full, name: path.basename(e, '.exe'), source: 'path' });
        if (apps.length >= 400) return apps;
      }
    } catch {
      continue;
    }
  }
  return apps;
}

async function scanUnix(): Promise<SystemApp[]> {
  const apps: SystemApp[] = [];
  const { readFile } = await import('node:fs/promises');
  if (process.platform === 'darwin') {
    const { readdir } = await import('node:fs/promises');
    for (const root of ['/Applications', '/System/Applications']) {
      try {
        const entries = await readdir(root);
        for (const e of entries) {
          if (!e.endsWith('.app')) continue;
          const name = e.slice(0, -4);
          apps.push({ path: `${root}/${e}`, name, source: 'applications' });
          if (apps.length >= 400) return apps;
        }
      } catch {
        continue;
      }
    }
    return apps;
  }
  // Linux: .desktop (sistema + usuario).
  const { readdir } = await import('node:fs/promises');
  const path = await import('node:path');
  const home = process.env.HOME ?? '';
  const roots = ['/usr/share/applications', '/usr/local/share/applications'];
  if (home) roots.push(path.join(home, '.local', 'share', 'applications'));
  for (const root of roots) {
    let entries: string[] = [];
    try {
      entries = await readdir(root);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.endsWith('.desktop')) continue;
      try {
        const raw = await readFile(path.join(root, e), 'utf8');
        const nameM = /^Name=(.+)$/m.exec(raw);
        const execM = /^Exec=(.+)$/m.exec(raw);
        const name = (nameM?.[1] ?? e.replace(/\.desktop$/, '')).trim();
        let execPath = (execM?.[1] ?? '').trim().split(/\s+/)[0]?.replace(/^"|"$/g, '') ?? '';
        if (!execPath) execPath = path.join(root, e);
        if (!name) continue;
        apps.push({ path: execPath, name, source: 'desktop' });
        if (apps.length >= 400) return apps;
      } catch {
        continue;
      }
    }
  }
  return apps;
}

async function scanAll(): Promise<SystemApp[]> {
  const isWin = process.platform === 'win32';
  const groups: SystemApp[][] = isWin
    ? [await scanWindowsStartMenu(), await scanWindowsRegistry(), await scanWindowsPath()]
    : [await scanUnix()];
  // Orden StartMenu > Registry > PATH (en unix, el único grupo manda).
  const out: SystemApp[] = [];
  const seen = new Set<string>();
  for (const g of groups) {
    for (const a of g) {
      const key = `${a.path.toLowerCase()}|${a.name.toLowerCase()}`;
      if (seen.has(key) || !a.path || !a.name) continue;
      seen.add(key);
      out.push(a);
      if (out.length >= 600) return out;
    }
  }
  return out;
}

/**
 * Lista aplicaciones instaladas con caché de 60 s.
 * Filtro `q` case-insensitive (nombre o ruta), límite 200 por defecto.
 */
export async function listInstalledApps(query: SystemAppQuery = {}): Promise<{ options: Array<{ value: string; label: string }>; count: number; total: number }> {
  const now = Date.now();
  if (!cache || now - cache.at > CACHE_TTL_MS) {
    try {
      cache = { at: now, apps: await scanAll() };
    } catch {
      cache = { at: now, apps: cache?.apps ?? [] };
    }
  }
  const q = (query.q ?? '').trim().toLowerCase();
  const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), DEFAULT_LIMIT);
  const all = cache?.apps ?? [];
  const filtered = q
    ? all.filter((a) => a.name.toLowerCase().includes(q) || a.path.toLowerCase().includes(q))
    : all;
  const slice = filtered.slice(0, limit);
  return {
    options: slice.map((a) => ({ value: a.path, label: a.name })),
    count: slice.length,
    total: filtered.length,
  };
}
