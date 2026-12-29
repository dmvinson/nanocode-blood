// A disposable browser demo. Never proxy to a configured or remote workspace.
import { createServer } from 'node:http'
import { start, token } from './fixture.mjs'

const worker = await start()
const port = Number(process.env.PORT || 3000)
createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost')
    const command = req.method === 'POST' && ['/api/command', '/api/mcp'].includes(url.pathname)
    if (url.origin !== 'http://localhost' || (!command && req.method !== 'GET') ||
        (url.pathname.startsWith('/api/') && !command && !['/api/state', '/api/diagnostics'].includes(url.pathname))) {
      return res.writeHead(404).end()
    }
    const headers = { authorization: `Bearer ${token}` }
    const options = { method: req.method, headers }
    if (command) {
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return res.writeHead(415).end()
      headers['content-type'] = 'application/json'
      options.body = await new Response(req).text()
    }
    const reply = await worker.fetch(url.href, options)
    res.writeHead(reply.status, {
      'content-type': reply.headers.get('content-type') || 'application/octet-stream',
      'cache-control': 'no-store',
    })
    res.end(Buffer.from(await reply.arrayBuffer()))
  } catch {
    res.writeHead(502).end('Local demo unavailable')
  }
}).listen(port, '127.0.0.1', () => console.log(`Relay fixture demo on http://127.0.0.1:${port}`))
