import { describe, expect, it } from 'vitest'
import { step } from '#core'
import type { Step } from '#core'
import { effort_offer, effort_options, offers_effort, start_effort, unknown_effort_message } from '../efforts.js'
import type { AcpEffort } from '../types.js'

const EFFORTS: ReadonlyArray<AcpEffort> = [{ id: 'low', name: 'Quick' }, { id: 'high' }]

const builder = (): Step<string, string> => step('noop', () => '')

describe('effort_offer', () => {
  it('offers no efforts when the config lists none', () => {
    expect(effort_offer({ flow: builder })).toBeUndefined()
    expect(effort_offer({ flow: step('noop', () => '') })).toBeUndefined()
  })

  it('starts sessions on the first effort unless default_effort names another', () => {
    expect(effort_offer({ efforts: EFFORTS, flow: builder })).toStrictEqual({ efforts: EFFORTS, default_effort: 'low' })
    expect(effort_offer({ efforts: EFFORTS, default_effort: 'high', flow: builder })).toStrictEqual({
      efforts: EFFORTS,
      default_effort: 'high',
    })
  })

  it.each<[string, Parameters<typeof effort_offer>[0], string]>([
    [
      'a default_effort without efforts',
      { default_effort: 'high', flow: builder },
      'acp_agent: default_effort is set without efforts; list the efforts a session can run at, or leave default_effort out',
    ],
    [
      'a flow built once',
      { efforts: EFFORTS, flow: step('noop', () => '') },
      "acp_agent: efforts needs flow to be a function of the session, since a flow built once can't read the effort; build the flow from the session and read session.effort() as each turn starts",
    ],
    ['an empty efforts', { efforts: [], flow: builder }, 'acp_agent: efforts is empty; list at least one effort, or leave efforts out'],
    [
      'an effort listed twice',
      { efforts: [{ id: 'a' }, { id: 'b' }, { id: 'a' }], flow: builder },
      'acp_agent: efforts lists "a" twice; give each effort its own id',
    ],
    [
      'a default_effort the efforts leave out',
      { efforts: EFFORTS, default_effort: 'max', flow: builder },
      `acp_agent: default_effort "max" isn't one of the efforts (low, high); add it to efforts or leave default_effort out`,
    ],
  ])('rejects %s', (_, config, message) => {
    expect(() => effort_offer(config)).toThrow(new Error(message))
  })

  it('checks the flow before the list, so an empty list with a flow built once names the flow', () => {
    expect(() => effort_offer({ efforts: [], flow: step('noop', () => '') })).toThrow('efforts needs flow to be a function')
  })
})

describe('offers_effort', () => {
  const offer = { efforts: EFFORTS, default_effort: 'low' }

  it('says whether the agent offers an effort with that id', () => {
    expect(offers_effort(offer, 'high')).toBe(true)
    expect(offers_effort(offer, 'max')).toBe(false)
    expect(offers_effort(offer, undefined)).toBe(false)
    expect(offers_effort({ efforts: [], default_effort: 'low' }, 'low')).toBe(false)
  })
})

describe('start_effort', () => {
  const offer = effort_offer({ efforts: EFFORTS, default_effort: 'high', flow: builder })

  it('starts a stored session on its effort while the agent still offers it, and on the default otherwise', () => {
    expect(start_effort(offer, 'low')).toBe('low')
    expect(start_effort(offer, 'retired')).toBe('high')
    expect(start_effort(offer, undefined)).toBe('high')
  })

  it('starts on no effort for an agent that offers none', () => {
    expect(start_effort(undefined, 'low')).toBeUndefined()
  })
})

describe('unknown_effort_message', () => {
  it('names the effort asked for and the ones offered', () => {
    expect(unknown_effort_message('max', { efforts: EFFORTS, default_effort: 'low' })).toBe(
      'unknown effort "max"; choose one of low, high',
    )
    expect(unknown_effort_message(3, { efforts: EFFORTS, default_effort: 'low' })).toBe('unknown effort 3; choose one of low, high')
  })
})

describe('effort_options', () => {
  it("lists every effort under its name, or its id when it has none, with the session's effort chosen", () => {
    const offer = effort_offer({ efforts: EFFORTS, flow: builder })
    expect(effort_options(offer, 'high')).toStrictEqual([
      {
        id: 'effort',
        name: 'Effort',
        description: 'How hard the model thinks on the next turn',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Quick' },
          { value: 'high', name: 'high' },
        ],
      },
    ])
  })

  it('lists nothing for an agent that offers no efforts', () => {
    expect(effort_options(undefined, undefined)).toStrictEqual([])
    expect(effort_options(undefined, 'high')).toStrictEqual([])
    expect(effort_options(effort_offer({ efforts: EFFORTS, flow: builder }), undefined)).toStrictEqual([])
  })
})
