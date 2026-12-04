import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHUNK_BYTES, RoomStore, bytesOf, type RoomStorage } from './room-store'
import type { SessionState } from './types'
import { makeRoom, StrictClient } from '../test/room'

/** A key-value Durable Object storage on a map that bills as Cloudflare does: a 4 KB unit a value written, one a key deleted. */
function fakeStorage() {
  const kept = new Map<string, string>()
  const s = {
    kept,
    units: 0,
    fails: false,
    async get<T>(k: string) {
      return kept.has(k) ? (JSON.parse(kept.get(k)!) as T) : undefined
    },
    async put(k: string, v: unknown) {
      if (s.fails) throw new Error('put failed')
      const text = JSON.stringify(v)
      kept.set(k, text)
      s.units += Math.max(1, Math.ceil(text.length / 4096))
    },
    async delete(keys: string[]) {
      if (s.fails) throw new Error('delete failed')
      if (keys.length > 128) throw new Error('delete takes at most 128 keys')
      let n = 0
      for (const k of keys) if (kept.delete(k)) n++
      s.units += keys.length
      return n
    },
    async list<T>({ prefix }: { prefix: string }) {
      const keys = [...kept.keys()].filter((k) => k.startsWith(prefix)).sort()
      return new Map(keys.map((k) => [k, JSON.parse(kept.get(k)!) as T]))
    },
  }
  return s satisfies RoomStorage
}

const I = 0xfffffff0 >>> 0
function room(): SessionState {
  return {
    id: 'r',
    time: 0,
    seq: I,
    createdAt: 1,
    lastActivity: 1,
    timeline: 't',
    tick: 50,
    delay: 0,
    scale: 1,
    scaledStart: 1,
    rawStart: 1,
    lastTick: 0,
    lastMsgTime: 0,
    messages: [],
    snapshotHistory: [],
  }
}
/** A message as the reflector buffers one: [time, seq, payload, latency]. */
function send(state: SessionState, payload = 'x'.repeat(300)) {
  state.seq = (state.seq + 1) >>> 0
  state.time += 50
  state.lastActivity++
  const m = [state.time, state.seq, payload, 0]
  state.messages.push(m)
  return m
}
async function reread(storage: RoomStorage) {
  return new RoomStore(storage).load()
}

