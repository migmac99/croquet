/**
 * How a room is kept in Durable Object storage.
 *
 * Key-value Durable Object storage bills a write per 4 KB of each value written. A room used to be one value, `state`:
 * its settings and every message since the last snapshot, written whole on every message (about 20 KB, 5 write units,
 * a message). Here the settings stay in `state`, without the messages, and the messages are kept in chunks of at most
 * `CHUNK_BYTES` under `m:<chunk number>`, so a message rewrites only the last chunk (one write unit) and the settings
 * only when something other than the clock moved. Every message is still written before the call that sent it ends,
 * so a late joiner catches up after the object restarts, exactly as before.
 *
 * The chunks are numbered consecutively from `$store.first`; the first `$store.skip` messages of the first chunk were
 * purged by a snapshot. A chunk only ever grows at the end; anything else (a purge that empties whole chunks, a buffer
 * replaced) writes the settings with the new start in the same atomic batch as the chunks it adds and the ones it
 * deletes (no `await` between them: the runtime commits them together).
 *
 * A room stored the old way (`state.messages` filled) is read as it is and moved over on its next write.
 */
import { after } from './time'
import type { SessionState } from './types'

/** A chunk is closed once the next message would take it past this (a write unit is 4,096 bytes; room for the encoding). */
export const CHUNK_BYTES = 3500
const PREFIX = 'm:'
/** The most keys one `delete` takes. */
const DELETE_AT_ONCE = 128
const keyOf = (id: number) => PREFIX + String(id).padStart(12, '0')
const idOf = (key: string) => Number(key.slice(PREFIX.length))

/** The fields a message moves on its own: they are worked out again from the last message when the room is read. */
const CLOCK = new Set(['seq', 'time', 'lastActivity', 'lastMsgTime', 'lastTick'])

interface Chunk {
  id: number
  messages: unknown[][]
  bytes: number
}
interface Pointer {
  v: 1
  first: number
  skip: number
}
type Stored = SessionState & { $store?: Pointer }

/** The storage calls a room uses (the Durable Object's own, or a fake in tests). */
export interface RoomStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(keys: string[]): Promise<number>
  list<T>(options: { prefix: string }): Promise<Map<string, T>>
}

/** About what a message takes in storage (V8 keeps a string with any character past Latin-1 two bytes a character). */
export function bytesOf(message: unknown): number {
  const text = JSON.stringify(message) ?? ''
  return /[^\x00-\xff]/.test(text) ? text.length * 2 : text.length
}

export class RoomStore {
  /** The chunks as stored, holding the very message objects of `state.messages`. */
  private chunks: Chunk[] = []
  private skip = 0
  /** The settings as last written, clock left out: a message that moves only the clock writes no settings. */
  private settings: string | null = null
  /** Read the old way, or a write failed: the next write writes everything again. */
  private rewrite = false

  constructor(private storage: RoomStorage) {}

  /** Reads the room, or null for a room never written. */
  async load(): Promise<SessionState | null> {
    const stored = await this.storage.get<Stored>('state')
    if (!stored) return null
    const pointer = stored.$store
    delete stored.$store
    if (!pointer) {
      // the old way: every message inside `state`
      if (!stored.messages) stored.messages = []
      this.rewrite = true
      this.chunks = []
      this.skip = 0
      this.settings = null
      return stored
    }
    const found = await this.storage.list<unknown[][]>({ prefix: PREFIX })
    const ids = [...found.keys()].map(idOf).sort((a, b) => a - b)
    const leftOver: string[] = []
    this.chunks = []
    this.nextId = Math.max(pointer.first, ids.length ? ids[ids.length - 1] + 1 : 0)
    let want = pointer.first
    for (const id of ids) {
      if (id < pointer.first || id !== want) {
        // before the start (a delete the object didn't live to finish), or past a gap (never written by this code)
        if (id < pointer.first || id > want) leftOver.push(keyOf(id))
        continue
      }
      const messages = found.get(keyOf(id)) ?? []
      this.chunks.push({ id, messages, bytes: messages.reduce((n: number, m) => n + bytesOf(m), 0) })
      want++
    }
    this.skip = this.chunks.length ? Math.min(pointer.skip, this.chunks[0].messages.length) : 0
    stored.messages = this.visible()
    // the clock as the last message left it (the settings are not written for each message)
    const last = stored.messages[stored.messages.length - 1]
    if (last) {
      const seq = last[1] as number
      const time = last[0] as number
      if (after(stored.seq, seq)) stored.seq = seq
      if (time > stored.time) stored.time = time
      if (time > (stored.lastMsgTime ?? 0)) stored.lastMsgTime = time
    }
    this.settings = settingsOf(stored)
    for (let i = 0; i < leftOver.length; i += DELETE_AT_ONCE) await this.storage.delete(leftOver.slice(i, i + DELETE_AT_ONCE))
    return stored
  }

