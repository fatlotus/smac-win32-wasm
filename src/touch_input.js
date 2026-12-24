/**
 * Framework-agnostic touch gesture controller for SMAC in the browser.
 *
 * Maps mobile touch gestures onto Win32 mouse input:
 * - Short single-finger tap        -> Left-click (LBUTTONDOWN / LBUTTONUP)
 * - Double-tap                     -> Left double-click (WM_LBUTTONDBLCLK)
 * - Single-finger drag             -> Left-button drag (LBUTTONDOWN + MOUSEMOVE + LBUTTONUP)
 * - Stationary long-hold (>=500ms) -> Right-click (RBUTTONDOWN / RBUTTONUP)
 * - Two-finger pinch spread / in   -> Mouse wheel (+120 / -120 at pinch midpoint)
 *
 * Accepts injectable timers and clock so the entire state machine is unit-testable in Node.
 */

export function createTouchInputController({
  mapPoint,
  onMouseMove = () => {},
  onMouseButton = () => {},
  onDoubleClick = () => {},
  onMouseWheel = () => {},
  onLongPressState = () => {},
  onHaptic = () => {},
  longPressMs = 500,
  ringDelayMs = 160,
  moveThresholdPx = 14,
  doubleTapMs = 360,
  doubleTapDistPx = 28,
  pinchStepRatio = 1.12,
  pinchStepPx = 24,
  tapReleaseMs = 35,
  rightClickReleaseMs = 50,
  mouseSuppressMs = 700,
  nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  let state = 'idle'; // 'idle' | 'pending_single' | 'dragging' | 'long_press_fired' | 'pinch' | 'pinch_cooldown'
  let activeTouchId = null;
  let startSx = 0;
  let startSy = 0;
  let startGx = 0;
  let startGy = 0;
  let lastGx = 0;
  let lastGy = 0;
  let lastTouchMs = -Infinity;

  let ringTimer = null;
  let longPressTimer = null;
  let releaseTimer = null;
  let pendingRelease = null; // { button, x, y }
  let ringVisible = false;

  let lastTap = { t: -Infinity, x: -9999, y: -9999 };
  let anchorDist = 0;

  const toGame = (clientX, clientY) => {
    if (typeof mapPoint === 'function') return mapPoint(clientX, clientY);
    return { x: Math.round(clientX), y: Math.round(clientY) };
  };

  const clearHoldTimers = () => {
    if (ringTimer !== null) {
      clearTimer(ringTimer);
      ringTimer = null;
    }
    if (longPressTimer !== null) {
      clearTimer(longPressTimer);
      longPressTimer = null;
    }
  };

  const hideRing = () => {
    if (ringVisible) {
      ringVisible = false;
      onLongPressState({ active: false, fired: false, x: lastGx, y: lastGy, clientX: startSx, clientY: startSy });
    }
  };

  const flushPendingRelease = () => {
    if (releaseTimer !== null) {
      clearTimer(releaseTimer);
      releaseTimer = null;
    }
    if (pendingRelease) {
      const r = pendingRelease;
      pendingRelease = null;
      onMouseButton(r.button, false, r.x, r.y);
    }
  };

  const scheduleRelease = (button, x, y, delayMs) => {
    flushPendingRelease();
    pendingRelease = { button, x, y };
    releaseTimer = setTimer(() => {
      releaseTimer = null;
      const r = pendingRelease;
      pendingRelease = null;
      if (r) onMouseButton(r.button, false, r.x, r.y);
    }, delayMs);
  };

  const getTouchDistance = (t0, t1) => Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));

  const getMidpoint = (t0, t1) => ({
    clientX: (t0.clientX + t1.clientX) / 2,
    clientY: (t0.clientY + t1.clientY) / 2,
  });

  const findTouchById = (touches, id) => {
    for (let i = 0; i < touches.length; i++) {
      if (touches[i].identifier === id) return touches[i];
    }
    return null;
  };

  const beginPinch = (touches) => {
    clearHoldTimers();
    hideRing();
    if (state === 'dragging') {
      onMouseButton(0, false, lastGx, lastGy);
    }
    activeTouchId = null;
    state = 'pinch';
    anchorDist = getTouchDistance(touches[0], touches[1]);
    const mid = getMidpoint(touches[0], touches[1]);
    const gm = toGame(mid.clientX, mid.clientY);
    lastGx = gm.x;
    lastGy = gm.y;
    onMouseMove(gm.x, gm.y, 0);
  };

  const onTouchStart = (ev) => {
    const touches = ev.touches || [];
    lastTouchMs = nowFn();

    if (touches.length >= 2) {
      beginPinch(touches);
      return;
    }

    if (touches.length === 1 && (state === 'idle' || state === 'pinch_cooldown')) {
      flushPendingRelease();
      const t = touches[0];
      activeTouchId = t.identifier;
      startSx = t.clientX;
      startSy = t.clientY;
      const gp = toGame(t.clientX, t.clientY);
      startGx = gp.x;
      startGy = gp.y;
      lastGx = gp.x;
      lastGy = gp.y;
      state = 'pending_single';

      onMouseMove(gp.x, gp.y, 0);

      ringTimer = setTimer(() => {
        ringTimer = null;
        if (state !== 'pending_single') return;
        ringVisible = true;
        onLongPressState({ active: true, fired: false, x: startGx, y: startGy, clientX: startSx, clientY: startSy });
      }, ringDelayMs);

      longPressTimer = setTimer(() => {
        longPressTimer = null;
        if (state !== 'pending_single') return;
        state = 'long_press_fired';
        ringVisible = true;
        onHaptic();
        onLongPressState({ active: true, fired: true, x: startGx, y: startGy, clientX: startSx, clientY: startSy });
        onMouseMove(startGx, startGy, 0);
        onMouseButton(2, true, startGx, startGy);
        scheduleRelease(2, startGx, startGy, rightClickReleaseMs);
        setTimer(() => {
          if (state !== 'pending_single') hideRing();
        }, Math.max(rightClickReleaseMs, 140));
      }, longPressMs);
    }
  };

  const onTouchMove = (ev) => {
    const touches = ev.touches || [];
    lastTouchMs = nowFn();

    if (touches.length >= 2) {
      if (state !== 'pinch') {
        beginPinch(touches);
        return;
      }
      const dist = getTouchDistance(touches[0], touches[1]);
      const mid = getMidpoint(touches[0], touches[1]);
      const gm = toGame(mid.clientX, mid.clientY);
      lastGx = gm.x;
      lastGy = gm.y;

      let steps = 0;
      while (steps < 3 && dist / anchorDist >= pinchStepRatio && dist - anchorDist >= pinchStepPx) {
        onMouseWheel(120, gm.x, gm.y, 0);
        anchorDist = Math.min(dist, anchorDist * pinchStepRatio);
        steps++;
      }
      if (steps > 0 && dist / anchorDist < pinchStepRatio) {
        anchorDist = dist;
      }

      if (steps === 0) {
        while (steps < 3 && anchorDist / dist >= pinchStepRatio && anchorDist - dist >= pinchStepPx) {
          onMouseWheel(-120, gm.x, gm.y, 0);
          anchorDist = Math.max(dist, anchorDist / pinchStepRatio);
          steps++;
        }
        if (steps > 0 && anchorDist / dist < pinchStepRatio) {
          anchorDist = dist;
        }
      }
      return;
    }

    if (state === 'pinch' || state === 'pinch_cooldown') {
      return;
    }

    if (touches.length !== 1) return;
    const t = findTouchById(touches, activeTouchId) || touches[0];
    const gp = toGame(t.clientX, t.clientY);
    lastGx = gp.x;
    lastGy = gp.y;

    if (state === 'pending_single') {
      const moved = Math.hypot(t.clientX - startSx, t.clientY - startSy);
      if (moved >= moveThresholdPx) {
        clearHoldTimers();
        hideRing();
        state = 'dragging';
        onMouseButton(0, true, startGx, startGy);
        onMouseMove(gp.x, gp.y, 1);
      }
      return;
    }

    if (state === 'dragging') {
      onMouseMove(gp.x, gp.y, 1);
      return;
    }

    if (state === 'long_press_fired') {
      onMouseMove(gp.x, gp.y, 0);
    }
  };

  const onTouchEnd = (ev) => {
    const touches = ev.touches || [];
    lastTouchMs = nowFn();

    if (state === 'pinch') {
      state = touches.length >= 1 ? 'pinch_cooldown' : 'idle';
      return;
    }

    if (state === 'pinch_cooldown') {
      if (touches.length === 0) state = 'idle';
      return;
    }

    if (touches.length > 0 && findTouchById(touches, activeTouchId)) {
      return;
    }

    clearHoldTimers();
    const changed = ev.changedTouches || [];
    const t = findTouchById(changed, activeTouchId) || changed[0];
    const gp = t ? toGame(t.clientX, t.clientY) : { x: lastGx, y: lastGy };
    const sx = t ? t.clientX : startSx;
    const sy = t ? t.clientY : startSy;
    lastGx = gp.x;
    lastGy = gp.y;
    const prevState = state;
    state = 'idle';
    activeTouchId = null;

    if (prevState === 'pending_single') {
      hideRing();
      const now = nowFn();
      const isDoubleTap = (now - lastTap.t <= doubleTapMs) && Math.hypot(sx - lastTap.x, sy - lastTap.y) <= doubleTapDistPx;
      if (isDoubleTap) {
        lastTap = { t: -Infinity, x: -9999, y: -9999 };
        onMouseMove(gp.x, gp.y, 0);
        onDoubleClick(0, gp.x, gp.y);
        onMouseButton(0, false, gp.x, gp.y);
      } else {
        lastTap = { t: now, x: sx, y: sy };
        onMouseMove(gp.x, gp.y, 0);
        onMouseButton(0, true, gp.x, gp.y);
        scheduleRelease(0, gp.x, gp.y, tapReleaseMs);
      }
      return;
    }

    if (prevState === 'dragging') {
      onMouseButton(0, false, gp.x, gp.y);
      return;
    }

    if (prevState === 'long_press_fired') {
      flushPendingRelease();
      hideRing();
    }
  };

  const onTouchCancel = () => {
    lastTouchMs = nowFn();
    clearHoldTimers();
    hideRing();
    if (state === 'dragging') {
      onMouseButton(0, false, lastGx, lastGy);
    }
    flushPendingRelease();
    state = 'idle';
    activeTouchId = null;
  };

  const shouldIgnoreMouseEvent = () => (nowFn() - lastTouchMs) < mouseSuppressMs;

  return {
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel,
    shouldIgnoreMouseEvent,
    cancel: onTouchCancel,
    getState: () => state,
  };
}
