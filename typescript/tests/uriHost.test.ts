// A `uri` answer's host is judged the same on every Node and in both clients, as it is written: a domain host holding a
// character outside ASCII, or an internationalised (`xn--`) label, is refused. The URL parsers map such hosts by
// different tables, so this is checked beside zod's check, and these cases pin where.
import { check } from '../src/internal'

const url = { type: 'string', format: 'uri' }
const ok = (schema: unknown, value: unknown) => check(schema, value).success

describe('the host of a uri answer', () => {
  const bad = [
    'https://xn--abc.com/x', 'https://xn--a.com/', 'https://xn--.com/', 'https://ok.example.xn--abc/', 'https://xn--abc-.com/x',
    'https://xn---4kq.com', 'https://xn--4kq.com', 'https://xn--zckzah.example', 'https://xn--bcher-kva.example/x', 'https://xn--ls8h.example',
    'https://xn--nxasmq6b.com', 'https://XN--BCHER-KVA.example', 'https://xn%2D%2Dbcher-kva.example', 'https://b\u00fccher.example',
    'https://sub.xn--bcher-kva.example', 'http://xn--bcher-kva.example', 'wss://xn--bcher-kva.example', 'file://xn--bcher-kva.example/x',
    'https://\uff45xample.com', 'https://stra\u00dfe.de', 'https://ex%C3%9Fample.com', 'https://a\u200db.example', 'https://a\u200cb.example',
    'https://a\u00adb.example', 'https://a\u2024b.example', 'https://a\ufe0fb.example', 'https://\u3164.example', 'https://%58N--bcher-kva.example',
    'https:\\\\b\u00fccher.example', 'https:b\u00fccher.example', 'https://u@b\u00fccher.example:8080/p', 'file://b\u00fccher.example/x', 'https://\ufeff.example', 'https://%EF%BB%BF.example', 'https://u@v@xn--ls8h.example', 'https:\\\\xn--ls8h.example',
  ]
  const good = ['foo://xn--abc.com/x', 'ipfs://xn--abc/', 'foo://xn--BCHER-kva.example', 'https://a-xn--b.example', 'foo://\u00e9.example/x', 'https://example.com/\u00e9', 'https://\u00e9@example.com', 'https://example.com\\@xn--ls8h.example', 'https://example.com', 'https://[::1]:8080/p', 'https://123.45.67.89']
  it.each(bad)('refuses %s', (v) => expect(ok(url, v)).toBe(false))
  it.each(good)('accepts %s', (v) => expect(ok(url, v)).toBe(true))
  it('is applied where the schema places the uri: a property, an array item, a nullable one, and one branch of a union', () => {
    const obj = { type: 'object', properties: { a: url, b: { type: ['string', 'null'], format: 'uri' }, list: { type: 'array', items: url }, plain: { type: 'string' } } }
    expect(ok(obj, { a: 'https://xn--ls8h.example', b: null, list: [], plain: 'xn--abc' })).toBe(false)
    expect(ok(obj, { a: 'https://example.com', b: 'https://xn--ls8h.example' })).toBe(false)
    expect(ok(obj, { a: 'https://example.com', list: ['https://example.com', 'https://xn--ls8h.example'] })).toBe(false)
    expect(ok(obj, { a: 'https://example.com', b: null, list: ['https://example.com'], plain: 'xn--abc' })).toBe(true)
    expect(ok({ anyOf: [{ type: 'object', properties: { u: url } }, { type: 'null' }] }, { u: 'https://xn--ls8h.example' })).toBe(false)
    expect(ok({ anyOf: [{ type: 'object', properties: { u: url } }, { type: 'null' }] }, null)).toBe(true)
  })
  it('reads a key the schema does not name by additionalProperties, not by the object prototype', () => {
    const obj = { type: 'object', properties: {}, additionalProperties: url }
    expect(ok(obj, { constructor: 'https://xn--ls8h.example', other: 'https://example.com' })).toBe(false)
    expect(ok({ type: 'object', properties: {} }, { constructor: 'https://xn--ls8h.example' })).toBe(true)
  })
  it('does not look at a string the schema does not call a uri', () => {
    expect(ok({ type: 'string' }, 'https://xn--abc.com')).toBe(true)
  })
})

describe('a uri under nested unions whose branches overlap', () => {
  // Each level is a union of two branches that both fit, over the same next level: a walk that re-checks every
  // fitting branch does 2^depth work when the host is bad.
  const chain = (depth: number): unknown => {
    let s: unknown = url
    for (let i = 0; i < depth; i++) {
      const next = s
      s = { anyOf: [{ type: 'object', properties: { a: next } }, { type: 'object', properties: { a: next, b: { type: 'string' } } }] }
    }
    return s
  }
  const value = (depth: number, leaf: string): unknown => {
    let v: unknown = leaf
    for (let i = 0; i < depth; i++) v = { a: v }
    return v
  }
  // A host every runtime's URL parser accepts, so zod passes it and the walk is what refuses it.
  const host = 'https://xn--bcher-kva.example/'
  it('is judged in time that grows with the depth, not doubles with it', () => {
    const schema = chain(14)
    // The first checks build the validators, once per branch; what is timed is the walk over a bad host after that.
    const good = value(14, 'https://example.com/')
    const bad = value(14, host)
    expect(ok(schema, good)).toBe(true)
    ok(schema, bad)
    const started = performance.now()
    expect(ok(schema, bad)).toBe(false)
    expect(performance.now() - started).toBeLessThan(50)
  })
})
