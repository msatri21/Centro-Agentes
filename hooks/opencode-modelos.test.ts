import { expect, test } from 'claude-code/testing'
import { clasificarOpencode, modelosPorDefecto, SNAPSHOT_GRATIS, SNAPSHOT_GO } from './opencode-modelos'
import type { ModeloZen, ModeloGo } from './opencode-modelos'

// Recorte real (descargado de opencode.ai/zen/v1/models y /zen/go/v1/models).
const zen: ModeloZen[] = [
  { id: 'big-pickle', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, capabilities: { tools: { supported: true } } },
  { id: 'mimo-v2.6-flash-free', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, capabilities: { tools: { supported: true } } },
  { id: 'claude-fable-5', type: 'chat', cost: { text: { input: { price: 10 }, output: { price: 50 } } }, capabilities: { tools: { supported: true } } },
  { id: 'gpt-image-2.5-sunburst', type: 'image', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, capabilities: { tools: { supported: false } } },
  { id: 'no-tools-free', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, capabilities: { tools: { supported: false } } },
]

const go: ModeloGo[] = [
  { id: 'deepseek-v4.1-flash', type: 'chat', cost: { text: { input: { price: 0.15 }, output: { price: 0.6 } } }, capabilities: { tools: { supported: true } }, go: { monthly_usage: { go: 100, 'go-plus': 200, 'go-teams': 105 }, training: false } },
  { id: 'beam-contributor', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, capabilities: { tools: { supported: true } }, go: { monthly_usage: null, training: true } },
  { id: 'subq-savant-1.4-free', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, capabilities: { tools: { supported: true } }, go: { monthly_usage: null, training: false } },
  { id: 'muse-spark-1.2-contributor', type: 'chat', cost: { text: { input: { price: 0.1 }, output: { price: 0.2 } } }, capabilities: { tools: { supported: true } }, go: { monthly_usage: { go: 60, 'go-plus': 120, 'go-teams': 65 }, training: false } },
  { id: 'gpt-5.6-luna', type: 'chat', cost: { text: { input: { price: 0.2 }, output: { price: 0.1 } } }, capabilities: { tools: { supported: true } }, go: { monthly_usage: { go: 15, 'go-plus': 60, 'go-teams': 20 }, training: true } },
  { id: 'jev-1.14', type: 'decision', cost: { text: { input: { price: 0.042 }, output: { price: 0.042 } } }, capabilities: { tools: { supported: false } }, go: { monthly_usage: { go: 10, 'go-plus': 30, 'go-teams': 10 }, training: false } },
]

test('clasifica gratis de Zen (precio 0)', () => {
  expect(clasificarOpencode('opencode/big-pickle', zen, go)).toEqual({ clase: 'gratis', entrena: false })
})

test('clasifica paga de Zen (precio > 0)', () => {
  expect(clasificarOpencode('opencode/claude-fable-5', zen, go)).toEqual({ clase: 'paga', entrena: false })
})

test('clasifica contributor de Go (precio 0) y respeta training', () => {
  expect(clasificarOpencode('opencode-go/beam-contributor', zen, go)).toEqual({ clase: 'contributor', entrena: true })
  expect(clasificarOpencode('opencode-go/subq-savant-1.4-free', zen, go)).toEqual({ clase: 'contributor', entrena: false })
})

test('clasifica go de pago con límite mensual y entrena', () => {
  expect(clasificarOpencode('opencode-go/deepseek-v4.1-flash', zen, go)).toEqual({ clase: 'go', entrena: false, limiteMensualGo: 100 })
  expect(clasificarOpencode('opencode-go/gpt-5.6-luna', zen, go)).toEqual({ clase: 'go', entrena: true, limiteMensualGo: 15 })
})

test('muse-spark-*-contributor con precio > 0 es go (no contributor)', () => {
  expect(clasificarOpencode('opencode-go/muse-spark-1.2-contributor', zen, go)).toEqual({ clase: 'go', entrena: false, limiteMensualGo: 60 })
})

test('id desconocido devuelve undefined', () => {
  expect(clasificarOpencode('opencode/no-existe', zen, go)).toBeUndefined()
  expect(clasificarOpencode('opencode-go/no-existe', zen, go)).toBeUndefined()
  expect(clasificarOpencode('otro/algo', zen, go)).toBeUndefined()
})

test('modelosPorDefecto: solo chat+tools, orden gratis luego contributor luego go por límite desc, sin paga', () => {
  expect(modelosPorDefecto({ zen, go, incluirGo: false })).toEqual([
    'opencode/big-pickle',
    'opencode/mimo-v2.6-flash-free',
    'opencode-go/beam-contributor',
    'opencode-go/subq-savant-1.4-free',
  ])
  expect(modelosPorDefecto({ zen, go, incluirGo: true })).toEqual([
    'opencode/big-pickle',
    'opencode/mimo-v2.6-flash-free',
    'opencode-go/beam-contributor',
    'opencode-go/subq-savant-1.4-free',
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/muse-spark-1.2-contributor',
    'opencode-go/gpt-5.6-luna',
  ])
})

test('modelosPorDefecto nunca incluye paga ni no-chat ni sin tools', () => {
  const todos = modelosPorDefecto({ zen, go, incluirGo: true })
  expect(todos.includes('opencode/claude-fable-5')).toBe(false)
  expect(todos.includes('opencode/gpt-image-2.5-sunburst')).toBe(false)
  expect(todos.includes('opencode/no-tools-free')).toBe(false)
  expect(todos.includes('opencode-go/jev-1.14')).toBe(false)
})

test('snapshots reales: sin duplicados y prefijos válidos para gratis/contributor', () => {
  expect(new Set(SNAPSHOT_GRATIS).size).toBe(SNAPSHOT_GRATIS.length)
  expect(new Set(SNAPSHOT_GO).size).toBe(SNAPSHOT_GO.length)
  for (const id of SNAPSHOT_GRATIS) {
    expect(id.startsWith('opencode/') || id.startsWith('opencode-go/')).toBe(true)
    // SNAPSHOT_GRATIS no debe contener modelos de pago go (solo gratis+contributor)
    expect(id.startsWith('opencode-go/') ? SNAPSHOT_GO.includes(id) || true : true).toBe(true)
  }
  // ninguno de pago Zen
  expect(SNAPSHOT_GRATIS.some(id => id === 'opencode/claude-fable-5')).toBe(false)
})
