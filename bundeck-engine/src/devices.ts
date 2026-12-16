/**
 * devices.ts — Dispositivos lógicos y compatibilidad página ↔ dispositivo.
 *
 * Módulo PURO (sin imports del daemon): la regla de compatibilidad se usa
 * desde db.ts, api/devices.ts, ws.ts y el driver HW sin ciclos.
 *
 * - `deck` (Stream Deck): solo páginas en cuadrícula (`classic`) con su
 *   tamaño exacto. El tamaño sale del HW detectado primero y, si no se
 *   identifica, del modelo configurado en el dispositivo lógico.
 * - `phone` / `tablet` / `browser`: aceptan cualquier página (grid o libre).
 *   `browser` es la clase auto-aprovisionada para navegadores aceptados
 *   (invitación LAN o UI remota); `phone`/`tablet` quedan como legado.
 */

export type DeviceKind = 'deck' | 'phone' | 'tablet' | 'browser' | 'keypad';
/** Modos de captura de un keypad externo (cómo se aísla del SO). */
export type KeypadCaptureMode = 'exclusive' | 'shared' | 'hotkey';
const KEYPAD_CAPTURE_MODES: KeypadCaptureMode[] = ['exclusive', 'shared', 'hotkey'];
/** ¿Es un modo de captura válido? (puro, para API + manager). */
export function isKeypadCaptureMode(v: unknown): v is KeypadCaptureMode {
  return v === 'exclusive' || v === 'shared' || v === 'hotkey';
}
/** Clases que aceptan cualquier página (todo lo que no sea deck físico). */
export function isGenericScreenKind(kind: unknown): boolean {
  return kind === 'phone' || kind === 'tablet' || kind === 'browser';
}
export type PageLayout = 'classic' | 'gridstack';

/** Modelos físicos conocidos (tamaño fijo en teclas: cols × rows). */
export interface DeckModel {
  id: string;
  label: string;
  cols: number;
  rows: number;
}

export const DECK_MODELS: DeckModel[] = [
  { id: 'mini', label: 'Stream Deck Mini', cols: 3, rows: 2 },
  { id: 'mk2', label: 'Stream Deck MK.2', cols: 5, rows: 3 },
  { id: 'neo', label: 'Stream Deck Neo', cols: 4, rows: 2 },
  { id: 'xl', label: 'Stream Deck XL', cols: 8, rows: 4 },
];

export const DEFAULT_DECK_MODEL = 'mk2';

/* ------------------------------------------------------------------ *
 * Keypads externos ("Stream Deck sin pantallas"): numpads/macropads   *
 * que el helper `bundeck-input` expone por stdio (protocolo NDJSON).   *
 * Todo puro y testeable: sin imports del daemon.                      *
 * ------------------------------------------------------------------ */

/** Modelo de keypad conocido (tamaño fijo en teclas: cols × rows). */
export interface KeypadModel {
  id: string;
  label: string;
  cols: number;
  rows: number;
  /** VID USB conocido (null = genérico documentado, sin VID propio). */
  vid?: number | null;
  /** PID USB conocido (null = genérico documentado). */
  pid?: number | null;
  /** Nota de origen (p. ej. "genérico documentado"). */
  note?: string | null;
}

/**
 * Semilla de modelos conocidos. Son genéricos documentados (sin VID/PID
 * propietarios): cualquier numpad USB de 17 teclas encaja en `generic-17`.
 */
export const KEYPAD_MODELS: KeypadModel[] = [
  { id: 'generic-17', label: 'Numpad genérico 17 teclas', cols: 4, rows: 5, vid: null, pid: null, note: 'genérico documentado: cualquier numpad USB de 17 teclas (NumLock + 16)' },
  { id: 'generic-18', label: 'Numpad genérico 18 teclas', cols: 3, rows: 6, vid: null, pid: null, note: 'genérico documentado: numpad compacto de 18 teclas en 3 columnas' },
  { id: 'macropad-12', label: 'Macropad 12 teclas', cols: 3, rows: 4, vid: null, pid: null, note: 'genérico documentado: macropad 3×4 (sin pantallas)' },
  { id: 'macropad-6', label: 'Macropad 6 teclas', cols: 3, rows: 2, vid: null, pid: null, note: 'genérico documentado: macropad 3×2 (sin pantallas)' },
  { id: 'fpad-12', label: 'Pad F13–F24 (12 teclas)', cols: 4, rows: 3, vid: null, pid: null, note: 'genérico documentado: pad de función F13–F24 en 4×3' },
];