describe('the room store', () => {
  it('a message costs about one write unit, not the whole room', async () => {
    const storage = fakeStorage()
    const store = new RoomStore(storage)
    const state = room()
    await store.save(state)
    storage.units = 0
    for (let i = 0; i < 400; i++) {
      send(state)
      await store.save(state, { quiet: true })
    }
    // the old way wrote every message so far each time: 400 × (400 × 330 / 2) / 4096 ≈ 6,400 units
    expect(storage.units / 400).toBeLessThan(1.05)
  })

  it('reads back every message, its number and its time after a restart, the numbers wrapping on the way', async () => {
    const storage = fakeStorage()
    const store = new RoomStore(storage)
    const state = room()
    await store.save(state)
    for (let i = 0; i < 100; i++) {
      send(state, `m${i}`.padEnd(200 + ((i * 37) % 900), '.'))
      await store.save(state, { quiet: true })
    }
    const back = (await reread(storage))!
    expect(back.messages).toEqual(state.messages)
    expect(back.seq).toBe(state.seq)
    expect(back.seq).toBeLessThan(I) // wrapped past 2^32
    expect(back.time).toBe(state.time)
    expect(back.lastMsgTime).toBe(state.time)
  })

  it('a snapshot purges whole chunks, and what is left is read back exactly', async () => {
    const storage = fakeStorage()
    const store = new RoomStore(storage)
    const state = room()
    await store.save(state)
    for (let i = 0; i < 60; i++) send(state, `m${i}`.padEnd(500, '.'))
    await store.save(state, { quiet: true })
    const chunksBefore = [...storage.kept.keys()].filter((k) => k.startsWith('m:')).length
    state.messages.splice(0, 37)
    state.snapshotSeq = state.messages[0][1] as number
    await store.save(state)
    const chunksAfter = [...storage.kept.keys()].filter((k) => k.startsWith('m:')).length
    expect(chunksAfter).toBeLessThan(chunksBefore)
    expect((await reread(storage))!.messages).toEqual(state.messages)
    state.messages.length = 0
    await store.save(state)
    expect([...storage.kept.keys()].filter((k) => k.startsWith('m:'))).toEqual([])
    expect((await reread(storage))!.messages).toEqual([])
    // numbering goes on after an empty buffer: a new chunk never lands on an old key
    send(state)
    await store.save(state, { quiet: true })
    expect((await reread(storage))!.messages).toEqual(state.messages)
  })

  it('a snapshot after a long buffer deletes its many chunks 128 keys at a time', async () => {
    const storage = fakeStorage()
    const store = new RoomStore(storage)
    const state = room()
    await store.save(state)
    for (let i = 0; i < 600; i++) send(state, 'x'.repeat(3000))
    await store.save(state, { quiet: true })
    state.messages.length = 0
    await store.save(state)
    expect([...storage.kept.keys()].filter((k) => k.startsWith('m:'))).toEqual([])
  })

  it('a message that moves only the clock writes no settings; anything else does', async () => {
    const storage = fakeStorage()
    const store = new RoomStore(storage)
    const state = room()
    await store.save(state)
    const settings = storage.kept.get('state')
    send(state)
    await store.save(state, { quiet: true })
    expect(storage.kept.get('state')).toBe(settings)
    state.usersJoined = ['a']
    send(state)
    await store.save(state, { quiet: true })
    expect(storage.kept.get('state')).not.toBe(settings)
    // a field named like the clock inside the settings is the settings' own
    const before = storage.kept.get('state')
    state.snapshotHistory!.push({ time: 5, seq: 9, size: 0, createdAt: 1, source: 'direct' })
    send(state)
    await store.save(state, { quiet: true })
    expect(storage.kept.get('state')).not.toBe(before)
  })

  it('a room stored the old way is read as it is and moved over on its next write', async () => {
    const storage = fakeStorage()
    const old = room()
    for (let i = 0; i < 30; i++) send(old)
    await storage.put('state', old)
    const store = new RoomStore(storage)
    const state = (await store.load())!
    expect(state.messages).toEqual(old.messages)
    send(state)
    await store.save(state, { quiet: true })
    expect(JSON.parse(storage.kept.get('state')!).messages).toEqual([])
    expect((await reread(storage))!.messages).toEqual(state.messages)
  })

  it('after a failed write the next one writes the room again whole', async () => {
    const storage = fakeStorage()
    const store = new RoomStore(storage)
    const state = room()
    await store.save(state)
    for (let i = 0; i < 40; i++) {
      send(state, 'x'.repeat(400))
      storage.fails = i >= 10 && i < 20
      await store.save(state, { quiet: true }).catch(() => {})
    }
    storage.fails = false
    expect((await reread(storage))!.messages).toEqual(state.messages)
  })

  it('a chunk left before the start (a delete cut short) is ignored and removed when the room is read', async () => {
    const storage = fakeStorage()
    const store = new RoomStore(storage)
    const state = room()
    await store.save(state)
    for (let i = 0; i < 30; i++) send(state, 'x'.repeat(600))
    await store.save(state, { quiet: true })
    const firstKey = [...storage.kept.keys()].filter((k) => k.startsWith('m:')).sort()[0]
    const leftOver = storage.kept.get(firstKey)!
    state.messages.splice(0, 20)
    await store.save(state)
    storage.kept.set(firstKey, leftOver)
    expect((await reread(storage))!.messages).toEqual(state.messages)
    expect(storage.kept.has(firstKey)).toBe(false)
  })

  it('chunks stay within a write unit, and a message bigger than one is a chunk of its own', async () => {
    const storage = fakeStorage()
    const store = new RoomStore(storage)
    const state = room()
    await store.save(state)
    for (let i = 0; i < 50; i++) send(state, 'x'.repeat(i === 25 ? 9000 : 120 + i * 13))
    await store.save(state, { quiet: true })
    for (const [k, v] of storage.kept) {
      if (!k.startsWith('m:')) continue
      const chunk = JSON.parse(v) as unknown[][]
      if (chunk.length > 1) expect(chunk.reduce((n, m) => n + bytesOf(m), 0)).toBeLessThanOrEqual(CHUNK_BYTES)
    }
    expect((await reread(storage))!.messages).toEqual(state.messages)
  })

  it('whatever is done to the buffer, a restart reads back exactly what is in memory', async () => {
    let seed = 7
    const r = () => ((seed = (seed * 1664525 + 1013904223) >>> 0), seed / 0x100000000)
    for (let run = 0; run < 40; run++) {
      const storage = fakeStorage()
      let store = new RoomStore(storage)
      let state = room()
      await store.save(state)
      for (let step = 0; step < 150; step++) {
        const p = r()
        if (p < 0.6) send(state, 'p'.repeat(50 + Math.floor(r() * 2000)))
        else if (p < 0.72) state.messages.splice(0, Math.floor(r() * (state.messages.length + 1)))
        else if (p < 0.76) state.messages = state.messages.map((m) => [...m])
        else if (p < 0.8) state.messages = []
        else if (p < 0.85) state.usersJoined = [`u${step}`]
        else if (p < 0.9) {
          store = new RoomStore(storage)
          state = (await store.load())!
          continue
        }
        await store.save(state, { quiet: p < 0.6 })
        const back = (await reread(storage))!
        expect(back.messages).toEqual(state.messages)
        // no chunk is stored that the room doesn't read
        const chunks = [...storage.kept.keys()].filter((k) => k.startsWith('m:')).map((k) => JSON.parse(storage.kept.get(k)!) as unknown[][])
        const held = chunks.reduce((n, c) => n + c.length, 0)
        expect(held - back.messages.length).toBeLessThan(chunks[0]?.length ?? 1)
      }
    }
  })
})

describe('a room on the reflector', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())
  it('two players sending: about one write unit a message, and a late joiner after a restart catches up', async () => {
    const r = await makeRoom()
    const a = new StrictClient(r, 'a')
    const b = new StrictClient(r, 'b')
    await a.join()
    await b.join()
    await r.flush()
    r.writeUnits = 0
    for (let i = 0; i < 300; i++) await r.send(i % 2 ? a.ws : b.ws, `pose ${i} `.padEnd(250, '.'))
    expect(r.writeUnits / 300).toBeLessThan(1.1)
    await r.restart()
    const c = new StrictClient(r, 'c')
    await c.join()
    await r.flush()
    a.pump()
    c.pump()
    expect(c.history.slice(-300)).toEqual(a.history.slice(-300))
  })
})
