import { useState } from 'react';
import { Button, Text, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { elevenLabsAgentModel, elevenLabsClientTools, floatToPcm16Base64, ScreenContextProvider, withHostedSpeech, type PcmAudioIO, type VoiceIO } from '../src';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

class FakeWS {
  static last: FakeWS;
  readyState = 0;
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (m: { data: string }) => void;
  onclose?: (e: any) => void;
  onerror?: (e: any) => void;
  constructor(public url: string) {
    FakeWS.last = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  server(event: object) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

function fakeAudio() {
  const log: string[] = [];
  let onChunk: ((c: string) => void) | undefined;
  const audio: PcmAudioIO = {
    async startCapture(cb) {
      log.push('capture');
      onChunk = cb;
    },
    async stopCapture() {
      log.push('stop');
    },
    play: chunk => log.push(`play:${chunk}`),
    flush: () => log.push('flush'),
    drained: async () => {},
    close: async () => void log.push('close'),
  };
  return { audio, log, mic: (c: string) => onChunk?.(c) };
}

const wait = (ms: number) => act(async () => new Promise(r => setTimeout(r, ms)));

function Shop() {
  const [ordered, setOrdered] = useState(false);
  return (
    <View>
      <Text>{ordered ? 'Order placed' : 'Cart: 1 item'}</Text>
      <Button title="Place order" onPress={() => setOrdered(true)} />
    </View>
  );
}

test('client tools: ElevenLabs schema subset, args as JSON text', () => {
  const tools = elevenLabsClientTools();
  expect(tools.map(t => t.name)).toEqual(['press_element', 'type_text', 'toggle_switch', 'set_slider', 'wait_for_screen', 'scroll', 'run_screen_action']);
  expect(JSON.stringify(tools)).not.toContain('additionalProperties');
  expect(tools[0]).toMatchObject({ type: 'client', expects_response: true, parameters: { type: 'object', required: ['element_id'] } });
  expect(tools.find(t => t.name === 'run_screen_action')!.parameters.properties.args.type).toBe('string');
});

test('ElevenLabs agent session: prompt + greeting, mic after greeting, client tool on the live screen, interruption, idle end', async () => {
  const { audio, log, mic } = fakeAudio();
  const realtime = elevenLabsAgentModel({ connect: async () => ({ url: 'wss://el/signed' }), audio, WebSocketImpl: FakeWS });

  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider assistant={{ greeting: 'Hey, what do you need?', realtime, idleTimeoutMs: 50 }}>
        <Shop />
      </ScreenContextProvider>,
    );
  });
  const provider = r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider;
  const assistant = provider.assistant!;

  let run!: Promise<void>;
  await act(async () => {
    run = assistant.start();
  });
  await wait(0);
  const ws = FakeWS.last;
  expect(ws.url).toBe('wss://el/signed');
  const [init] = ws.sent;
  expect(init.type).toBe('conversation_initiation_client_data');
  expect(init.dynamic_variables).toEqual({ greeting: 'Hey, what do you need?' });
  expect(init.conversation_config_override.agent.prompt.prompt).toContain('[btn_place_order] button "Place order"');

  // 16 kHz agent audio is resampled to the speaker's 24 kHz; after the greeting the mic opens.
  const chunk16k = floatToPcm16Base64(new Float32Array(160));
  await act(async () => {
    ws.server({ type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: { user_input_audio_format: 'pcm_16000', agent_output_audio_format: 'pcm_16000' } });
    ws.server({ type: 'audio', audio_event: { audio_base_64: chunk16k, event_id: 1 } });
    ws.server({ type: 'ping', ping_event: { event_id: 7 } });
  });
  expect(ws.sent).toContainEqual({ type: 'pong', event_id: 7 });
  expect(log[0]).toBe(`play:${floatToPcm16Base64(new Float32Array(240))}`);
  await wait(450);
  expect(log).toContain('capture');
  expect(assistant.getStatus().state).toBe('listening');
  mic(floatToPcm16Base64(new Float32Array(240)));
  expect(ws.sent.at(-1)).toEqual({ user_audio_chunk: floatToPcm16Base64(new Float32Array(160)) });

  // The agent presses a button; the result carries the screen after the press.
  await act(async () => {
    ws.server({ type: 'user_transcript', user_transcription_event: { user_transcript: 'place my order', event_id: 2 } });
    ws.server({ type: 'client_tool_call', client_tool_call: { tool_name: 'press_element', tool_call_id: 't1', parameters: { element_id: 'btn_place_order' }, event_id: 2, expects_response: true } });
  });
  expect(assistant.getStatus().transcript).toBe('place my order');
  await wait(900); // action settle time
  const result = ws.sent.find(e => e.type === 'client_tool_result');
  expect(result).toMatchObject({ tool_call_id: 't1', is_error: false });
  expect(result.result).toContain('Order placed');

  // The user talks over the answer: playback stops.
  await act(async () => {
    ws.server({ type: 'audio', audio_event: { audio_base_64: chunk16k, event_id: 3 } });
    ws.server({ type: 'interruption', interruption_event: { event_id: 3 } });
  });
  expect(log.at(-1)).toBe('flush');

  // Answer, then silence: the session ends after the idle timeout.
  await act(async () => {
    ws.server({ type: 'audio', audio_event: { audio_base_64: chunk16k, event_id: 4 } });
  });
  await act(async () => {
    await new Promise(r => setTimeout(r, 500));
    await run;
  });
  expect(log.at(-1)).toBe('stop');
  expect(assistant.getStatus().state).toBe('idle');
  await act(async () => r.unmount());
});

