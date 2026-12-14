/**
 * A loaded libghostty-vt module as the pool sees it: `trap` is set once a call broke it for good, and `onTrap` is
 * called in that same call (engine.ts), so the pool takes the instance out before anything else can ask for a seat.
 */
export interface PooledModule {
  readonly trap: unknown;
  /** `never`: any module whose listener takes its own trap type fits; the pool's listener takes anything */
  onTrap: ((trap: never) => void) | null;
}

/** Terminals one WebAssembly instance carries: a trap or a full 4 GB memory then stops at most this many panes. */
export const TERMINALS_PER_ENGINE = 8;

export interface EngineLease<M> {
  readonly module: M;
  /** called once, after the call that trapped has unwound, when this lease's instance trapped; at once if it already had */
  onLost(listener: (trap: unknown) => void): void;
  /**
   * Gives the seat back; an instance with no seat taken is dropped, unless it is the one healthy spare. An engine's
   * dispose() frees outside its trap bookkeeping: a holder whose dispose threw a RuntimeError calls the module's
   * trapped() first, so the instance is not handed out again.
   */
  release(): void;
}

export interface EnginePoolOptions<M> {
  /** makes one fresh instance: the loader compiles the file once and instantiates it here */
  instantiate(): Promise<M>;
  capacity?: number;
  /** an instance's memory in bytes, for stats() */
  bytes?(module: M): number;
}

export interface InstanceStats {
  readonly terminals: number;
  readonly alone: boolean;
  readonly bytes: number;
  readonly lost: boolean;
}

interface Instance<M> {
  readonly loading: Promise<M>;
  readonly capacity: number;
  /** asked for with `alone`: no other seat ever lands on it, whatever the pool's capacity */
  readonly alone: boolean;
  module: M | null;
  lost: boolean;
  trap: unknown;
  readonly leases: Set<Lease<M>>;
}

interface Lease<M> {
  listeners: ((trap: unknown) => void)[];
  released: boolean;
}

/**
 * Hands out libghostty-vt instances to terminals, at most `capacity` on each. A trapped instance is never handed out
 * again: every lease on it hears `onLost`, its terminals restart by releasing and asking again, and it goes with its
 * last lease. `alone` gives an instance no other terminal joins: the pane that trapped, and the width probe.
 */
export class EnginePool<M extends PooledModule> {
  private readonly instances: Instance<M>[] = [];
  private readonly capacity: number;

  constructor(private readonly options: EnginePoolOptions<M>) {
    this.capacity = options.capacity ?? TERMINALS_PER_ENGINE;
  }

  stats(): InstanceStats[] {
    return this.instances.map((each) => ({
      terminals: each.leases.size, alone: each.alone, lost: each.lost,
      bytes: each.module && this.options.bytes ? this.options.bytes(each.module) : 0,
    }));
  }

  async acquire({ alone = false }: { alone?: boolean } = {}): Promise<EngineLease<M>> {
    const instance = alone ? this.start(1, true) : this.fullestWithRoom() ?? this.start(this.capacity, false);
    // the seat is taken before any await, so terminals opened in one tick fill one instance before the next starts
    const lease: Lease<M> = { listeners: [], released: false };
    instance.leases.add(lease);
    let module: M;
    try {
      module = await instance.loading;
    } catch (error) {
      this.drop(instance);
      throw error;
    }
    if (instance.lost || module.trap) {
      this.leave(instance, lease);
      return this.acquire({ alone });
    }
    return {
      module,
      onLost: (listener) => {
        // a lease that subscribes after its instance was lost still hears it, once, as long as it is held
        if (instance.lost) queueMicrotask(() => { if (!lease.released) tell(listener, instance.trap); });
        else lease.listeners.push(listener);
      },
      release: () => { this.leave(instance, lease); },
    };
  }

  private fullestWithRoom(): Instance<M> | undefined {
    let best: Instance<M> | undefined;
    for (const each of this.instances) {
      if (each.lost || each.alone || each.leases.size >= each.capacity) continue;
      if (!best || each.leases.size > best.leases.size) best = each;
    }
    return best;
  }

  private start(capacity: number, alone: boolean): Instance<M> {
    const instance: Instance<M> = { loading: this.options.instantiate(), capacity, alone, module: null, lost: false, trap: null, leases: new Set() };
    instance.loading.then((module) => {
      instance.module = module;
      if (module.trap) {
        instance.lost = true;
        instance.trap = module.trap;
      } else {
        const watched: PooledModule = module;
        watched.onTrap = (trap: unknown) => this.lose(instance, trap);
      }
    }, () => {});
    this.instances.push(instance);
    return instance;
  }

  private lose(instance: Instance<M>, trap: unknown): void {
    if (instance.lost) return;
    instance.lost = true;
    instance.trap = trap;
    // told after the trapping call unwinds, so the terminal that made it sees its own RuntimeError first
    queueMicrotask(() => {
      for (const lease of [...instance.leases]) {
        // a listener that gave the seat back (its terminal restarted) ends what that lease hears
        for (const listener of lease.listeners.splice(0)) if (!lease.released) tell(listener, trap);
      }
    });
  }

  private leave(instance: Instance<M>, lease: Lease<M>): void {
    if (lease.released) return;
    lease.released = true;
    instance.leases.delete(lease);
    if (instance.leases.size > 0) return;
    const spare = instance.module !== null && !instance.lost && !instance.alone
      && !this.instances.some((each) => each !== instance && each.module !== null && !each.lost && !each.alone);
    if (!spare) this.drop(instance);
  }

  private drop(instance: Instance<M>): void {
    const at = this.instances.indexOf(instance);
    if (at >= 0) this.instances.splice(at, 1);
  }
}

/** one listener's throw must not keep the other terminals from hearing the loss: it is reported on its own */
function tell(listener: (trap: unknown) => void, trap: unknown): void {
  try {
    listener(trap);
  } catch (error) {
    reportError(error);
  }
}
