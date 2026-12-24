import { describe, expect, it } from 'vitest'
import { takes_host } from '../host.js'

const CARD_URL = 'https://agents.example.com/notes/'

describe('takes_host', () => {
  it.each(['http://127.0.0.1:41241', 'http://[::1]:41241'])('takes loopback names and the host of the card on %s, whatever the port', (base) => {
    const named = ['127.0.0.1:41241', 'localhost:41241', 'LOCALHOST', '[::1]:41241', '127.0.0.1:9', 'agents.example.com', 'Agents.Example.com:443']
    expect(named.filter((host) => !takes_host(base, CARD_URL, host))).toEqual([])
  })

  it('refuses every other name on a loopback address, and a request that names none', () => {
    const named = ['pages.example:41241', 'localhost.pages.example', '127.0.0.1.pages.example', 'example.com', '192.0.2.20', '0.0.0.0:41241', 'not a host', '', undefined]
    expect(named.filter((host) => takes_host('http://127.0.0.1:41241', CARD_URL, host))).toEqual([])
  })

  it('takes any name once the server listens beyond this machine', () => {
    expect(takes_host('http://0.0.0.0:41241', CARD_URL, 'agents.internal')).toBe(true)
    expect(takes_host('http://192.0.2.20:41241', CARD_URL, 'pages.example')).toBe(true)
  })

  it('holds to loopback names when the url of the card is not one', () => {
    expect(takes_host('http://127.0.0.1:41241', 'no url', 'localhost:41241')).toBe(true)
    expect(takes_host('http://127.0.0.1:41241', 'no url', 'no url')).toBe(false)
  })
})
