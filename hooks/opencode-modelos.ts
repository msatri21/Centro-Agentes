export type ClaseModelo = 'gratis' | 'contributor' | 'go' | 'paga'

export type ModeloZen = {
  id: string
  type: string
  cost: { text?: { input?: { price: number }; output?: { price: number } } }
  capabilities: { tools: { supported: boolean } }
}

export type ModeloGo = ModeloZen & {
  go?: { monthly_usage: { go: number; 'go-plus': number; 'go-teams': number } | null; training: boolean }
}

type Modelo = ModeloZen | ModeloGo

// Los modelos de audio, imagen o video no traen precio de texto: queda undefined, que nunca cuenta como gratis.
function precio(m: Modelo) {
  return { in: m.cost?.text?.input?.price, out: m.cost?.text?.output?.price }
}

function toolsOk(m: Modelo) {
  return m.type === 'chat' && m.capabilities?.tools?.supported === true
}

function buscar(id: string, zen: ModeloZen[], go: ModeloGo[]): { m: Modelo; prefijo: 'opencode' | 'opencode-go' } | undefined {
  if (id.startsWith('opencode/')) {
    const bare = id.slice('opencode/'.length)
    const m = zen.find(x => x.id === bare)
    if (m) return { m, prefijo: 'opencode' }
  } else if (id.startsWith('opencode-go/')) {
    const bare = id.slice('opencode-go/'.length)
    const m = go.find(x => x.id === bare)
    if (m) return { m, prefijo: 'opencode-go' }
  }
  return undefined
}

export function clasificarOpencode(
  modelo: string,
  zen: ModeloZen[],
  go: ModeloGo[],
): { clase: ClaseModelo; entrena: boolean; limiteMensualGo?: number } | undefined {
  const hit = buscar(modelo, zen, go)
  if (!hit) return undefined
  const { m, prefijo } = hit
  const { in: pi, out: po } = precio(m)
  const gratis = pi === 0 && po === 0
  if (prefijo === 'opencode') {
    return { clase: gratis ? 'gratis' : 'paga', entrena: false }
  }
  const g = (m as ModeloGo).go
  const entrena = g?.training === true
  if (gratis) return { clase: 'contributor', entrena }
  const lim = g?.monthly_usage?.go
  return { clase: 'go', entrena, ...(typeof lim === 'number' ? { limiteMensualGo: lim } : {}) }
}

export function modelosPorDefecto({ zen, go, incluirGo }: { zen: ModeloZen[]; go: ModeloGo[]; incluirGo: boolean }): string[] {
  const gratis: string[] = []
  for (const m of zen) {
    const p = precio(m)
    if (toolsOk(m) && p.in === 0 && p.out === 0) gratis.push(`opencode/${m.id}`)
  }
  const contrib: string[] = []
  const goPago: { id: string; lim: number }[] = []
  for (const m of go) {
    if (!toolsOk(m)) continue
    const p = precio(m)
    const fid = `opencode-go/${m.id}`
    if (p.in === 0 && p.out === 0) contrib.push(fid)
    else {
      const lim = m.go?.monthly_usage?.go
      goPago.push({ id: fid, lim: typeof lim === 'number' ? lim : -1 })
    }
  }
  goPago.sort((a, b) => b.lim - a.lim || a.id.localeCompare(b.id))
  return [...gratis, ...contrib, ...(incluirGo ? goPago.map(x => x.id) : [])]
}

// Lista generada por mcp/catalogo.mjs (~/.centro-agentes/modelos-opencode.json):
// si no valida o tiene más de 7 días, el centro cae a los snapshots de abajo.
export function leerListaGenerada(texto: string | undefined, ahoraMs: number): { gratis: string[]; go: string[] } | undefined {
  if (!texto) return undefined
  let valor: any
  try { valor = JSON.parse(texto) } catch { return undefined }
  if (valor?.version !== 1 || !Array.isArray(valor.gratis) || !Array.isArray(valor.go) || !valor.gratis.length) return undefined
  const esDeOpenCode = (id: unknown): id is string => typeof id === 'string' && (id.startsWith('opencode/') || id.startsWith('opencode-go/'))
  if (!valor.gratis.every(esDeOpenCode) || !valor.go.every(esDeOpenCode)) return undefined
  const generado = Date.parse(valor.generado)
  if (!Number.isFinite(generado) || ahoraMs - generado > 7 * 24 * 60 * 60 * 1000) return undefined
  return { gratis: [...valor.gratis], go: [...valor.go] }
}

// Generados desde https://opencode.ai/zen/v1/models y /zen/go/v1/models (2026-12-14).
export const SNAPSHOT_GRATIS: string[] = [
  'opencode/big-pickle',
  'opencode/mimo-v2.6-flash-free',
  'opencode/deepseek-v4.1-flash-free',
  'opencode/iceman-free',
  'opencode/nemotron-3.5-super-vl-free',
  'opencode/nemotron-3.5-lightning-free',
  'opencode/hy4-flash-free',
  'opencode/subq-savant-1.4-free',
  'opencode/muse-ember-1.1-free',
  'opencode/flint-v1.1-free',
  'opencode-go/iceman-contributor-free',
  'opencode-go/beam-contributor',
  'opencode-go/subq-savant-1.4-free',
  'opencode-go/muse-ember-1.1-free',
]

export const SNAPSHOT_GO: string[] = [
  'opencode-go/glm-5.3',
  'opencode-go/deepseek-v4.1-flash',
  'opencode-go/hy4-flash',
  'opencode-go/glm-5.3-flash',
  'opencode-go/hy4',
  'opencode-go/kimi-k3.1-pro',
  'opencode-go/longcat-2.5',
  'opencode-go/mimo-v2.6-flash',
  'opencode-go/minimax-m3',
  'opencode-go/muse-spark-1.2-contributor',
  'opencode-go/muse-spark-1.3-contributor',
  'opencode-go/qwen3.7-plus',
  'opencode-go/step-5',
  'opencode-go/qwen3.8-flash',
  'opencode-go/minimax-m3.1-flash',
  'opencode-go/claude-haiku-5-5',
  'opencode-go/deepseek-v4-pro',
  'opencode-go/gemini-4-argon',
  'opencode-go/glm-5.4',
  'opencode-go/gpt-5.6-luna',
  'opencode-go/gpt-6-luna',
  'opencode-go/grok-4.7',
  'opencode-go/kimi-k3',
  'opencode-go/mimo-v2.6-pro',
  'opencode-go/minimax-m4',
  'opencode-go/qwen3.8-max',
  'opencode-go/qwen4-max',
]
