import { join } from 'path';
import { existsSync } from 'fs';

function parsePort(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Puertos centralizados — evita colisión WS vs Frontend (bug original ambos en 3002)
// API: 3001, WS: 3003, Frontend: 3002 (LAN accesible incluso con Electrobun)
export const API_PORT = parsePort(
  process.argv.find(arg => arg.startsWith('--port='))?.split('=')[1] || process.env.PORT,
  3001
);
export const WS_PORT = parsePort(process.env.WS_PORT, 3003);
export const FRONTEND_PORT = parsePort(
  process.argv.find(arg => arg.startsWith('--web-port='))?.split('=')[1] || process.env.FRONTEND_PORT,
  3002
);

export const DEV_MODE = process.env.DEV_MODE === 'true';
export const ELECTROBUN_MODE = process.env.ELECTROBUN === 'true' || !!process.env.ELECTROBUN_DATA_DIR;

// Env canónico BUNDECK_* (sin fallbacks legacy).
function envCompat(name: string): string | undefined {
  return process.env[`BUNDECK_${name}`];
}

// Bind de los Bun.serve del daemon (API, WS y frontend embebido).
// Seguro por defecto: solo loopback. Para LAN (QR del panel, móvil):
//   - Opt-in persistente (recomendado): setting `network.lan_enabled=1`
//     en la DB (Ajustes → Acceso remoto). Requiere reiniciar el daemon.
//   - Opt-in por env (dev / override puntual):
//     BUNDECK_BIND=0.0.0.0 (o BUNDECK_BIND_LAN=1)
// dev.sh pone BUNDECK_BIND_LAN=1 al spawnear en dev. El launcher Rust YA NO
// lo fuerza: en instalado se hereda el env (normalmente ausente → loopback)
// y manda el setting de la DB.
// Para forzar loopback aunque haya LAN: BUNDECK_BIND=127.0.0.1 (o BUNDECK_BIND_LAN=0).
// Solo se aceptan: '127.0.0.1', 'localhost', '::1', '0.0.0.0' (o BUNDECK_ALLOW_ANY_BIND=1
// para una IP concreta). El resto se degrada a loopback con aviso (fail-closed:
// un typo como BUNDECK_BIND=0.0.0 nunca debe abrir LAN).
export const LAN_ENABLED_SETTING_KEY = 'network.lan_enabled';

export function parseLanEnabled(value: unknown): boolean {
  if (value == null) return false;
  const v = String(value).trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

function resolveBindHost(): string {
  const explicit = envCompat('BIND')?.trim();
  if (explicit) {
    const norm = explicit.toLowerCase();
    if (norm === '127.0.0.1' || norm === 'localhost' || norm === '::1' || norm === '0.0.0.0') return explicit;
    if (envCompat('ALLOW_ANY_BIND') === '1') return explicit;
    console.warn(`[config] BUNDECK_BIND="${explicit}" no reconocido: usando 127.0.0.1 (loopback). Valores válidos: 127.0.0.1, ::1, 0.0.0.0.`);
    return '127.0.0.1';
  }
  const lan = envCompat('BIND_LAN');
  if (lan === '1' || lan === 'true') return '0.0.0.0';
  return '127.0.0.1';
}
export const BIND_HOST = resolveBindHost();
if (process.env.BUNDECK_LOG_BIND === '1' || process.env.DEV_MODE === 'true') {
  console.log(`[config] BIND_HOST=${BIND_HOST}`);
}

/**
 * Host efectivo tras leer la DB (el setting manda sobre el default,
 * el env explícito manda sobre todo).
 *
 * Orden:
 *  1. BUNDECK_BIND explícito y válido → ese valor (o cualquier IP con
 *     BUNDECK_ALLOW_ANY_BIND=1).
 *  2. BUNDECK_BIND_LAN=0/false → loopback forzado (opt-out explícito).
 *  3. BUNDECK_BIND_LAN=1/true → 0.0.0.0 (opt-in por env, p. ej. dev.sh).
 *  4. Setting `network.lan_enabled` en DB → 0.0.0.0 si está activado.
 *  5. Loopback.
 *
 * `getSetting` es `(k) => string | null` (DatabaseService lo cumple).
 * Sin `getSetting` equivale a `BIND_HOST` (solo env, para compat/tests).
 */
export function effectiveBindHost(
  getSetting?: (key: string) => string | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env['BUNDECK_BIND']?.trim();
  if (explicit) {
    const norm = explicit.toLowerCase();
    if (norm === '127.0.0.1' || norm === 'localhost' || norm === '::1' || norm === '0.0.0.0') return explicit;
    if (env['BUNDECK_ALLOW_ANY_BIND'] === '1') return explicit;
    console.warn(`[config] BUNDECK_BIND="${explicit}" no reconocido: usando 127.0.0.1 (loopback). Valores válidos: 127.0.0.1, ::1, 0.0.0.0.`);
    return '127.0.0.1';
  }
  const lanEnv = env['BUNDECK_BIND_LAN'];
  if (lanEnv === '0' || lanEnv === 'false') return '127.0.0.1';
  if (lanEnv === '1' || lanEnv === 'true') return '0.0.0.0';
  if (getSetting) {
    try {
      if (parseLanEnabled(getSetting(LAN_ENABLED_SETTING_KEY))) return '0.0.0.0';
    } catch { /* ante cualquier duda: loopback */ }
    return '127.0.0.1';
  }
  return BIND_HOST;
}

// Data dir absoluto — compatible con Bun --compile y Electrobun.
//
// Canónico: %APPDATA%/BunDeck/data (instalado).
// En dev (<repo>/data) la ruta deriva del checkout.
// Migración pre-rebrand: si el dir canónico aún no tiene db.sqlite pero existe
// %APPDATA%/LibreDeck/data/db.sqlite (instalaciones anteriores al rename), se
// reutiliza ese dir para no arrancar con una DB vacía silenciosa.
function libreDeckLegacyDataDir(): string | null {
  try {
    let base: string | undefined;
    if (process.platform === 'win32') base = process.env.APPDATA || process.env.LOCALAPPDATA;
    else base = process.env.HOME ? join(process.env.HOME, '.local', 'share') : undefined;
    if (!base) return null;
    const dir = join(base, 'LibreDeck', 'data');
    return dir;
  } catch { return null; }
}

export function resolveDataDir(): string {
  const custom = envCompat('DATA_DIR');
  if (custom) return custom;
  if (process.env.ELECTROBUN_DATA_DIR) return join(process.env.ELECTROBUN_DATA_DIR, 'bundeck');
  // Electrobun: Utils.getDataPath() no disponible aquí, fallback a APPDATA
  const execPath = process.execPath || '';
  const isInstalled = execPath.includes('Program Files') || execPath.includes('Program Files (x86)') || execPath.includes('bundeck');
  if (isInstalled) {
    // Unix (macOS/Linux): sin APPDATA; usar ~/.local/share/BunDeck/data
    // (igual que launcher/src/updater.rs::user_data_dir). Antes caía a
    // process.cwd()/BunDeck/data, que desde el Finder es /BunDeck/data
    // (sin permiso) y el daemon moría al arrancar el .app.
    if (process.platform !== 'win32') {
      const home = process.env.HOME;
      if (home) {
        const canonical = join(home, '.local', 'share', 'BunDeck', 'data');
        try {
          const legacy = libreDeckLegacyDataDir();
          if (
            legacy &&
            !existsSync(join(canonical, 'db.sqlite')) &&
            existsSync(join(legacy, 'db.sqlite'))
          ) return legacy;
        } catch { /* sin fs: canónico */ }
        return canonical;
      }
      // Sin HOME: último recurso, cwd (mejor que /BunDeck/data).
      return join(process.cwd(), 'BunDeck', 'data');
    }
    const base = process.env.APPDATA || process.env.LOCALAPPDATA || process.cwd();
    const canonical = join(base, 'BunDeck', 'data');
    // Solo si el canónico está vacío de DB y hay legado con datos: reutilizar
    // el legado evita la "DB vacía silenciosa" tras el rebrand.
    try {
      const legacy = libreDeckLegacyDataDir();
      if (
        legacy &&
        !existsSync(join(canonical, 'db.sqlite')) &&
        existsSync(join(legacy, 'db.sqlite'))
      ) return legacy;
    } catch { /* sin fs: canónico */ }
    return canonical;
  }
  // Dev: daemon/src -> ../../data (projectRoot/data) absoluto, no relativo
  return join(import.meta.dir, '..', '..', 'data');
}

export const config = {
  apiPort: API_PORT,
  wsPort: WS_PORT,
  frontendPort: FRONTEND_PORT,
  devMode: DEV_MODE,
  electrobunMode: ELECTROBUN_MODE,
} as const;
