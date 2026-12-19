import { createServer } from 'node:http'
import { readFile, lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const host = '127.0.0.1'

export async function createStaticServer(outdir) {
  if (typeof outdir !== 'string' || !outdir.trim())
    throw Error('Usage: node static-server.js OUTDIR [port]')
  const root = resolve(outdir)
  const assets = new Map()
  for (const [name, type] of [
    ['index.html', 'text/html; charset=utf-8'],
    ['app.js', 'text/javascript; charset=utf-8'],
    ['style.css', 'text/css; charset=utf-8']
  ]) {
    const path = join(root, name)
    if (!(await lstat(path)).isFile()) throw Error(`Invalid static asset: ${name}`)
    assets.set('/' + name, { type, body: await readFile(path) })
  }
  assets.set('/', assets.get('/index.html'))

  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      'connect-src https: http://127.0.0.1:*',
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'"
    ].join('; '))

    const port = req.socket.localPort
    if (req.headers.host !== `${host}:${port}` &&
        !(port === 80 && req.headers.host === host))
      return res.writeHead(403).end()
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    const asset = assets.get(req.url)
    if (!asset) return res.writeHead(404).end()
    res.writeHead(200, {
      'Content-Type': asset.type,
      'Content-Length': asset.body.length
    })
    res.end(req.method === 'HEAD' ? undefined : asset.body)
  })
  return server
}

if (import.meta.main) {
  try {
    const [, , outdir, value = '18888'] = process.argv
    if (process.argv.length < 3 || process.argv.length > 4)
      throw Error('Usage: node static-server.js OUTDIR [port]')
    if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535)
      throw Error('Invalid port')
    const server = await createStaticServer(outdir)
    server.on('error', error => {
      console.error(error.message)
      process.exitCode = 1
    })
    server.listen(Number(value), host, () => {
      console.log(`Static app listening on http://${host}:${value}/`)
    })
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
