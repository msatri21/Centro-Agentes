import { expect, test } from 'claude-code/testing'
import { construir, filasModelos, textoCatalogo } from './catalogo'
import type { ModelosPorAgente } from './catalogo'

const vacios = (): ModelosPorAgente => ({ ollama: [], opencode: [], hermes: [], aider: [], codex: [], claude: [] })

const zen = [
  { id: 'big-pickle', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, capabilities: { tools: { supported: true } } },
]
const go = [
  { id: 'beam-contributor', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, capabilities: { tools: { supported: true } }, go: { monthly_usage: null, training: true } },
  { id: 'glm-5.3', type: 'chat', cost: { text: { input: { price: 1 }, output: { price: 2 } } }, capabilities: { tools: { supported: true } }, go: { monthly_usage: { go: 500, 'go-plus': 1000, 'go-teams': 2000 }, training: false } },
]

test('construir clasifica modelos opencode con datos.opencode', () => {
  const m = vacios()
  m.opencode = ['opencode/big-pickle', 'opencode-go/beam-contributor', 'opencode-go/glm-5.3']
  const c = construir(m, { opencode: { zen, go } }, 0, [])
  const porModelo = Object.fromEntries(c.modelos.map(e => [e.modelo, e]))
  expect(porModelo['opencode/big-pickle'].clase).toBe('gratis')
  expect(porModelo['opencode/big-pickle'].entrena).toBe(false)
  expect(porModelo['opencode-go/beam-contributor'].clase).toBe('contributor')
  expect(porModelo['opencode-go/beam-contributor'].entrena).toBe(true)
  expect(porModelo['opencode-go/glm-5.3'].clase).toBe('go')
  expect(porModelo['opencode-go/glm-5.3'].entrena).toBe(false)
  expect(porModelo['opencode-go/glm-5.3'].limiteMensualGo).toBe(500)
})

test('sin datos.opencode no rompe y no añade clase', () => {
  const m = vacios()
  m.opencode = ['opencode/big-pickle']
  const c = construir(m, {}, 0, [])
  expect(c.modelos[0].clase).toBeUndefined()
  expect(c.modelos[0].entrena).toBeUndefined()
})

test('filasModelos y textoCatalogo muestran clase y entrena', () => {
  const m = vacios()
  m.opencode = ['opencode/big-pickle', 'opencode-go/beam-contributor', 'opencode-go/glm-5.3']
  const c = construir(m, { opencode: { zen, go } }, 0, [])
  const filas = filasModelos(c, {})
  const porModelo = Object.fromEntries(filas.map(f => [f.modelo, f]))
  expect(porModelo['opencode/big-pickle'].clase).toBe('gratis')
  expect(porModelo['opencode-go/beam-contributor'].entrena).toBe(true)
  expect(porModelo['opencode-go/glm-5.3'].clase).toBe('go')
  const texto = textoCatalogo(c)
  expect(texto).toContain('[gratis]')
  expect(texto).toContain('[contributor: entrena con tus datos]')
  expect(texto).toContain('[go]')
})

test('los modelos de Go toman sus capacidades del proveedor opencode-go de models.dev', () => {
  const m = vacios()
  m.opencode = ['opencode/big-pickle', 'opencode-go/beam-contributor', 'opencode-go/big-pickle']
  const ficha = { modalities: { input: ['text'] }, tool_call: true, reasoning: true }
  const modelsDev = {
    opencode: { models: { 'big-pickle': { ...ficha, limit: { context: 200000 } } } },
    'opencode-go': { models: { 'beam-contributor': { ...ficha, limit: { context: 1048576 } } } },
  }
  const [zenBig, beam, goBig] = construir(m, { modelsDev, opencode: { zen, go } }, 0, []).modelos
  expect(zenBig.contexto).toBe(200000)
  expect(beam.capacidades).toEqual({ imagen: false, herramientas: true, razonamiento: true })
  expect(beam.contexto).toBe(1048576)
  // El mismo nombre en el otro proveedor no cuenta.
  expect(goBig.capacidades).toEqual({})
})
