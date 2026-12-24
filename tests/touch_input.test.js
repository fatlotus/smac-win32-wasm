import assert from 'node:assert/strict';
import test from 'node:test';
import { createTouchInputController, Win32Runtime, WM } from '../src/index.js';

function createFakeTimers() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  return {
    get now() { return now; },
    nowFn: () => now,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { id, at: now + ms, fn });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const t of timers.values()) {
          if (t.at <= target && (!earliest || t.at < earliest.at)) earliest = t;
        }
        if (!earliest) break;
        now = earliest.at;
        timers.delete(earliest.id);
        earliest.fn();
      }
      now = target;
    },
  };
}

function makeHarness(overrides = {}) {
  const clock = createFakeTimers();
  const events = [];
  const haptics = [];
  const rings = [];
  const ctrl = createTouchInputController({
    mapPoint: (x, y) => ({ x: Math.round(x * 2), y: Math.round(y * 2) }),
    onMouseMove: (x, y, flags) => events.push(['move', x, y, flags]),
    onMouseButton: (btn, down, x, y) => events.push(['btn', btn, down, x, y]),
    onDoubleClick: (btn, x, y) => events.push(['dbl', btn, x, y]),
    onMouseWheel: (delta, x, y, flags) => events.push(['wheel', delta, x, y, flags]),
    onLongPressState: (s) => rings.push(s),
    onHaptic: () => haptics.push(clock.now),
    nowFn: clock.nowFn,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...overrides,
  });
  return { clock, events, haptics, rings, ctrl };
}

const touch = (id, clientX, clientY) => ({ identifier: id, clientX, clientY });

test('Win32Runtime.pushMouseWheel encodes WM_MOUSEWHEEL delta, modifiers, and coordinates', () => {
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const rt = new Win32Runtime({ memory, pe: { imageBase: 0x400000, sizeOfImage: 0x1000, imports: [] } });

  rt.pushMouseWheel(120, 512, 384, 0x0008); // zoom in + MK_CONTROL
  assert.equal(rt.msgQueue.length, 1);
  let msg = rt.msgQueue[0];
  assert.equal(msg.message, WM.MOUSEWHEEL);
  assert.equal(msg.message, 0x020A);
  assert.equal((msg.wParam >> 16), 120);
  assert.equal(msg.wParam & 0xFFFF, 0x0008);
  assert.equal(msg.lParam & 0xFFFF, 512);
  assert.equal((msg.lParam >>> 16) & 0xFFFF, 384);

  rt.pushMouseWheel(-120, 100, 200, 0); // zoom out
  msg = rt.msgQueue[1];
  assert.equal(msg.message, WM.MOUSEWHEEL);
  assert.equal((msg.wParam >> 16), -120);
  assert.equal(msg.lParam & 0xFFFF, 100);
  assert.equal((msg.lParam >>> 16) & 0xFFFF, 200);
});

test('Touch controller: short tap emits left-click without right-click', () => {
  const { clock, events, haptics, ctrl } = makeHarness();
  ctrl.onTouchStart({ touches: [touch(1, 50, 60)] });
  clock.advance(80);
  ctrl.onTouchEnd({ touches: [], changedTouches: [touch(1, 50, 60)] });
  assert.deepEqual(events, [
    ['move', 100, 120, 0],
    ['move', 100, 120, 0],
    ['btn', 0, true, 100, 120],
  ]);
  clock.advance(40);
  assert.deepEqual(events[3], ['btn', 0, false, 100, 120]);
  assert.equal(haptics.length, 0);
});

test('Touch controller: double-tap emits double-click', () => {
  const { clock, events, ctrl } = makeHarness();
  ctrl.onTouchStart({ touches: [touch(1, 50, 60)] });
  clock.advance(50);
  ctrl.onTouchEnd({ touches: [], changedTouches: [touch(1, 50, 60)] });
  clock.advance(120);
  ctrl.onTouchStart({ touches: [touch(2, 54, 62)] });
  clock.advance(50);
  ctrl.onTouchEnd({ touches: [], changedTouches: [touch(2, 54, 62)] });
  assert.ok(events.some((e) => e[0] === 'dbl' && e[1] === 0), 'Expected double-click event');
});

