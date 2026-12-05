/**
 * A peer that stops answering leaves the room.
 *
 * What went wrong before (synq.alma.dev, seen in its log since 2026-11-14): a client froze (a tab put to sleep, a
 * Chromebook lid closed), the synchronizer closed it after 60 s, and the runtime went on listing its connection until
 * the object restarted, because the peer never answered the close. Everything that read the runtime's list counted it:
 * every broadcast threw at it ("Broadcast send error … after close", 20 times a second), every who-is-here message
 * counted it, its player never left anyone's model, and once everyone else had gone the room went on ticking for it.
 *
 * Nothing here changes what the clients run: a frozen peer now leaves with the same who-is-here message any leaving
 * client gets, in the same buffer, in the same order. These cases fail on the code from before `letGo`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bufferGaps, makeRoom, StrictClient, type FakeSocket, type Room } from '../test/room'

beforeEach(() => {
  vi.useFakeTimers({ now: 1_700_000_000_000 })
  for (const k of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, k).mockImplementation(() => {})
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** Lets `ms` go by while `alive` keep answering (a heartbeat every 5 s, as the client's own) and the rest say nothing. */
async function wait(room: Room, ms: number, alive: StrictClient[]) {
  for (let t = 0; t < ms; t += 5000) {
    for (const c of alive) await room.sync.webSocketMessage(c.ws, JSON.stringify({ action: 'PULSE' }))
    await room.flush(Math.min(5000, ms - t))
  }
}

/** The who-is-here messages a client was sent. */
const usersMessages = (c: StrictClient): { active: number; joined?: string[]; left?: string[] }[] =>
  c.ws.frames.filter((f) => f.action === 'RECV' && f.args[2]?.what === 'users').map((f) => f.args[2])

/** Lines the synchronizer logged about failing to send. */
const sendFailures = () => vi.mocked(console.error).mock.calls.filter((c) => /send error|Error sending tick|Error checking client/.test(String(c[0]))).length

const listed = (room: Room) => room.sockets.filter((s) => !s.closed)

async function roomWithFrozen() {
  const room = await makeRoom()
  const a = new StrictClient(room, 'a')
  const z = new StrictClient(room, 'zombie')
  await a.join()
  await room.flush()
  await z.join()
  await room.flush()
  a.pump()
  z.ws.frozen = true
  return { room, a, z }
}

describe('a peer that stops answering', () => {
  it('leaves the room for the others, once, with the same who-is-here message any leaving client gets', async () => {
    const { room, a, z } = await roomWithFrozen()
    await wait(room, 70_000, [a])
    a.pump()
    // the runtime still lists it: the peer never answered the close
    expect(listed(room)).toContain(z.ws)
    expect(z.ws.closing?.code).toBe(4001)
    const leaving = usersMessages(a).filter((u) => u.left?.includes('zombie'))
    expect(leaving).toHaveLength(1)
    expect(leaving[0]!.active).toBe(1)
    // buffered like any message: a late joiner runs it too, in the same order
    expect(bufferGaps(room)).toEqual([])
    const late = new StrictClient(room, 'late')
    await late.join()
    await room.flush()
    late.pump()
    a.pump()
    expect(late.seq).toBe(a.seq)
    expect(late.history.slice(-3)).toEqual(a.history.slice(-3))
  })

  it('is no longer sent to, nor counted, while the runtime goes on listing it', async () => {
    const { room, a, z } = await roomWithFrozen()
    await wait(room, 70_000, [a])
    const failedBefore = sendFailures()
    for (let i = 0; i < 20; i++) await room.send(a.ws, `m${i}`)
    await wait(room, 10_000, [a])
    expect(sendFailures()).toBe(failedBefore)
    expect(z.ws.frames.filter((f) => f.action === 'RECV' && f.args[2] === 'm0')).toHaveLength(0)
    // a joiner's who-is-here message counts the two who are here
    const v = new StrictClient(room, 'v')
    await v.join()
    await room.flush()
    a.pump()
    const last = usersMessages(a).at(-1)!
    expect(last.joined).toEqual(['v'])
    expect(last.active).toBe(2)
    const health = await (await room.sync.fetch(new Request('https://do/health'))).json()
    expect(health).toMatchObject({ clients: 2, listed: 3 })
  })

  it('takes nothing from what it sends if it wakes before reading the close', async () => {
    const { room, a, z } = await roomWithFrozen()
    await wait(room, 70_000, [a])
    const before = room.state().messages.length
    await room.send(z.ws, 'from-the-frozen')
    await room.flush()
    expect(room.state().messages.length).toBe(before)
    expect(room.state().messages.map((m: any[]) => m[2])).not.toContain('from-the-frozen')
  })

  it('stops the ticks once it is the only one listed', async () => {
    const { room, a, z } = await roomWithFrozen()
    await wait(room, 10_000, [a])
    await room.drop(a.ws, 1000)
    await wait(room, 70_000, [])
    expect(listed(room)).toEqual([z.ws])
    expect(room.sync.tickInterval).toBeNull()
    const sentAfter = z.ws.frames.length
    await room.flush(5000)
    expect(z.ws.frames.length).toBe(sentAfter)
  })

  it('stays out after the object is made again, even if the runtime then says it is open', async () => {
    const { room, a, z } = await roomWithFrozen()
    await wait(room, 70_000, [a])
    await room.drop(a.ws, 1000)
    await room.restart()
    z.ws.readyState = 1
    expect(room.sync.tickInterval).toBeNull()
    const c = new StrictClient(room, 'c')
    await c.join()
    await room.flush()
    c.pump()
    expect(usersMessages(c).at(-1)).toMatchObject({ joined: ['c'], active: 1 })
  })

  it('a connection whose send fails leaves the same way', async () => {
    const { room, a, z } = await roomWithFrozen()
    z.ws.frozen = false
    z.ws.dead = true
    await room.send(a.ws, 'x')
    await room.flush(1000)
    a.pump()
    expect(usersMessages(a).filter((u) => u.left?.includes('zombie'))).toHaveLength(1)
    expect(bufferGaps(room)).toEqual([])
  })
})

describe('a client that closes its connection', () => {
  it('is not counted in the who-is-here message about its leaving, though the runtime lists it while that is handled', async () => {
    const room = await makeRoom()
    const a = new StrictClient(room, 'a')
    const b = new StrictClient(room, 'b')
    await a.join()
    await b.join()
    await room.flush()
    await room.drop(b.ws, 1000)
    await room.flush()
    a.pump()
    expect(usersMessages(a).at(-1)).toMatchObject({ left: ['b'], active: 1 })
  })

  it('the last one to leave stops the ticks', async () => {
    const room = await makeRoom()
    const a = new StrictClient(room, 'a')
    await a.join()
    await room.flush()
    await room.drop(a.ws, 1000)
    expect(room.sync.tickInterval).toBeNull()
  })
})
