// Build only. Never infer an operation's simulation policy from its spelling.
// A port operates on handles supplied by this world (ctx, env, stream, etc.).
// A provider replaces platform globals entirely. Batch requests use that same
// world's fetch even when the caller doesn't inject a separate batch fault.
const intrinsic = `assign base64Length charCodeAt clone date decode decode64 decoder
    encodeForm equal error fatalDecoder fromEntries header indexOf isArray iso join jose.header keys literalIndex
    lower match metadata paramsAll parse prop request request.header response response.json same
    schema sha256Url sha256hex slice sort splice stringify trim typeof unshift url urlProtocol urlSet utf8Length
    wellFormed words`.split(/\s+/)

// Keep the marshalling ABI closed. Adding a method to the generator's ABI
// table is not a way to acquire a new host capability without a policy.
const handles = new Set('string size read number numeric flag truth object array length at push get remove set'.split(' '))

export function inventory(imports, abi, sync, wait, policies) {
  const entries = new Map(intrinsic.map(name => [name, { binding: 'intrinsic', failure: 'handle' }]))
  for (const [binding, failure, observable, checks] of policies) {
    for (const [name, check] of Object.entries(checks)) {
      if (!['port', 'provider'].includes(binding) ||
          !['trap', 'handle', 'abort'].includes(failure) || !observable || entries.has(name))
        throw Error(`Invalid effect policy: ${name}`)
      if (!check?.type) throw Error(`Missing observable check: ${name}`)
      entries.set(name, { binding, failure, observable, check })
    }
  }
  const effects = new Map()
  for (const [mode, table] of Object.entries({ sync, wait })) {
    for (const [name, live] of Object.entries(table)) {
      const symbol = `cf_${mode}_${name.replaceAll('.', '_')}`
      if (!live || !entries.has(name) || effects.has(symbol)) throw Error(`Incomplete binding: ${name}`)
      effects.set(symbol, { name, live, async: mode === 'wait', ...entries.get(name) })
      entries.delete(name)
    }
  }
  if (entries.size) throw Error(`Missing live binding: ${[...entries.keys()]}`)
  for (const { module, name, kind } of imports) {
    if (module !== 'env' || kind !== 'function' ||
        !(effects.has(name) || (name.startsWith('cf_') && handles.has(name.slice(3)) && abi[name.slice(3)])))
      throw Error(`Unbound Wasm import ${module}.${name}`)
  }
  const compiled = new Set(imports.map(i => i.name))
  for (const symbol of effects.keys()) if (!compiled.has(symbol)) throw Error(`Unused binding: ${symbol}`)
  return effects
}
