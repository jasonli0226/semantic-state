import type { EmbeddingState } from 'semantic-state'

/** Background embedding of the inbox; the semantic list already ranks the items embedded so far. */
export function EmbeddingBanner({ embedding, onRetry }: { embedding: EmbeddingState | null; onRetry: () => void }) {
  if (embedding === null) return null
  if (embedding.error) {
    return (
      <div className="banner banner-error" role="alert">
        <span>
          Embedding stopped at {embedding.done} of {embedding.total} items: {embedding.error.message}
        </span>
        <button type="button" onClick={onRetry}>
          Retry
        </button>
      </div>
    )
  }
  return (
    <div className="banner" role="status">
      <span>
        Embedding {embedding.done} of {embedding.total} items on this device — ranking what is ready
      </span>
      <progress max={embedding.total} value={embedding.done} />
    </div>
  )
}
