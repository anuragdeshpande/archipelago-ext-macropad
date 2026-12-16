/**
 * i18n para acciones y campos de plugins (daemon).
 *
 * Cada acción puede declarar:
 *   i18n: { es: { name, description }, en: { name, description } }
 *
 * Cada propiedad de schema puede declarar:
 *   i18n: { es: { title, description, placeholder, options: { value: label } },
 *           en: { title, description, placeholder, options: { value: label } } }
 * Cada opción: { value, label, i18n: { es: { label }, en: { label } } }
 * Cada variable: { name, label, i18n: { es: { label }, en: { label } } }
 * Cada state: { value, label, i18n: { es: { label }, en: { label } } }
 * Cada manifiesto: i18n: { es: { name, description, instructions },
 *                          en: { name, description, instructions } }
 *
 * `ensure*` garantiza los dicts en tiempo de carga: si falta (plugins
 * externos/Elgato/antiguos), se deriva de los valores actuales.
 * La web elige según locale con fallback en → valor actual
 * (ver web/src/composables/usePluginLocale.ts).
 */

export const SUPPORTED_PLUGIN_LOCALES = ['en', 'es'] as const;
export type PluginLocale = (typeof SUPPORTED_PLUGIN_LOCALES)[number];
export const DEFAULT_PLUGIN_LOCALE: PluginLocale = 'en';

export type I18nDict = Record<string, Record<string, unknown>>;

