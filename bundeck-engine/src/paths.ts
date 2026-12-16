/**
 * Centralized path management for BunDeck
 * Handles development vs production environment paths.
 * Data-dir canónica: %APPDATA%/BunDeck/data (ver resolveDataDir en ./config).
 */

import { join } from 'path';

// Detect if running from installed location (Program Files)
const isInstalled = process.execPath.includes('Program Files') || 
                    process.execPath.includes('Program Files (x86)');

/**
 * Get the data directory path
 * Delega a config.resolveDataDir() para path absoluto compatible con Bun --compile y Electrobun
 */
export function getDataDir(): string {
  // Lazy import para evitar ciclo
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { resolveDataDir } = require('./config');
    return resolveDataDir();
  } catch {
    const custom = process.env.BUNDECK_DATA_DIR;
    if (custom) {
      return custom;
    }
    if (isInstalled) {
      const appDataDir = process.env.APPDATA || process.env.LOCALAPPDATA || process.cwd();
      return join(appDataDir, 'BunDeck', 'data');
    }
    return join(process.cwd(), '..', 'data');
  }
}

/**
 * Get the plugins directory path
 */
export function getPluginsDir(): string {
  return join(getDataDir(), 'plugins');
}

/**
 * Get the assets directory path
 */
export function getAssetsDir(): string {
  return join(getDataDir(), 'assets');
}

/**
 * Get the logs directory path
 */
export function getLogsDir(): string {
  return join(getDataDir(), 'logs');
}

/**
 * Get the database path
 */
export function getDbPath(): string {
  return join(getDataDir(), 'db.sqlite');
}

/**
 * Ensure all data directories exist with proper permissions.
 * Acepta un dir base explícito para no depender del env global en el
 * momento de la llamada (tests: BUNDECK_DATA_DIR es global al proceso).
 * Sin argumento conserva el comportamiento anterior.
 */
export async function ensureDataDirectories(baseDir?: string): Promise<void> {
  const fs = await import('fs');
  const root = baseDir ?? getDataDir();
  const dirs = [
    root,
    join(root, 'plugins'),
    join(root, 'assets'),
    join(root, 'logs')
  ];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}
