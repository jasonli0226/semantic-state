import type { Id, Vec, Weights } from '../core/types.ts'
import type { FromWorker, QueryResult, ResultRow, ToWorker } from '../worker/protocol.ts'
import { subscribable } from './subscribable.ts'

/**
 * Main-thread handle on your semantic worker: a framework-free external store
 * (subscribe / getSnapshot). React reads it through the hooks in `semantic-state/react`.
 */

export const MAX_QUERY_LENGTH = 500

/** Queries are trimmed and capped before they reach the worker; results are keyed by the normalized text. */
export const normalizeQuery = (query: string) => query.trim().slice(0, MAX_QUERY_LENGTH)

export interface ModelState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly progress: number
  readonly error: string | null
}

export type EmbeddingErrorReason = 'embedder' | 'config'

export interface EmbeddingState {
  readonly done: number
  readonly total: number
  /** Set while embedding is stopped by a failure; items stay queued. `config`: `score` or `features` threw. */
  readonly error?: { readonly reason: EmbeddingErrorReason; readonly message: string }
}

export interface SemanticSnapshot<T> {
  readonly status: 'starting' | 'ready' | 'error'
  readonly error: string | null
  readonly model: ModelState
  /** Items being embedded in the background, or stopped by a failure (`error`); null when none are queued. */
  readonly embedding: EmbeddingState | null
  readonly results: Readonly<Record<string, QueryResult<T>>>
  /** Keyed `${id}:${k}`. */
  readonly similar: Readonly<Record<string, readonly ResultRow<T>[]>>
  readonly weights: Weights
  readonly lastEmbedMs: number | null
}

export interface WorkerLike<T> {
  postMessage(message: ToWorker<T>): void
  addEventListener(type: 'message', listener: (event: MessageEvent<FromWorker<T>>) => void): void
  removeEventListener(type: 'message', listener: (event: MessageEvent<FromWorker<T>>) => void): void
  terminate(): void
}

export interface SemanticStore<T> {
  getSnapshot(): SemanticSnapshot<T>
  /** The initial (empty) snapshot, for server rendering and hydration. Never changes. */
  getServerSnapshot(): SemanticSnapshot<T>
  subscribe(listener: () => void): () => void
  /** Add or update items. Pass `vectors` to skip embedding for items you already have vectors for. */
  upsert(items: readonly T[], options?: { vectors?: readonly (readonly [Id, Vec])[] }): void
  remove(ids: readonly Id[]): void
  /**
   * Replace all items and forget every interaction. Items left out are freed like removed items: re-adding them
   * embeds again unless their vectors were precomputed.
   */
  reset(items: readonly T[]): void
  interact(id: Id, kind?: string): void
  forget(id: Id): void
  clearInterests(): void
  /** Start ranking for a query; returns a function that stops it. Reference-counted. */
  watch(query: string): () => void
  setWeights(weights: Weights): void
  requestSimilar(id: Id, k: number): void
  /** Keep the similar-item result for (id, k) in the snapshot while held; returns a function that releases it. Reference-counted. */
  holdSimilar(id: Id, k: number): () => void
  /** Restart embedding items whose last batch failed (see `embedding.error`). No-op when nothing is stalled. */
  retryEmbedding(): void
  onEmbedded(listener: (vectors: readonly (readonly [Id, Vec])[]) => void): () => void
  onQueryEmbedded(listener: (query: string, vector: Vec) => void): () => void
  dispose(): void
}

export const similarKey = (id: Id, k: number) => `${id}:${k}`

/** Results kept for queries nobody watches any more (least recently unwatched dropped first). */
const RETAINED_UNWATCHED_RESULTS = 20
/** Similar-item results kept for keys no hook holds (least recently received dropped first). */
const MAX_SIMILAR_RESULTS = 50

const INITIAL: SemanticSnapshot<never> = {
  status: 'starting',
  error: null,
  model: { status: 'idle', progress: 0, error: null },
  embedding: null,
  results: {},
  similar: {},
  weights: {},
  lastEmbedMs: null,
}

function reduce<T>(s: SemanticSnapshot<T>, m: FromWorker<T>): SemanticSnapshot<T> {
  switch (m.type) {
    case 'ready':
      return { ...s, status: 'ready', weights: m.weights }
    case 'error':
      return { ...s, status: 'error', error: m.message }
    case 'modelProgress':
      return { ...s, model: { status: 'loading', progress: m.progress, error: null } }
    case 'modelReady':
      return { ...s, model: { status: 'ready', progress: 1, error: null } }
    case 'modelError':
      return { ...s, model: { status: 'error', progress: 0, error: m.message } }
    case 'embedProgress':
      return { ...s, embedding: m.done >= m.total ? null : { done: m.done, total: m.total } }
    case 'embedFailed':
      return { ...s, embedding: { done: m.done, total: m.total, error: { reason: m.reason, message: m.message } } }
    case 'results':
      return { ...s, results: { ...s.results, [m.query]: m.result } }
    case 'similar': {
      const key = similarKey(m.id, m.k)
      // Re-inserted last, so the oldest keys come first: the store drops those (see trimSimilar).
      return { ...s, similar: Object.fromEntries([...Object.entries(s.similar).filter(([k]) => k !== key), [key, m.results] as const]) }
    }
    case 'embedded':
      return m.cached ? s : { ...s, lastEmbedMs: m.embedMs }
    case 'queryEmbedded':
      return s
  }
}