test('hosted speech: streams PCM at the reported rate, falls back to the device voice on failure', async () => {
  const { audio, log } = fakeAudio();
  const deviceSpoke: string[] = [];
  const device: VoiceIO = { speak: async text => void deviceSpoke.push(text), listen: async () => '' };
  const pcm48k = new Uint8Array(960); // 480 samples at 48 kHz → 240 at 24 kHz
  const bodies: any[] = [];
  let fail = false;
  const fetchImpl = (async (_url: string, init: any) => {
    bodies.push(JSON.parse(init.body));
    if (fail) return { ok: false, status: 402, text: async () => 'no credits' };
    const chunks = [pcm48k.slice(0, 481), pcm48k.slice(481)]; // split mid-sample
    return {
      ok: true,
      headers: { get: () => 'audio/pcm;rate=48000;channels=1' },
      body: { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: chunks.shift() } : { done: true }), cancel: async () => {} }) },
    };
  }) as any;
  const errors: string[] = [];
  const voice = withHostedSpeech(device, { endpoint: 'http://srv/speech', model: 'm', voice: 'v', audio, fetchImpl, onError: e => errors.push(e.message) });

  await voice.speak('Added it [btn_add]. **Done**', new AbortController().signal);
  expect(bodies[0]).toEqual({ model: 'm', input: 'Added it . Done', voice: 'v', response_format: 'pcm' });
  const played = log.filter(l => l.startsWith('play:')).map(l => l.slice(5));
  expect(played).toHaveLength(2);
  expect(played.join('').length).toBeGreaterThan(0);
  expect(log.at(-1)).toBe('close'); // the recognizer gets the audio session back
  expect(deviceSpoke).toEqual([]);

  fail = true;
  await voice.speak('Hello', new AbortController().signal);
  expect(deviceSpoke).toEqual(['Hello']);
  expect(errors[0]).toMatch(/HTTP 402/);
});

test('ElevenLabs agent session: talking keeps it open past the no-speech timeout, before any transcript', async () => {
  const { audio, log, mic } = fakeAudio();
  const realtime = elevenLabsAgentModel({ connect: async () => ({ url: 'wss://el/signed' }), audio, WebSocketImpl: FakeWS });
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider assistant={{ greeting: 'Hi', realtime, noSpeechTimeoutMs: 300 }}>
        <Shop />
      </ScreenContextProvider>,
    );
  });
  const assistant = (r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).assistant!;
  await act(async () => void assistant.start());
  await wait(0);
  const ws = FakeWS.last;
  await act(async () => ws.server({ type: 'audio', audio_event: { audio_base_64: floatToPcm16Base64(new Float32Array(240)), event_id: 1 } }));
  await wait(450); // greeting played: listening, with a 300 ms no-speech timeout
  expect(log).toContain('capture');
  const loud = floatToPcm16Base64(new Float32Array(2400).fill(0.2));
  for (let i = 0; i < 3; i++) mic(loud);
  await wait(500);
  expect(log).not.toContain('stop'); // still open: the user is talking
  expect(assistant.getStatus().state).toBe('listening');
  await act(async () => assistant.cancel());
  await act(async () => r.unmount());
});

