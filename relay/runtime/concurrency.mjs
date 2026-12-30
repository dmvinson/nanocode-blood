import { isDeepStrictEqual } from 'node:util'
import { syntheticUpstream } from '../provider/upstream.mjs'
import { submit } from '../client/commands.sim.mjs'
import { project } from './schedules.mjs'
import { peer } from './world.mjs'
import { check, legacyHost } from './world-host.mjs'

export function concurrentPlan(seed, actions) {
  if (actions !== undefined && (!Array.isArray(actions) || actions.length > 6 || actions.some(a => typeof a !== 'string'))) return null
  try { return project('concurrent', { seed, actions }) }
  catch (error) {
    if (actions && error.message === 'Unexpected workspace data') return null
    throw error
  }
}

// Suspend a real Worker operation, then let Blood order its completion against
// a different device's command. No timer, sleeps or mocked run transitions.
export async function runConcurrent(seed, actions) {
  const plan = concurrentPlan(seed, actions)
  check(plan, 'invalid concurrency history')
  const tool = plan[0] === 'Handshake', stream = plan[0] === 'Start'
  const replies = [{ prompt: 'First', chunks: ['partial', ' finished'], ...(stream && { hold: 'reply', after: 1 }) }]
  if (plan.includes('Second')) replies.push({ prompt: 'Second', chunks: ['other'] })
  const upstream = syntheticUpstream('chatgpt', tool ? undefined : replies)
  const trace = []
  using scope = new DisposableStack()
  let world = scope.use(legacyHost(upstream, {}, trace))
  const request = (...args) => world.request(...args)
  const tick = () => world.tick()
  const phone = peer('phone', trace), desktop = peer('desktop', trace)
  async function send(client, text) {
    client.receive({ status: 200, state: await request('state') })
    const row = client.screen().rows.find(r => r.kind === 'compose')
    const { command } = submit(client.state, row, { text, clientId: world.uuid() })
    client.queue(command)
    const state = await request('command', command)
    client.receive({ status: 200, state, command: true, chat: true, clientId: command.clientId })
    return state.runs.at(-1).id
  }
  const reached = Promise.withResolvers(), resume = Promise.withResolvers()
  function hold(target, key) {
    const original = target[key]
    target[key] = async (...args) => {
      target[key] = original
      reached.resolve()
      await resume.promise
      return original.apply(target, args)
    }
  }
  let active, first, grant, final, released = false, cancelled = false, revoked = false
  for (const action of plan) {
    trace.push(['action', action])
    switch (action) {
      case 'Start': case 'Saved': case 'Handshake': {
        if (tool) {
          await request('mcp', upstream.server)
          const connectionId = (await request('state')).mcp.connections[0].id
          grant = { type: 'grant', connectionId, botId: 'scout', tool: 'post_note', mode: 'ask' }
          await request('mcp', grant)
        }
        first = await send(phone, 'First')
        await tick()
        if (tool) {
          while (await tick()) {}
          const state = await request('state')
          const approval = state.mcp.requests[0]
          check(approval.status === 'pending', 'tool not awaiting approval')
          hold(upstream, 'fetch')
          active = request('mcp', { type: 'decide', requestId: approval.id, approve: true })
        } else {
          if (!stream) hold(world.workspace, 'finish')
          active = tick()
        }
        await Promise.race([stream ? upstream.held('reply') : reached.promise,
          active.then(() => check(false, 'operation finished before barrier'))])
        const state = await request('state')
        check(state.messages.length === 1, 'publication escaped barrier')
        if (stream) check(state.runs[0].text === 'partial', 'no partial text at stream hold')
        if (action === 'Saved') check(world.runContexts[0].storage.kv.get('output')?.text === 'partial finished', 'missing generation checkpoint')
        break
      }
      case 'Crash':
        world = scope.use(world.crash())
        phone.restart()
        break
      case 'Second':
        await send(desktop, 'Second')
        if (!released) {
          await tick()
          await tick()
          const { runs } = await request('state')
          check(runs[0].status === 'running' && runs[1].status === 'completed', 'second turn failed to overtake first')
        }
        break
      case 'Cancel':
        await request('command', { type: 'run.cancel', runId: first }, released ? 409 : 200)
        cancelled = !released
        break
      case 'Revoke':
        await request('mcp', { ...grant, mode: 'off' })
        revoked = !released
        break
      case 'Release':
        if (stream) upstream.release('reply')
        else resume.resolve()
        await active
        if (plan.includes('Crash')) {
          const state = await request('state')
          check(!state.messages.some(m => m.replyTo === state.runs[0].messageId), 'old publication escaped crash')
          while (await tick()) {}
        }
        released = true
        break
      case 'Complete': {
        while (await tick()) {}
        final = await request('state')
        const { runs, messages } = final
        check(runs.length === (plan.includes('Second') ? 2 : 1), 'one run per intent')
        check(messages.length === 2 * runs.length - Number(cancelled), 'one terminal outcome per prompt')
        for (const [index, run] of runs.entries()) {
          const answers = messages.filter(m => m.replyTo === run.messageId)
          if (cancelled && run.id === first) check(run.status === 'cancelled' && !answers.length, 'cancelled turn published')
          else {
            check(run.status === 'completed' && answers.length === 1, 'missing or duplicate reply')
            if (!tool) check(answers[0].text === (index ? 'other' : 'partial finished'), 'crossed replies')
          }
        }
        if (tool) {
          check(upstream.calls.filter(c => c === 'tools/call').length === Number(!revoked), 'write crossed revocation')
          check(final.mcp.requests[0].status === (revoked ? 'invalidated' : 'completed'), 'wrong durable tool result')
        }
        upstream.assertDone()
        break
      }
      case 'Restart':
        await world.restart()
        check(isDeepStrictEqual(await request('state'), final), 'restart changed completed history')
        break
      default: check(false, 'unknown concurrency action')
    }
  }
  for (const client of [phone, desktop]) {
    client.receive({ status: 200, state: final })
    check(!client.pending && isDeepStrictEqual(client.state, final), 'concurrent clients failed to converge')
  }
  return { trace, calls: upstream.calls, messages: final.messages, runs: final.runs }
}
