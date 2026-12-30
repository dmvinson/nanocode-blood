// Build only. Lower the Blood extern service and the Worker entrypoint table
// to ESTree. No application module is imported by this generator.
import { generate } from 'astring'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inventory } from './effects.mjs'

const dir = import.meta.dir
const out = join(dir, 'dist')
const kernel = new WebAssembly.Module(readFileSync(join(out, 'kernel.wasm')))
const exports = new Set(WebAssembly.Module.exports(kernel).map((e) => e.name))
const literal = (value) => ({ type: 'Literal', value })
const id = (name) => ({ type: 'Identifier', name })
const ref = (x) =>
  typeof x === 'string'
    ? x
        .split('.')
        .map(id)
        .reduce((object, property) => ({ type: 'MemberExpression', object, property }))
    : x?.type
      ? x
      : literal(x)
const at = (o, k) => ({ type: 'MemberExpression', object: ref(o), property: ref(k), computed: true })
const prop = (o, k) => ({ type: 'MemberExpression', object: ref(o), property: id(k) })
const call = (f, ...args) => ({ type: 'CallExpression', callee: ref(f), arguments: args.map(ref) })
const method = (o, k, ...args) => call(prop(o, k), ...args)
const construct = (...args) => ({ ...call(...args), type: 'NewExpression' })
const awaited = (x) => ({ type: 'AwaitExpression', argument: ref(x) })
const list = (...xs) => ({ type: 'ArrayExpression', elements: xs.map(ref) })
const obj = (fields) => ({
  type: 'ObjectExpression',
  properties: Object.entries(fields).map(([k, v]) => ({
    type: 'Property',
    key: literal(k),
    value: ref(v),
    kind: 'init',
  })),
})
const op = (operator, l, r) => ({
  type: ['&&', '||', '??'].includes(operator) ? 'LogicalExpression' : 'BinaryExpression',
  operator,
  left: ref(l),
  right: ref(r),
})
const unary = (operator, x) => ({ type: 'UnaryExpression', operator, argument: ref(x), prefix: true })
const choose = (test, a, b) => ({
  type: 'ConditionalExpression',
  test: ref(test),
  consequent: ref(a),
  alternate: ref(b),
})
const statement = (expression) => ({ type: 'ExpressionStatement', expression })
const block = (...body) => ({
  type: 'BlockStatement',
  body: body.map((s) => (s.type.endsWith('Expression') ? statement(s) : s)),
})
const result = (x) => ({ type: 'ReturnStatement', argument: ref(x) })
const fail = (x) => ({ type: 'ThrowStatement', argument: ref(x) })
const guard = (test, ...xs) => ({ type: 'IfStatement', test: ref(test), consequent: block(...xs) })
const attempt = (body, ...caught) => ({
  type: 'TryStatement',
  block: body,
  handler: { type: 'CatchClause', param: id('error'), body: block(...caught) },
})
const fn = (args, body, async = false) => ({
  type: 'ArrowFunctionExpression',
  params: args.map(id),
  body: ref(body),
  async,
})
const bind = (name, init) => ({
  type: 'VariableDeclaration',
  kind: 'const',
  declarations: [{ type: 'VariableDeclarator', id: id(name), init: ref(init) }],
})
const named = (declaration) => ({ type: 'ExportNamedDeclaration', declaration, specifiers: [] })
const from = (source, names, def) => ({
  type: 'ImportDeclaration',
  source: literal(source),
  specifiers: def
    ? [{ type: 'ImportDefaultSpecifier', local: id(def) }]
    : names.map((n) => ({ type: 'ImportSpecifier', local: id(n), imported: id(n) })),
})
const emit = (file, ...body) => writeFileSync(join(out, file), generate({ type: 'Program', body }))
const ignore = (promise) => method(promise, 'catch', fn([], 'undefined'))
const bytes = (e, p, n) => construct('Uint8Array', `${e}.memory.buffer`, p, n)
const own = (v, k) => choose(op('&&', op('!=', v, null), call('Object.hasOwn', v, k)), at(v, k), 'undefined')
const args = ['a', 'b', 'c']
const remote = call('remote', 'a', 'b', 'c')
const sha = construct('Uint8Array', awaited(call('crypto.subtle.digest', literal('SHA-256'), call('encode', 'a'))))
const url = construct('URL', 'a')
const init = obj({ status: 'b', headers: 'c' })
const readerStop = fn([], ignore(call('stream.cancel')))
const mappings = {
  container: 'actor.ctx.container',
  'container.start': call('a.start', 'b'),
  pipes: obj({ reader: obj({ stream: call('a.stdout.getReader') }), writer: call('a.stdin.getWriter') }),
  fatalDecoder: construct('TextDecoder', literal('utf-8'), obj({ fatal: true })),
  indexOf: call('a.indexOf', 'b'),
  local: 'actor.local',
  env: at('actor.env', 'a'),
  bound: call('Boolean', at('actor.env', 'a')),
  isLocal: op('===', 'actor.standalone', true),
  metadata: call('metadata.getOrInsertComputed', 'a', fn([], obj({}))),
  now: call('Date.now'),
  uuid: call('crypto.randomUUID'),
  date: construct('Date', 'a'),
  iso: method(construct('Date', 'a'), 'toJSON'),
  typeof: unary('typeof', 'a'),
  prop: at('a', 'b'),
  same: op('===', 'a', 'b'),
  equal: call('deepCompareStrict', 'a', 'b'),
  keys: call('Object.keys', 'a'),
  isArray: call('Array.isArray', 'a'),
  clone: call('structuredClone', 'a'),
  assign: call('Object.assign', 'a', 'b'),
  ...Object.fromEntries(
    Object.entries({ slice: 2, splice: 2, sort: 0, join: 1, trim: 0, charCodeAt: 1, lower: 0, wellFormed: 0 }).map(
      ([k, n]) => [
        k,
        method('a', { lower: 'toLowerCase', wellFormed: 'isWellFormed' }[k] ?? k, ...args.slice(1, 1 + n)),
      ],
    ),
  ),
  utf8Length: prop(call('encode', 'a'), 'length'),
  base64Length: block(
    bind('raw', call('atob', 'a')),
    result(choose(op('===', call('btoa', 'raw'), 'a'), 'raw.length', unary('-', 1))),
  ),
  decode64: method(
    construct('TextDecoder', literal('utf-8'), obj({ fatal: true })),
    'decode',
    call('Uint8Array.fromBase64', 'a'),
  ),
  match: method(construct('RegExp', 'b', 'c'), 'exec', 'a'),
  words: call('a.split', construct('RegExp', literal('\\s+'))),
  literalIndex: call('a.search', construct('RegExp', call('RegExp.escape', 'b'), literal('iu'))),
  error: construct('Error', 'a'),
  stringify: call('JSON.stringify', 'a'),
  parse: call('JSON.parse', 'a'),
  schema: block(
    bind('validator', construct('Validator', 'a', literal('2020-12'))),
    result(op('||', op('===', 'b', 'undefined'), prop(call('validator.validate', 'b'), 'valid'))),
  ),
  plugin: call('dispatch', 'a'),
  'kv.get': call('actor.ctx.storage.kv.get', 'a'),
  'kv.put': call('actor.ctx.storage.kv.put', 'a', 'b'),
  'kv.delete': call('actor.ctx.storage.kv.delete', 'a'),
  'kv.list': call('Array.from', call('actor.ctx.storage.kv.list', obj({ prefix: 'a' }))),
  url: block(
    bind('u', url),
    result(
      obj({
        ...Object.fromEntries(
          'href origin hostname protocol pathname search hash username password port'
            .split(' ')
            .map((k) => [k, `u.${k}`]),
        ),
        params: call('Object.fromEntries', method(call('Array.from', 'u.searchParams'), 'reverse')),
      }),
    ),
  ),
  urlSet: block(
    bind('u', url),
    method(call('Object.keys', 'b'), 'forEach', fn(['k'], call('u.searchParams.set', 'k', at('b', 'k')))),
    result('u.href'),
  ),
  urlProtocol: block(bind('u', url), call('Reflect.set', 'u', literal('protocol'), 'b'), result('u.href')),
  paramsAll: method(prop(url, 'searchParams'), 'getAll', 'b'),
  encodeForm: method(construct('URLSearchParams', 'a'), 'toString'),
  header: call('a.headers.get', 'b'),
  request: construct('Request', 'a', 'b'),
  'request.header': block(bind('r', construct('Request', 'a')), call('r.headers.set', 'b', 'c'), result('r')),
  response: construct('Response', 'a', init),
  'response.json': call('Response.json', 'a', init),
  'abort.new': construct('AbortController'),
  abort: call('a.abort'),
  signal: 'a.signal',
  aborted: 'a.aborted',
  any: call('AbortSignal.any', list('a', 'b')),
  timeout: call('AbortSignal.timeout', 'a'),
  reader: block(
    bind('stream', call('a.body.getReader')),
    bind('stop', readerStop),
    guard(
      'b',
      choose('b.aborted', call('stop'), call('b.addEventListener', literal('abort'), 'stop', obj({ once: true }))),
    ),
    result(obj({ stream: 'stream', stop: 'stop', signal: 'b' })),
  ),
  cancel: block(
    guard('a.signal', call('a.signal.removeEventListener', literal('abort'), 'a.stop')),
    call('a.stop'),
    call('a.stream.releaseLock'),
  ),
  decoder: construct('TextDecoder'),
  decode: call('a.decode', 'b', obj({ stream: 'c' })),
  deferred: call('Promise.withResolvers'),
  resolve: call('a.resolve', 'b'),
  'rpc.start': block(bind('pending', remote), ignore('pending'), result('pending')),
  waitUntil: call('actor.ctx.waitUntil', 'a'),
  background: call('actor.ctx.waitUntil', call('invoke', 'actor', 'a', list('b', 'c'))),
  'alarm.start': call('actor.ctx.waitUntil', call('actor.ctx.storage.setAlarm', 'a')),
  'socket.close': call('a.close', 'b'),
  'socket.broadcast': method(
    call('actor.ctx.getWebSockets'),
    'forEach',
    fn(['socket'], block(attempt(block(call('socket.send', 'a'))))),
  ),
  'jose.header': call('decodeProtectedHeader', 'a'),
  randomUrl: call('base64url.encode', call('crypto.getRandomValues', construct('Uint8Array', 'a'))),
}
const asyncMappings = {
  'sandbox.run': method(call('actor.env.SANDBOX.get', call('actor.env.SANDBOX.newUniqueId')), 'run', 'a', 'b'),
  'container.exec': call('a.exec', 'b', 'c'),
  'container.destroy': call('a.destroy'),
  'writer.write': call('a.write', call('encode', 'b')),
  'writer.close': call('a.close'),
  rpc: remote,
  'do.fetch': method(method(at('actor.env', 'a'), 'getByName', 'b'), 'fetch', 'c'),
  service: call('Reflect.apply', at(at('actor.env', 'a'), 'b'), at('actor.env', 'a'), 'c'),
  exclusive: call('actor.ctx.blockConcurrencyWhile', fn([], call('invoke', 'actor', 'a', list('b')))),
  settle: 'a',
  assets: call('actor.env.ASSETS.fetch', 'a'),
  fetch: call('fetch', 'a', 'b'),
  fetchAllSettled: call('Promise.all', call('a.map', fn(['r'], method(call('fetch', 'r'), 'catch', fn([], null))))),
  json: call('a.json'),
  'body.cancel': op('&&', 'a.body', call('a.body.cancel')),
  read: prop(awaited(call('a.stream.read')), 'value'),
  sleep: construct('Promise', fn(['done'], call('setTimeout', 'done', 'a'))),
  ...Object.fromEntries(
    ['set', 'get', 'delete'].map((k) => [
      `alarm.${k}`,
      call(`actor.ctx.storage.${k}Alarm`, ...(k === 'set' ? ['a'] : [])),
    ]),
  ),
  'socket.open': block(
    bind('pair', construct('WebSocketPair')),
    call('actor.ctx.acceptWebSocket', at('pair', 1)),
    method(at('pair', 1), 'send', 'a'),
    result(construct('Response', null, obj({ status: 101, webSocket: at('pair', 0) }))),
  ),
  'jwt.verify': call('verify', 'a', 'b', 'c', false),
  'jose.verify': call('verify', 'a', 'b', 'c', true),
  sha256Url: call('base64url.encode', sha),
  sha256hex: method(
    call('Array.from', sha, fn(['n'], method(call('n.toString', 16), 'padStart', 2, literal('0')))),
    'join',
    literal(''),
  ),
  signJWT: method(
    method(construct('SignJWT', 'c'), 'setProtectedHeader', 'b'),
    'sign',
    awaited(call('importPKCS8', 'a', 'b.alg')),
  ),
}