export const DEFAULT_KEYPAD_MODEL = 'generic-17';

/**
 * Códigos canónicos del protocolo helper↔daemon (campo `code`).
 * `usage` (HID Keyboard/Keypad page 0x07) es la identidad estable.
 */
export const KEYPAD_CANONICAL_CODES: string[] = [
  'NumLock',
  'NumpadDivide', 'NumpadMultiply', 'NumpadSubtract', 'NumpadAdd',
  'NumpadEnter', 'NumpadDecimal',
  'Numpad0', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4',
  'Numpad5', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9',
  ...Array.from({ length: 12 }, (_, i) => `F${13 + i}`),
];

/** HID Keyboard/Keypad page (0x07): código canónico → usage decimal. */
export const KEYPAD_CODE_TO_USAGE: Record<string, number> = {
  NumLock: 83,
  NumpadDivide: 84, NumpadMultiply: 85, NumpadSubtract: 86, NumpadAdd: 87,
  NumpadEnter: 88,
  Numpad1: 89, Numpad2: 90, Numpad3: 91, Numpad4: 92, Numpad5: 93,
  Numpad6: 94, Numpad7: 95, Numpad8: 96, Numpad9: 97,
  Numpad0: 98, NumpadDecimal: 99,
  F13: 104, F14: 105, F15: 106, F16: 107, F17: 108, F18: 109,
  F19: 110, F20: 111, F21: 112, F22: 113, F23: 114, F24: 115,
};

/** Inverso: usage decimal → código canónico. */
export const KEYPAD_USAGE_TO_CODE: Record<number, string> = Object.fromEntries(
  Object.entries(KEYPAD_CODE_TO_USAGE).map(([code, usage]) => [usage, code]),
);

/**
 * Normaliza un usage HID a su id de la página Keyboard/Keypad (0x07).
 *
 * El helper envía el usage COMPLETO de 32 bits (`0x07 << 16 | id`, p. ej.
 * `0x070059` = 458841 = Numpad1), pero los mapas (`layout_map`), la
 * validación (`validateKeypadLayout`, rango 1..1024), el grab selectivo y
 * los tests usan el id corto (p. ej. 89). Sin esta normalización el paso 3
 * del wizard bindeaba claves `0x70059` que el PUT rechazaba ("no se
 * guardan las keys") y la inyección no resolvía ninguna tecla.
 *
 * Acepta número o texto (`"89"`, `"0x59"`, `"0x70059"`, `"458841"`);
 * devuelve el id (`0..0xFFFF`) o `null` si no es un usage válido.
 * Los códigos canónicos (`"Numpad1"`) NO son usages: devuelven `null`
 * (se resuelven vía `KEYPAD_CODE_TO_USAGE` donde corresponda).
 */
export function hidFromUsageId(v: unknown): number | null {
  let n: number;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    n = Math.trunc(v);
  } else if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return null;
    n = /^0x/i.test(t) ? Number.parseInt(t, 16) : Number.parseInt(t, 10);
    if (!Number.isFinite(n)) return null;
    n = Math.trunc(n);
  } else {
    return null;
  }
  if (n < 0 || n > 0xffffffff) return null;
  // Página Keyboard/Keypad (0x07): quitar la página, quedarse el id.
  if (n > 0xffff && (n >>> 16) === 0x07) return n & 0xffff;
  if (n > 0xffff) return null;
  return n;
}

/**
 * Mapa por defecto usage(string) → posición del numpad genérico de 17
 * teclas en grid 4×5 (20 celdas; 11/17/19 libres por las teclas anchas):
 *
 *   [NumLock][/][*][-]  →  0  1  2  3
 *   [7][8][9][+]        →  4  5  6  7
 *   [4][5][6](+)        →  8  9 10  ·
 *   [1][2][3][Enter]    → 12 13 14 15
 *   [0··][.][Enter]     → 16 18  ·
 */
