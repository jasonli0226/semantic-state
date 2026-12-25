# semantic-state

[![npm](https://img.shields.io/npm/v/semantic-state/experimental?label=npm%40experimental)](https://www.npmjs.com/package/semantic-state)

> **Experimental prerelease (`0.1.0-experimental.1`).** APIs will change between versions; pin the exact version.

React state that is **ranked by meaning instead of looked up by key**, computed on-device in a Web Worker.

- `useSemantic('what needs my attention right now')` subscribes to a relevance query and returns `Belief<T>[]`:
  your items, each with a confidence and a reason (*matches the query* / *like the item you clicked*).
- Interactions (`store.interact(id)`) teach it what the user cares about: one drifting focus (centroid) or several
  interests at once (multi-interest, with lanes so the newest click doesn't take every slot).
- A **commit policy** keeps the visible list still while the user is working in it; the fresh ranking is applied when
  they pause, leave, or press Refresh.
- Embeddings run in the worker with [transformers.js](https://huggingface.co/docs/transformers.js) (optional) or come
  precomputed from a file. Item text never leaves the device.
- No Redux or other state manager needed. Keep exact state (forms, selection, carts) wherever you already keep it.

## Install

```bash
npm install semantic-state@experimental react
npm install @huggingface/transformers   # optional: on-device embeddings via transformersEmbedder
```

ESM only. Needs a bundler that handles `new Worker(new URL('./x.worker.ts', import.meta.url))` (Vite, webpack 5, …).

## Quick start

**1. A worker file** — your config lives here, so functions never have to cross threads.

```ts
// search.worker.ts
import { transformersEmbedder } from 'semantic-state/transformers'
import { defineSemanticWorker } from 'semantic-state/worker'
import type { Note } from './types'

defineSemanticWorker<Note>({
  id: (note) => note.id,
  text: (note) => `${note.title}. ${note.body}`,          // what gets embedded
  embedder: transformersEmbedder({ model: 'Xenova/all-MiniLM-L6-v2' }),
  interests: { mode: 'multi' },                            // or { mode: 'centroid' }
})
```

**2. A store** — one per worker, created once.

```ts
import { createSemanticStore } from 'semantic-state'

export const notes = createSemanticStore<Note>(
  new Worker(new URL('./search.worker.ts', import.meta.url), { type: 'module' }),
)
notes.upsert(allNotes) // embeds new or edited items; unchanged ones are skipped
```

**3. Components**

```tsx
import { SemanticProvider, useSemantic } from 'semantic-state/react'

<SemanticProvider store={notes}>
  <Suggestions />
</SemanticProvider>

function Suggestions() {
  const { beliefs, panelProps, pending, commit } = useSemantic<Note>('notes about the launch')
  return (
    <ul {...panelProps}>
      {beliefs.map(({ value: note, confidence, reason }) => (
        <li key={note.id} style={{ opacity: confidence < 0.35 ? 0.6 : 1 }} onClick={() => notes.interact(note.id)}>
          {note.title} <small>{reason.kind}</small>
        </li>
      ))}
    </ul>
  )
}
```

Spread `panelProps` on the list: pointer and keyboard activity inside it holds the order (default `onIdle` policy).

## Concepts

| Concept | What it does |
|---|---|
| **Worker file** | `defineSemanticWorker(config)` holds `id`, `text`, `embedder`, optional `features`, `score`, `group`. Your bundler builds it like any worker. |
| **Attention: `centroid`** | One decayed average of everything interacted with, with per-kind `strength` (e.g. `{ open: 1, done: 1.5 }`). Good for a single focus that drifts. |
| **Attention: `multi`** | Each recent interaction kept separately (decay 0.75, max 6); a candidate scores by its best match, and results are interleaved by lane. Interacted items are left out by default. |
| **Features + weights** | `features(items)` adds named vectors next to `text` (e.g. one-hot types). `store.setWeights({ text: 1, type: 0.5 })` changes what "similar" means at runtime. |
| **Scorer** | `score(input)` combines `querySim`, `interest`, `history`, `interacted` into `{ score, confidence, reason }` — add deadlines, boosts or penalties here. Default: 60/40 query/interest blend. |
| **Grouping** | `group: { key: (item) => familyId }` or `group: { duplicates: { threshold } }` folds results; `Belief.groupExtras` says how many were folded. |
| **Precomputed vectors** | `precomputed: () => fetchVectorFile(vectorsUrl, metaUrl)` — build-time embeddings, so a large static catalogue needs no model until the user types a search. |
| **Vector cache** | `vectorCache: indexedDbVectorCache({ model })` keeps item vectors in IndexedDB between visits: on a reload, items whose text is unchanged skip embedding (no progress, no model load for items). Pass the same `model` string the embedder uses. On a full hit with no query that needs embedding, the model never loads, so `model.status` stays `'idle'`: gate UI on `status` and results, not on the model. `remove` and `reset` delete the rows of the items they drop. A custom `VectorCache` may implement the optional `delete(ids)`; without it, rows for removed items stay. |
| **Background embedding** | Items without vectors are embedded in batches of `embedBatchSize` (default 32) between other messages: clicks and searches stay responsive, results rank the items embedded so far, and `useSemantic().embedding` reports `{ done, total }`. While the list first fills, the commit policy still applies (without hysteresis), and the first complete ranking is committed once whatever the policy, so the first load never stays on a partial ranking. If a batch fails (say, the model download breaks offline), the items stay queued and `embedding.error` (`{ reason, message }`) is set until a job runs again: `store.retryEmbedding()` restarts it, for example on `window.addEventListener('online', () => store.retryEmbedding())`, and any `upsert` also resumes it. `reason: 'config'` means your `score` or `features` threw during the job; it is logged to the console, and `retryEmbedding()` (after a fix) or an `upsert` with new items resumes it. A throw during the embedding job used to set `status: 'error'` and drop the queue; now `status` stays `'ready'` (a throw while ranking outside a job, e.g. after a click, still sets it). |
| **Commit policy** | `onIdle` (after the pointer rests ~2 s or leaves), `manual` (`pending` counts + `commit()`), `live`. Hysteresis stops tiny score changes from reordering. |

## API

| Import | Exports |
|---|---|
| `semantic-state` | `createSemanticStore`, `normalizeQuery`, `clearVectorCache`, types (`Belief`, `Reason`, `Id`, `Weights`, `QueryResult`, `ResultRow`, `SemanticSnapshot`, `ModelState`) |
| `semantic-state/react` | `SemanticProvider`, `useSemantic`, `useSimilar`, `useSemanticSnapshot`, `useSemanticStore`, `useCommitPolicy`, `useActivity` |
| `semantic-state/worker` | `defineSemanticWorker`, `createWorkerRuntime` (testable with a fake port), `fetchVectorFile`, `decodeVectorFile`, `indexedDbVectorCache`, `VectorCache`, `Embedder` |
| `semantic-state/transformers` | `transformersEmbedder({ model, dtype, batchSize })` — needs `@huggingface/transformers` |
| `semantic-state/core` | Pure functions: `scoreAll`, `rankForDisplay`, `similarTo`, `defaultScorer`, attention, interests, dedupe, commit planner — for evals and custom scorers |

**Store:** `upsert(items, { vectors? })`, `remove(ids)`, `reset(items)` (items left out are freed like removed ones), `interact(id, kind?)`, `forget(id)`,
`clearInterests()`, `watch(query)` (ref-counted; hooks do this for you), `setWeights(weights)`, `requestSimilar(id, k)`, `holdSimilar(id, k)` (ref-counted; `useSimilar` does this),
`retryEmbedding()`, `onEmbedded` / `onQueryEmbedded`, `dispose()`, plus `subscribe` / `getSnapshot` / `getServerSnapshot` for `useSyncExternalStore`.

**`useSemantic(query, { commit, hysteresis, idleMs })`** returns `beliefs`, `interests`, `pending`, `commit`, `pin`,
`panelProps`, `status`, `model` (download progress), `embedding` (`{ done, total, error? }` while items are queued, else `null`), `rankMs`, `itemCount`, `networkRequests`, `query`, `resultQuery`.
While a new query is being ranked, the previous results stay on screen (`resultQuery` tells you which).

## Server rendering (Next.js, `renderToString`)

The hooks render on the server with the store's initial snapshot (`status: 'starting'`, no results), and the client
hydrates from the same snapshot before the worker answers. Workers don't exist on the server, so create the store in
the browser only — e.g. in an effect or a client-only module — and render the provider once you have it:

```tsx
'use client'
const [store, setStore] = useState<SemanticStore<Note> | null>(null)
useEffect(() => {
  const s = createSemanticStore<Note>(new Worker(new URL('./search.worker.ts', import.meta.url), { type: 'module' }))
  setStore(s)
  return () => s.dispose()
}, [])
if (!store) return <Fallback />
return <SemanticProvider store={store}>{children}</SemanticProvider>
```

## Languages and data types

- **Language:** set by the model. `Xenova/all-MiniLM-L6-v2` (23 MB) is English-only; for other or mixed languages use a
  multilingual model such as `Xenova/paraphrase-multilingual-MiniLM-L12-v2` (118 MB) — it scored 8/8 vs 5/8 on a small
  Chinese/English check. Precomputed vectors must use the same model as queries.
- **Numbers and categories:** put them in `features` as their own vectors (normalised values, one-hot categories), not
  in the embedded text.

More in [docs/use-cases.md](../../docs/use-cases.md).

## Vector cache: privacy and logout

- IndexedDB is readable by any script on the same origin (other tabs, workers, an XSS), by DevTools, by extensions
  with site access and by anyone with the browser profile. It is not encrypted.
- Embedding inversion can partly recover text from vectors, so cached vectors of private content are about as
  sensitive as the text. The stored text hash is an integrity check, not a secret: short or guessable text can be
  brute-forced from it.
- On logout, dispose the store first, then clear:

  ```ts
  semantic.dispose() // terminates the worker, so no cache write can land after the clear
  await clearVectorCache()
  ```

- The browser may evict the cache (storage pressure, private windows, Safari after 7 days without a visit). A miss
  just embeds again.

## Limits (v0.1)

- The index is in memory (vectors can be cached in IndexedDB, see above); a linear scan is fine to ~10k items.
- Memory stays bounded in long-lived tabs. The snapshot keeps the results of the 20 most recently unwatched queries
  and, beyond the similar-item results a mounted `useSimilar` holds, the 50 most recent ones. The worker keeps `queryCacheSize` query vectors (default 200, least
  recently used dropped first). `remove` and `reset` free an item's vector, text and interactions, except the vector
  of an item that is still a current interest (it keeps steering ranking until it decays out or is forgotten) and
  precomputed vectors. Re-adding a freed item embeds it again. The vector cache row is deleted even when the vector
  is kept in memory, so the next visit embeds such an item again.
- With `interests: { mode: 'centroid' }`, a click on an item that has no vector yet (still embedding) does not move the centroid; wait for `embedding === null` if clicks come early.
- Confidence is uncalibrated — treat it as a display hint.
- Small embedding models are weak at near-duplicate detection and negation; tune thresholds per dataset.
- transformers.js brings a ~27 MB wasm runtime (6.8 MB gzipped) plus the model download (~23 MB for MiniLM).

See [`examples/`](../../examples) for two complete apps, each with an eval script.