/** `worker` is usually `new Worker(new URL('./my.worker.ts', import.meta.url), { type: 'module' })`. */
export function createSemanticStore<T>(worker: WorkerLike<T>): SemanticStore<T> {
  let snapshot: SemanticSnapshot<T> = INITIAL
  const changes = subscribable<[]>()
  const embedded = subscribable<[readonly (readonly [Id, Vec])[]]>()
  const queries = subscribable<[string, Vec]>()
  const watchers = new Map<string, number>()
  /** Unwatched queries whose results are still in the snapshot, least recently unwatched first. */
  let unwatched: readonly string[] = []
  const similarHolders = new Map<string, number>()

  const set = (next: SemanticSnapshot<T>) => {
    if (next === snapshot) return
    snapshot = next
    changes.emit()
  }
  /** Marks a query unwatched and drops the results of all but the most recent unwatched ones. */
  const retain = (query: string) => {
    unwatched = [...unwatched.filter((q) => q !== query), query]
    if (unwatched.length <= RETAINED_UNWATCHED_RESULTS) return
    const dropped = new Set(unwatched.slice(0, -RETAINED_UNWATCHED_RESULTS))
    unwatched = unwatched.slice(-RETAINED_UNWATCHED_RESULTS)
    set({ ...snapshot, results: Object.fromEntries(Object.entries(snapshot.results).filter(([q]) => !dropped.has(q))) })
  }
  /** Drops the oldest similar results that no hook holds, beyond MAX_SIMILAR_RESULTS. */
  const trimSimilar = () => {
    const keys = Object.keys(snapshot.similar)
    const excess = keys.length - MAX_SIMILAR_RESULTS
    if (excess <= 0) return
    const dropped = new Set(keys.filter((k) => !similarHolders.has(k)).slice(0, excess))
    if (dropped.size === 0) return
    set({ ...snapshot, similar: Object.fromEntries(Object.entries(snapshot.similar).filter(([k]) => !dropped.has(k))) })
  }
  const onMessage = ({ data }: MessageEvent<FromWorker<T>>) => {
    if (data.type === 'embedded') embedded.emit(data.vectors)
    if (data.type === 'queryEmbedded') queries.emit(data.query, data.vector)
    set(reduce(snapshot, data))
    // A ranking that was in flight when its query was unwatched.
    if (data.type === 'results' && !watchers.has(data.query)) retain(data.query)
    if (data.type === 'similar') trimSimilar()
  }
  worker.addEventListener('message', onMessage)
  const post = (message: ToWorker<T>) => worker.postMessage(message)

  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => INITIAL,
    subscribe: changes.add,
    upsert: (items, options) => post(options?.vectors ? { type: 'upsert', items, vectors: options.vectors } : { type: 'upsert', items }),
    remove: (ids) => post({ type: 'remove', ids }),
    reset: (items) => post({ type: 'reset', items }),
    interact: (id, kind = 'open') => post({ type: 'interact', id, kind }),
    forget: (id) => post({ type: 'forget', id }),
    clearInterests: () => post({ type: 'clearInterests' }),
    watch(raw) {
      const query = normalizeQuery(raw)
      const count = watchers.get(query) ?? 0
      watchers.set(query, count + 1)
      if (count === 0) {
        unwatched = unwatched.filter((q) => q !== query) // its results stay until fresh ones arrive
        post({ type: 'watch', query })
      }
      let stopped = false
      return () => {
        if (stopped) return
        stopped = true
        const left = (watchers.get(query) ?? 1) - 1
        if (left > 0) return void watchers.set(query, left)
        watchers.delete(query)
        post({ type: 'unwatch', query })
        retain(query)
      }
    },
    setWeights(weights) {
      set({ ...snapshot, weights })
      post({ type: 'weights', weights })
    },
    requestSimilar: (id, k) => post({ type: 'similar', id, k }),
    holdSimilar(id, k) {
      const key = similarKey(id, k)
      similarHolders.set(key, (similarHolders.get(key) ?? 0) + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        const left = (similarHolders.get(key) ?? 1) - 1
        if (left > 0) return void similarHolders.set(key, left)
        similarHolders.delete(key)
        trimSimilar()
      }
    },
    retryEmbedding: () => post({ type: 'retryEmbedding' }),
    onEmbedded: embedded.add,
    onQueryEmbedded: queries.add,
    dispose() {
      worker.removeEventListener('message', onMessage)
      worker.terminate()
    },
  }
}
