/**
 * press-tracker.ts — Lógica compartida down/up → short/long/double.
 *
 * Extraído del StreamDeck HW driver (`hw-driver/streamdeck-driver.ts`) para
 * reutilizarlo en el keypad-manager (teclas de numpads/macropads externos):
 * misma semántica sin depender del HW Elgato.
 *
 * Reglas (idénticas al driver original):
 * - Al soltar antes del umbral `longMs` → `short`, salvo que la tecla
 *   distinga `double`: entonces el short se retrasa `doubleGapMs` por si
 *   viene la segunda pulsación.
 * - Dos `up` con gap ≤ `doubleGapMs` (y la tecla con trigger `double`) →
 *   `double` (cancela el short pendiente de la primera).
 * - Si la tecla sigue pulsada al cumplirse `longMs` → `long` (el `up`
 *   posterior no dispara nada más).
 *
 * El tracker posee los timers (inyectables para tests); el llamador decide
 * `hasDouble` por tecla y recibe cada disparo por `onFire`.
 */

export type PressOutcome = 'short' | 'long' | 'double';

export interface PressTrackerOptions {
  /** Umbral de pulsación larga en ms (por defecto 500). */
  longMs?: number;
  /** Ventana de doble pulsación en ms (por defecto 350). */
  doubleGapMs?: number;
  /** Reloj inyectable (tests). */
  now?: () => number;
  /** Planificador inyectable (tests con relojes falsos). */
  schedule?: (fn: () => void, ms: number) => unknown;
  /** Cancelador del planificador. */
  clearScheduled?: (t: unknown) => void;
}

export class PressTracker<K extends string | number = number> {
  private downAt = new Map<K, number>();
  private longTimers = new Map<K, unknown>();
  private longFired = new Set<K>();
  private pendingShort = new Map<K, unknown>();
  private lastUpAt = new Map<K, number>();

  longMs: number;
  doubleGapMs: number;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly clearScheduled: (t: unknown) => void;
  private readonly onFire: (key: K, type: PressOutcome) => void;
  private readonly hasDouble: (key: K) => boolean;

  constructor(
    fire: (key: K, type: PressOutcome) => void,
    hasDouble: (key: K) => boolean,
    opts?: PressTrackerOptions,
  ) {
    this.onFire = fire;
    this.hasDouble = hasDouble;
    this.longMs = opts?.longMs ?? 500;
    this.doubleGapMs = opts?.doubleGapMs ?? 350;
    this.now = opts?.now ?? Date.now;
    const rawSchedule = opts?.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    this.schedule = (fn, ms) => {
      const t = rawSchedule(fn, ms);
      try {
        if (t && typeof (t as any).unref === 'function') (t as any).unref();
      } catch { /* noop */ }
      return t;
    };
    this.clearScheduled = opts?.clearScheduled ?? ((t: unknown) => clearTimeout(t as any));
  }

  /** Tecla pulsada: cancela un short pendiente y arma el long. */
  down(key: K): void {
    this.downAt.set(key, this.now());
    this.longFired.delete(key);
    const pending = this.pendingShort.get(key);
    if (pending !== undefined) {
      try { this.clearScheduled(pending); } catch { /* noop */ }
      this.pendingShort.delete(key);
    }
    const ms = this.longMs;
    const timer = this.schedule(() => {
      this.longTimers.delete(key);
      if (this.downAt.get(key) === undefined) return; // ya se soltó
      this.longFired.add(key);
      this.onFire(key, 'long');
    }, ms);
    this.longTimers.set(key, timer);
  }

  /** Tecla soltada: resuelve short/double/nada según el estado. */
  up(key: K): void {
    const timer = this.longTimers.get(key);
    if (timer !== undefined) {
      try { this.clearScheduled(timer); } catch { /* noop */ }
      this.longTimers.delete(key);
    }
    this.downAt.delete(key);
    if (this.longFired.has(key)) {
      this.longFired.delete(key);
      return; // el long ya se disparó al cumplirse el umbral
    }
    const now = this.now();
    const lastUp = this.lastUpAt.get(key) ?? 0;
    this.lastUpAt.set(key, now);
    if (now - lastUp <= this.doubleGapMs && this.hasDouble(key)) {
      const pending = this.pendingShort.get(key);
      if (pending !== undefined) {
        try { this.clearScheduled(pending); } catch { /* noop */ }
        this.pendingShort.delete(key);
      }
      this.onFire(key, 'double');
      return;
    }
    if (this.hasDouble(key)) {
      const t = this.schedule(() => {
        this.pendingShort.delete(key);
        this.onFire(key, 'short');
      }, this.doubleGapMs);
      this.pendingShort.set(key, t);
      return;
    }
    this.onFire(key, 'short');
  }

  /** ¿Hay timers pendientes para esta tecla? (solo tests/diagnóstico). */
  hasPending(key: K): boolean {
    return this.longTimers.has(key) || this.pendingShort.has(key);
  }

  /** Limpia todo el estado (desconexión del dispositivo). */
  reset(): void {
    for (const t of [...this.longTimers.values(), ...this.pendingShort.values()]) {
      try { this.clearScheduled(t); } catch { /* noop */ }
    }
    this.longTimers.clear();
    this.pendingShort.clear();
    this.downAt.clear();
    this.longFired.clear();
  }
}