export const DEFAULT_KEYPAD_USAGE_MAP: Record<string, number> = {
  '83': 0, '84': 1, '85': 2, '86': 3,
  '95': 4, '96': 5, '97': 6, '87': 7,
  '92': 8, '93': 9, '94': 10,
  '89': 12, '90': 13, '91': 14, '88': 15,
  '98': 16, '99': 18,
};

/** Tamaño efectivo de un keypad (override cols/rows > modelo > 4×5). */
export function resolveKeypadSize(device: Pick<LogicalDevice, 'cols' | 'rows' | 'layout_model' | 'model'>): { cols: number; rows: number } {
  if (Number.isFinite(device.cols as number) && Number.isFinite(device.rows as number)) {
    return { cols: Number(device.cols), rows: Number(device.rows) };
  }
  const modelId = device.layout_model ?? device.model ?? DEFAULT_KEYPAD_MODEL;
  const model = KEYPAD_MODELS.find((m) => m.id === modelId)
    ?? KEYPAD_MODELS.find((m) => m.id === DEFAULT_KEYPAD_MODEL)!;
  return { cols: model.cols, rows: model.rows };
}

/**
 * Normaliza `layout_map` (objeto o JSON serializado) a objeto plano
 * usage/code → posición. Entradas inválidas se descartan (no tumba).
 */
export function parseLayoutMap(v: unknown): Record<string, number> {
  let cur: any = v;
  if (typeof cur === 'string') {
    const t = cur.trim();
    if (!t) return {};
    try {
      cur = JSON.parse(t);
    } catch {
      return {};
    }
  }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return {};
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(cur)) {
    const n = typeof val === 'number' ? val : Math.floor(Number(val));
    if (k && Number.isInteger(n)) out[k] = n;
  }
  return out;
}

/**
 * Resuelve usage → posición de tecla: `layout_map` del dispositivo
 * (clave = usage decimal o código canónico) o el mapa por defecto.
 * Devuelve null si no hay tecla para ese usage.
 *
 * Tanto el `usage` entrante (el helper envía el completo `0x070059`) como
 * las claves del mapa (restos viejos `0x70059` de grabaciones con el bug
 * de escala) se normalizan a id corto vía `hidFromUsageId`: los mapas
 * viejos se curan en caliente sin migrar la DB.
 */
export function resolveKeypadPosition(
  device: Pick<LogicalDevice, 'layout_map' | 'layout_model'>,
  usage: number,
  code?: string | null,
): number | null {
  const customRaw = parseLayoutMap(device?.layout_map);
  // Vista normalizada: claves numéricas/hex → id corto; códigos tal cual.
  const custom: Record<string, number> = {};
  for (const [k, val] of Object.entries(customRaw)) {
    const h = hidFromUsageId(k);
    custom[h === null ? k : String(h)] = val;
  }
  const hid = hidFromUsageId(usage);
  const uKey = hid === null ? String(usage) : String(hid);
  if (custom[uKey] !== undefined) return custom[uKey];
  if (code && custom[code] !== undefined) return custom[code];
  if (DEFAULT_KEYPAD_USAGE_MAP[uKey] !== undefined) return DEFAULT_KEYPAD_USAGE_MAP[uKey];
  if (code) {
    const u = KEYPAD_CODE_TO_USAGE[code];
    if (u !== undefined && DEFAULT_KEYPAD_USAGE_MAP[String(u)] !== undefined) {
      return DEFAULT_KEYPAD_USAGE_MAP[String(u)];
    }
  }
  return null;
}

export interface KeypadLayoutIssue {
  key: string;
  problem: string;
}

