import type { ElementEntry } from './extract';
import { firstHostFiber, publicInstanceOf } from './fiber';
import type { ActionResult, ScreenAction, ScreenElement } from './types';

/** Just enough of a GestureResponderEvent for handlers that read or persist the event. */
function syntheticPressEvent(entry: ElementEntry): any {
  const b = entry.element.bounds;
  const x = b ? b.x + b.width / 2 : 0;
  const y = b ? b.y + b.height / 2 : 0;
  const nativeEvent = { locationX: b ? b.width / 2 : 0, locationY: b ? b.height / 2 : 0, pageX: x, pageY: y, timestamp: Date.now(), target: 0, identifier: 0, touches: [], changedTouches: [] };
  return {
    nativeEvent,
    currentTarget: 0,
    target: 0,
    bubbles: false,
    cancelable: false,
    defaultPrevented: false,
    isTrusted: false,
    timeStamp: Date.now(),
    type: 'press',
    persist() {},
    preventDefault() {},
    stopPropagation() {},
    isDefaultPrevented: () => false,
    isPropagationStopped: () => false,
    isPersistent: () => true,
  };
}

const textEvent = (text: string) => ({ nativeEvent: { text, eventCount: 0, target: 0 }, persist() {}, preventDefault() {} });

const frame = () => new Promise<void>(resolve => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => resolve()) : setTimeout(resolve, 16)));

/** `value` kept inside the slider's range and on one of its steps. */
export function snapToSlider(el: Pick<ScreenElement, 'min' | 'max' | 'step'>, value: number): number {
  let v = value;
  if (el.step && el.min !== undefined) v = el.min + Math.round((v - el.min) / el.step) * el.step;
  if (el.min !== undefined) v = Math.max(el.min, v);
  if (el.max !== undefined) v = Math.min(el.max, v);
  return v;
}

/** Most increments an adjustable control gets before giving up (a 0–100 slider in steps of 1). */
const MAX_STEPS = 100;

/**
 * Moves a slider. Slider-style components get `onValueChange` (then `onSlidingComplete`).
 * Adjustable controls only understand increment/decrement, so they're stepped one at a time,
 * re-reading the value after each, until they reach the target (or the nearest position past it).
 */
async function setSlider(entry: ElementEntry, value: number, reread?: () => ElementEntry | undefined): Promise<ActionResult> {
  const p = entry.fiber.memoizedProps ?? {};
  const target = snapToSlider(entry.element, value);
  if (typeof p.onValueChange === 'function') {
    await p.onValueChange(target);
    await p.onSlidingComplete?.(target);
    return { ok: true, result: `Set to ${target}.` };
  }
  let cur = entry;
  for (let i = 0; i < MAX_STEPS; i++) {
    const now = cur.element.amount;
    if (now === undefined) return { ok: false, error: `"${entry.element.id}" doesn't report its value (accessibilityValue.now), so it can't be moved to a value.` };
    if (now === target) return { ok: true, result: `Set to ${now}${cur.element.valueText ? ` (${cur.element.valueText})` : ''}.` };
    const dir = target > now ? 'increment' : 'decrement';
    await cur.fiber.memoizedProps?.onAccessibilityAction?.({ nativeEvent: { actionName: dir } });
    // Wait for the re-render that shows the new value (up to ~20 frames on a slow device).
    let fresh: ElementEntry | undefined;
    for (let f = 0; f < 20; f++) {
      await frame();
      fresh = reread?.();
      if (!fresh || fresh.element.amount !== now) break;
    }
    if (!fresh) return { ok: false, error: `"${entry.element.id}" is no longer on screen.` };
    const moved = fresh.element.amount;
    if (moved === undefined || moved === now) return { ok: false, error: `"${entry.element.id}" didn't move past ${now}.` };
    if ((dir === 'increment' && moved > target) || (dir === 'decrement' && moved < target)) {
      return { ok: true, result: `Moved to ${moved}, the closest position to ${target}.` };
    }
    cur = fresh;
  }
  return { ok: false, error: `Gave up after ${MAX_STEPS} steps.` };
}

/**
 * Performs `action` on `entry`, using the props of the *current* fiber so handlers see fresh
 * state. Returns once the handler (and any promise it returns) has settled. `reread` looks the
 * element up again (after a re-render), for actions that take several steps.
 */
export async function performAction(entry: ElementEntry, action: ScreenAction, reread?: () => ElementEntry | undefined): Promise<ActionResult> {
  const { element, fiber } = entry;
  const p = fiber.memoizedProps ?? {};
  if (element.disabled) return { ok: false, error: `Element "${element.id}" is disabled.` };
  if (!element.actions.includes(action.type)) {
    return { ok: false, error: `Element "${element.id}" (${element.kind}) does not support "${action.type}". Supported: ${element.actions.join(', ')}.` };
  }

  try {
    switch (action.type) {
      case 'press':
        return { ok: true, result: await p.onPress(syntheticPressEvent(entry)) };
      case 'long_press':
        return { ok: true, result: await p.onLongPress(syntheticPressEvent(entry)) };
      case 'type': {
        const text = element.maxLength !== undefined ? action.text.slice(0, element.maxLength) : action.text;
        p.onChangeText?.(text);
        p.onChange?.(textEvent(text));
        if (p.value === undefined) {
          // Uncontrolled input: nothing in JS owns the value, so push it to the native view.
          publicInstanceOf(firstHostFiber(fiber))?.setNativeProps?.({ text });
        }
        return { ok: true };
      }
      case 'submit':
        return { ok: true, result: await p.onSubmitEditing(textEvent(typeof p.value === 'string' ? p.value : '')) };
      case 'toggle': {
        const next = action.value ?? !p.value;
        return { ok: true, result: await p.onValueChange(next) };
      }
      case 'set_value':
        return await setSlider(entry, action.value, reread);
      case 'run':
        return { ok: true, result: await p.onRun(action.args ?? {}) };
    }
  } catch (e: any) {
    return { ok: false, error: `Handler threw: ${e?.message ?? String(e)}` };
  }
}
