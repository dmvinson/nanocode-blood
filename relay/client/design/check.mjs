import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { theme } from './theme.mjs'

const client = new URL('../', import.meta.url)
const read = path => readFileSync(new URL(path, client), 'utf8')

// The transport struct has defaults for compatibility. Screens must not
// bypass the narrower Component constructors by writing the wire type.
export function checkDesign() {
  theme()
  const vars = new Set([...`${read('web/tokens.css')}\n${read('web/relay.css')}`
    .matchAll(/(--[\w-]+)\s*:/g)].map(match => match[1]))
  for (const dir of ['view', 'web', 'apple', '../ios']) {
    for (const file of readdirSync(new URL(dir, client), { recursive: true })) {
      if (!/\.(blood|m?js|html|css|swift)$/.test(file) || file.startsWith('dist/')) continue
      const path = `${dir}/${file}`
      const source = read(path)
      if (dir === 'view' && file !== 'components.blood') {
        const code = source.replaceAll(/\/\/[^\n]*/g, '').replaceAll(/->\s*Row\b/g, '')
        assert.doesNotMatch(code, /\bRow\s*\{/, `${path}: construct component(.Variant { ... }) instead of Row`)
        if (/\b(Row|Screen|component)\b/.test(source)) {
          assert.doesNotMatch(code, /\.(kind|target|field|action)\s*=(?!=)/, `${path}: bind behavior in the component`)
        }
      }
      if (dir === 'web') {
        for (const [, name] of source.matchAll(/var\(\s*(--[\w-]+)/g)) {
          assert(vars.has(name), `${path}: unknown theme token ${name}`)
        }
        assert.doesNotMatch(source, /\bstyle\s*=|\.style\s*\.(?!height\b)|setAttribute\(\s*['"]style['"]/, `${path}: no inline style overrides`)
        // Existing host stylesheets and the pixel-art canvas are primitive adapters.
        if (!['relay.css', 'tokens.css', 'connect.html'].includes(file)) {
          const code = source.replaceAll(/ctx\.fillStyle\s*=.*$/gm, '')
          assert.doesNotMatch(code, /#[\da-f]{3,8}\b|\d(?:px|rem)\b|\b(?:rgb|hsl)a?\(/i, `${path}: use a theme role`)
        }
      }
      if (file.endsWith('.swift') && !['apple/Relay.swift', 'apple/Tokens.swift'].includes(path)) {
        // Existing attachment, sign-in and workspace sheets predate the row renderer.
        const padding = { '../ios/ChatExtras.swift': [7], '../ios/ChatGPTLogin.swift': [32, 32], '../ios/Workspace.swift': [24] }
        let code = source
        for (const size of padding[path] ?? []) code = code.replace(`.padding(${size})`, '')
        assert.doesNotMatch(code, /\bColor\(\s*(?:red|white|hue):|\.font\(\.system\(size:|\.padding\(\s*\d/, `${path}: use RelayTokens`)
      }
    }
  }
}

// Compile the production package in isolation. Require the expected diagnostic
// on the probe itself: a broken workspace or unavailable compiler cannot pass.
if (import.meta.main) {
  checkDesign()
  const cwd = mkdtempSync(join(tmpdir(), 'relay-design-'))
  try {
    for (const dir of ['view', 'protocol']) {
      cpSync(new URL(dir === 'view' ? 'view' : '../protocol', client), join(cwd, dir), { recursive: true })
    }
    writeFileSync(join(cwd, 'workspace.blood'), 'Workspace { members: ["protocol", "view"], toolchain: "0.0.26" }\n')
    const probes = [
      ['component(.Link { title: "Open", target: .Apps })', null],
      ['Row { kind: "heading", title: "Title" }', 'type_mismatch'],
      ['component(.Phantom { title: "Title" })', 'unknown_field'],
      ['component(.Heading { title: "Title", color: "#fff" })', 'unknown_field'],
      ['component(.Link { title: "Open", target: .Apps, action: Action {} })', 'unknown_field'],
      ['component(.Link { title: "Open", target: "apps" })', 'type_mismatch'],
      ['component(.Button { title: "Send" })', 'missing_struct_field'],
    ]
    for (const [expr, error] of probes) {
      writeFileSync(join(cwd, 'view/probe.blood'), `namespace relay.view\npriv fn probe() -> Row { ${expr} }\n`)
      const result = spawnSync(process.env.BLOOD || 'blood', ['check', 'relay.view', '--json'], { cwd, encoding: 'utf8' })
      if (result.error) throw result.error
      const { ok, diagnostics } = JSON.parse(result.stdout)
      assert(error ? result.status === 1 && !ok && diagnostics.length === 1 &&
        diagnostics[0].includes(`rejected ${error}:`) && diagnostics[0].includes('view/probe.blood:2:') :
        result.status === 0 && ok, `Unexpected compiler result for ${expr}: ${diagnostics}`)
    }
    console.log(`Relay design: valid projection accepted, ${probes.length - 1} invalid projections rejected`)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
