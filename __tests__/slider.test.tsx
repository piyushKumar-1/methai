import { useState } from 'react';
import { Text, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { anthropicTools, formatSnapshot, ScreenContextProvider, toolCallToAction, type ScreenContextController } from '../src';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const log: string[] = [];

/** Shaped like @react-native-community/slider: numeric value, onValueChange, range props. */
function Slider(_: { value: number; minimumValue: number; maximumValue: number; step?: number; onValueChange: (v: number) => void; onSlidingComplete?: (v: number) => void; accessibilityLabel?: string }) {
  return <View />;
}

/** A custom slider with no onValueChange: an adjustable View moved by increment/decrement. */
function StopSlider({ label }: { label: string }) {
  const [v, setV] = useState(50);
  const stops = [0, 25, 50, 75, 100];
  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: v, text: v < 50 ? 'Leans slow' : v > 50 ? 'Leans packed' : 'In between' }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={e => {
        const i = stops.indexOf(v) + (e.nativeEvent.actionName === 'increment' ? 1 : -1);
        if (i >= 0 && i < stops.length) setV(stops[i]!);
      }}
    />
  );
}

function Screen() {
  const [volume, setVolume] = useState(30);
  return (
    <View>
      <Text>Settings</Text>
      <Slider accessibilityLabel="Volume" value={volume} minimumValue={0} maximumValue={100} step={10} onValueChange={setVolume} onSlidingComplete={v => log.push(`done:${v}`)} />
      <StopSlider label="Slow and easy or packed days" />
    </View>
  );
}

let controller: ScreenContextController;
let renderer: TestRenderer.ReactTestRenderer;

beforeEach(async () => {
  log.length = 0;
  await act(async () => {
    renderer = TestRenderer.create(
      <ScreenContextProvider>
        <Screen />
      </ScreenContextProvider>,
    );
  });
  controller = renderer.root.findByType(ScreenContextProvider).instance.controller;
});

afterEach(async () => {
  await act(async () => renderer.unmount());
});

async function execute(action: any) {
  let result: any;
  await act(async () => {
    result = await controller.execute(action, { settleMs: 0 });
  });
  return result;
}

test('sliders are found, with their value and range, and described for the model', () => {
  const { elements } = controller.captureSync();
  const sliders = elements.filter(e => e.kind === 'slider');
  expect(sliders.map(s => [s.id, s.amount, s.min, s.max, s.step])).toEqual([
    ['slider_volume', 30, 0, 100, 10],
    ['slider_slow_and_easy_or_packed_days', 50, 0, 100, undefined],
  ]);
  const text = formatSnapshot(controller.captureSync());
  expect(text).toContain('[slider_volume] slider "Volume" = 30 (range 0–100, step 10)');
  expect(text).toContain('[slider_slow_and_easy_or_packed_days] slider "Slow and easy or packed days" = 50 (range 0–100) "In between"');
  expect(anthropicTools().map(t => t.name)).toContain('set_slider');
});

test('a Slider-style component is set directly, snapped to its step, and told the slide is done', async () => {
  expect(await execute({ type: 'set_value', elementId: 'slider_volume', value: 67 })).toMatchObject({ ok: true, result: 'Set to 70.' });
  expect(controller.captureSync().elements.find(e => e.id === 'slider_volume')?.amount).toBe(70);
  expect(log).toEqual(['done:70']);
  expect(await execute({ type: 'set_value', elementId: 'slider_volume', value: 400 })).toMatchObject({ ok: true, result: 'Set to 100.' });
});

test('an adjustable control is stepped with increment/decrement until it reaches the value', async () => {
  const id = 'slider_slow_and_easy_or_packed_days';
  // Stepping needs React to re-render between steps, as in an app; act() would batch them all.
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  const run = (value: number) => controller.execute({ type: 'set_value', elementId: id, value }, { settleMs: 0 });
  try {
    expect(await run(100)).toMatchObject({ ok: true, result: 'Set to 100 (Leans packed).' });
    expect(await run(0)).toMatchObject({ ok: true, result: 'Set to 0 (Leans slow).' });
    // Between stops: it stops at the first position past the value.
    expect(await run(30)).toMatchObject({ ok: true, result: 'Moved to 50, the closest position to 30.' });
  } finally {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  }
});

test('set_slider tool calls map to set_value and need a number', () => {
  expect(toolCallToAction('set_slider', { element_id: 'slider_volume', value: 40 })).toEqual({ type: 'set_value', elementId: 'slider_volume', value: 40 });
  expect(toolCallToAction('set_slider', { element_id: 'slider_volume', value: '25' })).toEqual({ type: 'set_value', elementId: 'slider_volume', value: 25 });
  expect(toolCallToAction('set_slider', { element_id: 'slider_volume' })).toEqual({ error: 'value (number) is required.' });
});