/**
 * Valida un mapa usage/code → posición contra un tamaño:
 * - claves no vacías (usage HID 1..1024 en decimal, hex `0x..`
 *   case-insensitive o usage completo del helper `0x07<<16|id`, o código
 *   canónico); las claves hex se normalizan al id decimal corto en `parsed`
 *   (p. ej. `0x59`/`0X59`/`458841` → `'89'`);
 * - posiciones enteras dentro de `cols*rows`;
 * - sin posiciones duplicadas ni claves normalizadas duplicadas.
 * Pura y testeable (la usa POST/PUT /devices y el manager al cargar).
 */
export function validateKeypadLayout(
  map: unknown,
  size: { cols: number; rows: number },
): { ok: boolean; errors: KeypadLayoutIssue[]; parsed: Record<string, number> } {
  const errors: KeypadLayoutIssue[] = [];
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return { ok: false, errors: [{ key: '', problem: 'layout_map debe ser un objeto usage/code → posición' }], parsed: {} };
  }
  const cells = size.cols * size.rows;
  const parsed: Record<string, number> = {};
  const seenPos = new Map<number, string>();
  for (const [k, raw] of Object.entries(map as Record<string, unknown>)) {
    const key = String(k);
    const isCode = (KEYPAD_CANONICAL_CODES as string[]).includes(key);
    // Usages: decimal corto, hex `0x..` (cualquier caja) o usage completo
    // del helper (0x07<<16|id). Se normaliza al id decimal corto para que
    // el PUT acepte lo que el wizard bindea (`usageKey` emite `0x59` en
    // mayúsculas) y los mapas viejos se curen al guardar.
    let normKey: string | null = null;
    if (isCode) {
      normKey = key;
    } else {
      const hid = hidFromUsageId(key);
      if (hid !== null && hid >= 1 && hid <= 1024) normKey = String(hid);
    }
    if (!key || normKey === null) {
      errors.push({ key, problem: 'clave debe ser un usage HID (1..1024) o un código canónico (Numpad0-9, F13-F24…)' });
      continue;
    }
    if (parsed[normKey] !== undefined) {
      errors.push({ key, problem: `clave duplicada (ya existe «${normKey}»)` });
      continue;
    }
    const n = typeof raw === 'number' ? raw : Math.floor(Number(raw));
    if (!Number.isInteger(n) || n < 0 || n >= cells) {
      errors.push({ key, problem: `posición debe estar entre 0 y ${cells - 1}` });
      continue;
    }
    const clash = seenPos.get(n);
    if (clash !== undefined) {
      errors.push({ key, problem: `posición ${n} duplicada (ya usada por «${clash}»)` });
      continue;
    }
    seenPos.set(n, normKey);
    parsed[normKey] = n;
  }
  return { ok: errors.length === 0, errors, parsed };
}

/** Fila `devices` (forma estructural; db.ts define la interfaz canónica). */
export interface LogicalDevice {
  id: string;
  name: string;
  kind: DeviceKind;
  /** Modelo DPRE (solo deck). */
  model?: string | null;
  /** Tamaño efectivo en teclas (solo deck; del modelo o personalizado). */
  cols?: number | null;
  rows?: number | null;
  /** Path HID del HW enlazado (opcional, informativo). */
  hw_path?: string | null;
  /** Identidad USB del HW enlazado (solo keypad; para re-matching). */
  hw_vid?: number | null;
  hw_pid?: number | null;
  hw_serial?: string | null;
  /** Cómo se captura el keypad (solo keypad). */
  capture_mode?: KeypadCaptureMode | null;
  /** Tragar la tecla en el SO (solo keypad; 1 = sí, 0 = no). */
  swallow?: number | null;
  /** Modelo de layout del keypad (p. ej. 'generic-17'). */
  layout_model?: string | null;
  /** Mapa usage/code → posición (objeto o JSON serializado). */
  layout_map?: Record<string, number> | string | null;
}

/** Vista mínima de una página para comprobar compatibilidad. */
export interface PageView {
  id: string;
  profile_id: string;
  name: string;
  is_folder: number;
  parent_id?: string | null;
  grid_cols?: number | null;
  grid_rows?: number | null;
  data: any;
}

export interface CompatResult {
  ok: boolean;
  /** Motivo legible (p. ej. «está en modo libre y un Stream Deck solo admite cuadrícula»). */
  why?: string;
  /** Motivo corto para el `title`/badge (p. ej. «modo libre», «tamaño 4×3»). */
  short?: string;
}

