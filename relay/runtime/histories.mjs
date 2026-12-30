import { isDeepStrictEqual } from 'node:util'
import { check, host } from './world-host.mjs'
import { peer } from './world.mjs'
import { submit } from '../client/commands.sim.mjs'
import { main } from './replay.mjs'

const names = ['phone', 'desktop', 'web']
export async function runHistory(plan) {
  const trace = []
  using world = host({ env: { RELAY_FIXTURES: '1' } }, {}, trace)
  await world.drain()
  const initial = await world.request('state')
  const snapshots = [undefined, initial], notes = [initial.note]
  const clients = names.map(name => peer(name, trace))
  const seen = [1, 1, 1], drafts = [], held = []
  for (const client of clients) client.receive({ status: 200, state: initial })
  for (const [i, step] of plan.entries()) {
    const { input: { op, peer: p }, owner } = step
    const client = clients[p]
    const receive = state => client.receive({ status: 200, state })
    function command(page, type, fields, select = () => true) {
      const row = client.screen(page).rows.find(r => r.action.type === type && select(r))
      check(row, `missing ${type} action`)
      return submit(client.state, row, fields).command
    }
    switch (op) {
      case 'Edit':
        notes[i + 1] = `${names[p]} ${world.uuid()}`
        drafts[p] = command('notes', 'note.edit', { text: notes[i + 1] })
        break
      case 'Commit':
        receive(await world.request('command', drafts[p]))
        drafts[p] = undefined
        break
      case 'Propose': receive(await world.request('command', command('notes', 'send.propose'))); break
      case 'Approve': receive(await world.request('command', command('approvals', 'approval.decide', {}, r => r.action.approve))); break
      case 'Send': receive(await world.request('command', command('approvals', 'send.simulate'))); break
      case 'Read': held[p] = await world.request('state'); break
      case 'Deliver': receive(held[p]); held[p] = undefined; break
      case 'Partition': {
        const retry = client.receive({ connected: false, status: 0 })
        check(retry.reconnectMs > 0, 'partition did not schedule reconnect')
        world.advance(retry.reconnectMs)
        break
      }
      case 'Login':
        clients[p] = peer(names[p], trace)
        clients[p].receive({ status: 200, state: await world.request('state') })
        break
      case 'Rejoin': case 'Poll': receive(await world.request('state')); break
      case 'Expire': {
        const late = held[p] ?? client.state
        await world.request('state', undefined, 401, { authorization: 'expired' })
        const denied = client.receive({ status: 401 })
        check(denied.signOut && !denied.pollMs && !denied.reconnectMs, 'expired session kept syncing')
        check(!receive(late).accepted && !client.state, 'late response revived expired session')
        drafts[p] = held[p] = undefined
        break
      }
      case 'Evict': await world.restart(); break
      default: check(false, 'unknown history action')
    }
    const durable = world.inbox.storage.kv.get('state')
    check(durable.revision === initial.revision + owner.version - 1, 'unexpected durable revision')
    check(durable.note === notes[owner.note], 'lost or reordered edit')
    check(durable.approvals.length === owner.proposals &&
      (durable.approvals.at(-1)?.status ?? 'none') === owner.last.toLowerCase(), 'incorrect send authority')
    if (op === 'Propose') check(durable.approvals.at(-1).text.endsWith(`\n\n${notes[owner.note]}`), 'proposal used stale note')
    if (owner.version === snapshots.length) snapshots.push(await world.request('state'))
    const current = snapshots[owner.version]
    check(current.note === durable.note && isDeepStrictEqual(current.approvals, durable.approvals), 'owner projection differs from storage')
    seen[p] = step.seen
    for (const [j, device] of clients.entries()) {
      check(isDeepStrictEqual(device.state, snapshots[seen[j]]), 'client snapshot diverged')
    }
    trace.push([op, p, durable.revision, durable.note, durable.approvals.at(-1)?.status ?? null])
  }
  await world.restart()
  const final = await world.request('state')
  check(isDeepStrictEqual(final, snapshots.at(-1)), 'cold restart lost state')
  for (const client of clients) {
    if (!client.state) continue
    client.receive({ status: 200, state: final })
    check(isDeepStrictEqual(client.state, final), 'reconnected clients did not converge')
  }
  return { trace, final }
}

if (import.meta.main) await main('history')
