import { open } from 'node:fs/promises'

import { EventSourceParserStream } from '@ai-sdk/provider-utils'

/** Accept only a complete audio stream. Keep at most three base64 characters between chunks. */
export async function streamWaveToDisk(response: Response, file: string) {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream'))
    throw Error('Expected an audio event stream')
  let read = 0,
    total = 0,
    tail = '',
    done = false,
    padded = false
  const decoder = new TextDecoder()
  const limit = new TransformStream<Uint8Array, string>({
    transform(chunk, sink) {
      read += chunk.byteLength
      if (read > 64 * 1024 * 1024) throw Error('Audio exceeds 64 MB')
      sink.enqueue(decoder.decode(chunk, { stream: true }))
    },
    flush(sink) {
      sink.enqueue(decoder.decode())
    }
  })
  const events = response.body.pipeThrough(limit).pipeThrough(new EventSourceParserStream())
  const handle = await open(file, 'wx', 0o600)
  try {
    for await (const event of events) {
      if (event.data === '[DONE]') {
        done = true
        break
      }
      const parsed = JSON.parse(event.data) as {
        error?: unknown
        choices?: { delta?: { audio?: { data?: string } } }[]
      }
      if (parsed.error || event.event === 'error') throw Error('Audio generation failed')
      const data = parsed.choices?.[0]?.delta?.audio?.data
      if (!data) continue
      if (padded || typeof data !== 'string' || !/^[a-zA-Z0-9+/]+=*$/.test(tail + data))
        throw Error('Malformed audio stream')
      const text = tail + data,
        end = text.length - (text.length % 4)
      tail = text.slice(end)
      const part = text.slice(0, end)
      if (part) {
        padded = part.includes('=')
        const bytes = Buffer.from(part, 'base64')
        await handle.writeFile(bytes)
        total += bytes.length
      }
    }
  } finally {
    await handle.close()
  }
  if (!done || tail || total < 44) throw Error('Incomplete audio stream')
  const reader = await open(file, 'r')
  try {
    const header = Buffer.alloc(12)
    await reader.read(header, 0, 12, 0)
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE')
      throw Error('Provider did not return WAV audio')
  } finally {
    await reader.close()
  }
}