  /**
   * Writes what changed since the last write: the chunks that changed, and the settings when anything but the clock
   * moved, or the start of the chunks did. `quiet`: a message, which moves only the clock and the buffer.
   */
  async save(state: SessionState, { quiet = false }: { quiet?: boolean } = {}): Promise<void> {
    const writes = new Map<string, unknown>()
    const deletes: string[] = []
    let moved = this.rewrite
    const messages = state.messages ?? []

    if (!this.appendedTo(messages, writes)) {
      // anything but messages added at the end: find what is still there from the front, else start over
      const shown = this.visible()
      const from = messages.length ? shown.indexOf(messages[0]) : shown.length
      const kept = from === -1 ? 0 : shown.length - from
      const same = !this.rewrite && from !== -1 && kept <= messages.length && sameRefs(shown, from, messages, kept)
      if (same) {
        // purged at the front, perhaps added at the end
        this.skip += from
        while (this.chunks.length && this.skip >= this.chunks[0].messages.length) {
          this.skip -= this.chunks[0].messages.length
          deletes.push(keyOf(this.chunks.shift()!.id))
        }
        if (from > 0) moved = true
        this.append(messages.slice(kept), writes)
      } else {
        // replaced: new chunks after the old ones, the old ones deleted
        const next = this.chunks.length ? this.chunks[this.chunks.length - 1].id + 1 : 0
        for (const c of this.chunks) deletes.push(keyOf(c.id))
        this.chunks = []
        this.skip = 0
        this.append(messages, writes, next)
        moved = true
      }
    }

    const settings = settingsOf(state)
    if (!quiet || moved || settings !== this.settings) {
      const first = this.chunks.length ? this.chunks[0].id : this.nextId
      writes.set('state', { ...state, messages: [], $store: { v: 1, first, skip: this.skip } satisfies Pointer })
      this.settings = settings
      this.rewrite = false
    }

    // one batch: no `await` between them, so the runtime commits them together
    const done: Promise<unknown>[] = []
    for (const [key, value] of writes) done.push(this.storage.put(key, value))
    for (let i = 0; i < deletes.length; i += DELETE_AT_ONCE) done.push(this.storage.delete(deletes.slice(i, i + DELETE_AT_ONCE)))
    try {
      await Promise.all(done)
    } catch (err) {
      // what is stored is no longer known: the next write writes the room again whole
      this.rewrite = true
      throw err
    }
  }

  /** The number the next new chunk takes. */
  private nextId = 0

  private visible(): unknown[][] {
    const all: unknown[][] = []
    this.chunks.forEach((c, i) => {
      for (let j = i === 0 ? this.skip : 0; j < c.messages.length; j++) all.push(c.messages[j])
    })
    return all
  }

  private get count(): number {
    let n = -this.skip
    for (const c of this.chunks) n += c.messages.length
    return n
  }

  /** The cheap case, checked first: the stored messages, the same objects, and some added after them. */
  private appendedTo(messages: unknown[][], writes: Map<string, unknown>): boolean {
    if (this.rewrite) return false
    const count = this.count
    if (messages.length < count) return false
    if (count > 0) {
      const first = this.chunks[0].messages[this.skip]
      const lastChunk = this.chunks[this.chunks.length - 1]
      const last = lastChunk.messages[lastChunk.messages.length - 1]
      if (messages[0] !== first || messages[count - 1] !== last) return false
    }
    if (messages.length > count) this.append(messages.slice(count), writes)
    return true
  }

  private append(added: unknown[][], writes: Map<string, unknown>, start?: number): void {
    if (start !== undefined) this.nextId = Math.max(this.nextId, start)
    for (const m of added) {
      const bytes = bytesOf(m)
      let last = this.chunks[this.chunks.length - 1]
      if (!last || (last.messages.length > 0 && last.bytes + bytes > CHUNK_BYTES)) {
        const id = Math.max(this.nextId, last ? last.id + 1 : 0)
        last = { id, messages: [], bytes: 0 }
        this.chunks.push(last)
        this.nextId = id + 1
      }
      last.messages.push(m)
      last.bytes += bytes
      writes.set(keyOf(last.id), last.messages)
    }
    if (this.chunks.length) this.nextId = Math.max(this.nextId, this.chunks[this.chunks.length - 1].id + 1)
  }
}

function sameRefs(a: unknown[][], from: number, b: unknown[][], n: number): boolean {
  for (let i = 0; i < n; i++) if (a[from + i] !== b[i]) return false
  return true
}

/** The room's settings as text, its own clock fields and its messages left out (a snapshot's `seq` inside is kept). */
function settingsOf(state: SessionState): string {
  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(state)) if (key !== 'messages' && !CLOCK.has(key)) rest[key] = value
  return JSON.stringify(rest)
}
