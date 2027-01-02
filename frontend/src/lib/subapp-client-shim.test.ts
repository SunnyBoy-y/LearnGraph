import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { SUBAPP_CLIENT } from './subapp-client-shim'

function client(acceptsPurpose: boolean) {
  const postMessage = vi.fn()
  const addEventListener = vi.fn()
  const win = { addEventListener }
  const sdk = runInNewContext(`${SUBAPP_CLIENT}\nwindow.__lgSubapp`, {
    window: win, parent: { postMessage }, queueMicrotask, setTimeout, clearTimeout,
  })
  const receive = (event_type: string, payload: object) =>
    addEventListener.mock.calls[0][1]({ data: { event_type, payload } })
  receive('renderer.unlock', { token: 'session', accepts_analysis_purpose: acceptsPurpose })
  const ack = (index: number, status = 'persisted') => receive('component.event.ack', {
    client_event_id: postMessage.mock.calls[index][0].payload.client_event_id, status,
  })
  return { sdk, postMessage, ack, receive }
}

describe('subapp SDK', () => {
  it('keeps the preview gateway and inline SDK identical', () => {
    const gateway = readFileSync(resolve('../backend/app/preview.py'), 'utf8').replaceAll('\r\n', '\n')
    expect(gateway).toContain(`SUBAPP_CLIENT = r"""${SUBAPP_CLIENT}"""`)
  })

  it('pairs the legacy progress event with its helper and waits for the final ACK', async () => {
    const { sdk, postMessage, ack } = client(false)
    const status = vi.fn()
    sdk.onStatus(status)
    const tracked = sdk.track('analysis.requested', { progress: 0 })
    const request = sdk.requestAnalysis('review')
    await Promise.resolve()
    expect(tracked).toBe(request)
    expect(postMessage).toHaveBeenCalledTimes(1)
    const payload = postMessage.mock.calls[0][0].payload
    expect(payload).toMatchObject({ type: 'analysis.requested', progress: 0 })
    expect(payload).not.toHaveProperty('purpose')
    ack(0, 'retrying')
    ack(0)
    await expect(request).resolves.toMatchObject({ status: 'persisted' })
    expect(status.mock.calls.map(([value]) => value)).toEqual(['retrying', 'persisted'])
  })

  it('retains declared purpose and does not merge distinct clicks', async () => {
    const { sdk, postMessage, ack } = client(true)
    const first = sdk.requestAnalysis('first', { progress: 0.5 })
    const second = sdk.requestAnalysis('second')
    await Promise.resolve()
    expect(postMessage).toHaveBeenCalledTimes(2)
    expect(postMessage.mock.calls[0][0].payload).toMatchObject({ purpose: 'first', progress: 0.5 })
    expect(postMessage.mock.calls[1][0].payload.purpose).toBe('second')
    ack(0)
    ack(1, 'rejected')
    await expect(first).resolves.toMatchObject({ status: 'persisted' })
    await expect(second).rejects.toMatchObject({ status: 'rejected' })
  })

  it('delivers the host state_version and ignores stale updates', () => {
    const { sdk, receive } = client(false)
    const handler = vi.fn()
    sdk.onState(handler)
    receive('renderer.state', { state_version: 2, state: { step: 2 } })
    receive('renderer.state', { version: 1, state: { step: 1 } })
    expect(handler).toHaveBeenCalledExactlyOnceWith({ step: 2 }, 2)
  })
})