// Generate the numeric ABI from the compiler's actual import list. No shared
// Wasm memory or request handles survive a suspension into another invocation.
const value = (h) => call('value', h)
const store = (v) => call('store', v)
const span = bytes('e', 'p', 'n')
const key = call('decoder.decode', span)
// Check the simulation result before Blood can consume it. Keep these checks
// outside the exception-to-handle conversion: a broken host must stop replay.
const syncResult = unary('!', op('instanceof', 'output', 'Promise'))
const objectResult = op('&&', op('!=', 'output', null), op('===', unary('typeof', 'output'), literal('object')))
const stringResult = op('===', unary('typeof', 'output'), literal('string'))
const responseResult = op('&&', objectResult, call('Number.isInteger', 'output.status'))
const booleanResult = op('===', unary('typeof', 'output'), literal('boolean'))
const claims = op('||', op('===', 'output', 'undefined'), objectResult)
const noResult = op('==', 'output', null)
const dataResult = method(list(...['object', 'number', 'boolean', 'string', 'undefined'].map(literal)),
  'includes', unary('typeof', 'output'))
// Workerd returns an RpcPromise, which is thenable but not a native Promise.
const pending = op('&&', op('!=', 'output', null), op('===', unary('typeof', 'output.then'), literal('function')))
const policies = [
  ['provider', 'handle', 'clock', {
    now: call('Number.isFinite', 'output'), timeout: op('instanceof', 'output', 'AbortSignal'), sleep: noResult,
  }],
  ['provider', 'handle', 'entropy', { uuid: stringResult, randomUrl: stringResult }],
  ['provider', 'handle', 'identity', { signJWT: stringResult, 'jwt.verify': claims, 'jose.verify': claims }],
  ['provider', 'handle', 'network', {
    fetch: responseResult,
    fetchAllSettled: op('&&', call('Array.isArray', 'output'), op('===', 'output.length', prop(value('a'), 'length'))),
  }],
  ['provider', 'handle', 'socket', { 'socket.open': responseResult }],
  ['port', 'handle', 'socket', { 'socket.close': syncResult, 'socket.broadcast': syncResult }],
  ['port', 'trap', 'storage', {
    'kv.get': syncResult, 'kv.list': call('Array.isArray', 'output'),
  }],
  // Throwing alone can commit earlier SQLite writes in the same turn.
  ['port', 'abort', 'storage', { 'kv.put': syncResult, 'kv.delete': syncResult }],
  ['port', 'handle', 'actor', {
    local: objectResult, env: syncResult, bound: booleanResult, isLocal: booleanResult,
    'rpc.start': pending, rpc: dataResult, 'do.fetch': responseResult,
    service: dataResult, assets: responseResult, exclusive: responseResult,
  }],
  ['port', 'handle', 'schedule', {
    'alarm.start': syncResult, 'alarm.get': op('||', op('===', 'output', null), call('Number.isFinite', 'output')),
    'alarm.set': noResult, 'alarm.delete': noResult, waitUntil: syncResult, background: syncResult,
    deferred: objectResult, resolve: syncResult, settle: dataResult,
  }],
  ['port', 'handle', 'stream', {
    abort: syncResult, 'abort.new': objectResult, aborted: booleanResult, any: objectResult, signal: objectResult,
    reader: objectResult, cancel: syncResult, 'body.cancel': noResult, json: dataResult,
    read: op('||', op('===', 'output', 'undefined'), op('instanceof', 'output', 'Uint8Array')),
  }],
  ['port', 'handle', 'sandbox', {
    container: syncResult, 'container.start': syncResult, 'container.exec': objectResult,
    'container.destroy': noResult, pipes: objectResult, 'writer.write': noResult, 'writer.close': noResult,
    'sandbox.run': dataResult,
  }],
]
function syscall(symbol, { name, async, live, binding, failure, observable, check }) {
  const key = literal(name)
  const implementation = fn(args, live, async)
  const injected = at('host', key)
  const provider = binding === 'provider'
  const observe = phase => binding === 'intrinsic' ? [] : [
    guard('host', call('host.observe', key, literal(phase), literal(observable), literal(symbol))),
  ]
  const target = binding === 'intrinsic' ? implementation : provider
    ? choose('host', injected, implementation)
    : op('??', op('&&', 'host', injected), implementation)
  const run = call(target, ...args.map(value))
  const body = block(
    ...observe('start'),
    ...(provider ? [guard(op('&&', 'host', unary('!', injected)), call('host.deny', key),
      fail(construct('Error', key)))] : []),
    { ...bind('output', 'undefined'), kind: 'let' },
    attempt(
      block({ type: 'AssignmentExpression', operator: '=', left: id('output'), right: async ? awaited(run) : run }),
      ...observe('throw'),
      ...(failure === 'abort' ? [call('actor.ctx.abort', literal('Storage write failed'))] : []),
      failure === 'handle' ? result(unary('-', store('error'))) : fail('error'),
    ),
    ...(check ? [guard(op('&&', 'host', unary('!', check)), fail(construct('Error', literal(`Invalid world result: ${name}`))))] : []),
    ...observe('return'),
    result(store('output')),
  )
  const f = fn(args, body, async)
  return async ? construct('WebAssembly.Suspending', f) : f
}
const abi = {
  string: fn(['p', 'n'], store(key)),
  size: fn(['h'], prop(call('encode', value('h')), 'length')),
  read: fn(['h', 'p', 'n'], method(span, 'set', call('encode', value('h')))),
  number: 'store',
  numeric: fn(['h'], call('Number', value('h'))),
  flag: fn(['h'], store(call('Boolean', 'h'))),
  truth: fn(['h'], call('Boolean', value('h'))),
  object: fn([], store(obj({}))),
  array: fn([], store(list())),
  length: fn(['h'], choose(op('!=', value('h'), null), prop(value('h'), 'length'), 0)),
  at: fn(['h', 'i'], store(own(value('h'), 'i'))),
  push: fn(['h', 'v'], method(value('h'), 'push', value('v'))),
  get: fn(['h', 'p', 'n'], store(own(value('h'), key))),
  remove: fn(['h', 'p', 'n'], call('Reflect.deleteProperty', value('h'), key)),
  set: fn(
    ['h', 'p', 'n', 'v'],
    call(
      'Object.defineProperty',
      value('h'),
      key,
      obj({ value: value('v'), writable: true, enumerable: true, configurable: true }),
    ),
  ),
}
const symbols = WebAssembly.Module.imports(kernel)
const effects = inventory(symbols, abi, mappings, asyncMappings, policies)
const imports = symbols.map(({ name }) => [name, effects.has(name) ? syscall(name, effects.get(name)) : abi[name.slice(3)]])
const invoke = fn(
  ['actor', 'entry', 'input'],
  block(
    bind('values', list('undefined', null)),
    bind('metadata', construct('WeakMap')),
    bind(
      'store',
      fn(
        ['v'],
        choose(op('===', 'v', 'undefined'), 0, choose(op('===', 'v', null), 1, op('-', call('values.push', 'v'), 1))),
      ),
    ),
    bind('value', fn(['h'], at('values', call('Math.abs', 'h')))),
    bind(
      'remote',
      fn(
        args,
        block(
          bind('stub', method(at('actor.env', 'a'), 'getByName', 'b')),
          result(call('Reflect.apply', at('stub', at('c', 0)), 'stub', call('c.slice', 1))),
        ),
      ),
    ),
    bind(
      'e',
      prop(construct('WebAssembly.Instance', 'kernel', obj({ env: obj(Object.fromEntries(imports)) })), 'exports'),
    ),
    call('e.__wasm_call_ctors'),
    bind(
      'h',
      awaited(call('Reflect.apply', call('WebAssembly.promising', at('e', 'entry')), null, call('input.map', 'store'))),
    ),
    guard(op('<', 'h', 0), fail(value('h'))),
    result(value('h')),
  ),
  true,
)

