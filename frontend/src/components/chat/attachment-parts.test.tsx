import { screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { renderWithProviders } from '@/test/render'
import { AttachmentPart } from './attachment-parts'

it('keeps each message attachment progress independent and drops terminal progress bars', () => {
  const card = (id: string, status: string, progress: number) => (
    <AttachmentPart key={id} status="completed" data={{
      file_id: id, filename: `${id}.pdf`, mime_type: 'application/pdf',
      parse_job_id: `job-${id}`, job_status: status, progress,
    }} />
  )
  const { rerender } = renderWithProviders(<>{card('a', 'queued', 0)}{card('b', 'running', 38)}</>)
  expect(screen.getAllByRole('progressbar').map(bar => bar.getAttribute('value'))).toEqual(['0', '38'])
  rerender(<>{card('a', 'running', 25)}{card('b', 'completed', 100)}</>)
  expect(screen.getByRole('progressbar')).toHaveAttribute('value', '25')
  expect(screen.getByText(/100%/)).toBeVisible()
  rerender(<>{card('a', 'failed', 25)}{card('b', 'completed', 100)}</>)
  expect(screen.queryByRole('progressbar')).toBeNull()
  expect(screen.getByText(/解析失败|Parse failed/)).toBeVisible()
  expect(screen.getByText(/100%/)).toBeVisible()
})