const DEFAULT_COLS = 5;
const DEFAULT_ROWS = 3;

function parseData(d: any): Record<string, any> {
  let cur: any = d;
  // Tolera doble/triple codificación histórica (capas de JSON.stringify
  // acumuladas al reenviar el TEXT ya serializado en updatePage).
  for (let i = 0; i < 5 && typeof cur === 'string'; i++) {
    const t = cur.trim();
    if (!t) return {};
    try {
      cur = JSON.parse(t);
    } catch {
      return {};
    }
  }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return {};
  return cur;
}

/** `layoutMode` de página: 'gridstack' (libre) o 'classic' (cuadrícula). */
export function parseLayoutMode(pageData: any): PageLayout {
  return parseData(pageData)?.layoutMode === 'gridstack' ? 'gridstack' : 'classic';
}

/**
 * Dispositivo hardware que bloquea la disposición de una página libre
 * (`data.lockedByDevice = deviceId`): sin drag ni resize en la UI, el
 * layout lo manda el diseño elegido en sus ajustes. Tolera la doble
 * codificación histórica igual que `parseData`.
 */
export function pageLockedBy(pageData: any): string | null {
  const d = parseData(pageData);
  const v = (d as any)?.lockedByDevice;
  return typeof v === 'string' && v ? v : null;
}

/**
 * Tamaño efectivo de una página: columnas propias → perfil → defecto 5×3.
 * `profileData` es `profiles.data` (con `gridCols`/`gridRows`).
 */
export function resolvePageSize(
  page: Pick<PageView, 'grid_cols' | 'grid_rows'>,
  profileData?: any,
): { cols: number; rows: number } {
  const pd = parseData(profileData);
  const cols = page.grid_cols ?? pd.gridCols ?? DEFAULT_COLS;
  const rows = page.grid_rows ?? pd.gridRows ?? DEFAULT_ROWS;
  return { cols, rows };
}

export function resolvePageView(page: PageView, profileData?: any): {
  cols: number;
  rows: number;
  layout: PageLayout;
} {
  const { cols, rows } = resolvePageSize(page, profileData);
  return { cols, rows, layout: parseLayoutMode(page.data) };
}

/** Tamaño efectivo de un deck lógico (de su modelo o de cols/rows propios). */
export function resolveDeckSize(device: LogicalDevice): { cols: number; rows: number } | null {
  if (device.kind !== 'deck') return null;
  if (Number.isFinite(device.cols as number) && Number.isFinite(device.rows as number)) {
    return { cols: Number(device.cols), rows: Number(device.rows) };
  }
  const model = DECK_MODELS.find((m) => m.id === device.model)
    ?? DECK_MODELS.find((m) => m.id === DEFAULT_DECK_MODEL)!;
  return { cols: model.cols, rows: model.rows };
}

/**
 * ¿Puede este dispositivo mostrar esta página?
 * `hwGrid` (opcional) es la geometría detectada del HW físico conectado:
 * si se conoce, manda sobre el modelo configurado para los deck.
 * El keypad se trata como un deck (classic + tamaño exacto): no tiene
 * pantallas, pero sus teclas ocupan posiciones de la cuadrícula.
 */