test('ElevenLabs agent session: live captions from Scribe while the user talks, not while the agent does', async () => {
  const { audio, mic } = fakeAudio();
  const sockets: FakeWS[] = [];
  class TrackedWS extends FakeWS {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  const realtime = elevenLabsAgentModel({
    connect: async () => ({ url: 'wss://el/signed' }),
    liveTranscript: async () => ({ url: 'wss://el/scribe?token=t' }),
    audio,
    WebSocketImpl: TrackedWS,
  });
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider assistant={{ greeting: 'Hi', realtime }}>
        <Shop />
      </ScreenContextProvider>,
    );
  });
  const assistant = (r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).assistant!;
  await act(async () => void assistant.start());
  await wait(0);
  const [agent] = sockets;
  await act(async () => agent.server({ type: 'audio', audio_event: { audio_base_64: floatToPcm16Base64(new Float32Array(240)), event_id: 1 } }));
  await wait(450); // greeting played: listening, captions open
  const scribe = sockets[1];
  expect(scribe.url).toBe('wss://el/scribe?token=t');
  const chunk = floatToPcm16Base64(new Float32Array(2400));
  mic(chunk);
  expect(scribe.sent.at(-1)).toEqual({ message_type: 'input_audio_chunk', audio_base_64: chunk, sample_rate: 24000 });

  await act(async () => scribe.server({ message_type: 'partial_transcript', text: 'book an auto to' }));
  expect(assistant.getStatus().transcript).toBe('book an auto to');
  await act(async () => {
    agent.server({ type: 'user_transcript', user_transcription_event: { user_transcript: 'book an auto to Cubbon Park', event_id: 2 } });
    agent.server({ type: 'agent_response', agent_response_event: { agent_response: 'Booking your auto now.', event_id: 3 } });
    agent.server({ type: 'audio', audio_event: { audio_base_64: floatToPcm16Base64(new Float32Array(240)), event_id: 3 } });
    scribe.server({ message_type: 'partial_transcript', text: 'Booking your auto' }); // the agent, heard by the mic
  });
  expect(assistant.getStatus().transcript).toBe('book an auto to Cubbon Park');
  await act(async () => assistant.cancel());
  await act(async () => r.unmount());
});

test('ElevenLabs agent session: the mic sends silence while the agent talks, so it never hears itself', async () => {
  const { audio, mic } = fakeAudio();
  const realtime = elevenLabsAgentModel({ connect: async () => ({ url: 'wss://el/signed' }), audio, WebSocketImpl: FakeWS });
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider assistant={{ greeting: 'Hi', realtime }}>
        <Shop />
      </ScreenContextProvider>,
    );
  });
  const assistant = (r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).assistant!;
  await act(async () => void assistant.start());
  await wait(0);
  const ws = FakeWS.last;
  const short = floatToPcm16Base64(new Float32Array(240)); // 10 ms
  await act(async () => {
    ws.server({ type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: { user_input_audio_format: 'pcm_24000', agent_output_audio_format: 'pcm_24000' } });
    ws.server({ type: 'audio', audio_event: { audio_base_64: short, event_id: 1 } });
  });
  await wait(450); // greeting over: listening
  const voice = floatToPcm16Base64(new Float32Array(2400).fill(0.2));
  mic(voice);
  expect(ws.sent.at(-1)).toEqual({ user_audio_chunk: voice }); // the user, sent as is

  // The agent answers with 2 s of audio: meanwhile the mic sends silence of the same length.
  await act(async () => ws.server({ type: 'audio', audio_event: { audio_base_64: floatToPcm16Base64(new Float32Array(48000)), event_id: 2 } }));
  mic(voice);
  expect(ws.sent.at(-1)).toEqual({ user_audio_chunk: floatToPcm16Base64(new Float32Array(2400)) });
  await act(async () => assistant.cancel());
  await act(async () => r.unmount());
});

