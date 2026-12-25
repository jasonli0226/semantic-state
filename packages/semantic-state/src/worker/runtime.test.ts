import { describe, expect, it, vi } from 'vitest'
import type { VectorCache } from '../cache/vectorCache.ts'
import { defaultScorer } from '../core/rank.ts'
import type { Id, Vec } from '../core/types.ts'
import type { Embedder } from './embedder.ts'
import type { FromWorker, ToWorker } from './protocol.ts'
import { type SemanticWorkerConfig, createWorkerRuntime } from './runtime.ts'

interface Doc {
  readonly id: string
  readonly text: string
  readonly group?: string
}

/** Embeds by keyword: "fire" → x axis, "water" → y axis, anything else → z. */
const keywordVector = (text: string): Vec => new Float32Array(text.includes('fire') ? [1, 0, 0] : text.includes('water') ? [0, 1, 0] : [0, 0, 1])

function fakeEmbedder(opts: { fail?: boolean } = {}): Embedder & { calls: string[][] } {
  const calls: string[][] = []
  return {
    calls,
    async embed(texts, onProgress) {
      calls.push([...texts])
      onProgress(0.5)
      if (opts.fail) throw new Error('offline')
      return texts.map(keywordVector)
    },
  }
}

/** A keyword embedder that holds every call until open() — a model still downloading. */
function gatedEmbedder(): Embedder & { calls: string[][]; open: () => void } {
  let open = () => {}
  const gate = new Promise<void>((resolve) => (open = resolve))
  const inner = fakeEmbedder()
  return {
    calls: inner.calls,
    open,
    async embed(texts, onProgress) {
      await gate
      return inner.embed(texts, onProgress)
    },
  }
}

/** A keyword embedder where every call waits until the test releases it; release() finishes the oldest waiting call. */
function steppedEmbedder(): Embedder & { calls: string[][]; release: () => void } {
  const calls: string[][] = []
  const gates: (() => void)[] = []
  return {
    calls,
    release: () => gates.shift()?.(),
    async embed(texts) {
      calls.push([...texts])
      await new Promise<void>((resolve) => gates.push(resolve))
      return texts.map(keywordVector)
    },
  }
}

/** A keyword embedder that throws on the given call numbers (1-based). */
function failingOn(...failing: number[]): Embedder & { calls: string[][] } {
  const inner = fakeEmbedder()
  let count = 0
  return {
    calls: inner.calls,
    async embed(texts, onProgress) {
      count++
      if (failing.includes(count)) {
        inner.calls.push([...texts])
        throw new Error('offline')
      }
      return inner.embed(texts, onProgress)
    },
  }
}

function harness(config: Partial<SemanticWorkerConfig<Doc>> = {}) {
  const out: FromWorker<Doc>[] = []
  let listener: ((e: MessageEvent<ToWorker<Doc>>) => void) | null = null
  const port = {
    postMessage: (m: FromWorker<Doc>) => out.push(m),
    addEventListener: (_t: 'message', fn: (e: MessageEvent<ToWorker<Doc>>) => void) => {
      listener = fn
    },
  }
  const embedder = fakeEmbedder()
  const runtime = createWorkerRuntime<Doc>(
    { id: (d) => d.id, text: (d) => d.text, embedder, interests: { mode: 'multi' }, ...config },
    port,
    { resourceCount: () => 0 },
  )
  const dispatch = (m: ToWorker<Doc>) => listener?.({ data: m } as MessageEvent<ToWorker<Doc>>)
  const send = async (m: ToWorker<Doc>) => {
    dispatch(m)
    await runtime.idle()
  }
  const last = <K extends FromWorker<Doc>['type']>(type: K) =>
    out.filter((m): m is Extract<FromWorker<Doc>, { type: K }> => m.type === type).at(-1)
  return { out, dispatch, send, last, embedder, runtime }
}

const docs: Doc[] = [
  { id: 'a', text: 'fire lizard', group: 'g1' },
  { id: 'b', text: 'fire dragon', group: 'g1' },
  { id: 'c', text: 'water turtle', group: 'g2' },
  { id: 'd', text: 'rock snake', group: 'g3' },
]

const sixDocs: Doc[] = [
  { id: 'f1', text: 'fire one' },
  { id: 'f2', text: 'fire two' },
  { id: 'w1', text: 'water one' },
  { id: 'w2', text: 'water two' },
  { id: 'r1', text: 'rock one' },
  { id: 'r2', text: 'rock two' },
]

const resultsFor = (h: ReturnType<typeof harness>, query: string) =>
  h.out.filter((m): m is Extract<FromWorker<Doc>, { type: 'results' }> => m.type === 'results' && m.query === query)

const progressOf = (h: ReturnType<typeof harness>) =>
  h.out.filter((m): m is Extract<FromWorker<Doc>, { type: 'embedProgress' }> => m.type === 'embedProgress').map(({ done, total }) => [done, total])

/** An in-memory VectorCache that records its calls. */
function memoryCache(
  initial: readonly (readonly [Id, string, Vec])[] = [],
  opts: { failGet?: boolean; failSet?: boolean; failDelete?: boolean; setGate?: Promise<void> } = {},
) {
  let entries = new Map(initial.map(([id, text, vector]) => [id, { text, vector }] as const))
  const gets: Id[][] = []
  const sets: (readonly [Id, string, Vec])[][] = []
  const deletes: Id[][] = []
  /** Completed operations in order, to check a delete never lands before an earlier write. */
  const log: string[] = []
  const cache: VectorCache = {
    async get(requested) {
      gets.push(requested.map(([id]) => id))
      if (opts.failGet) throw new Error('disk')
      return new Map(
        requested.flatMap(([id, text]) => {
          const hit = entries.get(id)
          return hit?.text === text ? [[id, hit.vector] as const] : []
        }),
      )
    },
    async set(written) {
      sets.push([...written])
      await opts.setGate
      if (opts.failSet) throw new Error('quota')
      entries = new Map([...entries, ...written.map(([id, text, vector]) => [id, { text, vector }] as const)])
      log.push('set')
    },
    async delete(ids) {
      deletes.push([...ids])
      if (opts.failDelete) throw new Error('disk')
      entries = new Map([...entries].filter(([id]) => !ids.includes(id)))
      log.push('delete')
    },
    async clear() {
      entries = new Map()
    },
  }
  return { cache, gets, sets, deletes, log }
}

const cached = (ds: readonly Doc[]) => ds.map((d) => [d.id, d.text, keywordVector(d.text)] as const)