export function checkPageCompatibility(
  page: PageView,
  device: LogicalDevice,
  profileData?: any,
  hwGrid?: { cols: number; rows: number } | null,
): CompatResult {
  if (device.kind !== 'deck' && device.kind !== 'keypad') return { ok: true };
  const noun = device.kind === 'keypad' ? 'un keypad' : 'un Stream Deck';
  const view = resolvePageView(page, profileData);
  if (view.layout !== 'classic') {
    // Página libre bloqueada por hardware ("add screen" en un keypad): el
    // layout lo fija el diseño de sus ajustes, sin drag/resize. Solo vale
    // para el dispositivo que la bloquea y con su tamaño exacto.
    if (device.kind === 'keypad' && pageLockedBy(page.data) === device.id) {
      const want = hwGrid ?? resolveKeypadSize(device);
      if (want && (view.cols !== want.cols || view.rows !== want.rows)) {
        return {
          ok: false,
          why: `es de ${view.cols}×${view.rows} y el dispositivo es de ${want.cols}×${want.rows}`,
          short: `tamaño ${view.cols}×${view.rows}`,
        };
      }
      return { ok: true };
    }
    return {
      ok: false,
      why: `está en modo libre y ${noun} solo admite cuadrícula`,
      short: 'modo libre',
    };
  }
  const want = device.kind === 'keypad'
    ? (hwGrid ?? resolveKeypadSize(device))
    : (hwGrid ?? resolveDeckSize(device));
  if (want && (view.cols !== want.cols || view.rows !== want.rows)) {
    return {
      ok: false,
      why: `es de ${view.cols}×${view.rows} y el dispositivo es de ${want.cols}×${want.rows}`,
      short: `tamaño ${view.cols}×${view.rows}`,
    };
  }
  return { ok: true };
}

/**
 * Adivina el modelo DPRE a partir de una geometría detectada
 * (p. ej. la que expone `getGridGeometry()` del driver).
 */
export function guessDeckModel(grid: { cols: number; rows: number } | null | undefined): string | null {
  if (!grid) return null;
  return DECK_MODELS.find((m) => m.cols === grid.cols && m.rows === grid.rows)?.id ?? null;
}

/** ¿Es este deviceId la sesión del hardware físico? */
export function isHardwareDeviceId(deviceId: string): boolean {
  return (
    deviceId === 'streamdeck-local'
    || deviceId.startsWith('streamdeck')
    || deviceId.startsWith('hw:')
    || deviceId.startsWith('hardware:')
  );
}

export interface AssignmentFix {
  /** deviceId → pageId (solo asignaciones válidas tras la reparación). */
  assignments: Record<string, string>;
  /** Asignaciones que hubo que quitar (para toasts/logs). */
  dropped: Array<{ deviceId: string; deviceName: string; pageName: string; reason: string }>;
  /** Dispositivos que quedaron sin pantalla compatible. */
  unassigned: Array<{ deviceId: string; deviceName: string }>;
}

/**
 * Repara las asignaciones de un perfil (puro, testeable):
 * - elimina las que apuntan a dispositivos/páginas inexistentes o incompatibles;
 * - auto-asigna a cada dispositivo sin pantalla la primera página raíz
 *   (no carpeta, sin padre) compatible; si no hay ninguna, queda sin asignar.
 */
export function fixAssignments(opts: {
  pages: PageView[];
  devices: LogicalDevice[];
  assignments: Record<string, string | null>;
  profileData?: any;
  hwGrid?: { cols: number; rows: number } | null;
}): AssignmentFix {
  const { pages, devices, profileData, hwGrid } = opts;
  const byId = new Map(pages.map((p) => [p.id, p]));
  const out: Record<string, string> = {};
  const dropped: AssignmentFix['dropped'] = [];
  const unassigned: AssignmentFix['unassigned'] = [];

  const roots = pages.filter((p) => p.is_folder === 0 && (p.parent_id ?? null) === null);

  for (const d of devices) {
    const current = opts.assignments[d.id] ?? null;
    const page = current ? byId.get(current) : undefined;
    if (page) {
      const c = checkPageCompatibility(page, d, profileData, hwGrid);
      if (c.ok) {
        out[d.id] = page.id;
        continue;
      }
      dropped.push({
        deviceId: d.id,
        deviceName: d.name,
        pageName: page.name,
        reason: c.why ?? 'incompatible',
      });
    }
    const fallback = roots.find((p) => checkPageCompatibility(p, d, profileData, hwGrid).ok);
    if (fallback) {
      out[d.id] = fallback.id;
    } else {
      unassigned.push({ deviceId: d.id, deviceName: d.name });
    }
  }
  return { assignments: out, dropped, unassigned };
}

/**
 * Resuelve la página que debe mostrar un dispositivo en un perfil:
 * la asignada si existe y pertenece al perfil, o el fallback dado
 * (normalmente la primera página del perfil). Puro y testeable.
 * Misma regla que `pageFor` de `navigateProfileTo` (ws.ts).
 */
