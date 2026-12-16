/**
 * Layout gestionado de instalación (`<root>/versions/<ver>/` + `active.json`),
 * espejo TS de `updater.rs::install_root` / `active_version_or_recover` del
 * launcher Rust.
 *
 * Con el shim estable anti-firewall el daemon corre desde `<root>/` y YA NO
 * está junto a su payload versionado (`web-dist/`, `hid/`, helpers). Sin
 * estos helpers el panel embebido caía a la página de diagnóstico, el
 * StreamDeck quedaba "sin soporte HID" y los keypads externos no arrancaban
 * tras cada update. Todo lo que se resolvía "junto al exe" debe probar
 * primero `versions/<activa>/…`.
 *
 * Sin layout gestionado (dev con bun, `active.json` ausente o versión
 * inválida) devuelven null y los llamadores conservan su comportamiento.
 */

import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

/** Raíz de instalación: `$BUNDECK_INSTALL_DIR` o el dir del ejecutable. */
export function managedInstallRoot(execPath: string = process.execPath): string {
  try {
    const custom = (process.env.BUNDECK_INSTALL_DIR ?? '').trim();
    if (custom) return custom;
  } catch { /* sin env: dir del exe */ }
  return dirname(execPath);
}

/** `X.Y.Z` con segmentos solo-dígitos (como `valid_version_name` en Rust). */
export function isManagedVersion(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 32) return false;
  return v.split('.').every((p) => p.length > 0 && /^[0-9]+$/.test(p));
}

/** Extrae y valida `version` de un `active.json` parseado o en bruto. */
export function parseActiveVersion(raw: unknown): string | null {
  try {
    const doc = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const v = (doc as { version?: unknown } | null)?.version;
    return isManagedVersion(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Versión activa según `active.json` (con fallback a `.bak`, como el
 * recovery del launcher). Null si no hay layout gestionado o es ilegible.
 * Rechaza path traversal: solo dígitos y puntos.
 */
export function readActiveVersion(root: string): string | null {
  for (const file of ['active.json', 'active.json.bak']) {
    try {
      const v = parseActiveVersion(readFileSync(join(root, file), 'utf8'));
      if (v) return v;
    } catch { /* siguiente candidato */ }
  }
  return null;
}

/** `<root>/versions/<activa>` o null (inyecta `readVersion` en tests). */
export function managedVersionDir(
  execPath: string = process.execPath,
  readVersion: (root: string) => string | null = readActiveVersion,
): string | null {
  try {
    const root = managedInstallRoot(execPath);
    if (!root) return null;
    const version = readVersion(root);
    if (!version) return null;
    return join(root, 'versions', version);
  } catch {
    return null;
  }
}

/** `<root>/versions/<activa>/<sub>` o null si no hay layout gestionado. */
export function managedVersionSubdir(
  sub: string,
  execPath: string = process.execPath,
): string | null {
  const dir = managedVersionDir(execPath);
  return dir ? join(dir, sub) : null;
}