describe('worker runtime', () => {
  it('announces ready with the initial weights', async () => {
    const h = harness({ weights: { text: 2 } })
    await h.runtime.idle()
    expect(h.out[0]).toEqual({ type: 'ready', weights: { text: 2 } })
  })

  it('embeds on upsert, ranks watched queries and returns items with results', async () => {
    const h = harness()
    await h.send({ type: 'upsert', items: docs })
    await h.send({ type: 'watch', query: 'water' })
    const result = h.last('results')!
    expect(result.query).toBe('water')
    expect(result.result.ranked[0]).toMatchObject({ id: 'c', item: docs[2], reason: { kind: 'search' } })
    expect(result.result.itemCount).toBe(4)
    expect(h.last('modelReady')).toBeDefined()
  })

  it('does not re-embed unchanged items, but does re-embed edited ones', async () => {
    const h = harness()
    await h.send({ type: 'upsert', items: docs })
    await h.send({ type: 'upsert', items: docs })
    await h.send({ type: 'upsert', items: [{ ...docs[0], text: 'water lizard' }] })
    expect(h.embedder.calls.map((c) => c.length)).toEqual([4, 1])
  })

  it('uses precomputed vectors instead of embedding', async () => {
    const h = harness({ precomputed: async () => [['a', new Float32Array([1, 0, 0])] as const] })
    await h.runtime.idle()
    await h.send({ type: 'upsert', items: [docs[0]] })
    expect(h.embedder.calls).toEqual([])
  })

  it('accepts vectors sent with the items', async () => {
    const h = harness()
    await h.send({ type: 'upsert', items: [docs[0]], vectors: [['a', new Float32Array([1, 0, 0])]] })
    expect(h.embedder.calls).toEqual([])
  })

  it('an empty query ranks by interests only and never loads the model for it', async () => {
    const h = harness({ precomputed: async () => docs.map((d, i) => [d.id, new Float32Array([i === 2 ? 0 : 1, i === 2 ? 1 : 0, 0])] as const) })
    await h.send({ type: 'upsert', items: docs })
    await h.send({ type: 'watch', query: '' })
    expect(h.last('results')!.result.ranked).toEqual([])
    await h.send({ type: 'interact', id: 'a', kind: 'open' })
    const ranked = h.last('results')!.result.ranked
    expect(ranked[0]).toMatchObject({ id: 'b', reason: { kind: 'interest', becauseOf: 'a' } })
    expect(h.embedder.calls).toEqual([])
  })

  it('groups by key and reports how many were folded', async () => {
    const h = harness({ group: { key: (d) => d.group ?? d.id } })
    await h.send({ type: 'upsert', items: docs })
    await h.send({ type: 'watch', query: 'fire' })
    const { ranked, extras } = h.last('results')!.result
    expect(ranked.filter((r) => r.id === 'a' || r.id === 'b')).toHaveLength(1)
    expect(extras).toEqual([[ranked[0].id, 1]])
  })

  it('removes items, forgets interactions and resets', async () => {
    const h = harness()
    await h.send({ type: 'upsert', items: docs })
    await h.send({ type: 'watch', query: 'fire' })
    await h.send({ type: 'remove', ids: ['a'] })
    expect(h.last('results')!.result.ranked.map((r) => r.id)).not.toContain('a')
    await h.send({ type: 'interact', id: 'c', kind: 'open' })
    expect(h.last('results')!.result.interests.map((i) => i.id)).toEqual(['c'])
    await h.send({ type: 'forget', id: 'c' })
    expect(h.last('results')!.result.interests).toEqual([])
    await h.send({ type: 'reset', items: [docs[3]] })
    expect(h.last('results')!.result.itemCount).toBe(1)
    expect(h.embedder.calls).toHaveLength(2) // docs + query; reset reused the cached vector
  })

  it('stops ranking a query once unwatched', async () => {
    const h = harness()
    await h.send({ type: 'upsert', items: docs })
    await h.send({ type: 'watch', query: 'fire' })
    await h.send({ type: 'unwatch', query: 'fire' })
    const before = h.out.length
    await h.send({ type: 'interact', id: 'a', kind: 'open' })
    expect(h.out.slice(before).filter((m) => m.type === 'results')).toEqual([])
  })

  it('answers "similar to" outside the item’s own group', async () => {
    const h = harness({ group: { key: (d) => d.group ?? d.id } })
    await h.send({ type: 'upsert', items: docs })
    await h.send({ type: 'similar', id: 'a', k: 2 })
    const similar = h.last('similar')!
    expect(similar.results.map((r) => r.id)).not.toContain('b')
    expect(similar.results).toHaveLength(2)
  })

  it('reports model failures without breaking ranking', async () => {
    const h = harness({ embedder: fakeEmbedder({ fail: true }), precomputed: async () => [['a', new Float32Array([1, 0, 0])] as const] })
    await h.send({ type: 'upsert', items: [docs[0]] })
    await h.send({ type: 'watch', query: 'fire' })
    expect(h.last('modelError')!.message).toBe('offline')
    expect(h.last('results')!.result.ranked).toEqual([])
  })

  it('emits vectors when asked (for baselines that rank elsewhere)', async () => {
    const h = harness({ emitVectors: true })
    await h.send({ type: 'upsert', items: [docs[0]] })
    await h.send({ type: 'watch', query: 'fire' })
    expect(h.last('embedded')!.vectors.map(([id]: readonly [Id, Vec]) => id)).toEqual(['a'])
    expect(h.last('queryEmbedded')!.query).toBe('fire')
  })

  it('applies new weights', async () => {
    const h = harness()
    await h.send({ type: 'weights', weights: { text: 0.5 } })
    expect(h.last('results')).toBeUndefined() // nothing watched yet
    await h.send({ type: 'upsert', items: docs })
    await h.send({ type: 'watch', query: 'fire' })
    expect(h.last('results')).toBeDefined()
  })

  describe('while a query waits for the model', () => {
    const precomputed = async () => docs.map((d) => [d.id, keywordVector(d.text)] as const)

    it('still answers similar-item requests and clicks', async () => {
      const h = harness({ embedder: { embed: () => new Promise<Vec[]>(() => {}) }, precomputed })
      await h.send({ type: 'upsert', items: docs })
      h.dispatch({ type: 'watch', query: 'fire' })
      h.dispatch({ type: 'similar', id: 'a', k: 2 })
      h.dispatch({ type: 'interact', id: 'c', kind: 'open' })
      await vi.waitFor(() => expect(h.last('results')?.result.interests.map((i) => i.id)).toEqual(['c']))
      expect(h.last('similar')!.results.map((r) => r.id)).toContain('b')
    })

    it('ranks the query once its vector arrives, after the state changes sent before it', async () => {
      const embedder = gatedEmbedder()
      const h = harness({ embedder, precomputed })
      await h.send({ type: 'upsert', items: docs })
      h.dispatch({ type: 'watch', query: 'fire' })
      h.dispatch({ type: 'interact', id: 'c', kind: 'open' })
      embedder.open()
      await h.runtime.idle()
      const { result } = resultsFor(h, 'fire').at(-1)!
      expect(result.ranked[0]).toMatchObject({ reason: { kind: 'search' } })
      expect(['a', 'b']).toContain(result.ranked[0].id)
      expect(result.interests.map((i) => i.id)).toEqual(['c'])
    })

    it('drops a query unwatched before its vector arrives', async () => {
      const embedder = gatedEmbedder()
      const h = harness({ embedder, precomputed })
      await h.send({ type: 'upsert', items: docs })
      h.dispatch({ type: 'watch', query: 'fire' })
      h.dispatch({ type: 'unwatch', query: 'fire' })
      embedder.open()
      await h.runtime.idle()
      expect(resultsFor(h, 'fire')).toEqual([])
    })

    it('embeds a query re-watched mid-download only once', async () => {
      const embedder = gatedEmbedder()
      const h = harness({ embedder, precomputed })
      await h.send({ type: 'upsert', items: docs })
      h.dispatch({ type: 'watch', query: 'fire' })
      h.dispatch({ type: 'unwatch', query: 'fire' })
      h.dispatch({ type: 'watch', query: 'fire' })
      embedder.open()
      await h.runtime.idle()
      expect(embedder.calls).toEqual([['fire']])
      expect(resultsFor(h, 'fire')).toHaveLength(1)
    })
  })

  describe('background item embedding', () => {
    it('embeds in batches and reports progress per batch', async () => {
      const h = harness({ embedBatchSize: 2 })
      await h.send({ type: 'upsert', items: sixDocs })
      expect(h.embedder.calls.map((c) => c.length)).toEqual([2, 2, 2])
      expect(progressOf(h)).toEqual([[0, 6], [2, 6], [4, 6], [6, 6]])
    })

    it('ranks the items embedded so far after the first batch', async () => {
      const embedder = steppedEmbedder()
      const h = harness({ embedder, embedBatchSize: 2 })
      await h.send({ type: 'watch', query: '' }) // interest-only query, needs no model
      h.dispatch({ type: 'upsert', items: sixDocs })
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(1))
      h.dispatch({ type: 'interact', id: 'f1', kind: 'open' })
      embedder.release() // batch 1: f1, f2
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(2)) // batch 2 started, so batch 1 was applied
      const { result } = resultsFor(h, '').at(-1)!
      expect(result.ranked.map((r) => r.id)).toEqual(['f2']) // only embedded items rank; f1 is the interacted one
      expect(progressOf(h).at(-1)).toEqual([2, 6])
      embedder.release()
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(3))
      embedder.release()
      await h.runtime.idle()
      expect(progressOf(h).at(-1)).toEqual([6, 6])
    })

    it('answers clicks and similar-item requests while a batch is being embedded', async () => {
      const h = harness({ embedder: { embed: () => new Promise<Vec[]>(() => {}) }, precomputed: async () => [['a', keywordVector('fire lizard')] as const, ['b', keywordVector('fire dragon')] as const] })
      await h.send({ type: 'upsert', items: docs.slice(0, 2) })
      await h.send({ type: 'watch', query: '' })
      h.dispatch({ type: 'upsert', items: sixDocs }) // needs the model, which never answers
      h.dispatch({ type: 'similar', id: 'a', k: 1 })
      h.dispatch({ type: 'interact', id: 'b', kind: 'open' })
      await vi.waitFor(() => expect(h.last('similar')?.results.map((r) => r.id)).toEqual(['b']))
      await vi.waitFor(() => expect(h.last('results')?.result.interests.map((i) => i.id)).toEqual(['b']))
    })

    it('does not rank an upsert that queued embedding until its first batch is applied', async () => {
      const embedder = gatedEmbedder()
      const h = harness({ embedder })
      await h.send({ type: 'watch', query: '' })
      const before = resultsFor(h, '').length
      h.dispatch({ type: 'upsert', items: sixDocs })
      await vi.waitFor(() => expect(progressOf(h)).toEqual([[0, 6]]))
      expect(resultsFor(h, '')).toHaveLength(before)
      embedder.open()
      await h.runtime.idle()
      expect(resultsFor(h, '').length).toBeGreaterThan(before)
    })

    it('still ranks at once an upsert that needs no embedding', async () => {
      const h = harness({ precomputed: async () => [['a', keywordVector('fire lizard')] as const] })
      await h.send({ type: 'watch', query: '' })
      await h.send({ type: 'upsert', items: [docs[0]] })
      expect(resultsFor(h, '').at(-1)!.result.itemCount).toBe(1)
      expect(progressOf(h)).toEqual([])
    })

    it('re-embeds an item edited while its batch was in flight, never storing the stale vector', async () => {
      const embedder = steppedEmbedder()
      const h = harness({ embedder, embedBatchSize: 6, emitVectors: true })
      h.dispatch({ type: 'upsert', items: sixDocs })
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(1))
      h.dispatch({ type: 'upsert', items: [{ id: 'r1', text: 'water now' }] })
      embedder.release()
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(2))
      expect(embedder.calls[1]).toEqual(['water now'])
      embedder.release()
      await h.runtime.idle()
      const r1 = h.out.flatMap((m) => (m.type === 'embedded' ? m.vectors : [])).filter(([id]) => id === 'r1')
      expect(r1.map(([, v]) => [...v])).toEqual([[0, 1, 0]]) // only the "water" vector, never the stale "rock" one
      expect(progressOf(h).at(-1)).toEqual([6, 6])
    })

    it('stores nothing for an item removed while its batch was in flight', async () => {
      const embedder = steppedEmbedder()
      const h = harness({ embedder, embedBatchSize: 6, emitVectors: true })
      h.dispatch({ type: 'upsert', items: sixDocs })
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(1))
      h.dispatch({ type: 'remove', ids: ['w1'] })
      embedder.release()
      await h.runtime.idle()
      const ids = h.out.flatMap((m) => (m.type === 'embedded' ? m.vectors.map(([id]) => id) : []))
      expect(ids).not.toContain('w1')
      expect(h.out.filter((m) => m.type === 'error')).toEqual([])
    })

    it('keeps a vector the app supplied while the same item was being embedded', async () => {
      const embedder = steppedEmbedder()
      const h = harness({ embedder, embedBatchSize: 6, emitVectors: true })
      await h.send({ type: 'watch', query: '' })
      h.dispatch({ type: 'upsert', items: sixDocs })
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(1))
      h.dispatch({ type: 'upsert', items: [sixDocs[4]], vectors: [['r1', new Float32Array([1, 0, 0])]] })
      embedder.release()
      await h.runtime.idle()
      const ids = h.out.flatMap((m) => (m.type === 'embedded' ? m.vectors.map(([id]) => id) : []))
      expect(ids).not.toContain('r1')
      h.dispatch({ type: 'interact', id: 'f1', kind: 'open' })
      await h.runtime.idle()
      expect(resultsFor(h, '').at(-1)!.result.ranked.map((r) => r.id)).toContain('r1') // ranks by the supplied fire-like vector
    })

    it('drops queued items a reset leaves out', async () => {
      const embedder = steppedEmbedder()
      const h = harness({ embedder, embedBatchSize: 2 })
      h.dispatch({ type: 'upsert', items: sixDocs })
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(1))
      h.dispatch({ type: 'reset', items: sixDocs.slice(0, 2) })
      embedder.release()
      await h.runtime.idle()
      expect(embedder.calls).toEqual([['fire one', 'fire two']])
    })

    it('ranks at once a reset that queues nothing new, so removed items leave the results', async () => {
      const embedder = steppedEmbedder()
      const h = harness({ embedder, embedBatchSize: 2 })
      await h.send({ type: 'watch', query: '' })
      h.dispatch({ type: 'upsert', items: sixDocs })
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(1))
      h.dispatch({ type: 'reset', items: sixDocs.slice(2, 4) }) // w1, w2: already queued, not in the batch in flight
      await vi.waitFor(() => expect(resultsFor(h, '').at(-1)?.result.itemCount).toBe(2))
    })

    it('adds an upsert made mid-job to the running job', async () => {
      const embedder = steppedEmbedder()
      const h = harness({ embedder, embedBatchSize: 2 })
      h.dispatch({ type: 'upsert', items: sixDocs.slice(0, 2) })
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(1))
      h.dispatch({ type: 'upsert', items: sixDocs.slice(2, 4) })
      embedder.release()
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(2))
      embedder.release()
      await h.runtime.idle()
      expect(progressOf(h)).toEqual([[0, 2], [2, 4], [4, 4]])
    })

    it('never leaves an item queued with no job running (upsert between the last embed and its apply step)', async () => {
      const gate: { finish?: () => void } = {}
      const inner = fakeEmbedder()
      const embedder: Embedder = {
        async embed(texts, onProgress) {
          const out = await inner.embed(texts, onProgress)
          if (inner.calls.length === 1) await new Promise<void>((resolve) => (gate.finish = resolve))
          return out
        },
      }
      const h = harness({ embedder, embedBatchSize: 2 })
      h.dispatch({ type: 'upsert', items: sixDocs.slice(0, 2) })
      await vi.waitFor(() => expect(gate.finish).toBeDefined())
      gate.finish!() // the batch resolves; its apply step is queued behind the upsert dispatched next
      h.dispatch({ type: 'upsert', items: sixDocs.slice(2, 4) })
      await h.runtime.idle()
      expect(inner.calls).toEqual([['fire one', 'fire two'], ['water one', 'water two']])
      expect(progressOf(h).at(-1)).toEqual([4, 4])
    })

    it('keeps done <= total through edits, removes and re-adds, and ends every job at done === total', async () => {
      const embedder = steppedEmbedder()
      const h = harness({ embedder, embedBatchSize: 2 })
      h.dispatch({ type: 'upsert', items: sixDocs })
      await vi.waitFor(() => expect(embedder.calls).toHaveLength(1))
      h.dispatch({ type: 'upsert', items: [{ id: 'f1', text: 'fire edited' }] })
      h.dispatch({ type: 'remove', ids: ['w1'] })
      h.dispatch({ type: 'upsert', items: [sixDocs[2]] }) // w1 back, same text
      const ended = () => {
        const all = progressOf(h)
        return all.length > 1 && all.at(-1)![0] === all.at(-1)![1]
      }
      while (!ended()) {
        embedder.release() // a no-op when no batch is waiting yet
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      await h.runtime.idle()
      for (const [done, total] of progressOf(h)) expect(done).toBeLessThanOrEqual(total)
      const [done, total] = progressOf(h).at(-1)!
      expect(done).toBe(total)
    })

    it('on a failed batch: stalls with ids still queued, re-ranks, keeps earlier vectors, and resumes on an identical upsert', async () => {
      let calls = 0
      const inner = fakeEmbedder()
      const flaky: Embedder = {
        async embed(texts, onProgress) {
          calls++
          if (calls === 2) throw new Error('offline')
          return inner.embed(texts, onProgress)
        },
      }
      const h = harness({ embedder: flaky, embedBatchSize: 2, emitVectors: true })
      await h.send({ type: 'watch', query: '' })
      const before = resultsFor(h, '').length
      await h.send({ type: 'upsert', items: sixDocs })
      expect(h.last('modelError')!.message).toBe('offline')
      expect(h.last('embedFailed')).toEqual({ type: 'embedFailed', done: 2, total: 6, reason: 'embedder', message: 'offline' })
      expect(progressOf(h).some(([done, total]) => done >= total)).toBe(false) // never reported complete
      expect(resultsFor(h, '').length).toBeGreaterThan(before)
      const lastIndex = (type: FromWorker<Doc>['type']) => h.out.findLastIndex((m) => m.type === type)
      expect(lastIndex('results')).toBeGreaterThan(lastIndex('embedFailed')) // the failure itself re-ranks
      const embedded = h.out.flatMap((m) => (m.type === 'embedded' ? m.vectors.map(([id]) => id) : []))
      expect(embedded).toEqual(['f1', 'f2'])
      await h.send({ type: 'upsert', items: sixDocs }) // identical items, already queued
      expect(inner.calls.slice(1).flat()).toEqual(['water one', 'water two', 'rock one', 'rock two'])
      expect(progressOf(h).at(-1)).toEqual([6, 6])
    })

    it('retryEmbedding restarts a stalled job without a new upsert', async () => {
      const embedder = failingOn(1)
      const h = harness({ embedder, embedBatchSize: 2 })
      await h.send({ type: 'watch', query: '' })
      await h.send({ type: 'upsert', items: sixDocs })
      expect(h.last('embedFailed')).toMatchObject({ done: 0, total: 6 })
      await h.send({ type: 'retryEmbedding' })
      expect(progressOf(h).at(-1)).toEqual([6, 6])
      await h.send({ type: 'watch', query: 'fire' })
      expect(resultsFor(h, 'fire').at(-1)!.result.ranked.slice(0, 2).map((r) => r.id).sort()).toEqual(['f1', 'f2'])
    })

    it('a retry sent while the failing batch is in flight restarts once after the failure', async () => {
      let open = () => {}
      const gate = new Promise<void>((resolve) => (open = resolve))
      const calls: string[][] = []
      const embedder: Embedder = {
        async embed(texts) {
          calls.push([...texts])
          if (calls.length === 1) {
            await gate
            throw new Error('offline')
          }
          return texts.map(keywordVector)
        },
      }
      const h = harness({ embedder, embedBatchSize: 2 })
      h.dispatch({ type: 'upsert', items: sixDocs })
      await vi.waitFor(() => expect(calls).toHaveLength(1))
      h.dispatch({ type: 'retryEmbedding' })
      h.dispatch({ type: 'retryEmbedding' })
      await Promise.resolve()
      open()
      await h.runtime.idle()
      expect(h.last('embedFailed')).toBeUndefined()
      expect(progressOf(h).at(-1)).toEqual([6, 6])
      expect(calls.filter((texts) => texts.includes('fire one'))).toHaveLength(2)
    })

    it('a retry sent during a job that succeeds does not fire on a later failure', async () => {
      let failing = false
      const gated = gatedEmbedder()
      const calls: string[][] = []
      const embedder: Embedder = {
        async embed(texts, onProgress) {
          calls.push([...texts])
          if (failing) throw new Error('offline')
          return gated.embed(texts, onProgress)
        },
      }
      const h = harness({ embedder })
      h.dispatch({ type: 'upsert', items: docs })
      h.dispatch({ type: 'retryEmbedding' })
      gated.open()
      await h.runtime.idle()
      expect(progressOf(h).at(-1)).toEqual([4, 4])
      failing = true
      await h.send({ type: 'upsert', items: [{ id: 'n1', text: 'fire new' }] })
      expect(h.out.filter((m) => m.type === 'embedFailed')).toHaveLength(1)
      expect(calls.filter((texts) => texts.includes('fire new'))).toHaveLength(1)
    })

    it('retryEmbedding with nothing stalled does nothing', async () => {
      const h = harness()
      await h.send({ type: 'retryEmbedding' })
      await h.send({ type: 'upsert', items: docs })
      const progress = progressOf(h).length
      const calls = h.embedder.calls.length
      await h.send({ type: 'retryEmbedding' })
      expect(progressOf(h)).toHaveLength(progress)
      expect(h.embedder.calls).toHaveLength(calls)
    })

    it('retry with a still-broken embedder stalls again with the same counts', async () => {
      const h = harness({ embedder: fakeEmbedder({ fail: true }), embedBatchSize: 2 })
      await h.send({ type: 'upsert', items: sixDocs })
      await h.send({ type: 'retryEmbedding' })
      const failures = h.out.filter((m) => m.type === 'embedFailed')
      expect(failures).toHaveLength(2)
      expect(failures.map((m) => [m.done, m.total])).toEqual([
        [0, 6],
        [0, 6],
      ])
    })

    it('a later query embed does not end the stall', async () => {
      const h = harness({ embedder: failingOn(1) })
      await h.send({ type: 'upsert', items: docs })
      const failedAt = h.out.findLastIndex((m) => m.type === 'embedFailed')
      expect(failedAt).toBeGreaterThan(-1)
      await h.send({ type: 'watch', query: 'fire' })
      expect(h.last('modelReady')).toBeDefined()
      expect(h.out.slice(failedAt).some((m) => m.type === 'embedProgress')).toBe(false)
    })

    it('an item edited during a stall is embedded with its new text on resume', async () => {
      const embedder = failingOn(1)
      const h = harness({ embedder, embedBatchSize: 2 })
      await h.send({ type: 'upsert', items: sixDocs })
      expect(h.last('embedFailed')!.total).toBe(6)
      await h.send({ type: 'upsert', items: [{ id: 'f1', text: 'water edited' }] })
      expect(embedder.calls.slice(1).flat()).toContain('water edited')
      expect(embedder.calls.slice(1).flat()).not.toContain('fire one')
      expect(progressOf(h).at(-1)).toEqual([6, 6])
    })

    it('re-ranks after the first batch and at the end, but at most every 250 ms in between', async () => {
      let now = 0
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
      try {
        const h = harness({ embedBatchSize: 1 })
        await h.send({ type: 'watch', query: '' })
        const before = resultsFor(h, '').length
        await h.send({ type: 'upsert', items: sixDocs }) // the clock never moves: batches 2–5 are within the throttle
        expect(resultsFor(h, '').length - before).toBe(2) // after batch 1, and at the end
      } finally {
        clock.mockRestore()
      }
    })

    it('does not let clicks mid-job hold back the job’s re-ranks', async () => {
      let now = 0
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
      try {
        const embedder = steppedEmbedder()
        const h = harness({ embedder, embedBatchSize: 1 })
        await h.send({ type: 'watch', query: '' })
        h.dispatch({ type: 'upsert', items: sixDocs })
        await vi.waitFor(() => expect(embedder.calls).toHaveLength(1))
        embedder.release() // batch 1 applies at t=0 and ranks (first batch)
        await vi.waitFor(() => expect(embedder.calls).toHaveLength(2))
        now = 300
        h.dispatch({ type: 'interact', id: 'f1', kind: 'open' }) // a click at t=300 ranks too
        await vi.waitFor(() => expect(h.last('results')?.result.interests.map((i) => i.id)).toEqual(['f1']))
        const before = resultsFor(h, '').length
        embedder.release() // batch 2 applies at t=300: 300 ms since the job last ranked, so it ranks
        await vi.waitFor(() => expect(embedder.calls).toHaveLength(3))
        expect(resultsFor(h, '').length).toBe(before + 1)
      } finally {
        clock.mockRestore()
      }
    })

    describe('when score or features throws during a job', () => {
      const brokenScorer = () => {
        const state = { broken: true }
        const score: SemanticWorkerConfig<Doc>['score'] = (input) => {
          if (state.broken && input.hasVector) throw new Error('bad scorer')
          return defaultScorer(input)
        }
        return { state, score }
      }

      it('stalls with reason config, and only an explicit retry resumes it', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
          const { state, score } = brokenScorer()
          const h = harness({ embedBatchSize: 2, score })
          await h.send({ type: 'watch', query: '' })
          await h.send({ type: 'upsert', items: sixDocs }) // idle() must resolve, not spin
          expect(h.last('error')).toBeUndefined()
          expect(h.last('embedFailed')).toMatchObject({ reason: 'config', message: 'bad scorer' })
          expect(consoleError).toHaveBeenCalled()
          const callsBefore = h.embedder.calls.length
          await h.send({ type: 'upsert', items: sixDocs }) // identical: does not resume a config stall
          expect(h.embedder.calls).toHaveLength(callsBefore)
          state.broken = false
          await h.send({ type: 'retryEmbedding' })
          expect(progressOf(h).at(-1)).toEqual([6, 6])
        } finally {
          consoleError.mockRestore()
        }
      })

      it('starts a job for new ids upserted during the stall', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
          const { state, score } = brokenScorer()
          const h = harness({ embedBatchSize: 2, score })
          await h.send({ type: 'watch', query: '' })
          await h.send({ type: 'upsert', items: sixDocs })
          state.broken = false
          await h.send({ type: 'upsert', items: [{ id: 'n1', text: 'fire new' }] })
          expect(h.embedder.calls.flat()).toContain('fire new')
          const [done, total] = progressOf(h).at(-1)!
          expect(done).toBe(total)
        } finally {
          consoleError.mockRestore()
        }
      })
    })

    describe('a failure with nothing left queued', () => {
      it('ends the job instead of stalling when every item was removed while the failing batch was in flight', async () => {
        let open = () => {}
        const gate = new Promise<void>((resolve) => (open = resolve))
        const calls: string[][] = []
        const embedder: Embedder = {
          async embed(texts) {
            calls.push([...texts])
            await gate
            throw new Error('offline')
          },
        }
        const h = harness({ embedder })
        h.dispatch({ type: 'upsert', items: docs.slice(0, 2) })
        await vi.waitFor(() => expect(calls).toHaveLength(1))
        h.dispatch({ type: 'remove', ids: ['a', 'b'] })
        h.dispatch({ type: 'retryEmbedding' })
        await Promise.resolve()
        open()
        await h.runtime.idle()
        expect(h.last('embedFailed')).toBeUndefined()
        const [done, total] = progressOf(h).at(-1)!
        expect(done).toBe(total)
        expect(calls).toHaveLength(1) // no embed([]) for an empty queue
      })

      it('clears a stall when an upsert supplies vectors for every pending item', async () => {
        const h = harness({ embedder: failingOn(1) })
        await h.send({ type: 'upsert', items: docs })
        expect(h.last('embedFailed')).toBeDefined()
        await h.send({ type: 'upsert', items: docs, vectors: docs.map((d) => [d.id, keywordVector(d.text)] as const) })
        const [done, total] = progressOf(h).at(-1)!
        expect(done).toBe(total)
      })

      it('ends the job when features throws after the last batch is stored', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
          let featureCalls = 0
          const h = harness({
            features: () => {
              featureCalls++
              if (featureCalls === 2) throw new Error('bad features') // 1: upsert, 2: applying the only batch
              return new Map()
            },
          })
          await h.send({ type: 'upsert', items: docs })
          expect(h.last('embedFailed')).toBeUndefined()
          expect(progressOf(h).at(-1)).toEqual([4, 4])
        } finally {
          consoleError.mockRestore()
        }
      })
    })

    it('reports the model ready again once a retry embeds after a failure', async () => {
      const h = harness({ embedder: failingOn(2) })
      await h.send({ type: 'upsert', items: [docs[0]] }) // loads the model
      await h.send({ type: 'upsert', items: [docs[1]] }) // fails
      await h.send({ type: 'retryEmbedding' })
      const modelMessages = h.out.filter((m) => m.type === 'modelReady' || m.type === 'modelError').map((m) => m.type)
      expect(modelMessages).toEqual(['modelReady', 'modelError', 'modelReady'])
    })

    describe('removing items during a stall', () => {
      const stalled = async () => {
        const h = harness({ embedder: failingOn(1), embedBatchSize: 2 })
        await h.send({ type: 'upsert', items: sixDocs })
        expect(h.last('embedFailed')).toBeDefined()
        return h
      }
      const progressAfterFailure = (h: ReturnType<typeof harness>) =>
        h.out.slice(h.out.findLastIndex((m) => m.type === 'embedFailed')).flatMap((m) => (m.type === 'embedProgress' ? [[m.done, m.total]] : []))

      it('clears the stall when every pending item is removed', async () => {
        const h = await stalled()
        await h.send({ type: 'remove', ids: sixDocs.map((d) => d.id) })
        const [done, total] = progressAfterFailure(h).at(-1)!
        expect(done).toBe(total)
      })

      it('clears the stall when a reset leaves out every pending item', async () => {
        const h = await stalled()
        await h.send({ type: 'reset', items: [] })
        const [done, total] = progressAfterFailure(h).at(-1)!
        expect(done).toBe(total)
      })

      it('keeps the stall when only some pending items are removed', async () => {
        const h = await stalled()
        await h.send({ type: 'remove', ids: ['f1'] })
        expect(progressAfterFailure(h)).toEqual([])
      })
    })

    it('treats an embedBatchSize below 1 or not a number as usable', async () => {
      for (const embedBatchSize of [0, -3, Number.NaN]) {
        const h = harness({ embedBatchSize })
        await h.send({ type: 'upsert', items: sixDocs })
        expect(progressOf(h).at(-1)).toEqual([6, 6])
      }
    })
  })
  describe('query cache', () => {
    const watchOnce = async (h: ReturnType<typeof harness>, query: string) => {
      await h.send({ type: 'watch', query })
      await h.send({ type: 'unwatch', query })
    }
    const embedsOf = (h: ReturnType<typeof harness>, query: string) => h.embedder.calls.filter((texts) => texts.includes(query)).length

    it('keeps at most queryCacheSize query vectors, dropping the least recently used', async () => {
      const h = harness({ queryCacheSize: 3 })
      for (const q of ['fire 1', 'fire 2', 'fire 3', 'fire 4']) await watchOnce(h, q)
      await watchOnce(h, 'fire 4')
      expect(embedsOf(h, 'fire 4')).toBe(1)
      await watchOnce(h, 'fire 1')
      expect(embedsOf(h, 'fire 1')).toBe(2)
    })

    it('keeps only the last query with a size of 1', async () => {
      const h = harness({ queryCacheSize: 1 })
      for (const q of ['q1', 'q2', 'q2', 'q1']) await watchOnce(h, q)
      expect(embedsOf(h, 'q2')).toBe(1)
      expect(embedsOf(h, 'q1')).toBe(2)
    })

    it('a cache hit refreshes recency', async () => {
      const h = harness({ queryCacheSize: 3 })
      for (const q of ['q1', 'q2', 'q3', 'q1', 'q4']) await watchOnce(h, q)
      await watchOnce(h, 'q1')
      expect(embedsOf(h, 'q1')).toBe(1)
      await watchOnce(h, 'q2')
      expect(embedsOf(h, 'q2')).toBe(2)
    })

    it('falls back to 200 for a size below 1 or not a number', async () => {
      for (const queryCacheSize of [0, -1, Number.NaN]) {
        const h = harness({ queryCacheSize })
        for (const q of ['q1', 'q2', 'q3', 'q4', 'q5', 'q1']) await watchOnce(h, q)
        expect(embedsOf(h, 'q1')).toBe(1)
      }
    })

    it('watch, unwatch, watch in one tick while the query embeds, embeds once and ranks', async () => {
      const embedder = gatedEmbedder()
      const h = harness({ embedder, precomputed: async () => [['a', keywordVector('fire lizard')] as const] })
      await h.send({ type: 'upsert', items: [docs[0]] })
      h.dispatch({ type: 'watch', query: 'fire' })
      h.dispatch({ type: 'unwatch', query: 'fire' })
      h.dispatch({ type: 'watch', query: 'fire' })
      embedder.open()
      await h.runtime.idle()
      expect(embedder.calls.filter((texts) => texts.includes('fire'))).toHaveLength(1)
      expect(resultsFor(h, 'fire').at(-1)!.result.ranked.map((r) => r.id)).toEqual(['a'])
    })
  })

  describe('freeing removed items', () => {
    const lastCall = (h: ReturnType<typeof harness>) => h.embedder.calls.at(-1)

    it('remove frees the vector of an id that is not an interest', async () => {
      const h = harness()
      await h.send({ type: 'upsert', items: docs })
      await h.send({ type: 'remove', ids: ['a'] })
      await h.send({ type: 'upsert', items: [docs[0]] })
      expect(lastCall(h)).toEqual(['fire lizard'])
    })

    it('a removed item that is still an interest keeps steering and keeps its vector', async () => {
      const h = harness()
      await h.send({ type: 'upsert', items: docs })
      await h.send({ type: 'watch', query: '' })
      await h.send({ type: 'interact', id: 'a', kind: 'open' })
      await h.send({ type: 'remove', ids: ['a'] })
      const top = resultsFor(h, '').at(-1)!.result.ranked[0]
      expect(top.id).toBe('b')
      expect(top.reason.becauseOf).toBe('a')
      const calls = h.embedder.calls.length
      await h.send({ type: 'upsert', items: [docs[0]] })
      expect(h.embedder.calls).toHaveLength(calls)
    })

    it("releases a removed interest's vector once it is forgotten", async () => {
      const h = harness()
      await h.send({ type: 'upsert', items: docs })
      await h.send({ type: 'interact', id: 'a', kind: 'open' })
      await h.send({ type: 'remove', ids: ['a'] })
      await h.send({ type: 'forget', id: 'a' })
      await h.send({ type: 'upsert', items: [docs[0]] })
      expect(lastCall(h)).toEqual(['fire lizard'])
    })

    it("releases a removed interest's vector once it decays out", async () => {
      const h = harness({ interests: { mode: 'multi', max: 1 } })
      await h.send({ type: 'upsert', items: docs })
      await h.send({ type: 'interact', id: 'a', kind: 'open' })
      await h.send({ type: 'remove', ids: ['a'] })
      await h.send({ type: 'interact', id: 'c', kind: 'open' })
      await h.send({ type: 'upsert', items: [docs[0]] })
      expect(lastCall(h)).toEqual(['fire lizard'])
    })

    it('drops interactions with ids that are neither items nor interests', async () => {
      const h = harness({ interests: { mode: 'multi', max: 1, excludeInteracted: true } })
      await h.send({ type: 'upsert', items: docs })
      await h.send({ type: 'watch', query: 'fire' })
      await h.send({ type: 'interact', id: 'a', kind: 'open' })
      await h.send({ type: 'remove', ids: ['a'] })
      await h.send({ type: 'interact', id: 'c', kind: 'open' })
      await h.send({ type: 'upsert', items: [docs[0]] })
      expect(resultsFor(h, 'fire').at(-1)!.result.ranked.map((r) => r.id)).toContain('a')
    })

    it('centroid mode: removing an interacted item frees its vector and keeps the centroid', async () => {
      const h = harness({ interests: { mode: 'centroid' } })
      await h.send({ type: 'upsert', items: docs })
      await h.send({ type: 'watch', query: '' })
      await h.send({ type: 'interact', id: 'a', kind: 'open' })
      const order = () => resultsFor(h, '').at(-1)!.result.ranked.map((r) => r.id).filter((id) => id !== 'a')
      const before = order()
      await h.send({ type: 'remove', ids: ['a'] })
      expect(order()).toEqual(before)
      await h.send({ type: 'upsert', items: [docs[0]] })
      expect(lastCall(h)).toEqual(['fire lizard'])
    })

    it('precomputed vectors survive clicks and clears before their items arrive', async () => {
      const precomputed = async () => docs.slice(0, 2).map((d) => [d.id, keywordVector(d.text)] as const)
      const h = harness({ precomputed })
      await h.send({ type: 'clearInterests' })
      await h.send({ type: 'interact', id: 'z', kind: 'open' })
      await h.send({ type: 'upsert', items: docs.slice(0, 2) })
      expect(h.embedder.calls).toEqual([])
      await h.send({ type: 'watch', query: 'fire' })
      const ranked = resultsFor(h, 'fire').at(-1)!.result.ranked
      expect(ranked.map((r) => r.id).sort()).toEqual(['a', 'b'])
      expect(ranked.every((r) => r.score > 0)).toBe(true)
    })

    it('a removed and re-added precomputed item embeds nothing', async () => {
      const h = harness({ precomputed: async () => [['a', keywordVector('fire lizard')] as const] })
      await h.send({ type: 'upsert', items: [docs[0]] })
      await h.send({ type: 'remove', ids: ['a'] })
      await h.send({ type: 'upsert', items: [docs[0]] })
      expect(h.embedder.calls).toEqual([])
    })

    it('a precomputed item edited, removed and re-added with its old text embeds again instead of reusing the edited vector', async () => {
      const h = harness({ precomputed: async () => [['a', keywordVector('fire lizard')] as const] })
      await h.send({ type: 'upsert', items: [docs[0]] })
      await h.send({ type: 'upsert', items: [{ id: 'a', text: 'water turtle' }] })
      await h.send({ type: 'remove', ids: ['a'] })
      await h.send({ type: 'upsert', items: [docs[0]] })
      expect(lastCall(h)).toEqual(['fire lizard'])
    })

    it('reset keeps vectors of re-added items and frees the rest', async () => {
      const h = harness()
      await h.send({ type: 'upsert', items: docs })
      const calls = h.embedder.calls.length
      await h.send({ type: 'reset', items: docs.slice(0, 2) })
      expect(h.embedder.calls).toHaveLength(calls)
      await h.send({ type: 'upsert', items: [docs[2]] })
      expect(lastCall(h)).toEqual(['water turtle'])
    })

    it('remove deletes the ids from the vector cache', async () => {
      const { cache, deletes } = memoryCache()
      const h = harness({ vectorCache: cache })
      await h.send({ type: 'upsert', items: docs })
      await h.send({ type: 'remove', ids: ['a'] })
      expect(deletes).toEqual([['a']])
    })

    it('reset deletes the ids it leaves out from the vector cache', async () => {
      const { cache, deletes } = memoryCache()
      const h = harness({ vectorCache: cache })
      await h.send({ type: 'upsert', items: docs })
      await h.send({ type: 'reset', items: docs.slice(0, 2) })
      expect(deletes).toEqual([['c', 'd']])
    })

    it('a cache write in flight settles before the delete, so no row comes back', async () => {
      let open = () => {}
      const setGate = new Promise<void>((resolve) => (open = resolve))
      const { cache, log } = memoryCache([], { setGate })
      const h = harness({ vectorCache: cache })
      h.dispatch({ type: 'upsert', items: [docs[0]] })
      await vi.waitFor(() => expect(h.embedder.calls).toHaveLength(1))
      await vi.waitFor(() => expect(h.last('embedProgress')).toEqual({ type: 'embedProgress', done: 1, total: 1 }))
      h.dispatch({ type: 'remove', ids: ['a'] })
      await Promise.resolve()
      open()
      await h.runtime.idle()
      expect(log).toEqual(['set', 'delete'])
      expect(await cache.get([['a', 'fire lizard']])).toEqual(new Map())
    })

    it('a failing cache delete warns and remove still applies', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const { cache } = memoryCache([], { failDelete: true })
        const h = harness({ vectorCache: cache })
        await h.send({ type: 'upsert', items: docs })
        await h.send({ type: 'watch', query: 'fire' })
        await h.send({ type: 'remove', ids: ['a'] })
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[semantic-state]'))
        expect(resultsFor(h, 'fire').at(-1)!.result.ranked.map((r) => r.id)).not.toContain('a')
      } finally {
        warn.mockRestore()
      }
    })
  })

  describe('vector cache', () => {
    it('skips embedding when every item is cached', async () => {
      const h = harness({ vectorCache: memoryCache(cached(docs)).cache })
      await h.send({ type: 'upsert', items: docs })
      await h.send({ type: 'watch', query: 'fire' })
      expect(h.embedder.calls).toEqual([['fire']]) // only the query
      expect(progressOf(h)).toEqual([])
      expect(['a', 'b']).toContain(h.last('results')!.result.ranked[0].id)
    })

    it('embeds only the misses, and progress counts only them (a reload during the first visit)', async () => {
      const h = harness({ vectorCache: memoryCache(cached(docs.slice(0, 2))).cache })
      await h.send({ type: 'upsert', items: docs })
      expect(h.embedder.calls).toEqual([['water turtle', 'rock snake']])
      expect(progressOf(h)).toEqual([[0, 2], [2, 2]])
    })

    it('writes embedded vectors with their text, so the next visit embeds nothing', async () => {
      const { cache, sets } = memoryCache()
      const first = harness({ vectorCache: cache })
      await first.send({ type: 'upsert', items: docs })
      expect(sets.flat().map(([id, text]) => [id, text])).toEqual(docs.map((d) => [d.id, d.text]))
      const second = harness({ vectorCache: cache })
      await second.send({ type: 'upsert', items: docs })
      expect(second.embedder.calls).toEqual([])
    })

    it('re-embeds an item whose text changed since it was cached, and overwrites the entry', async () => {
      const { cache, sets } = memoryCache(cached([docs[0]]))
      const h = harness({ vectorCache: cache })
      await h.send({ type: 'upsert', items: [{ ...docs[0], text: 'water lizard' }] })
      expect(h.embedder.calls).toEqual([['water lizard']])
      expect(sets.flat().map(([id, text]) => [id, text])).toEqual([['a', 'water lizard']])
    })

    it('does not consult the cache for supplied or precomputed vectors', async () => {
      const { cache, gets } = memoryCache([['a', 'fire lizard', new Float32Array([0, 0, 1])]])
      const h = harness({ vectorCache: cache, precomputed: async () => [['b', keywordVector('fire dragon')] as const] })
      await h.send({ type: 'upsert', items: [docs[0]], vectors: [['a', new Float32Array([1, 0, 0])]] })
      await h.send({ type: 'upsert', items: [docs[1]] })
      expect(gets).toEqual([]) // nothing was stale, so the cache was never opened
      expect(h.embedder.calls).toEqual([])
    })

    it('embeds the last text when an upsert repeats an id, even if an earlier text is cached', async () => {
      const h = harness({ vectorCache: memoryCache(cached([docs[0]])).cache })
      await h.send({ type: 'upsert', items: [docs[0], { ...docs[0], text: 'water lizard' }] })
      expect(h.embedder.calls).toEqual([['water lizard']])
    })

    it('uses the cache on reset too', async () => {
      const h = harness({ vectorCache: memoryCache(cached(docs)).cache })
      await h.send({ type: 'reset', items: docs })
      expect(h.embedder.calls).toEqual([])
    })

    it('ignores vectors a custom cache returns for ids it was not asked about', async () => {
      const cache: VectorCache = {
        get: async () => new Map([['a', keywordVector('fire')], ['zzz', keywordVector('water')]]),
        set: async () => {},
        clear: async () => {},
      }
      const h = harness({ vectorCache: cache, emitVectors: true })
      await h.send({ type: 'upsert', items: [docs[0]] })
      expect(h.last('embedded')!.vectors.map(([id]: readonly [Id, Vec]) => id)).toEqual(['a'])
    })

    it('keeps embedding when the cache read fails, and warns', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const h = harness({ vectorCache: memoryCache([], { failGet: true }).cache })
      await h.send({ type: 'upsert', items: docs })
      await h.send({ type: 'watch', query: 'water' })
      expect(h.embedder.calls[0]).toHaveLength(4)
      expect(h.last('results')!.result.ranked[0].id).toBe('c')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[semantic-state] vector cache read failed'))
      expect(h.last('error')).toBeUndefined()
      warn.mockRestore()
    })

    it('keeps ranking when the cache write fails, and warns', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const h = harness({ vectorCache: memoryCache([], { failSet: true }).cache })
      await h.send({ type: 'upsert', items: docs })
      await h.send({ type: 'watch', query: 'water' })
      expect(h.last('results')!.result.ranked[0].id).toBe('c')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[semantic-state] vector cache write failed'))
      expect(h.last('error')).toBeUndefined()
      warn.mockRestore()
    })

    it('echoes cache hits as cached vectors when emitVectors is on', async () => {
      const h = harness({ vectorCache: memoryCache(cached(docs.slice(0, 1))).cache, emitVectors: true })
      await h.send({ type: 'upsert', items: [docs[0]] })
      expect(h.last('embedded')).toEqual({ type: 'embedded', vectors: [['a', keywordVector('fire lizard')]], embedMs: 0, cached: true })
    })

    it('never loads the model when every item is cached and no query needs embedding', async () => {
      const h = harness({ vectorCache: memoryCache(cached(docs)).cache })
      await h.send({ type: 'watch', query: '' })
      await h.send({ type: 'upsert', items: docs })
      expect(h.last('modelReady')).toBeUndefined()
      expect(h.embedder.calls).toEqual([])
      expect(resultsFor(h, '').at(-1)!.result.itemCount).toBe(4)
    })
  })
})