const dispatch = fn(
  ['input'],
  block(
    bind('e', prop(construct('WebAssembly.Instance', 'plugins'), 'exports')),
    call('e.__wasm_call_ctors'),
    bind('raw', call('encode', call('JSON.stringify', 'input'))),
    bind('cap', op('+', 10240, op('*', 2, 'raw.length'))),
    bind('p', call('e.blood_alloc', 'raw.length', 16)),
    bind('out', call('e.blood_alloc', 'cap', 16)),
    method(bytes('e', 'p', 'raw.length'), 'set', 'raw'),
    bind('size', call('e.relay_dispatch', 'p', 'raw.length', 'out', 'cap')),
    guard(
      op('||', op('<=', 'size', 0), op('>', 'size', 'cap')),
      fail(construct('Error', literal('Invalid plugin response'))),
    ),
    result(call('JSON.parse', call('decoder.decode', bytes('e', 'out', 'size')))),
  ),
)
const verify = fn(
  ['token', 'url', 'options', 'refresh'],
  block(
    bind(
      'resolve',
      call(
        'resolvers.getOrInsertComputed',
        'url',
        fn(
          [],
          call('createRemoteJWKSet', construct('URL', 'url'), choose('refresh', obj({ cooldownDuration: 0 }), obj({}))),
        ),
      ),
    ),
    bind('unavailable', construct('Error', literal('Key service unavailable'))),
    bind(
      'lookup',
      fn(['h', 't'], block(attempt(block(result(awaited(call('resolve', 'h', 't')))), fail('unavailable'))), true),
    ),
    attempt(
      block(result(prop(awaited(call('jwtVerify', 'token', 'lookup', 'options')), 'payload'))),
      guard(op('===', 'error', 'unavailable'), result('undefined')),
      fail('error'),
    ),
  ),
  true,
)
emit(
  'bridge.mjs',
  from('./kernel.wasm', [], 'kernel'),
  from('../../plugins/dist/plugins.wasm', [], 'plugins'),
  from('@cfworker/json-schema', ['Validator', 'deepCompareStrict']),
  from('jose', ['base64url', 'jwtVerify', 'createRemoteJWKSet', 'decodeProtectedHeader', 'importPKCS8', 'SignJWT']),
  bind('encoder', construct('TextEncoder')),
  bind('decoder', construct('TextDecoder', literal('utf-8'), obj({ ignoreBOM: true }))),
  bind(
    'encode',
    fn(
      ['v'],
      choose(
        op('===', unary('typeof', 'v'), literal('string')),
        call('encoder.encode', 'v'),
        choose(op('instanceof', 'v', 'Uint8Array'), 'v', construct('Uint8Array', 0)),
      ),
    ),
  ),
  bind('resolvers', construct('Map')),
  bind('verify', verify),
  bind('dispatch', dispatch),
  named(bind('makeInvoke', fn(['host'], block(bind('invoke', invoke), result('invoke'))))),
  named(bind('invoke', call('makeInvoke'))),
)

