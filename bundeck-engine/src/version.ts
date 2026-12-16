// Fuente única de versión: root package.json (canónica).
// En binario compilado la versión se HORNEA con --define en el build
// (ver daemon/scripts/build.mjs): `bun build --compile` no propaga el env
// del build al binario, así que sin --define reportaría el package.json
// previo al bump de semantic-release y el updater haría rollback.
// En dev se lee en vivo. BUNDECK_VERSION en runtime la sobrescribe
// en ambos casos (útil para overrides puntuales, no para el build).
import rootPkg from "../package.json";

export function getVersion(): string {
  const env = process.env.BUNDECK_VERSION;
  if (env) return env;
  const v = (rootPkg as { version?: string } | undefined)?.version;
  return v || "dev";
}

// Canal de updates: 'beta' hasta criterios launch (ver UPDATE_SYSTEM.md).
// Configurable vía BUNDECK_UPDATE_CHANNEL;
// cualquier valor no vacío se respeta, 'stable' reservado para el launch.
export function getUpdateChannel(): string {
  const env = (process.env.BUNDECK_UPDATE_CHANNEL || '').trim();
  return env || 'beta';
}

/**
 * ¿Pide el usuario la versión y salir? (`--version` / `-V`).
 * Recibe `process.argv` completo (o un slice): ignora el exe/script.
 * Testeable sin arrancar servidores ni tocar la DB.
 */
export function isVersionFlag(argv: readonly string[]): boolean {
  return argv.some((a) => a === '--version' || a === '-V');
}

/** Línea `--version`: versión + canal (barato, sin I/O). */
export function formatVersionLine(
  name = 'bundeck-daemon',
  version: string = getVersion(),
  channel: string = getUpdateChannel(),
): string {
  return `${name} ${version} (channel: ${channel})`;
}