test('Touch controller: stationary long-hold fires right-click and suppresses left-click on release', () => {
  const { clock, events, haptics, rings, ctrl } = makeHarness();
  ctrl.onTouchStart({ touches: [touch(1, 100, 150)] });
  clock.advance(200);
  assert.equal(rings.at(-1)?.active, true);
  assert.equal(rings.at(-1)?.fired, false);

  clock.advance(300); // total 500ms
  assert.equal(ctrl.getState(), 'long_press_fired');
  assert.equal(haptics.length, 1);
  assert.equal(rings.at(-1)?.fired, true);
  assert.ok(events.some((e) => e[0] === 'btn' && e[1] === 2 && e[2] === true && e[3] === 200 && e[4] === 300));

  clock.advance(60);
  assert.ok(events.some((e) => e[0] === 'btn' && e[1] === 2 && e[2] === false));

  ctrl.onTouchEnd({ touches: [], changedTouches: [touch(1, 100, 150)] });
  assert.equal(events.some((e) => e[0] === 'btn' && e[1] === 0), false, 'Long-hold must never trigger left-click');
  assert.equal(rings.at(-1)?.active, false);
});

test('Touch controller: single-finger drag cancels long-hold and drags with left button', () => {
  const { clock, events, haptics, ctrl } = makeHarness();
  ctrl.onTouchStart({ touches: [touch(1, 100, 100)] });
  clock.advance(100);
  ctrl.onTouchMove({ touches: [touch(1, 130, 110)] });
  assert.equal(ctrl.getState(), 'dragging');
  clock.advance(600);
  assert.equal(haptics.length, 0, 'Drag must cancel long-hold haptic');
  assert.equal(events.some((e) => e[0] === 'btn' && e[1] === 2), false, 'Drag must not fire right-click');
  ctrl.onTouchEnd({ touches: [], changedTouches: [touch(1, 130, 110)] });
  assert.deepEqual(events, [
    ['move', 200, 200, 0],
    ['btn', 0, true, 200, 200],
    ['move', 260, 220, 1],
    ['btn', 0, false, 260, 220],
  ]);
});

test('Touch controller: two-finger pinch spread/in emits WM_MOUSEWHEEL and suppresses stray tap on lift', () => {
  const { clock, events, haptics, ctrl } = makeHarness();
  ctrl.onTouchStart({ touches: [touch(1, 100, 100)] });
  clock.advance(100);
  // Second finger lands -> transitions to pinch (cancels hold)
  ctrl.onTouchStart({ touches: [touch(1, 100, 100), touch(2, 200, 100)] }); // dist = 100, mid = (150, 100)
  assert.equal(ctrl.getState(), 'pinch');

  // Spread fingers apart -> zoom in (+120)
  ctrl.onTouchMove({ touches: [touch(1, 60, 100), touch(2, 240, 100)] }); // dist = 180
  const zoomsIn = events.filter((e) => e[0] === 'wheel' && e[1] === 120);
  assert.ok(zoomsIn.length >= 1, 'Expected +120 wheel event on spread');
  assert.equal(zoomsIn[0][2], 300); // midX=150 * 2
  assert.equal(zoomsIn[0][3], 200); // midY=100 * 2

  // Pinch fingers together -> zoom out (-120)
  ctrl.onTouchMove({ touches: [touch(1, 110, 100), touch(2, 190, 100)] }); // dist = 80
  const zoomsOut = events.filter((e) => e[0] === 'wheel' && e[1] === -120);
  assert.ok(zoomsOut.length >= 1, 'Expected -120 wheel event on pinch');

  // Lift one finger -> cooldown, lift second finger -> idle, zero clicks or haptics
  ctrl.onTouchEnd({ touches: [touch(1, 110, 100)], changedTouches: [touch(2, 190, 100)] });
  assert.equal(ctrl.getState(), 'pinch_cooldown');
  ctrl.onTouchEnd({ touches: [], changedTouches: [touch(1, 110, 100)] });
  assert.equal(ctrl.getState(), 'idle');
  clock.advance(600);
  assert.equal(events.some((e) => e[0] === 'btn'), false, 'Pinch must not emit any clicks');
  assert.equal(haptics.length, 0);
});

test('Touch controller: suppresses synthetic mouse events briefly after touch', () => {
  const { clock, ctrl } = makeHarness({ mouseSuppressMs: 700 });
  assert.equal(ctrl.shouldIgnoreMouseEvent(), false);
  ctrl.onTouchStart({ touches: [touch(1, 20, 20)] });
  assert.equal(ctrl.shouldIgnoreMouseEvent(), true);
  clock.advance(600);
  assert.equal(ctrl.shouldIgnoreMouseEvent(), true);
  clock.advance(200);
  assert.equal(ctrl.shouldIgnoreMouseEvent(), false);
});