// Only the public RPC methods listed here are callable by another object.
const classes = {
  Workspace: {
    fetch: 'workspace_fetch',
    webSocketClose: 'socket_close',
    alarm: 'workspace_alarm',
    claim: 'claim',
    progress: 'progress',
    recall: 'recall',
    invoke: 'invoke',
    finish: 'finish',
  },
  Run: { enqueue: 'enqueue', cancel: 'cancel', alarm: 'run_alarm' },
  RelayCredentials: { fetch: 'credentials_fetch', accessToken: 'access', apiKey: 'key', rejectKey: 'reject' },
}
function entry(actor, name, input) {
  const symbol = `relay_${name}`
  if (!exports.has(symbol)) throw Error(`Missing Blood handler ${symbol}`)
  return call('invoke', actor, literal(symbol), input)
}
function durable(name, methods, local) {
  const body = []
  function add(key, params, code) {
    body.push({
      type: 'MethodDefinition',
      kind: key === 'constructor' ? 'constructor' : 'method',
      key: id(key),
      value: { type: 'FunctionExpression', params, body: code },
    })
  }
  const self = { type: 'ThisExpression' }
  const setup = [call({ type: 'Super' }, 'ctx', 'env'), call('Reflect.set', self, literal('local'), obj({}))]
  if (local) setup.push(call('Reflect.set', self, literal('standalone'), true))
  if (name === 'RelayCredentials')
    setup.push(call('ctx.blockConcurrencyWhile', fn([], entry(self, 'credentials_init', list()))))
  add('constructor', [id('ctx'), id('env')], block(...setup))
  for (const [key, symbol] of Object.entries(methods))
    add(key, [{ type: 'RestElement', argument: id('args') }], block(result(entry(self, symbol, 'args'))))
  const service = name === 'Stdio'
  const declaration = {
    type: 'ClassDeclaration',
    id: id(name),
    superClass: id(service ? 'WorkerEntrypoint' : 'DurableObject'),
    body: { type: 'ClassBody', body },
  }
  return service ? { type: 'ExportDefaultDeclaration', declaration } : named(declaration)
}
const injectable = [...effects].filter(([, e]) => e.binding !== 'intrinsic')
const world = block(
  bind('allowed', list(...[...injectable.map(([, e]) => e.name), 'observe', 'deny'].map(literal))),
  method(call('Object.keys', 'providers'), 'forEach', fn(['name'], block(
    guard(op('||', unary('!', call('allowed.includes', 'name')),
      op('!==', unary('typeof', at('providers', 'name')), literal('function'))),
      fail(construct('Error', op('+', literal('Invalid world binding: '), 'name')))),
  ))),
  bind('host', obj({
    observe: fn([], 'undefined'),
    deny: fn(['name'], block(fail(construct('Error', op('+', literal('Unbound world effect: '), 'name'))))),
    fetchAllSettled: op('&&', 'providers.fetch', fn(['requests'], call('Promise.all', call('requests.map',
      fn(['r'], block(attempt(block(result(awaited(call('host.fetch', 'r')))), result(null))), true))))),
  })),
  call('Object.assign', 'host', 'providers'),
  bind('invoke', call('makeInvoke', 'host')),
  ...Object.entries(classes).map(([name, methods]) => durable(name, methods, false).declaration),
  result(obj({
    invoke: 'invoke', Workspace: 'Workspace', Run: 'Run', RelayCredentials: 'RelayCredentials',
    worker: obj({ fetch: fn(['request', 'env', 'ctx'],
      entry(obj({ env: 'env', ctx: 'ctx', standalone: false }), 'fetch', list('request'))) }),
  })),
)
emit('simulation.mjs', from('cloudflare:workers', ['DurableObject']), from('./bridge.mjs', ['makeInvoke']),
  named(bind('effectImports', obj(Object.fromEntries(injectable.map(([symbol, e]) =>
    [e.name, list(literal(symbol), literal(e.observable))]))))),
  named(bind('simulation', fn(['providers'], world))))
for (const local of [false, true]) {
  const handler = fn(
    ['request', 'env', 'ctx'],
    entry(obj({ env: 'env', ctx: 'ctx', standalone: local }), local ? 'local_fetch' : 'fetch', list('request')),
  )
  emit(
    local ? 'local.mjs' : 'worker.mjs',
    from('cloudflare:workers', ['DurableObject']),
    from('./bridge.mjs', ['invoke']),
    ...Object.entries(classes).map(([name, methods]) => durable(name, methods, local)),
    { type: 'ExportDefaultDeclaration', declaration: obj({ fetch: handler }) },
  )
}
emit(
  'stdio.mjs',
  from('cloudflare:workers', ['DurableObject', 'WorkerEntrypoint']),
  from('./bridge.mjs', ['invoke']),
  durable('Stdio', { list: 'stdio_list', call: 'stdio_call' }, false),
  durable('Sandbox', { run: 'stdio_run' }, false),
)