test('ElevenLabs agent session: talking over the agent cuts it off; its own echo does not', async () => {
  const { audio, log, mic } = fakeAudio();
  const sockets: FakeWS[] = [];
  class TrackedWS extends FakeWS {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  const events: string[] = [];
  const realtime = elevenLabsAgentModel({
    connect: async () => ({ url: 'wss://el/signed' }),
    liveTranscript: async () => ({ url: 'wss://el/scribe' }),
    audio,
    WebSocketImpl: TrackedWS,
  });
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider assistant={{ greeting: 'Hi', realtime, onEvent: e => events.push(e.type) }}>
        <Shop />
      </ScreenContextProvider>,
    );
  });
  const assistant = (r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).assistant!;
  await act(async () => void assistant.start());
  await wait(0);
  const [agent] = sockets;
  await act(async () => {
    agent.server({ type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: { user_input_audio_format: 'pcm_24000', agent_output_audio_format: 'pcm_24000' } });
    agent.server({ type: 'audio', audio_event: { audio_base_64: floatToPcm16Base64(new Float32Array(240)), event_id: 1 } });
  });
  await wait(450);
  const scribe = sockets[1];

  // A 3 s reply: its echo in the captions is the agent's own words, garbled. Nothing happens.
  await act(async () => {
    agent.server({ type: 'agent_response', agent_response_event: { agent_response: 'The Auto to Cubbon Park is 45 rupees. Shall I book it?', event_id: 2 } });
    agent.server({ type: 'audio', audio_event: { audio_base_64: floatToPcm16Base64(new Float32Array(72000)), event_id: 2 } });
  });
  const voice = floatToPcm16Base64(new Float32Array(2400).fill(0.05));
  mic(voice);
  expect(agent.sent.at(-1)).toEqual({ user_audio_chunk: floatToPcm16Base64(new Float32Array(2400)) }); // held back
  await act(async () => scribe.server({ message_type: 'partial_transcript', text: 'the auto to cub and park is forty five' }));
  expect(events).not.toContain('interrupted');
  expect(log.filter(l => l === 'flush')).toHaveLength(0);

  // The user says something else: the agent stops, and what they said while it talked goes through.
  await act(async () => scribe.server({ message_type: 'partial_transcript', text: 'no take me to the airport instead' }));
  expect(log.at(-1)).toBe('flush');
  expect(events).toContain('interrupted');
  expect(agent.sent.at(-1)).toEqual({ user_audio_chunk: voice });
  expect(assistant.getStatus().transcript).toBe('no take me to the airport instead');
  // The rest of the old reply is dropped until ElevenLabs starts a new one.
  const played = log.length;
  await act(async () => agent.server({ type: 'audio', audio_event: { audio_base_64: floatToPcm16Base64(new Float32Array(240)), event_id: 2 } }));
  expect(log.length).toBe(played);
  await act(async () => assistant.cancel());
  await act(async () => r.unmount());
});

test('taking turns: while the agent talks, nothing the user says cuts it off; switching back lets them in', async () => {
  const { audio, log, mic } = fakeAudio();
  const sockets: FakeWS[] = [];
  class TrackedWS extends FakeWS {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  let mode: 'smart' | 'off' = 'off';
  const realtime = elevenLabsAgentModel({ connect: async () => ({ url: 'wss://el/signed' }), liveTranscript: async () => ({ url: 'wss://el/scribe' }), audio, WebSocketImpl: TrackedWS });
  const config = { greeting: 'Hi', realtime, get voiceInterruptions() { return mode; } };
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScreenContextProvider assistant={config}>
        <Shop />
      </ScreenContextProvider>,
    );
  });
  const assistant = (r.root.findByType(ScreenContextProvider).instance as ScreenContextProvider).assistant!;
  await act(async () => void assistant.start());
  await wait(0);
  const [agent] = sockets;
  await act(async () => {
    agent.server({ type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: { user_input_audio_format: 'pcm_24000', agent_output_audio_format: 'pcm_24000' } });
    agent.server({ type: 'audio', audio_event: { audio_base_64: floatToPcm16Base64(new Float32Array(240)), event_id: 1 } });
  });
  await wait(450);
  const scribe = sockets[1];
  const longReply = () =>
    act(async () => {
      agent.server({ type: 'agent_response', agent_response_event: { agent_response: 'The Auto is 45 rupees.', event_id: 2 } });
      agent.server({ type: 'audio', audio_event: { audio_base_64: floatToPcm16Base64(new Float32Array(72000)), event_id: 2 } });
    });

  // Taking turns: the user's words over the reply don't stop it, and the agent hears silence.
  await longReply();
  const loud = floatToPcm16Base64(new Float32Array(2400).fill(0.5));
  for (let i = 0; i < 5; i++) mic(loud);
  await act(async () => scribe.server({ message_type: 'partial_transcript', text: 'no take me to the airport' }));
  expect(log.filter(l => l === 'flush')).toHaveLength(0);
  expect(agent.sent.at(-1)).toEqual({ user_audio_chunk: floatToPcm16Base64(new Float32Array(2400)) });

  // Switched to interrupting mid-reply: the same words now cut it off.
  mode = 'smart';
  await act(async () => scribe.server({ message_type: 'partial_transcript', text: 'no take me to the airport instead' }));
  expect(log.at(-1)).toBe('flush');
  await act(async () => assistant.cancel());
  await act(async () => r.unmount());
});