interface LocalizableEntry {
  name?: unknown;
  description?: unknown;
  title?: unknown;
  label?: unknown;
  placeholder?: unknown;
  instructions?: unknown;
  i18n?: unknown;
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function langSubDict(entry: { i18n?: unknown }, lang: string): Record<string, unknown> | undefined {
  const dict = entry.i18n as Record<string, unknown> | undefined;
  if (!dict || typeof dict !== 'object') return undefined;
  const hit = dict[lang];
  if (!hit || typeof hit !== 'object') return undefined;
  return hit as Record<string, unknown>;
}

/** Resuelve un campo genérico: locale → en → valor actual. */
export function localizeTextValue(
  entry: LocalizableEntry | null | undefined,
  field: string,
  locale: string,
  fallback = ''
): string {
  if (!entry) return fallback;
  const loc = langSubDict(entry, locale)?.[field];
  if (typeof loc === 'string' && loc) return loc;
  if (locale !== 'en') {
    const en = langSubDict(entry, 'en')?.[field];
    if (typeof en === 'string' && en) return en;
  }
  const plain = (entry as Record<string, unknown>)[field];
  return asText(plain) ?? fallback;
}

/** Resuelve un campo localizable: locale → en → valor actual. */
export function localizeActionField(
  action: LocalizableEntry | null | undefined,
  field: 'name' | 'description',
  locale: string,
  fallback = ''
): string {
  return localizeTextValue(action, field, locale, fallback);
}

export function localizeActionName(
  action: LocalizableEntry | null | undefined,
  locale: string,
  fallback = ''
): string {
  return localizeActionField(action, 'name', locale, fallback);
}

export function localizeActionDescription(
  action: LocalizableEntry | null | undefined,
  locale: string,
  fallback = ''
): string {
  return localizeActionField(action, 'description', locale, fallback);
}

/** Label del dict propio de la opción (sin fallback a plano). */
export function localizeOwnOptionLabel(
  option: { label?: unknown; value?: unknown; i18n?: unknown } | null | undefined,
  locale: string
): string | undefined {
  if (!option || typeof option !== 'object') return undefined;
  const dict = (option as { i18n?: unknown }).i18n as Record<string, unknown> | undefined;
  if (!dict || typeof dict !== 'object') return undefined;
  const hit = (dict as Record<string, any>)[locale]?.label;
  if (typeof hit === 'string' && hit) return hit;
  if (locale !== 'en') {
    const en = (dict as Record<string, any>).en?.label;
    if (typeof en === 'string' && en) return en;
  }
  return undefined;
}

/** Localiza el label de una opción { value, label, i18n? }. */
export function localizeOptionLabel(
  option: { value?: unknown; label?: unknown; i18n?: unknown } | null | undefined,
  locale: string,
  fallback = ''
): string {
  if (!option) return fallback;
  return localizeOwnOptionLabel(option, locale) ?? asText(option.label) ?? asText(option.value) ?? fallback;
}

/** Localiza una lista de opciones sin mutarla. */
export function localizeOptions<T extends { value?: unknown; label?: unknown; i18n?: unknown }>(
  options: T[] | null | undefined,
  locale: string
): Array<T & { label: string }> {
  if (!Array.isArray(options)) return [];
  return options.map((o) => ({ ...o, label: localizeOptionLabel(o, locale, String((o as any)?.label ?? (o as any)?.value ?? '')) }));
}

/** Resuelve el label localizado de una opción dentro del dict de su propiedad. */
function optionLabelFromPropDict(
  prop: { i18n?: unknown },
  value: unknown,
  locale: string
): string | undefined {
  const dict = (prop.i18n ?? {}) as Record<string, unknown>;
  for (const lang of [locale, ...(locale === 'en' ? [] : ['en'])]) {
    const sub = dict[lang] as Record<string, unknown> | undefined;
    if (!sub || typeof sub !== 'object') continue;
    const opts = sub.options as unknown;
    if (Array.isArray(opts)) {
      const hit = (opts as Array<{ value?: unknown; label?: unknown }>).find((o) => String(o?.value) === String(value));
      if (hit && typeof hit.label === 'string' && hit.label) return hit.label;
    } else if (opts && typeof opts === 'object') {
      const hit = (opts as Record<string, unknown>)[String(value)];
      if (typeof hit === 'string' && hit) return hit;
    }
  }
  return undefined;
}

export interface LocalizedSchemaProperty {
  title: string;
  description: string;
  placeholder: string;
  options: Array<{ value: any; label: string }>;
}

/**
 * Localiza una propiedad de schema (title → description → placeholder →
 * options labels). Fallback por campo: locale → en → valor plano.
 */
export function localizeSchemaProperty(
  prop: Record<string, any> | null | undefined,
  locale: string
): LocalizedSchemaProperty {
  if (!prop || typeof prop !== 'object') return { title: '', description: '', placeholder: '', options: [] };
  const entry = prop as LocalizableEntry & { ui?: any };
  const title = localizeTextValue(entry, 'title', locale, asText(prop.title) ?? '');
  const description = localizeTextValue(entry, 'description', locale, asText(prop.description) ?? '');
  const uiPlaceholder = asText((prop.ui ?? {})?.placeholder) ?? '';
  const dictPlaceholder = ['placeholder'].map(() => localizeTextValue(entry, 'placeholder', locale, '')).pop() ?? '';
  const placeholder = dictPlaceholder || uiPlaceholder;
  const rawOptions: Array<{ value: any; label: string; i18n?: unknown }> = Array.isArray(prop.ui?.options)
    ? prop.ui.options
    : [];
  const options = rawOptions.map((o) => {
    // Prioridad: dict propio de la opción → dict options de la prop →
    // etiqueta plana → value. (El plano NO puede ir antes del dict de la
    // prop: ocultaría la traducción del idioma efectivo.)
    const own = localizeOwnOptionLabel(o, locale);
    if (own) return { value: o.value, label: own };
    const fromProp = optionLabelFromPropDict(prop, o.value, locale);
    if (fromProp) return { value: o.value, label: fromProp };
    return { value: o.value, label: String(o.label ?? o.value) };
  });
  return { title, description, placeholder, options };
}

/** Localiza el label de un state/variable ({ label, i18n? }). */
export function localizeLabeledItem(
  item: { label?: unknown; name?: unknown; value?: unknown; i18n?: unknown } | null | undefined,
  locale: string,
  fallback = ''
): string {
  if (!item) return fallback;
  const hit = localizeTextValue(item as LocalizableEntry, 'label', locale, '');
  if (hit) return hit;
  return asText(item.label) ?? fallback;
}

/** Localiza un manifiesto completo (copia profunda localizada). */
export function localizeManifest<T>(manifest: T, locale: string): T {
  const m = manifest as unknown as Record<string, any>;
  if (!m || typeof m !== 'object') return manifest;
  const out: Record<string, any> = { ...m };
  out.name = localizeTextValue(m as LocalizableEntry, 'name', locale, asText(m.name) ?? '');
  out.description = localizeTextValue(m as LocalizableEntry, 'description', locale, asText(m.description) ?? '');
  if (typeof m.instructions === 'string') {
    out.instructions = localizeTextValue(m as LocalizableEntry, 'instructions', locale, m.instructions);
  }
  if (m.settingsSchema && typeof m.settingsSchema === 'object') {
    out.settingsSchema = localizeSchema(m.settingsSchema, locale);
  }
  if (Array.isArray(m.actions)) {
    out.actions = m.actions.map((a: any) => localizeAction(a, locale));
  }
  return out as T;
}

/** Localiza un schema de ajustes/propiedades (copia localizada). */
export function localizeSettingsSchema<T>(schema: T, locale: string): T {
  return localizeSchema(schema, locale) as T;
}

function localizeSchema(schema: any, locale: string): any {
  if (!schema || typeof schema !== 'object' || !schema.properties) return schema;
  const properties: Record<string, any> = {};
  for (const [key, prop] of Object.entries(schema.properties as Record<string, any>)) {
    const loc = localizeSchemaProperty(prop, locale);
    const ui = { ...(prop.ui ?? {}) };
    if (loc.placeholder) ui.placeholder = loc.placeholder;
    if (Array.isArray(prop.ui?.options)) ui.options = loc.options;
    properties[key] = { ...prop, title: loc.title || prop.title, description: loc.description || prop.description, ui };
  }
  return { ...schema, properties };
}

/**
 * Localiza un bundle de ajustes de plugin (copia): schema + instructions.
 * Fallback por campo: locale → en → valor plano. Sin locale válido se
 * devuelve el bundle intacto (compatibilidad).
 */
export function localizeSettingsBundle<T extends { schema?: any; instructions?: any }>(
  bundle: T,
  locale?: string | null
): T {
  if (!bundle || typeof bundle !== 'object') return bundle;
  if (locale !== 'es' && locale !== 'en') return bundle;
  const out: Record<string, any> = { ...(bundle as object) };
  if ((bundle as any).schema) out.schema = localizeSettingsSchema((bundle as any).schema, locale);
  if (typeof (bundle as any).instructions === 'string') {
    out.instructions = localizeTextValue(
      { instructions: (bundle as any).instructions } as any,
      'instructions',
      locale,
      (bundle as any).instructions
    );
    // El bundle plano no trae dict i18n de manifiesto: si el schema trae
    // dict, las instrucciones ya vendrían localizadas por el llamante.
    // Aquí solo se garantiza el fallback (sin dict → valor plano).
  }
  return out as T;
}

/** Localiza una acción completa (copia): nombre, descripción, schema,
 *  states y variables. Fallback por campo: locale → en → valor plano. */
export function localizePluginAction<T>(action: T, locale: string): T {
  return localizeAction(action, locale) as T;
}

function localizeAction(action: any, locale: string): any {
  if (!action || typeof action !== 'object') return action;
  const out: Record<string, any> = { ...action };
  out.name = localizeActionName(action, locale, asText(action.name) ?? '');
  out.description = localizeActionDescription(action, locale, asText(action.description) ?? '');
  if (action.schema) out.schema = localizeSchema(action.schema, locale);
  if (Array.isArray(action.states)) {
    out.states = action.states.map((s: any) => ({ ...s, label: localizeLabeledItem(s, locale, asText(s?.label) ?? String(s?.value ?? '')) }));
  }
  if (Array.isArray(action.variables)) {
    out.variables = action.variables.map((v: any) => ({ ...v, label: localizeLabeledItem(v, locale, asText(v?.label) ?? String(v?.name ?? '')) }));
  }
  return out;
}

/** Normaliza el dict i18n de una opción. */
function ensureOptionI18n<T>(option: T): T {
  if (!option || typeof option !== 'object') return option;
  const o = option as unknown as { value?: unknown; label?: unknown; i18n?: unknown };
  const label = asText(o.label) ?? asText(o.value) ?? '';
  const existing = (o.i18n ?? {}) as Record<string, unknown>;
  const es = { ...((existing.es ?? {}) as object) };
  const en = { ...((existing.en ?? {}) as object) };
  if (label && !(es as any).label) (es as any).label = label;
  if (label && !(en as any).label) (en as any).label = label;
  if (Object.keys(existing).length > 0 && (existing as any).es && (existing as any).en) return option;
  return { ...(option as object), i18n: { ...existing, es, en } } as T;
}

function optionsI18nRecord(options: Array<{ value?: unknown; label?: unknown; i18n?: unknown }>): Record<string, string> {
  const rec: Record<string, string> = {};
  for (const o of options) {
    const label = asText(o.label) ?? asText(o.value) ?? '';
    if (label) rec[String(o.value)] = label;
  }
  return rec;
}

/**
 * Normaliza el dict i18n de una propiedad de schema (no muta la original).
 * Cubre title/description/placeholder + labels de options.
 */
export function ensureSchemaPropertyI18n<T>(prop: T): T {
  if (!prop || typeof prop !== 'object') return prop;
  const p = prop as unknown as Record<string, any> & { i18n?: unknown; ui?: any };
  const title = asText(p.title) ?? '';
  const description = asText(p.description) ?? '';
  const placeholder = asText(p.ui?.placeholder) ?? '';
  const rawOptions: Array<{ value?: unknown; label?: unknown; i18n?: unknown }> = Array.isArray(p.ui?.options) ? p.ui.options : [];
  const existing = (p.i18n ?? {}) as Record<string, any>;
  const esSub = { ...((existing.es ?? {}) as object) } as Record<string, any>;
  const enSub = { ...((existing.en ?? {}) as object) } as Record<string, any>;
  if (title && !asText(esSub.title)) esSub.title = title;
  if (title && !asText(enSub.title)) enSub.title = title;
  if (description && !asText(esSub.description)) esSub.description = description;
  if (description && !asText(enSub.description)) enSub.description = description;
  if (placeholder && !asText(esSub.placeholder)) esSub.placeholder = placeholder;
  if (placeholder && !asText(enSub.placeholder)) enSub.placeholder = placeholder;
  if (rawOptions.length) {
    const rec = optionsI18nRecord(rawOptions);
    if (!(esSub.options && typeof esSub.options === 'object' && Object.keys(esSub.options as object).length)) esSub.options = { ...rec };
    if (!(enSub.options && typeof enSub.options === 'object' && Object.keys(enSub.options as object).length)) enSub.options = { ...rec };
  }
  const ui = p.ui && Array.isArray(p.ui.options)
    ? { ...p.ui, options: p.ui.options.map((o: any) => ensureOptionI18n(o)) }
    : p.ui;
  if (Object.keys(existing).length > 0 && (existing as any).es && (existing as any).en && ui === p.ui) return prop;
  return { ...(prop as object), ...(ui !== p.ui ? { ui } : {}), i18n: { ...existing, es: esSub, en: enSub } } as T;
}

function ensureLabeledI18n<T>(item: T, fallbackKey: 'label'): T {
  if (!item || typeof item !== 'object') return item;
  const o = item as unknown as Record<string, any>;
  const label = asText(o[fallbackKey]) ?? '';
  const existing = (o.i18n ?? {}) as Record<string, unknown>;
  const es = { ...((existing.es ?? {}) as object) };
  const en = { ...((existing.en ?? {}) as object) };
  if (label && !(es as any).label) (es as any).label = label;
  if (label && !(en as any).label) (en as any).label = label;
  if (Object.keys(existing).length > 0 && (existing as any).es && (existing as any).en) return item;
  return { ...(item as object), i18n: { ...existing, es, en } } as T;
}

/**
 * Devuelve la acción con `i18n` garantizado (no muta la original).
 * Sin dict explícito: es/en = valores actuales (EN temporal = ES).
 * Además normaliza sub-dicts de schema, options, variables y states.
 */
export function ensureActionI18n<T>(action: T): T {
  if (!action || typeof action !== 'object') return action;
  const entry = action as unknown as LocalizableEntry & { schema?: any; states?: any[]; variables?: any[] };
  const existing = (entry.i18n ?? {}) as Record<string, unknown>;
  const name = asText(entry.name) ?? '';
  const description = asText(entry.description) ?? '';
  const es = { ...(langSubDict(entry, 'es') ?? {}), ...(name && !langSubDict(entry, 'es')?.name ? { name } : {}), ...(description && !langSubDict(entry, 'es')?.description ? { description } : {}) };
  const en = { ...(langSubDict(entry, 'en') ?? {}), ...(name && !langSubDict(entry, 'en')?.name ? { name } : {}), ...(description && !langSubDict(entry, 'en')?.description ? { description } : {}) };
  let out: Record<string, any> = { ...(action as object) };
  const hasBoth = Object.keys(existing).length > 0 && (existing as any).es && (existing as any).en;
  out.i18n = hasBoth ? existing : { ...existing, es, en };
  if (entry.schema && typeof entry.schema === 'object' && (entry.schema as any).properties) {
    const props = (entry.schema as any).properties as Record<string, any>;
    const next: Record<string, any> = {};
    for (const [k, v] of Object.entries(props)) next[k] = ensureSchemaPropertyI18n(v);
    out.schema = { ...(entry.schema as object), properties: next };
  }
  if (Array.isArray(entry.states)) out.states = entry.states.map((s) => ensureLabeledI18n(s, 'label'));
  if (Array.isArray(entry.variables)) out.variables = entry.variables.map((v) => ensureLabeledI18n(v, 'label'));
  return out as T;
}

/** Normaliza settingsSchema (propiedades con i18n garantizado). */
export function ensureSettingsSchemaI18n<T>(schema: T): T {
  if (!schema || typeof schema !== 'object') return schema;
  const s = schema as unknown as { properties?: Record<string, any> };
  if (!s.properties) return schema;
  const next: Record<string, any> = {};
  for (const [k, v] of Object.entries(s.properties)) next[k] = ensureSchemaPropertyI18n(v);
  return { ...(schema as object), properties: next } as T;
}

/** Normaliza manifiesto + acciones + settingsSchema (no muta el original). */
export function withManifestI18n<T>(manifest: T): T {
  const m = manifest as unknown as Record<string, any> & { i18n?: unknown };
  if (!m || typeof m !== 'object') return manifest;
  const out: Record<string, any> = { ...(manifest as object) };
  const name = asText(m.name) ?? '';
  const description = asText(m.description) ?? '';
  const instructions = asText(m.instructions) ?? '';
  const existing = (m.i18n ?? {}) as Record<string, any>;
  const es = { ...((existing.es ?? {}) as object) } as Record<string, any>;
  const en = { ...((existing.en ?? {}) as object) } as Record<string, any>;
  if (name && !asText(es.name)) es.name = name;
  if (name && !asText(en.name)) en.name = name;
  if (description && !asText(es.description)) es.description = description;
  if (description && !asText(en.description)) en.description = description;
  if (instructions && !asText(es.instructions)) es.instructions = instructions;
  if (instructions && !asText(en.instructions)) en.instructions = instructions;
  if (Object.keys(es).length || Object.keys(en).length || Object.keys(existing).length) {
    out.i18n = { ...existing };
    if (Object.keys(es).length) out.i18n.es = es;
    if (Object.keys(en).length) out.i18n.en = en;
  }
  if (Array.isArray(m.actions)) out.actions = (m.actions as unknown[]).map((a) => ensureActionI18n(a));
  if (m.settingsSchema) out.settingsSchema = ensureSettingsSchemaI18n(m.settingsSchema);
  return out as T;
}

/** Alias inglés para compatibilidad. */
export const ensureManifestI18n = withManifestI18n;
