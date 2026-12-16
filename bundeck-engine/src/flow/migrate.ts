/**
 * Migración de la configuración actual de teclas (KeyInspector/useKeyEngine)
 * a flujos equivalentes del daemon.
 *
 * Formato cliente (`button.data`):
 * - `actions`: lista de acciones base con `mode`:
 *   'seq' | 'par' | 'alt'. Es el espejo de `pressActions.click` (compat).
 * - `pressActions`: { click, double, triple, long } — listas por tipo de
 *   pulsación (Fase B). `click` equivale a `actions[]`.
 * - `rules`: [{ on, when: 'press'|'double'|'triple'|'long'|'load'|'timer'|'var',
 *   cond, then, else, every, vn }]
 * - Acciones locales `local.set-var` / `local.toggle-var` / `local.toast`.
 *
 * Reglas de equivalencia:
 * - press/click → pressType 'short'; long → 'long'; double/triple → igual.
 *   `touch-start`/`touch-end` son nuevos (sin equivalente heredado: solo
 *   reglas con ese `when` escrito a mano o creadas por la API).
 * - `mode: 'par'` → nodo parallel; `'alt'` → rotación persistente por tecla
 *   (solo 'short'; double/triple/long siempre seq/par).
 * - `local.toast` → nodo log (el daemon no tiene toasts).
 * - `load`/`timer`/`var` no se ejecutan en el press: van a automatizaciones
 *   con scope de botón (ver `syncButtonAutomations` en action-runner).
 */
import type { FlowNode, PressType } from './types';
import { legacyTriggerToPress } from './types';

export interface LegacyAction {
  id?: string;
  type: string;
  parameters?: Record<string, any>;
  delayMs?: number;
  timeout?: number;
  continueOnError?: boolean;
}

export interface LegacyRule {
  id?: string;
  on?: boolean;
  when?: string;
  /** Operación visible de la regla: 'if' (cond/then/else), 'wait-until',
   *  'loop' (count|while + then), 'try-catch' (then + else como catch). */
  op?: 'if' | 'wait-until' | 'loop' | 'try-catch';
  cond?: string;
  then?: LegacyAction[];
  else?: LegacyAction[];
  every?: number;
  vn?: string;
  /** wait-until: tiempo máximo de espera en ms (por defecto 10000). */
  timeoutMs?: number;
  /** loop: repeticiones (count) o condición while. */
  count?: number;
  while?: string;
  delayMs?: number;
}

/** Contenedores legacy ocultos del picker (ver multiaction/utility): se expanden a secuencia. */
const LEGACY_CONTAINER_TYPES = new Set(['multiaction.run-sequence', 'utility.macro']);

function containerNode(a: LegacyAction, type: string): FlowNode {
    const node: Extract<FlowNode, { kind: 'action' }> = { kind: 'action', type, parameters: a?.parameters ?? {} };
    if (typeof a?.delayMs === 'number') node.delayMs = a.delayMs;
    if (typeof a?.timeout === 'number') node.timeout = a.timeout;
    if (typeof a?.continueOnError === 'boolean') node.continueOnError = a.continueOnError;
    return node;
}

/**
 * Expande un contenedor legacy a `{kind:'sequence'}` con las mismas
 * garantías (orden, pausa previa por paso, stopOnError/continueOnError,
 * timeout por paso). Devuelve `null` si no es expandible (dry-run,
 * pasos inválidos o anidados): el llamante conserva el nodo contenedor
 * y el handler histórico lo ejecuta como antes.
 */
function expandLegacyContainer(a: LegacyAction, type: string): FlowNode | null {
    const p: any = a?.parameters ?? {};
    if (p?.dryRun === true) return null;
    const rawSteps: any[] | undefined = type === 'multiaction.run-sequence' ? p?.actions : p?.steps;
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) return null;
    const stopOnError = p?.stopOnError !== false;
    const nodes: FlowNode[] = [];
    for (const s of rawSteps) {
        const stepType = typeof s?.type === 'string' && s.type.length > 0
            ? s.type
            : (typeof s?.pluginId === 'string' && typeof s?.actionId === 'string'
                && s.pluginId.length > 0 && s.actionId.length > 0
                ? `${s.pluginId}.${s.actionId}`
                : '');
        if (!stepType || LEGACY_CONTAINER_TYPES.has(stepType)) return null;
        const node: Extract<FlowNode, { kind: 'action' }> = {
            kind: 'action',
            type: stepType,
            parameters: (s?.params ?? s?.parameters ?? {}) as Record<string, any>,
        };
        if (typeof s?.delayMs === 'number') node.delayMs = s.delayMs;
        if (typeof s?.timeout === 'number') node.timeout = s.timeout;
        if (s?.continueOnError === true || !stopOnError) node.continueOnError = true;
        nodes.push(node);
    }
    return { kind: 'sequence', nodes };
}

