import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs'
import { buildSync } from 'esbuild'
import { checkDesign } from './design/check.mjs'

process.chdir(import.meta.dirname)
const mode = process.argv[2]

function build() {
  mkdirSync('.blood', { recursive: true })
  const stage = mkdtempSync('.blood/web-')
  try {
    checkDesign()
    execFileSync(process.env.BLOOD || 'blood', ['build', 'relay.view', '--target', 'wasm32-unknown-unknown', '--emit',
      'cdylib', '--opt', 'z', '-o', `${stage}/view.wasm`], { stdio: 'inherit' })
    // One response pins the DOM, styles, modules and WASM even across a rolling deployment.
    const options = {
      absWorkingDir: import.meta.dirname,
      outdir: stage, write: false,
      alias: { 'relay:view': `./${stage}/view.wasm` }, loader: { '.wasm': 'binary', '.woff2': 'dataurl' },
      bundle: true, format: 'esm', minify: true, logOverride: { 'css-syntax-error': 'error' },
    }
    const { outputFiles } = buildSync({ ...options, entryPoints: ['web/host.mjs'],
      stdin: { contents: '@import "./web/tokens.css"; @import "./web/relay.css";', loader: 'css', resolveDir: import.meta.dirname } })
    const css = `/* ${readFileSync('design/OFL.txt', 'utf8')} */\n` + outputFiles.find(file => file.path.endsWith('.css')).text
    const js = outputFiles.find(file => file.path.endsWith('.js')).text
    const template = readFileSync('web/index.html', 'utf8')
    if (!template.includes('/* relay.css */') || !template.includes('/* host.mjs */') || !template.includes('RELEASE'))
      throw Error('Missing Relay build markers in index.html')
    const html = template.replace('/* relay.css */', () => css).replace('/* host.mjs */', () => js)
    const accounts = readFileSync('web/connect.html', 'utf8').replace('/* relay.css */', () => css)
    const script = accounts.match(/<script type="module">([\s\S]*?)<\/script>/)[1]
    const bundle = buildSync({ ...options, stdin: { contents: script, resolveDir: `${import.meta.dirname}/web` } })
    const connect = accounts.replace(script, () => bundle.outputFiles[0].text)
    const release = createHash('sha256').update(html).update(connect).digest('hex')
    writeFileSync(`${stage}/index.html`, html.replace('RELEASE', release))
    writeFileSync(`${stage}/connect.html`, connect)
    writeFileSync(`${stage}/release.txt`, release)
    mkdirSync('dist', { recursive: true })
    // Replay checks also consume the standalone module. Advertise the release last.
    for (const file of ['view.wasm', 'connect.html', 'index.html', 'release.txt'])
      renameSync(`${stage}/${file}`, `dist/${file}`)
    console.log('Relay web', release)
  } catch (error) {
    if (!mode || !existsSync('dist/release.txt')) throw error
    console.error('Keeping the previous Relay build:', error.message)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

if (mode) {
  // Synchronous builds serialize changes. Edits during compilation queue another pass.
  let timer
  function schedule() {
    clearTimeout(timer)
    timer = setTimeout(build, 150)
  }
  for (const dir of ['web', 'view', '../protocol']) watch(dir, { recursive: true }, schedule)
  watch('..', (_, path) => {
    if (path === 'workspace.blood') schedule()
  })
}
build()
if (mode === '--dev') {
  const dev = spawn('wrangler', ['dev', '--local', ...process.argv.slice(3), '--no-live-reload'],
    { cwd: '..', stdio: 'inherit' })
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => dev.kill(signal))
  dev.on('exit', code => process.exit(code ?? 1))
}
