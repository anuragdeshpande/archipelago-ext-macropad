/**
 * Overrides de built-ins por plugins externos (fase barata).
 *
 * Permite que `<data>/plugins/<builtin-id>/` con versión mayor reemplace al
 * nativo sin release de la app, con opt-in explícito:
 * setting `plugins.allowBuiltinOverride=1`.
 *
 * - Instalación por la vía normal (zip/git/dir) con el mismo id que un
 *   built-in: se guarda como override (`source_type != 'builtin'`).
 * - `loadPlugin` prefiere el externo cuando hay override válido.
 * - `uninstall` del override restaura el nativo (no borra el built-in).
 * - El seed de built-ins preserva overrides (no los pisa al arrancar).
 */

import { compareSemver } from './plugin-system/validator';

export function isBuiltinOverrideEnabled(getSetting: (k: string) => string | null): boolean {
  try {
    const v = getSetting('plugins.allowBuiltinOverride');
    if (v === null || v === undefined || v === '') return false;
    return v === '1' || v.toLowerCase() === 'true';
  } catch {
    return false;
  }
}

export interface OverrideCheck {
  overridden: boolean;
  reason: string;
  diskVersion: string | null;
  builtinVersion: string | null;
}

/**
 * ¿Debe preferirse el externo sobre el nativo?
 * - overrideEnabled: setting opt-in (pero un record ya instalado como
 *   override (`source_type != 'builtin'`) siempre se respeta para no
 *   romper lo instalado).
 * - diskManifest: manifest leído de `<data>/plugins/<id>/manifest.json`.
 * - builtinManifest: manifest nativo (DB o nativo en código).
 * - record: fila DB (source_type/origin).
 */
export function shouldPreferExternalOverride(opts: {
  builtinManifest: any | null;
  diskManifest: any | null;
  recordSourceType?: string | null;
  overrideEnabled: boolean;
}): OverrideCheck {
  const builtinVersion =
    typeof opts.builtinManifest?.version === 'string' ? opts.builtinManifest.version : null;
  const diskManifest = opts.diskManifest;
  const diskVersion = typeof diskManifest?.version === 'string' ? diskManifest.version : null;
  const installedAsOverride = !!opts.recordSourceType && opts.recordSourceType !== 'builtin';

  if (!diskManifest || !diskVersion) {
    return { overridden: false, reason: installedAsOverride ? 'override-sin-carpeta' : 'sin-override', diskVersion, builtinVersion };
  }
  if (diskManifest.id && opts.builtinManifest?.id && diskManifest.id !== opts.builtinManifest.id) {
    return { overridden: false, reason: 'id-no-coincide', diskVersion, builtinVersion };
  }
  // Override ya instalado: respetarlo aunque el setting se apague (si no,
  // un reinicio con el setting off tumbaría lo instalado sin aviso).
  if (installedAsOverride) {
    return { overridden: true, reason: 'override-instalado', diskVersion, builtinVersion };
  }
  if (!opts.overrideEnabled) {
    return { overridden: false, reason: 'override-desactivado', diskVersion, builtinVersion };
  }
  if (!builtinVersion) {
    return { overridden: true, reason: 'sin-builtin', diskVersion, builtinVersion };
  }
  try {
    if (compareSemver(diskVersion, builtinVersion) > 0) {
      return { overridden: true, reason: `version-mayor ${builtinVersion}->${diskVersion}`, diskVersion, builtinVersion };
    }
  } catch {
    return { overridden: false, reason: 'version-no-comparable', diskVersion, builtinVersion };
  }
  return { overridden: false, reason: 'version-no-mayor', diskVersion, builtinVersion };
}
