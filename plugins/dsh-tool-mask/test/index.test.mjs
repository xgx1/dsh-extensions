import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../lib/index.js'

/** Minimal host double: restrict() emits tools/change synchronously, like ctx.tools. */
function fakeHost(agentIds) {
  const listeners = new Map()
  const disposers = new Map()
  const agents = new Map()
  const restrictCalls = []
  const effects = []
  const emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
  }
  const on = (event, fn) => {
    const list = listeners.get(event) ?? []
    list.push(fn)
    listeners.set(event, list)
    return () => {
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    }
  }
  const makeAgent = (id) => {
    const agent = { id }
    agent.ctx = {
      tools: {
        restrict(filter) {
          restrictCalls.push({ id, filter })
          emit('tools/change')
          let active = true
          const dispose = () => {
            if (!active) return
            active = false
            disposers.delete(agent)
            emit('tools/change')
          }
          disposers.set(agent, dispose)
          return dispose
        },
      },
    }
    return agent
  }
  for (const id of agentIds) agents.set(id, makeAgent(id))
  const ctx = {
    agents: { list: () => [...agents.values()] },
    on,
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    emit,
  }
  return {
    ctx, agents, restrictCalls, disposers, makeAgent,
    disposeAll() {
      for (const dispose of effects.splice(0)) dispose?.()
    },
  }
}

test('restrict inside tools/change does not recurse and masks every agent once', () => {
  const host = fakeHost(['a', 'b', 'c'])
  apply(host.ctx, { deny: ['ego_cdp', 'ego_cli'] })
  assert.equal(host.restrictCalls.length, 3)
  assert.deepEqual(host.restrictCalls.map(call => call.id), ['a', 'b', 'c'])
  for (const call of host.restrictCalls) assert.deepEqual(call.filter, { deny: ['ego_cdp', 'ego_cli'] })
  assert.equal(host.disposers.size, 3)
  // Another tool change must not stack duplicate restrictions.
  host.ctx.emit('tools/change')
  assert.equal(host.restrictCalls.length, 3)
  // A later agent is masked as soon as it is announced.
  const late = host.makeAgent('d')
  host.agents.set('d', late)
  host.ctx.emit('agent/created')
  assert.equal(host.restrictCalls.length, 4)
  assert.equal(host.restrictCalls.at(-1).id, 'd')
})

test('agent/disposed and plugin disposal lift the restrictions', () => {
  const host = fakeHost(['a', 'b'])
  apply(host.ctx, { deny: ['ego_cli'] })
  assert.equal(host.disposers.size, 2)
  const agentA = host.agents.get('a')
  host.agents.delete('a') // the registry removes the entry before emitting agent/disposed
  host.ctx.emit('agent/disposed', { agent: agentA })
  assert.equal(host.disposers.size, 1)
  host.disposeAll()
  assert.equal(host.disposers.size, 0)
})

test('empty deny config is a no-op', () => {
  const host = fakeHost(['a'])
  apply(host.ctx, { deny: [] })
  assert.equal(host.restrictCalls.length, 0)
})

test('retries after an inclusion-cycle error and masks once the registry is readable', async () => {
  const host = fakeHost(['a'])
  let failures = 0
  const original = host.agents.get('a').ctx.tools.restrict
  host.agents.get('a').ctx.tools.restrict = (filter) => {
    if (failures < 2) {
      failures++
      throw new Error('tool registry inclusion cycle reaches ctx.tools')
    }
    return original(filter)
  }
  apply(host.ctx, { deny: ['ego_cdp'] })
  assert.equal(host.restrictCalls.length, 0)
  await new Promise((resolve) => setTimeout(resolve, 450))
  assert.equal(failures, 2)
  assert.equal(host.restrictCalls.length, 1)
  assert.equal(host.disposers.size, 1)
  host.disposeAll()
})
