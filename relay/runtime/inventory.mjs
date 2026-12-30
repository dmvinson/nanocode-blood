import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

// Read the declaration from the compiler. Refuse unfamiliar syntax instead
// of silently losing a variant from a coverage gate.
export function blood(cwd, ...args) {
  return JSON.parse(execFileSync('blood', [...args, '--json'], { cwd, encoding: 'utf8' }))
}

export function inventory(name, text) {
  const body = text.slice(text.indexOf('{') + 1, text.lastIndexOf('}')).replaceAll(/\/\/[^\n]*/g, '')
  const tags = new Set()
  for (const arm of body.split(',').filter(s => s.trim())) {
    const match = arm.trim().match(/^@std\.Json\(\s*rename:\s*"([\w.-]+)"\s*\)\s+\w+$/)
    assert(match && !tags.has(match[1]), `Expected a unique JSON name on every ${name} variant`)
    tags.add(match[1])
  }
  assert(tags.size > 0, `Empty ${name} declaration`)
  return tags
}
