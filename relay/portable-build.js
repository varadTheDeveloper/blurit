import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { staticNetwork } from './static-build.js'

const source = fileURLToPath(new URL('.', import.meta.url))
const usage = 'Usage: node portable-build.js NEWDIR | node portable-build.js --profile OUTPUT.json'

const chooser = `<div class="topbar">

    <a href="./" class="logo">
        blurit
    </a>

    <div class="topbar-right">

        <span class="tagline">
            say it. no name. no login. it's public.
        </span>

        <a
            href="https://github.com/varadTheDeveloper/blurit"
            target="_blank"
            rel="noopener noreferrer"
            class="source-link"
        >
             GitHub
        </a>

    </div>

</div>

<main class="container">
  <div class="post-box">
    <label for="profile-file"><b>choose a blurit network</b></label>
    <p>select the public json file from a network you trust.</p>
    <input type="file" id="profile-file" accept=".json,application/json" autocomplete="off">
    <p id="profile-status" class="status-msg" role="status"></p>
    <section id="profile-details" hidden></section>
    <button type="button" class="post-btn" id="profile-connect" disabled>connect</button>
  </div>
  <div class="footer-note">check the operator’s keys independently. never select a private key or a file containing passwords.<br>
  no entry is contacted until you connect. each entry sees your connection. your browser may cache the public server list.</div>
</main>`
const styles = '#profile-details small{display:block;color:#828282}#profile-details li{list-style:none;margin-top:6px}#profile-details ul{padding:0}#profile-details h2{font-size:14px}'
function portableIndex(html) {
  const index = html
    .replaceAll('href="/style.css"', 'href="./style.css"')
    .replaceAll('src="/app.js"', 'src="./app.js"')
  if (!index.includes('href="./style.css"') || !index.includes('src="./app.js"'))
    throw Error('Missing static asset references')

  const body = /(<body\b[^>]*>)([\s\S]*?)(<\/body\s*>)/i
  if (!body.test(index)) throw Error('Missing board body')
  return index.replace(body, (_, open, content, close) =>
    `${open}${chooser}\n  <template id="board-template">${content}</template>\n${close}`)
}

export async function buildPortable(outdir) {
  if (typeof outdir !== 'string' || !outdir.trim()) throw Error(usage)
  const target = resolve(outdir)
  const [html, css, server, bundle] = await Promise.all([
    readFile(join(source, 'index.html'), 'utf8'),
    readFile(join(source, 'style.css'), 'utf8'),
    readFile(join(source, 'static-server.js')),
    build({
      entryPoints: [join(source, 'portable.js')],
      bundle: true,
      write: false,
      minify: true,
      platform: 'browser',
      format: 'iife',
      splitting: false,
      legalComments: 'inline',
      define: {
        __NETWORK__: 'globalThis.RB_CONFIG',
        __PUBLIC_CONFIG__: 'null'
      }
    })
  ])

  if (bundle.outputFiles.length !== 1) throw Error('Expected a single browser bundle')
  const assets = [
    ['index.html', portableIndex(html)],
    ['app.js', bundle.outputFiles[0].contents],
    ['style.css', css + '\n' + styles],
    ['static-server.mjs', server]
  ]

  await mkdir(target)
  for (const [name, contents] of assets)
    await writeFile(join(target, name), contents, { flag: 'wx' })
}

export async function writeProfile(output, env = process.env) {
  if (typeof output !== 'string' || !output.trim()) throw Error(usage)
  const network = await staticNetwork(env)
  await writeFile(resolve(output), JSON.stringify(network, null, 2) + '\n', { flag: 'wx' })
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2)
    if (args.length === 2 && args[0] === '--profile') {
      await writeProfile(args[1])
      console.log('Public connection profile created')
    } else if (args.length === 1 && !args[0].startsWith('--')) {
      await buildPortable(args[0])
      console.log('Portable frontend built successfully')
    } else {
      throw Error(usage)
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
