import { readFile, mkdir, realpath, writeFile, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { verifyDirectory } from './directory.js'

const source = fileURLToPath(new URL('.', import.meta.url))

async function jsonFile(env, name) {
  const path = env[name]
  if (typeof path !== 'string' || !path.trim()) throw Error(`Missing ${name}`)
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    throw Error(`Cannot read valid JSON from ${name}`)
  }
}

export async function staticNetwork(env = process.env) {
  if (env.ONION_ONLY === '1') throw Error('Static builds do not support onion mode')
  const [trust, doc, seeds] = await Promise.all(
    ['TRUST_FILE', 'DIRECTORY_FILE', 'SEEDS_FILE'].map(name => jsonFile(env, name))
  )
  const directory = await verifyDirectory(doc, trust)
  const entries = new Set(directory.nodes.map(node => node.entry))
  if (!Array.isArray(seeds) || !seeds.length || seeds.length > 16 ||
      new Set(seeds).size !== seeds.length || seeds.some(seed => !entries.has(seed)))
    throw Error('SEEDS_FILE must contain unique signed entry origins')
  const preferred = env.ENTRY_URL ?? seeds[0]
  if (!seeds.includes(preferred)) throw Error('ENTRY_URL must be an approved entry')
  for (const { url, entry } of directory.nodes) {
    for (const address of [url, entry]) {
      if (/(?:^|\.)onion\.*$/i.test(new URL(address).hostname))
        throw Error('Onion addresses are unsupported')
    }
  }
  return {
    trust: trust.mode==='open' ? {mode:'open',network:trust.network,origins:[...trust.origins]} : { network: trust.network, keys: [...trust.keys], minimum: trust.minimum },
    directory, preferred, onion: false, static: true, seeds: [...seeds]
  }
}

export async function buildStatic(outdir, env = process.env) {
  if (typeof outdir !== 'string' || !outdir.trim())
    throw Error('Usage: node static-build.js OUTDIR')
  const network = await staticNetwork(env)
  const config = network.directory.nodes.find(n => n.entry === network.preferred).config
  const [html, css, bundle] = await Promise.all([
    readFile(join(source, 'index.html'), 'utf8'),
    readFile(join(source, 'style.css')),
    build({
      entryPoints: [join(source, 'ui.js')],
      bundle: true,
      write: false,
      minify: true,
      platform: 'browser',
      legalComments: 'inline',
      define: {
        __NETWORK__: JSON.stringify(network),
        __PUBLIC_CONFIG__: JSON.stringify(config)
      }
    })
  ])
  const index = html
    .replaceAll('href="/style.css"', 'href="./style.css"')
    .replaceAll('src="/app.js"', 'src="./app.js"')
  if (!index.includes('href="./style.css"') || !index.includes('src="./app.js"'))
    throw Error('Missing static asset references')

  const target = resolve(outdir)
  await mkdir(target, { recursive: true })
  const root = await realpath(target)
  if (root === await realpath(source)) throw Error('Use a separate output directory')

  const assets = [
    ['app.js', bundle.outputFiles[0].contents],
    ['style.css', css],
    ['index.html', index]
  ]
  for (const [name, contents] of assets) {
    const temp = join(root, `.${name}.${randomUUID()}.tmp`)
    try {
      await writeFile(temp, contents, { flag: 'wx' })
      await rename(temp, join(root, name))
    } finally {
      await rm(temp, { force: true })
    }
  }
  return network
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw Error('Usage: node static-build.js OUTDIR')
    await buildStatic(process.argv[2])
    console.log('Static app built successfully')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
