import { expect, test } from 'claude-code/testing'
import { SNAPSHOT_GO, SNAPSHOT_GRATIS, clasificarOpencode } from './opencode-modelos'
import type { ModeloGo, ModeloZen } from './opencode-modelos'

// La lista que register pasa a opencode sale en el protocolo del jefe (prompt.compose).
const modelosDe = async ($: any, on: any) => {
  on('prompt.compose', () => ({ sections: [] }))
  const r = await $.prompt.compose({ model: 'claude-test', promptModel: 'claude-test', surfaces: [], tools: [], outputStyle: null, traits: [] })
  const texto = r.sections.find((s: any) => s.id === 'centro-agentes:jefe')?.text ?? ''
  const linea = texto.match(/contributor\): ([^\n]*)\./)?.[1]
  expect(linea).toBeDefined()
  return String(linea).split(',').map(x => x.trim()).filter(Boolean)
}

test('con opciones vacías opencode trae gratis y contributor, no los viejos', { options: {} }, async ($, on) => {
  const l = await modelosDe($, on)
  expect(l).toContain('opencode/big-pickle')
  expect(l).toContain('opencode-go/beam-contributor')
  expect(l.some(id => id.includes('nemotron-3-ultra'))).toBe(false)
  expect(l).toEqual(SNAPSHOT_GRATIS)
})

test('con opencodeIncluirGo=true aparecen los Go después de los gratis', { options: { opencodeIncluirGo: true } }, async ($, on) => {
  const l = await modelosDe($, on)
  expect(l).toContain('opencode-go/glm-5.3')
  expect(l).toEqual([...SNAPSHOT_GRATIS, ...SNAPSHOT_GO])
})

test('con opencodeModels fijo no se añaden los Go', { options: { opencodeModels: 'opencode/big-pickle', opencodeIncluirGo: true } }, async ($, on) => {
  expect(await modelosDe($, on)).toEqual(['opencode/big-pickle'])
})

test('la lista por defecto nunca incluye un modelo de clase paga', { options: { opencodeIncluirGo: true } }, async ($, on) => {
  const l = await modelosDe($, on)
  const modelo = (id: string, price: number) => ({ id, type: 'chat', cost: { text: { input: { price }, output: { price } } }, capabilities: { tools: { supported: true } } })
  const zen: ModeloZen[] = [
    ...SNAPSHOT_GRATIS.filter(id => id.startsWith('opencode/')).map(id => modelo(id.slice('opencode/'.length), 0)),
    modelo('claude-fable-5', 10),
  ]
  const go: ModeloGo[] = [
    ...SNAPSHOT_GRATIS.filter(id => id.startsWith('opencode-go/')).map(id => ({ ...modelo(id.slice('opencode-go/'.length), 0), go: { monthly_usage: null, training: true } })),
    ...SNAPSHOT_GO.map(id => ({ ...modelo(id.slice('opencode-go/'.length), 1), go: { monthly_usage: { go: 1, 'go-plus': 1, 'go-teams': 1 }, training: false } })),
  ]
  expect(clasificarOpencode('opencode/claude-fable-5', zen, go)?.clase).toBe('paga')
  for (const id of l) expect(clasificarOpencode(id, zen, go)?.clase).not.toBe('paga')
})
