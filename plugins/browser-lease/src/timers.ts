/** Timer bookkeeping, abort-aware sleeps, and an abort-aware async mutex. */
import { abortedError } from "./errors";

export interface TimerRegistry {
  readonly activeTimers: Set<ReturnType<typeof setTimeout>>;
  readonly wakeControllers: Set<AbortController>;
  /** Aborted by `disposeAll`, so pending waits settle instead of hanging. */
  readonly disposeController: AbortController;
  disposeAll(): void;
}

export function createTimerRegistry(): TimerRegistry {
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const wakeControllers = new Set<AbortController>();
  const disposeController = new AbortController();
  return {
    activeTimers,
    wakeControllers,
    disposeController,
    disposeAll() {
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers.clear();
      disposeController.abort();
      for (const controller of wakeControllers) controller.abort();
      wakeControllers.clear();
    },
  };
}

/**
 * One arm-or-settle timer used by both sleeps: it is tracked in the registry,
 * and every listed signal settles it early and removes its own listeners, so a
 * cleared timer never leaves a caller waiting.
 */
function sleepTracked(
  ms: number,
  signals: readonly (AbortSignal | undefined)[],
  registry: TimerRegistry,
): Promise<void> {
  // Disposal is a settle path too: arming a timer after `disposeAll` would
  // leave a live timeout nobody clears.
  if (signals.some((signal) => signal?.aborted === true)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      registry.activeTimers.delete(timer);
      for (const signal of signals) {
        signal?.removeEventListener("abort", finish);
      }
      resolve();
    };
    const timer = setTimeout(finish, ms);
    registry.activeTimers.add(timer);
    for (const signal of signals) {
      signal?.addEventListener("abort", finish, { once: true });
    }
  });
}

/**
 * Sleep that resolves early — and leaves no timer behind — when the service
 * signal, the wake controller or disposal aborts. A plain setTimeout here makes
 * BB report `degraded (service did not stop)` on reload.
 */
export async function sleepAbortable(
  ms: number,
  signal: AbortSignal,
  wakeController: AbortController,
  registry: TimerRegistry,
): Promise<void> {
  await sleepTracked(
    ms,
    [signal, wakeController.signal, registry.disposeController.signal],
    registry,
  );
}

/**
 * Abort-aware sleep for CDP polling and waits. The timer is tracked in the
 * registry and disposal is a settle path, so `onDispose` can neither leave a
 * pending timeout behind nor leave a caller waiting on a cleared timer.
 */
export async function sleepWithSignal(
  ms: number,
  signal: AbortSignal | undefined,
  registry: TimerRegistry,
): Promise<void> {
  await sleepTracked(ms, [signal, registry.disposeController.signal], registry);
}

export interface Mutex {
  <T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/**
 * Serializes state-mutating lease operations behind one promise chain. An
 * optional signal lets a queued caller give up while it waits (a stalled CLI
 * request or a stopping `lease-renew` must not queue behind a 35s CDP op), and
 * its slot then skips `fn` instead of running for an abandoned caller.
 */
export function createMutex(): Mutex {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted === true) return Promise.reject(abortedError());

    let removeAbort = (): void => undefined;
    const abortPromise =
      signal === undefined
        ? null
        : new Promise<never>((_resolve, reject) => {
            const onAbort = (): void => reject(abortedError());
            removeAbort = () => signal.removeEventListener("abort", onAbort);
            signal.addEventListener("abort", onAbort, { once: true });
          });

    const start = async (): Promise<T> => {
      removeAbort();
      if (signal?.aborted === true) throw abortedError();
      return await fn();
    };
    const run = tail.then(start, start);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return abortPromise === null ? run : Promise.race([run, abortPromise]);
  };
}
