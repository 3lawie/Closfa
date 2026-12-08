// Custom Worker entry — replaces wrangler's previous `main` of the package
// export `@tanstack/react-start/server-entry`, which only exports `{ fetch }`
// (confirmed by reading its resolved file: dist/default-entry/esm/server.js).
// A Cloudflare Cron Trigger needs a `scheduled()` export alongside `fetch`,
// so this file reconstructs the same `fetch` handler from the same building
// blocks TanStack's own default entry uses, then adds `scheduled`.
import { createStartHandler, defaultStreamHandler } from '@tanstack/react-start/server'
import { purgeExpiredRemovedPosts } from './server/lib/purgePost'
import { logger } from './server/lib/logger'

const startFetch = createStartHandler(defaultStreamHandler)

// TanStack Router joins internal match IDs with a raw NUL character, and the
// SSR hydration script writes them into the HTML unescaped. Browsers ignore it,
// but link-preview scrapers (LinkedIn) treat a page containing NUL bytes as
// binary and refuse it. NUL only ever appears inside those JS string literals,
// and in UTF-8 byte 0x00 is never part of a multi-byte character, so swapping
// each one for the escape sequence \u0000 is byte-safe across chunk
// boundaries and leaves the decoded string identical.
const NUL_ESCAPE = new TextEncoder().encode(String.raw`\u0000`)
function escapeNul(): TransformStream<Uint8Array, Uint8Array> {
  return new TransformStream({
    transform(chunk, controller) {
      if (!chunk.includes(0)) return controller.enqueue(chunk)
      const out: number[] = []
      for (const b of chunk) {
        if (b === 0) out.push(...NUL_ESCAPE)
        else out.push(b)
      }
      controller.enqueue(new Uint8Array(out))
    },
  })
}

// Link-preview bots (LinkedIn in particular) can reject a streamed, chunked
// response with no Content-Length. For them, buffer the whole page and send
// it with an explicit length; real browsers keep the streamed response.
const PREVIEW_BOT = /bot|crawler|spider|facebookexternalhit|linkedin|slack|whatsapp|telegram|discord|embedly|preview/i

const fetch: typeof startFetch = async (...args) => {
  const res = await startFetch(...args)
  if (!res.body || !res.headers.get("content-type")?.startsWith("text/html")) return res
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  const body = res.body.pipeThrough(escapeNul())
  const ua = args[0].headers.get("user-agent") ?? ""
  if (!PREVIEW_BOT.test(ua)) {
    return new Response(body, { status: res.status, statusText: res.statusText, headers })
  }
  const buf = await new Response(body).arrayBuffer()
  headers.set("content-length", String(buf.byteLength))
  return new Response(buf, { status: res.status, statusText: res.statusText, headers })
}

async function scheduled(_event: ScheduledEvent, _env: unknown, ctx: ExecutionContext): Promise<void> {
  ctx.waitUntil(
    purgeExpiredRemovedPosts()
      .then(({ purged, failed }) => {
        if (purged > 0 || failed > 0) logger.info('scheduled purge run complete', { purged, failed })
      })
      .catch((e) => logger.error('scheduled purge run failed', undefined, e instanceof Error ? e : undefined)),
  )
}

export default { fetch, scheduled }
