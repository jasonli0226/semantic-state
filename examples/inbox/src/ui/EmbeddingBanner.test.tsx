import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { EmbeddingBanner } from './EmbeddingBanner.tsx'

describe('EmbeddingBanner', () => {
  it('shows how many items are embedded while a job runs', () => {
    render(<EmbeddingBanner embedding={{ done: 32, total: 48 }} onRetry={() => {}} />)
    expect(screen.getByRole('status').textContent).toContain('Embedding 32 of 48 items')
    expect(screen.getByRole('progressbar').getAttribute('value')).toBe('32')
  })

  it('shows the failure with a Retry button', () => {
    const onRetry = vi.fn()
    render(<EmbeddingBanner embedding={{ done: 2, total: 6, error: { reason: 'embedder', message: 'offline' } }} onRetry={onRetry} />)
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('2 of 6')
    expect(alert.textContent).toContain('offline')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('renders nothing when no job runs', () => {
    const { container } = render(<EmbeddingBanner embedding={null} onRetry={() => {}} />)
    expect(container.innerHTML).toBe('')
  })
})
