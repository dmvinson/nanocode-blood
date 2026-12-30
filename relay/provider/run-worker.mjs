// workerd transport checks control the claim and observe the Run's RPCs. The
// network lane separately drives these same alarms through the real Workspace.
import { Run } from '../runtime/dist/worker.mjs'

export class ScheduledRun extends Run {
  constructor(ctx, env) { super(ctx, { ...env }) }

  async play(input, fixture = false) {
    const actions = [], progress = [], publications = []
    const workspace = {
      claim: () => input,
      progress: async (_, text) => {
        progress.push(text)
        if (input.cancel) await this.cancel()
        return true
      },
      recall(_, name, args) {
        actions.push([name, args])
        return { id: 'history', status: 'completed', result: 'retrieved-data' }
      },
      invoke(_, step, connection, name, args) {
        actions.push([connection, name, args])
        return input.tools.find(t => t.connectionId === connection && t.name === name)?.readOnly
          ? { id: 'read', status: 'completed', result: '63°F' } : { id: 'write', status: 'pending' }
      },
      finish(_, output) {
        delete output.timing
        publications.push(output)
      },
    }
    this.env.WORKSPACES = { getByName: () => workspace }
    if (fixture) this.env.RELAY_FIXTURES = '1'
    await this.enqueue({ step: input.step ?? 0 })
    await this.alarm()
    await this.alarm()
    return { actions, progress, publications }
  }
}
