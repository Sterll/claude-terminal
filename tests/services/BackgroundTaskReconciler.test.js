// BackgroundTaskReconciler — the backstop that keeps a background-task card
// from spinning forever when its end bookend never arrives.
//
// The subtlety under test is the race: the live-task set normally drops a task
// slightly *before* its bookend lands, so settling on absence alone would
// mislabel every normal completion. Timers are injected so the grace window is
// exercised deterministically rather than by waiting.

const { BackgroundTaskReconciler, DEFAULT_GRACE_MS } = require('../../src/renderer/services/BackgroundTaskReconciler');

/** Minimal controllable clock: run() fires everything scheduled so far. */
function makeClock() {
  let nextId = 1;
  const scheduled = new Map();
  return {
    setTimer: (fn, ms) => { const id = nextId++; scheduled.set(id, { fn, ms }); return id; },
    clearTimer: (id) => { scheduled.delete(id); },
    run: () => {
      const due = [...scheduled.values()];
      scheduled.clear();
      for (const { fn } of due) fn();
    },
    pendingCount: () => scheduled.size,
    lastDelay: () => [...scheduled.values()].pop()?.ms,
  };
}

function makeReconciler(overrides = {}) {
  const clock = makeClock();
  const settled = [];
  const reconciler = new BackgroundTaskReconciler({
    onSettle: (id) => settled.push(id),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...overrides,
  });
  return { reconciler, clock, settled };
}

describe('sync', () => {
  test('settles a running task that vanished from the live set', () => {
    const { reconciler, clock, settled } = makeReconciler();

    reconciler.sync([], ['task-1']);
    expect(settled).toEqual([]); // not before the grace window

    clock.run();
    expect(settled).toEqual(['task-1']);
  });

  test('leaves a task alone while it is still in the live set', () => {
    const { reconciler, clock, settled } = makeReconciler();

    reconciler.sync(['task-1'], ['task-1']);
    clock.run();

    expect(settled).toEqual([]);
  });

  test('does not stack timers when the same absence repeats', () => {
    const { reconciler, clock } = makeReconciler();

    reconciler.sync([], ['task-1']);
    reconciler.sync([], ['task-1']);
    reconciler.sync([], ['task-1']);

    // Membership changes are frequent; one backstop per task, not one per event.
    expect(clock.pendingCount()).toBe(1);
  });

  test('cancels the backstop when a task returns to the live set', () => {
    const { reconciler, clock, settled } = makeReconciler();

    reconciler.sync([], ['task-1']);
    expect(reconciler.isPending('task-1')).toBe(true);

    reconciler.sync(['task-1'], ['task-1']);
    expect(reconciler.isPending('task-1')).toBe(false);

    clock.run();
    expect(settled).toEqual([]);
  });

  test('handles several tasks independently', () => {
    const { reconciler, clock, settled } = makeReconciler();

    reconciler.sync(['task-2'], ['task-1', 'task-2', 'task-3']);
    clock.run();

    expect(settled.sort()).toEqual(['task-1', 'task-3']);
  });

  test('ignores empty ids rather than scheduling for them', () => {
    const { reconciler, clock } = makeReconciler();

    reconciler.sync([], ['', null, undefined]);

    expect(clock.pendingCount()).toBe(0);
  });

  test('accepts a Set as the live collection', () => {
    const { reconciler, clock, settled } = makeReconciler();

    reconciler.sync(new Set(['task-1']), ['task-1']);
    clock.run();

    expect(settled).toEqual([]);
  });

  test('tolerates missing collections', () => {
    const { reconciler, clock } = makeReconciler();

    expect(() => reconciler.sync(null, null)).not.toThrow();
    expect(clock.pendingCount()).toBe(0);
  });

  test('uses the default grace window unless told otherwise', () => {
    const { reconciler, clock } = makeReconciler();
    reconciler.sync([], ['task-1']);
    expect(clock.lastDelay()).toBe(DEFAULT_GRACE_MS);
  });
});

describe('cancel', () => {
  test('a bookend arriving inside the window wins the race', () => {
    const { reconciler, clock, settled } = makeReconciler();

    // The set drops the task first — the normal ordering.
    reconciler.sync([], ['task-1']);
    // Then its bookend lands and the caller settles it for real.
    reconciler.cancel('task-1');
    clock.run();

    // The backstop must not fire, or it would overwrite the real outcome.
    expect(settled).toEqual([]);
  });

  test('is a no-op for an unknown task', () => {
    const { reconciler } = makeReconciler();
    expect(() => reconciler.cancel('never-seen')).not.toThrow();
  });
});

describe('dispose', () => {
  test('drops every pending backstop', () => {
    const { reconciler, clock, settled } = makeReconciler();

    reconciler.sync([], ['task-1', 'task-2']);
    reconciler.dispose();
    clock.run();

    // A closed tab must not settle cards that no longer exist.
    expect(settled).toEqual([]);
    expect(clock.pendingCount()).toBe(0);
  });
});

describe('resumeReasonOf', () => {
  const { resumeReasonOf, RESUME_REASON_TIPS } = require('../../src/renderer/services/BackgroundTaskReconciler');

  test('answers the two reasons a resumed CLI closes a task with', () => {
    expect(resumeReasonOf({ reason: 'worker_restart' })).toBe('worker_restart');
    expect(resumeReasonOf({ reason: 'unfinished_at_resume' })).toBe('unfinished_at_resume');
  });

  test('is null for an ordinary end, an older CLI and an unknown reason', () => {
    // An unknown future reason must not get a tooltip that does not describe it.
    expect(resumeReasonOf({ status: 'completed' })).toBeNull();
    expect(resumeReasonOf({ reason: null })).toBeNull();
    expect(resumeReasonOf({ reason: 'something_new' })).toBeNull();
    expect(resumeReasonOf({ reason: 'toString' })).toBeNull();
    expect(resumeReasonOf(null)).toBeNull();
  });

  test('every reason has a tooltip key', () => {
    for (const key of Object.values(RESUME_REASON_TIPS)) expect(key).toMatch(/^tasks\./);
  });
});

describe('durationOf', () => {
  const { durationOf } = require('../../src/renderer/services/BackgroundTaskReconciler');

  test('reads the forwarded payload and the raw SDK frame alike', () => {
    expect(durationOf({ durationMs: 1200 })).toBe(1200);
    expect(durationOf({ duration_ms: 0 })).toBe(0);
  });

  test('is null when the CLI said nothing usable', () => {
    expect(durationOf({})).toBeNull();
    expect(durationOf({ durationMs: null })).toBeNull();
    expect(durationOf({ durationMs: -5 })).toBeNull();
    expect(durationOf({ durationMs: Infinity })).toBeNull();
    expect(durationOf({ durationMs: '1200' })).toBeNull();
    expect(durationOf(undefined)).toBeNull();
  });
});

describe('a bookend closed at resume', () => {
  test('cancels the backstop like any other bookend', () => {
    // The caller cancels on every end bookend; one with a resume reason is the
    // CLI's word that the task is over, so the guess must not fire after it.
    const { reconciler, clock, settled } = makeReconciler();
    reconciler.sync([], ['task-1']);

    reconciler.cancel('task-1');
    clock.run();

    expect(settled).toEqual([]);
  });
});
