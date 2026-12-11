import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import test from 'node:test'

const source = readFileSync(new URL('../native/app/src/main/assets/native-speech.js', import.meta.url), 'utf8')
function fixture(existing) {
  const sent = []
  const events = new EventTarget()
  const document = new EventTarget()
  document.hidden = false
  const sandbox = { Event, EventTarget, document, queueMicrotask, console,
    setTimeout: () => 1, clearTimeout: () => {},
    addEventListener: events.addEventListener.bind(events),
    LearnGraphSpeech: { postMessage: (raw) => sent.push(JSON.parse(raw)) },
    ...existing }
  sandbox.window = sandbox
  sandbox.top = sandbox
  vm.runInNewContext(source, sandbox)
  const receive = (type, detail = {}) => sandbox.LearnGraphSpeech.onmessage({ data: JSON.stringify({ type, ...detail }) })
  const speak = (text = 'A test sentence.') => {
    const utterance = new sandbox.SpeechSynthesisUtterance(text)
    const log = []
    for (const phase of ['start', 'end', 'error', 'pause', 'resume']) utterance.addEventListener(phase, () => log.push(phase))
    sandbox.speechSynthesis.speak(utterance)
    return { utterance, log, id: sent.at(-1).id }
  }
  return { sandbox, sent, receive, speak, synth: sandbox.speechSynthesis }
}

test('discovers native voices asynchronously and emits voiceschanged', () => {
  const f = fixture()
  assert.deepEqual(f.sent, [{ type: 'voices' }])
  let changed = 0
  f.synth.addEventListener('voiceschanged', () => changed++)
  f.receive('voices', { voices: [{ voiceURI: 'xiaomi-zh', lang: 'zh-CN', localService: true }] })
  assert.equal(f.synth.getVoices()[0].voiceURI, 'xiaomi-zh')
  assert.equal(changed, 1)
  f.synth.getVoices().pop()
  assert.equal(f.synth.getVoices().length, 1)
})

test('keeps a working browser implementation', () => {
  const original = { getVoices() { return [] } }
  const f = fixture({ speechSynthesis: original, SpeechSynthesisUtterance: class {} })
  assert.equal(f.synth, original)
  assert.equal(f.sent.length, 0)
})

test('FIFO waits for real completion and preserves selected voice, rate and volume', () => {
  const f = fixture()
  const first = f.speak()
  const second = new f.sandbox.SpeechSynthesisUtterance('Second sentence')
  Object.assign(second, { voice: { voiceURI: 'xiaomi-zh' }, rate: 1.25, volume: 0.5 })
  f.synth.speak(second)
  assert.equal(f.sent.filter(x => x.type === 'speak').length, 1)
  assert.equal(f.synth.pending, true)
  f.receive('start', { id: first.id })
  f.receive('start', { id: first.id })
  assert.equal(f.synth.speaking, true)
  f.receive('end', { id: first.id })
  assert.deepEqual(first.log, ['start', 'end'])
  assert.equal(f.sent.at(-1).voiceURI, 'xiaomi-zh')
  assert.equal(f.sent.at(-1).rate, 1.25)
  assert.equal(f.sent.at(-1).volume, 0.5)
})

test('cancellation drops queued work and ignores late callbacks during initialization', () => {
  const f = fixture()
  const old = f.speak()
  f.speak('queued')
  f.synth.cancel()
  const next = f.speak('new turn')
  f.receive('start', { id: old.id })
  f.receive('end', { id: old.id })
  assert.deepEqual(old.log, [])
  assert.deepEqual(next.log, [])
  assert.equal(f.synth.pending, true)
  f.receive('start', { id: next.id })
  f.receive('end', { id: next.id })
  assert.deepEqual(next.log, ['start', 'end'])
  assert.equal(f.synth.pending, false)
})

test('pause and resume retain a boundary and ignore the stopped request', () => {
  const f = fixture()
  const job = f.speak('first second third')
  f.receive('start', { id: job.id })
  f.receive('boundary', { id: job.id, charIndex: 6 })
  f.synth.pause()
  assert.equal(f.synth.paused, true)
  f.receive('end', { id: job.id })
  f.synth.resume()
  assert.equal(f.sent.at(-1).text, 'second third')
  const nextId = f.sent.at(-1).id
  f.receive('start', { id: nextId })
  f.receive('end', { id: nextId })
  assert.deepEqual(job.log, ['start', 'pause', 'resume', 'end'])
})

test('splits long UTF-16 input without splitting surrogate pairs and emits one end', () => {
  const f = fixture()
  const text = 'x'.repeat(2999) + String.fromCodePoint(0x1f600) + 'y'.repeat(3500)
  const job = f.speak(text)
  let combined = ''
  while (f.synth.pending || f.synth.speaking) {
    const request = f.sent.at(-1)
    assert.ok(request.text.length <= 3000)
    assert.ok(!/[\uD800-\uDBFF]$/.test(request.text))
    combined += request.text
    f.receive('start', { id: request.id })
    f.receive('end', { id: request.id })
  }
  assert.equal(combined, text)
  assert.deepEqual(job.log, ['start', 'end'])
})

test('native failure is not reported as successful speech and releases the queue', () => {
  const f = fixture()
  const first = f.speak()
  const second = f.speak('next')
  f.receive('error', { id: first.id, error: 'language-unavailable' })
  assert.deepEqual(first.log, ['error'])
  assert.notEqual(f.sent.at(-1).id, first.id)
  assert.deepEqual(second.log, [])
})

test('backgrounding cancels speech without replay when returning', () => {
  const f = fixture()
  f.speak()
  f.speak('queued')
  f.sandbox.document.hidden = true
  f.sandbox.document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(f.sent.at(-1).type, 'cancel')
  assert.equal(f.synth.pending, false)
  assert.equal(f.synth.speaking, false)
})

test('external cancellation reports interruption so the web player does not stay busy', async () => {
  const f = fixture()
  const active = f.speak()
  f.receive('start', { id: active.id })
  const queued = f.speak('pending')
  let error
  active.utterance.onerror = event => { error = event.error }
  f.synth.cancel()
  await Promise.resolve()
  assert.equal(error, 'interrupted')
  assert.deepEqual(active.log, ['start', 'error'])
  assert.deepEqual(queued.log, ['error'])
  assert.equal(f.synth.pending, false)
})