/** Convierte una acción heredada (incluidas `local.*`) a nodo de flujo. */
export function legacyActionToNode(a: LegacyAction): FlowNode {
  const type = String(a?.type ?? '');
  if (type === 'local.set-var') {
    return { kind: 'set-var', name: String(a?.parameters?.name ?? ''), expr: String(a?.parameters?.expr ?? '') };
  }
  if (type === 'local.toggle-var') {
    return { kind: 'toggle-var', name: String(a?.parameters?.name ?? '') };
  }
  if (type === 'local.toast') {
    return { kind: 'log', level: 'info', message: String(a?.parameters?.text ?? '(mensaje vacío)') };
  }
  if (LEGACY_CONTAINER_TYPES.has(type)) {
    return expandLegacyContainer(a, type) ?? containerNode(a, type);
  }
  const node: Extract<FlowNode, { kind: 'action' }> = { kind: 'action', type, parameters: a?.parameters ?? {} };
  if (typeof a?.delayMs === 'number') node.delayMs = a.delayMs;
  if (typeof a?.timeout === 'number') node.timeout = a.timeout;
  if (typeof a?.continueOnError === 'boolean') node.continueOnError = a.continueOnError;
  return node;
}

function ruleToNode(r: LegacyRule): FlowNode | null {
  if (!r || r.on === false) return null;
  // Filas apagadas (`enabled: false`): no se ejecutan en la pulsación real.
  const then = (r.then ?? []).filter((a) => (a as any)?.enabled !== false).map(legacyActionToNode);
  const els = (r.else ?? []).filter((a) => (a as any)?.enabled !== false).map(legacyActionToNode);
  const op = r.op ?? 'if';
  if (op === 'wait-until') {
    const cond = (r.cond ?? '').trim();
    if (!cond) return null;
    const timeoutMs = Number.isFinite(Number(r.timeoutMs)) ? Math.min(Math.max(0, Number(r.timeoutMs)), 120000) : 10000;
    if (!then.length && !els.length) return { kind: 'wait', ms: 0, until: cond, timeoutMs, pollMs: 100 };
    return { kind: 'sequence', nodes: [{ kind: 'wait', ms: 0, until: cond, timeoutMs, pollMs: 100 }, ...then] };
  }
  if (op === 'loop') {
    if (!then.length) return null;
    const delayMs = Number.isFinite(Number(r.delayMs)) ? Math.min(Math.max(0, Number(r.delayMs)), 60000) : 0;
    if (Number.isFinite(Number(r.count))) {
      return { kind: 'repeat', count: Math.min(Math.max(0, Math.floor(Number(r.count))), 1000), nodes: then, delayMs };
    }
    const whileCond = (r.while ?? r.cond ?? '').trim();
    if (!whileCond) return null;
    return { kind: 'repeat', while: whileCond, nodes: then, delayMs };
  }
  if (op === 'try-catch') {
    if (!then.length) return null;
    return { kind: 'try', try: then, catch: els };
  }
  const cond = (r.cond ?? '').trim();
  if (!cond) {
    if (!then.length && !els.length) return null;
    return { kind: 'sequence', nodes: then };
  }
  return { kind: 'if', cond, then, else: els };
}

/**
 * Construye los nodos de flujo para una pulsación concreta.
 * Devuelve también si la tecla tiene contenido ejecutable.
 *
 * Las listas directas salen de `pressActions[click|double|triple|long]`
 * (`actions[]` legacy = click); las reglas `when` del pressType se añaden
 * después, igual que en el cliente (useKeyEngine).
 */