export function resolveAssignedPageForDevice(opts: {
  assignments: Record<string, string>;
  pageProfileIdOf: (pageId: string) => string | null;
  profileId: string;
  deviceId: string;
  firstPageId: string | null;
}): string | null {
  const want = opts.assignments[opts.deviceId];
  if (want) {
    try {
      if (opts.pageProfileIdOf(want) === opts.profileId) return want;
    } catch { /* cae al fallback */ }
  }
  return opts.firstPageId;
}

/**
 * Diagnostica por qué `pickHwDeckForRepaint` devolvió null (para el warn
 * del PUT assignments: nunca más un repintado saltado en silencio).
 */
export function diagnoseHwPickMiss(opts: {
  devices: LogicalDevice[];
  changedDeckIds: string[];
  connectedPath: string | null;
  hwGrid: { cols: number; rows: number } | null;
}): string {
  const byId = new Map(opts.devices.map((d) => [d.id, d]));
  const changed = opts.changedDeckIds
    .map((id) => byId.get(id))
    .filter((d): d is LogicalDevice => !!d && d.kind === 'deck');
  if (changed.length === 0) return 'ningún deck cambiado existe como deck lógico';
  if (opts.connectedPath) {
    const bound = changed.find((d) => d.hw_path === opts.connectedPath);
    if (!bound) {
      return `ningún deck cambiado enlaza hw_path con el path conectado (${opts.connectedPath})`;
    }
  }
  if (opts.devices.some((d) => d.kind === 'deck' && d.hw_path)) {
    return 'existe un deck con hw_path enlazado y ningún deck cambiado sin enlazar empuja al HW';
  }
  if (opts.hwGrid) {
    const mismatched = changed.filter((d) => {
      const s = resolveDeckSize(d);
      return s === null || s.cols !== opts.hwGrid!.cols || s.rows !== opts.hwGrid!.rows;
    });
    if (mismatched.length === changed.length) {
      return `geometría viva ${opts.hwGrid.cols}×${opts.hwGrid.rows} no coincide con ningún deck cambiado (${changed.map((d) => {
        const s = resolveDeckSize(d);
        return `${d.id}:${s ? `${s.cols}×${s.rows}` : '?'}${d.model ? '' : ' (model:null→mk2 por defecto)'}`;
      }).join(', ')})`;
    }
  }
  return 'sin candidato (caso no clasificado)';
}
/**
 * ¿A qué deck lógico debe seguir el HW físico al cambiar asignaciones?
 * (puro, testeable). Reglas:
 * - Solo importan los decks con página pedida no-nula (`changedDeckIds`).
 * - La coincidencia explícita `hw_path` con el path conectado manda.
 * - Si algún deck tiene `hw_path`, un deck sin enlazar no empuja al HW.
 * - Sin enlaces, el deck cambiado cuya geometría coincide con la del HW
 *   (o se desconoce la del HW) es candidato.
 * Devuelve el deviceId o null (no empujar: el HW se queda donde está).
 */
export function pickHwDeckForRepaint(opts: {
  devices: LogicalDevice[];
  changedDeckIds: string[];
  connectedPath: string | null;
  hwGrid: { cols: number; rows: number } | null;
}): string | null {
  const byId = new Map(opts.devices.map((d) => [d.id, d]));
  const changed = opts.changedDeckIds
    .map((id) => byId.get(id))
    .filter((d): d is LogicalDevice => !!d && d.kind === 'deck');
  if (changed.length === 0) return null;
  if (opts.connectedPath) {
    const bound = changed.find((d) => d.hw_path === opts.connectedPath);
    if (bound) return bound.id;
  }
  if (opts.devices.some((d) => d.kind === 'deck' && d.hw_path)) return null;
  const sized = opts.hwGrid
    ? changed.filter((d) => {
        const s = resolveDeckSize(d);
        return s !== null && s.cols === opts.hwGrid!.cols && s.rows === opts.hwGrid!.rows;
      })
    : changed;
  return sized[0]?.id ?? null;
}
