import { describe, expect, it } from 'vitest';
import { createDwellTracker, hitTestElements } from '../src/canvas/dwellTracker.js';

describe('dwellTracker', () => {
  const elements = [
    { id: 'outer', type: 'rectangle', x: 100, y: 100, width: 300, height: 200, isDeleted: false },
    { id: 'inner', type: 'rectangle', x: 150, y: 150, width: 80, height: 60, isDeleted: false },
  ];

  it('hit-tests with 8px padding and picks the smallest element when nested', () => {
    expect(hitTestElements(94, 105, elements)).toBe('outer');
    expect(hitTestElements(160, 160, elements)).toBe('inner');
    expect(hitTestElements(10, 10, elements)).toBeNull();
  });

  it('samples at ~15Hz, emits dwell >= 500ms, ignores < 500ms, and flags >= 8s hesitation', () => {
    const tracker = createDwellTracker({
      sampleIntervalMs: 66,
      minDwellMs: 500,
      hesitationMs: 8000,
    });

    const r1 = tracker.onPointerUpdate({ x: 160, y: 160, elements, t: 0 });
    expect(r1.sampled).toBe(true);
    expect(r1.emitted).toBeNull();

    const throttled = tracker.onPointerUpdate({ x: 160, y: 160, elements, t: 20 });
    expect(throttled.sampled).toBe(false);

    const r2 = tracker.onPointerUpdate({ x: 110, y: 110, elements, t: 300 });
    expect(r2.sampled).toBe(true);
    expect(r2.emitted).toBeNull();

    const r3 = tracker.onPointerUpdate({ x: 10, y: 10, elements, t: 950 });
    expect(r3.emitted).toEqual({
      type: 'cursor_dwell',
      elementId: 'outer',
      x: 110,
      y: 110,
      startT: 300,
      endT: 950,
    });

    const r4 = tracker.onPointerUpdate({ x: 12, y: 12, elements, t: 9050 });
    expect(r4.emitted).toEqual({
      type: 'cursor_dwell',
      elementId: null,
      x: 12,
      y: 12,
      startT: 950,
      endT: 9050,
    });
    expect(r4.active.isHesitation).toBe(true);
  });

  it('uses point-to-segment distance for diagonal arrows instead of bounding box', () => {
    const diagonalArrow = [
      {
        id: 'diag',
        type: 'arrow',
        x: 0,
        y: 0,
        width: 200,
        height: 200,
        points: [
          [0, 0],
          [200, 200],
        ],
        isDeleted: false,
      },
    ];

    expect(hitTestElements(100, 102, diagonalArrow)).toBe('diag');
    expect(hitTestElements(180, 20, diagonalArrow)).toBeNull();
  });

  it('suppresses dwell during text editing and after notifyActivity cooldown, defaulting hesitation to 20s', () => {
    let editing = true;
    const tracker = createDwellTracker({
      sampleIntervalMs: 50,
      minDwellMs: 500,
      activityCooldownMs: 4000,
      isTextEditing: () => editing,
    });

    // Stationary pointer while .excalidraw-wysiwyg / text editing is active -> suppressed
    tracker.onPointerUpdate({ x: 160, y: 160, elements, t: 0 });
    const duringEdit = tracker.onPointerUpdate({ x: 160, y: 160, elements, t: 25000 });
    expect(duringEdit.suppressed).toBe(true);
    expect(duringEdit.emitted).toBeNull();

    // Stop text editing, trigger recent onChange activity -> suppressed for cooldown
    editing = false;
    tracker.notifyActivity(25100);
    const duringCooldown = tracker.onPointerUpdate({ x: 160, y: 160, elements, t: 27000 });
    expect(duringCooldown.suppressed).toBe(true);
    expect(duringCooldown.emitted).toBeNull();

    // After cooldown expires, dwell starts fresh and requires >= 20s for hesitation
    tracker.onPointerUpdate({ x: 160, y: 160, elements, t: 30000 });
    const at10s = tracker.onPointerUpdate({ x: 160, y: 160, elements, t: 40000 });
    expect(at10s.emitted).toBeNull();
    expect(at10s.active.isHesitation).toBe(false);

    const at20s = tracker.onPointerUpdate({ x: 160, y: 160, elements, t: 50500 });
    expect(at20s.emitted?.elementId).toBe('inner');
    expect(at20s.active.isHesitation).toBe(true);
  });
});