export function buttonDataToNodes(data: any, pressType: PressType): { nodes: FlowNode[]; hasContent: boolean; mode: string } {
  const rawPa = data?.pressActions && typeof data.pressActions === 'object' ? data.pressActions : {};
  const shortActs: LegacyAction[] = Array.isArray(rawPa.click) && rawPa.click.length
    ? rawPa.click
    : (Array.isArray(data?.actions) ? data.actions : []);
  const kindActs: LegacyAction[] = pressType === 'short' ? shortActs
    : pressType === 'double' && Array.isArray(rawPa.double) ? rawPa.double
    : pressType === 'triple' && Array.isArray(rawPa.triple) ? rawPa.triple
    : pressType === 'long' && Array.isArray(rawPa.long) ? rawPa.long
    : pressType === 'touch-start' && (Array.isArray(rawPa['touch-start']) || Array.isArray((rawPa as any).touchStart) || Array.isArray((rawPa as any).press)) ? ((rawPa as any)['touch-start'] ?? (rawPa as any).touchStart ?? (rawPa as any).press)
    : pressType === 'touch-end' && (Array.isArray(rawPa['touch-end']) || Array.isArray((rawPa as any).touchEnd) || Array.isArray((rawPa as any).release)) ? ((rawPa as any)['touch-end'] ?? (rawPa as any).touchEnd ?? (rawPa as any).release)
    : [];
  const rules: LegacyRule[] = Array.isArray(data?.rules) ? data.rules : [];
  const mode = data?.mode ?? 'seq';
  const nodes: FlowNode[] = [];
  // Filas apagadas (`enabled: false`): no se ejecutan en la pulsación real.
  const isOn = (a: any): boolean => (a as any)?.enabled !== false;

  // Acciones base: solo pertenecen a su pressType (igual que el cliente).
  if (kindActs.length) {
    const onActs = kindActs.filter(isOn);
    if (mode === 'par') {
      nodes.push({ kind: 'parallel', branches: onActs.map((a) => [legacyActionToNode(a)]) });
    } else if (mode !== 'alt' || pressType !== 'short') {
      for (const a of onActs) nodes.push(legacyActionToNode(a));
    }
    // mode 'alt': lo resuelve el runner (rotación persistente) solo en
    // 'short'. Aquí no se expande; ver executeButtonFlow.
  }

  // Reglas cuyo `when` corresponde a este pressType.
  for (const r of rules) {
    if (!r || r.on === false) continue;
    const when = r.when ?? 'press';
    if (when === 'load' || when === 'timer' || when === 'var') continue; // -> automatizaciones
    const mapped = legacyTriggerToPress(when);
    // Alias de pulsación física para mantener pulsado (hold-to-mute):
    // 'touch-start'/'touchStart' y 'touch-end'/'touchEnd'/'release'.
    // OJO: 'press' a secas sigue significando click/short (compat legacy).
    const alias: PressType | null =
      when === 'touchStart' || when === 'touch-start' ? 'touch-start'
      : when === 'release' || when === 'touchEnd' || when === 'touch-end' ? 'touch-end'
      : null;
    const rulePress: PressType | null = mapped ?? alias ?? (when as PressType);
    if (rulePress !== pressType) continue;
    const n = ruleToNode(r);
    if (n) nodes.push(n);
  }

  const hasContent = nodes.length > 0 || (mode === 'alt' && pressType === 'short' && shortActs.length > 0);
  return { nodes, hasContent, mode };
}

/** Reglas de botón que deben convertirse en automatizaciones (load/timer/var). */
export function buttonDataToAutomations(data: any, scope: { buttonId: string; pageId?: string; position?: number }): Array<{ when: string; node: FlowNode; everySec?: number; varName?: string }> {
  const out: Array<{ when: string; node: FlowNode; everySec?: number; varName?: string }> = [];
  const rules: LegacyRule[] = Array.isArray(data?.rules) ? data.rules : [];
  for (const r of rules) {
    if (!r || r.on === false) continue;
    if (r.when !== 'load' && r.when !== 'timer' && r.when !== 'var') continue;
    const n = ruleToNode(r);
    if (!n) continue;
    if (r.when === 'timer') out.push({ when: 'timer', node: n, everySec: Math.max(1, Math.round(Number(r.every) || 5)) });
    else if (r.when === 'var' && r.vn) out.push({ when: 'var', node: n, varName: r.vn });
    else if (r.when === 'load') out.push({ when: 'load', node: n });
  }
  return out;
}

/** ¿La tecla tiene reglas/acciones para un pressType (para el driver HW)? */
export function buttonHasTrigger(data: any, pressType: PressType): boolean {
  const { hasContent } = buttonDataToNodes(data, pressType);
  return hasContent;
}
