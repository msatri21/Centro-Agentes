#!/usr/bin/env node
// Servidor MCP del Centro de agentes MST: el mismo centro que el plugin de Claude Code, para que OpenCode
// (u otro cliente MCP) haga de jefe cuando se acaba el límite de Claude. Habla MCP por stdio (JSON-RPC, una línea por mensaje).
// Reutiliza las piezas puras del plugin (hooks/nucleo.ts y hooks/extras.ts): Node 24 ejecuta TypeScript sin compilar.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Cerrojos, archivosCambiados, clave, costoComoClaude, fueraDeAlcance, esAvisoDelProveedor, esErrorDeCuenta, esErrorDeRed, leerClaude, leerCodex, leerHermes, leerOllama, leerOpencode, ordenar, pausaPorCupoOpencode, respuestaRescatable, sinAnsi, textoUtil, vistaDe } from '../hooks/nucleo.ts'
import { paginaCentro } from '../hooks/vista.ts'
import { agregarRendimiento, bloqueos, informeMarkdown, leerAider, leerDependencias, listas, temaNtfyValido } from '../hooks/extras.ts'
import { consultar as consultarCerebro, preferir, recomendar, registrar } from '../hooks/cerebro.ts'
import { CATEGORIAS, ESPERA_RESPUESTA_MS, PROTOCOLO_AGENTE, abiertas, permitidaSiempre, respuestaDe, resultadoParaAgente } from '../hooks/consultas.ts'
import { detectarNecesidades, entradaDe, filasModelos, filtrarPorCapacidad } from '../hooks/catalogo.ts'
import { transaccion, leer as leerTareas, resumenDe } from './tareas.mjs'
import { actualizar as actualizarCatalogo, leerCatalogo, revisarOpencode } from './catalogo.mjs'
import { leerListaGenerada, SNAPSHOT_GO, SNAPSHOT_GRATIS } from '../hooks/opencode-modelos.ts'
import { FALLOS_SEGUIDOS_ESCALA, INACTIVIDAD_MIN_POR_DEFECTO, MAX_PARALELO, REINTENTOS_ARRANQUE, Registro, Semaforo, contarCambios, esErrorDeArranque, esMasiva, inactivo, resumenEstado, textoAvisoGrupo } from '../hooks/asincrono.ts'

const VERSION = JSON.parse(fs.readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8').replace(/^﻿/, '')).version
const CASA = path.join(os.homedir(), '.centro-agentes')
const PUERTO_WEB = 47321
const CONFIG = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(CASA, 'opencode-jefe.json'), 'utf8'))
  } catch {
    return {}
  }
})()

// Los agentes que lanza el centro también cargan este servidor (está en la config global de OpenCode):
// ellos solo ven preguntar y pedir_permiso, así un agente no puede volver a repartir trabajo.
const ES_TRABAJADOR = process.env.CENTRO_TRABAJADOR === '1'

const INCLUIR_GO_MCP = CONFIG.opencodeIncluirGo === true || CONFIG.opencodeIncluirGo === 'true'
const OPENCODE_FIJO_MCP = Boolean(CONFIG.modelos?.opencode || process.env.CENTRO_MODELOS)
const leerGeneradaMcp = () => {
  try { return leerListaGenerada(fs.readFileSync(path.join(CASA, 'modelos-opencode.json'), 'utf8'), Date.now()) } catch { return undefined }
}
const generadaMcp = OPENCODE_FIJO_MCP ? undefined : leerGeneradaMcp()
const OPENCODE_DEFECTO = generadaMcp
  ? (INCLUIR_GO_MCP ? [...generadaMcp.gratis, ...generadaMcp.go] : [...generadaMcp.gratis])
  : INCLUIR_GO_MCP && !CONFIG.modelos?.opencode ? [...SNAPSHOT_GRATIS, ...SNAPSHOT_GO] : [...SNAPSHOT_GRATIS]
const MODELOS = {
  // Por defecto: modelos gratis de OpenCode Zen + contributor. Los Go (cuota) solo con opencodeIncluirGo en config.
  opencode: OPENCODE_DEFECTO,
  ollama: ['gpt-oss:120b-cloud', 'beam:cloud', 'gemma4:31b-cloud', 'nemotron-3-super:cloud', 'gpt-oss:20b-cloud', 'llama3.2:3b'],
  hermes: ['ollama-local/gpt-oss:120b-cloud', 'ollama-local/beam:cloud', 'ollama-local/gemma4:31b-cloud', 'ollama-local/gpt-oss:20b-cloud'],
  aider: ['ollama_chat/gpt-oss:120b-cloud', 'ollama_chat/beam:cloud', 'ollama_chat/gemma4:31b-cloud'],
  // chatgpt = tu cuenta de ChatGPT (cupo mensual gratis limitado); ollama/... = tu Ollama, de respaldo.
  codex: ['chatgpt', 'ollama/gpt-oss:120b-cloud'],
  // Este servidor existe para cuando no queda Claude: Claude headless solo entra si se activa en la config.
  claude: CONFIG.conClaude ? ['haiku', 'sonnet'] : [],
  ...(CONFIG.modelos ?? {}),
  // CENTRO_MODELOS: otro reparto de modelos para pruebas y desarrollo, p. ej. {"opencode":["opencode/big-pickle"]}.
  ...(process.env.CENTRO_MODELOS ? JSON.parse(process.env.CENTRO_MODELOS) : {}),
}
const TRABAJADORES = ['opencode', 'ollama', 'hermes', 'aider', 'codex', 'claude']
const TIMEOUT_MS = Math.min(10, Math.max(1, Number(CONFIG.timeoutMin ?? 8))) * 60_000
const SILENCIO_MS = 120_000
const MAX_CAMBIOS = 2
const CAIDO_MS = 10 * 60_000
const LIMITE_INACTIVIDAD_MS = Number(process.env.CENTRO_INACTIVIDAD_MS) || Math.min(120, Math.max(10, Number(CONFIG.inactividadMin ?? INACTIVIDAD_MIN_POR_DEFECTO))) * 60_000
const VIGILANTE_MS = Number(process.env.CENTRO_VIGILANTE_MS) || 60_000

// ---------- Catálogo de modelos ----------
// Se refresca en segundo plano al arrancar y se lee del disco como mucho una vez por minuto;
// si falla (sin red, Ollama apagado) el servidor sigue con lo que ya hubiera guardado.
let catalogoMemoria
let catalogoLeidoEn = 0
let catalogoLeyendo
function catalogoDelDisco() {
  try { catalogoMemoria = leerCatalogo() } catch { catalogoMemoria = undefined }
  return catalogoMemoria
}
async function leerCatalogoJefe() {
  // Las tareas en paralelo comparten la misma lectura: si una vuelve antes que otra, cambia el reparto de modelos.
  if (catalogoLeyendo) return catalogoLeyendo
  if (Date.now() - catalogoLeidoEn < 60_000) return catalogoMemoria
  catalogoLeidoEn = Date.now()
  catalogoLeyendo = Promise.resolve().then(catalogoDelDisco).finally(() => { catalogoLeyendo = undefined })
  return catalogoLeyendo
}
// La página se escribe sin await: usa lo último leído o lo lee ahora si la caché ya venció.
function catalogoParaPagina() {
  if (Date.now() - catalogoLeidoEn < 60_000) return catalogoMemoria
  catalogoLeidoEn = Date.now()
  return catalogoDelDisco()
}
// CENTRO_SIN_CATALOGO=1: pruebas sin red ni Ollama, con el catálogo que ellas mismas dejen en disco.
// Los agentes que lanza el centro también cargan este servidor: ellos no lo refrescan (lo haría cada trabajo).
if (process.env.CENTRO_SIN_CATALOGO !== '1' && !ES_TRABAJADOR)
  void (async () => {
    const enLinea = CONFIG.catalogoEnLinea !== false
    if (!OPENCODE_FIJO_MCP) {
      if (enLinea) await revisarOpencode()
      const g = leerGeneradaMcp()
      if (g) MODELOS.opencode.splice(0, MODELOS.opencode.length, ...(INCLUIR_GO_MCP ? [...g.gratis, ...g.go] : g.gratis))
    }
    await actualizarCatalogo({ modelos: MODELOS, enLinea })
    catalogoLeidoEn = 0
  })().catch(() => undefined)

// ---------- Estado de este chat ----------
const ID = 'opencode-' + new Date().toISOString().replace(/\D/g, '').slice(0, 14)
// CENTRO_CHATS: otra carpeta para las pruebas, así no ensucian la lista de chats.
const DIR = path.join(process.env.CENTRO_CHATS ?? path.join(CASA, 'chats'), ID)
const CARPETA = path.basename(process.cwd())
let plan = null
// Los planes anteriores de este chat (el grafo los dibuja atenuados); un plan nuevo con el mismo objetivo que uno anterior lo reactiva.
let planes = []
const trabajos = []
const escaladasVigilante = new Set()
const escaladasMasivas = new Set()
const encargos = new Map()
// Cómo cortar cada trabajo en marcha (para el botón Cancelar de la web) y lo que pasó mientras el jefe no miraba.
const cortadores = new Map()
const CANCELADO = 'cancelado desde la web'
const avisosWeb = []
let avisosVersion = 0
const avisarWeb = aviso => { avisosWeb.push(aviso); avisosVersion++ }
const registro = new Registro()
const semaforoAgentes = new Semaforo(MAX_PARALELO)
const caidos = new Map()
const motivo = new Map()
const ocupados = new Map()
let seq = 0
let avisadoPara = ''

const corto = (s, n = 60) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const miles = n => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n))
const leerJson = (f, def) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch {
    return def
  }
}
const ARCHIVO_PUNTAJES = path.join(CASA, 'puntajes-opencode.json')
// El cerebro global: el mismo archivo que usa el plugin, así lo aprendido en un chat sirve en todos.
const ARCHIVO_CEREBRO = process.env.CENTRO_CEREBRO ?? path.join(CASA, 'cerebro.json') // CENTRO_CEREBRO: otro archivo, para las pruebas
const leerCerebro = () => {
  const g = leerJson(ARCHIVO_CEREBRO, { experiencias: [] })
  return Array.isArray(g?.experiencias) ? g : { experiencias: [] }
}
const puntajes = () => leerJson(ARCHIVO_PUNTAJES, {})

// ---------- Procesos ----------
// Los CLIs de npm son atajos .cmd: Node no los lanza sin shell, y con shell una tarea de varias líneas se corta.
// Se busca el .exe real que llama el atajo.
function ejecutable(nombre) {
  if (process.platform !== 'win32') return nombre
  const casa = os.homedir()
  const fijos = { hermes: path.join(casa, '.hermes', 'bin', 'hermes.exe'), aider: path.join(casa, '.aider', 'bin', 'aider.exe') }
  if (fijos[nombre] && fs.existsSync(fijos[nombre])) return fijos[nombre]
  for (const dir of (process.env.PATH ?? '').split(';')) {
    if (!dir) continue
    const exe = path.join(dir, nombre + '.exe')
    if (fs.existsSync(exe)) return exe
    const cmd = path.join(dir, nombre + '.cmd')
    if (fs.existsSync(cmd)) {
      const m = fs.readFileSync(cmd, 'utf8').match(/"%dp0%\\([^"]+\.exe)"/)
      if (m) return path.join(dir, m[1])
    }
  }
  return nombre
}
// Atajos de npm que lanzan un script de Node (como codex): se ejecutan con este mismo Node.
function comandoNode(nombre) {
  if (process.platform === 'win32')
    for (const dir of (process.env.PATH ?? '').split(';')) {
      const cmd = dir && path.join(dir, nombre + '.cmd')
      if (!cmd || !fs.existsSync(cmd)) continue
      const m = fs.readFileSync(cmd, 'utf8').match(/"%dp0%\\([^"]+\.js)"/)
      if (m) return [process.execPath, path.join(dir, m[1])]
    }
  return [nombre]
}

// Lo que los agentes de este chat preguntan o piden (consultas.jsonl) y lo que el usuario contesta desde la web (respuestas.jsonl).
const leerDir = nombre => {
  try {
    return fs.readFileSync(path.join(DIR, nombre), 'utf8')
  } catch {
    return ''
  }
}
// ¿Este trabajo espera una respuesta del usuario? Mientras la espera, no se le corta por tardar ni por callar.
const esperaUsuario = id => abiertas(leerDir('consultas.jsonl'), leerDir('respuestas.jsonl')).some(c => c.trabajo === id)

function correr(argv, { cwd, stdin, env, timeoutMs = TIMEOUT_MS, silencioMs = SILENCIO_MS, esperando = () => false } = {}, alTrozo = () => {}, alCortar = () => {}) {
  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let cortado = ''
    let p
    try {
      // OpenCode toma su carpeta de PWD, no de cwd: sin esto trabajaría en la carpeta del jefe y no en la suya.
      // En Windows, un CLI que no es un .exe (el acceso directo .cmd de npm o de pnpm) solo arranca a través de cmd.
      // Solo se entrecomillan los argumentos con espacios o símbolos; si traen saltos de línea, cmd los cortaría, así que se aplanan.
      // git es un .exe aunque aquí se nombre sin extensión: por cmd, el mensaje de un commit con espacios se rompe.
      const porCmd = process.platform === 'win32' && !/\.exe$/i.test(argv[0]) && argv[0] !== 'git'
      const orden = porCmd ? ['cmd', ['/d', '/s', '/c', argv.map((a, i) => (i === 0 || !/[\s"&|<>^%]/.test(a) ? a : `"${a.replace(/"/g, "'").replace(/\r?\n/g, ' ')}"`)).join(' ')]] : [argv[0], argv.slice(1)]
      p = spawn(orden[0], orden[1], { cwd, env: { ...process.env, ...(cwd ? { PWD: cwd } : {}), ...env }, windowsHide: true })
    } catch (e) {
      resolve({ exitCode: null, stdout: '', stderr: String(e), cortado: '' })
      return
    }
    // Sin cerrar stdin, opencode run se queda esperando entrada para siempre.
    p.stdin.on('error', () => {})
    p.stdin.end(stdin ?? '')
    const matar = por => {
      if (cortado) return
      cortado = por
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true })
      else p.kill('SIGKILL')
    }
    alCortar(matar)
    // Si el agente espera una respuesta del usuario, los relojes no cortan: se vuelven a armar.
    let total
    const armarTotal = () => {
      total = setTimeout(() => (esperando() ? armarTotal() : matar(`tiempo máximo de ${Math.round(timeoutMs / 60_000)} min`)), timeoutMs)
    }
    armarTotal()
    let silencio
    const armarSilencio = () => {
      clearTimeout(silencio)
      silencio = setTimeout(() => (esperando() ? armarSilencio() : matar(`${silencioMs / 1000} s sin escribir nada`)), silencioMs)
    }
    armarSilencio()
    const vivo = armarSilencio
    p.stdout.on('data', d => {
      stdout += d
      vivo()
      alTrozo(stdout)
    })
    p.stderr.on('data', d => {
      stderr += d
      vivo()
    })
    p.on('error', e => (stderr += String(e)))
    p.on('close', code => {
      clearTimeout(total)
      clearTimeout(silencio)
      resolve({ exitCode: code, stdout, stderr, cortado })
    })
  })
}

const git = (cwd, a) => correr(['git', '-C', cwd, ...a], { timeoutMs: 60_000, silencioMs: 60_000 })

// ---------- Copias aisladas y verificación ----------
async function crearCopia(cwd, nombre) {
  const raiz = await git(cwd, ['rev-parse', '--show-toplevel'])
  if (raiz.exitCode !== 0) return { error: 'cwd no es un repositorio git: el agente trabaja en la carpeta tal cual' }
  const repo = raiz.stdout.trim()
  const base = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim()
  const carpeta = path.join(CASA, 'copias', ID, nombre)
  const rama = `mst/${nombre}`
  const r = await git(repo, ['worktree', 'add', '-b', rama, carpeta, 'HEAD'])
  return r.exitCode === 0 ? { repo, carpeta, rama, base } : { error: `git worktree falló: ${corto(r.stderr.trim(), 200)}` }
}
async function borrarCopia(c) {
  await git(c.repo, ['worktree', 'remove', '--force', c.carpeta])
  await git(c.repo, ['branch', '-D', c.rama])
}
// Las copias con cambios de este chat, para juntarlas todas de una vez con juntar_copias.
const porJuntar = []
async function juntarCopias(subtareas) {
  const elegidas = porJuntar.filter(c => !subtareas?.length || subtareas.includes(c.subtarea))
  const resultados = []
  for (const c of elegidas) {
    const r = await git(c.repo, ['merge', '--no-edit', c.rama])
    if (r.exitCode !== 0) {
      // Con conflicto se deja todo como estaba: el jefe decide (rehacer la subtarea o juntarla a mano).
      await git(c.repo, ['merge', '--abort'])
      resultados.push({ subtarea: c.subtarea, rama: c.rama, juntada: false, motivo: corto(sinAnsi(`${r.stdout}\n${r.stderr}`).trim(), 600) })
      continue
    }
    await git(c.repo, ['worktree', 'remove', '--force', c.carpeta])
    await git(c.repo, ['branch', '-d', c.rama])
    porJuntar.splice(porJuntar.indexOf(c), 1)
    resultados.push({ subtarea: c.subtarea, rama: c.rama, juntada: true })
  }
  return resultados
}
async function cerrarCopia(c, mensaje) {
  await git(c.carpeta, ['add', '-A'])
  // Si el agente ya hizo su propio commit, este falla y no pasa nada: se mira HEAD contra la base.
  await git(c.carpeta, ['commit', '-q', '-m', mensaje])
  const head = (await git(c.carpeta, ['rev-parse', 'HEAD'])).stdout.trim()
  const pendiente = (await git(c.carpeta, ['status', '--porcelain'])).stdout.trim()
  // Sin commits nuevos ni cambios sin guardar no hay nada que juntar: la copia y su rama se borran para no dejar basura.
  if (head === c.base && !pendiente) {
    await borrarCopia(c)
    return { rama: c.rama, cambios: 'el agente no cambió ningún archivo; la copia se borró' }
  }
  const stat = await git(c.carpeta, ['diff', '--stat', c.base, 'HEAD'])
  const nameStatus = await git(c.carpeta, ['diff', '--name-status', c.base, 'HEAD'])
  const cambios = contarCambios(nameStatus.stdout)
  const masiva = esMasiva(cambios)
  porJuntar.push(c)
  return {
    carpeta: c.carpeta,
    rama: c.rama,
    ...cambios,
    ...(masiva.masiva ? { escalar: ['masiva'], aviso_masiva: masiva.motivo } : {}),
    cambios: stat.stdout.trim().slice(-2000),
    juntar: `git -C "${c.repo}" merge ${c.rama} && git -C "${c.repo}" worktree remove "${c.carpeta}"`,
  }
}

function vigilar(ahora = Date.now()) {
  const pendientes = abiertas(leerDir('consultas.jsonl'), leerDir('respuestas.jsonl'), leerDir('permisos.json'))
    .filter(c => trabajos.some(t => t.id === c.trabajo && t.estado === 'corriendo'))
  const esperando = new Set(pendientes.map(c => c.trabajo))
  for (const t of trabajos) {
    if (t.estado !== 'corriendo' || esperando.has(t.id) || !inactivo(t, ahora, LIMITE_INACTIVIDAD_MS)) continue
    const clave = `${t.id}:inactivo`
    if (escaladasVigilante.has(clave)) continue
    escaladasVigilante.add(clave)
    const min = Math.floor((ahora - (t.ultimaActividad ?? t.inicio)) / 60_000)
    avisarWeb(`[Centro de agentes MST] ESCALADA (inactivo): ${t.trabajador} (trabajo ${t.id}${t.subtarea === undefined ? '' : `, subtarea ${t.subtarea}`}) lleva ${min} min sin dar señales. Puedes esperar o relanzar la subtarea con delegar usando otro modelo; el usuario también puede cancelarlo desde la web.`)
  }
  for (const p of pendientes) {
    if (p.tipo !== 'permiso') continue
    const t = trabajos.find(x => x.id === p.trabajo)
    if (!t) continue
    const clave = `${p.trabajo}:permiso:${p.id}`
    if (escaladasVigilante.has(clave)) continue
    escaladasVigilante.add(clave)
    avisarWeb(`[Centro de agentes MST] ESCALADA (permiso): ${t.trabajador.split(':')[0]} pide permiso (${p.categoria}): "${p.texto}". La decisión es del USUARIO en la web: no la apruebes ni actúes tú; sigue con otra cosa.`)
  }
}
if (!ES_TRABAJADOR) setInterval(vigilar, VIGILANTE_MS).unref()
async function verificarEn(cwd, comando) {
  if (cwd && !fs.existsSync(cwd)) return { comando, ok: false, salida: `La carpeta de trabajo no existe: ${cwd}` }
  // Va en un archivo: como argumento, las comillas del comando llegan rotas a cmd.
  fs.mkdirSync(DIR, { recursive: true })
  const archivo = path.join(DIR, `verificar-${Date.now().toString(36)}${(seq++).toString(36)}.cmd`)
  const shell = process.platform === 'win32'
  if (shell) fs.writeFileSync(archivo, `@echo off\r\nchcp 65001 >nul\r\n${comando}\r\n`)
  const r = await correr(shell ? ['cmd', '/d', '/c', archivo] : ['sh', '-c', comando], { cwd, timeoutMs: 5 * 60_000, silencioMs: 5 * 60_000 })
  if (shell) fs.rmSync(archivo, { force: true })
  // Si el intérprete no arrancó (spawn ENOENT: sin código o con uno negativo), el fallo es del centro, no del trabajo: no bloquea a las dependientes.
  if (!r.cortado && (r.exitCode === null || r.exitCode < 0) && /\bspawn\b|ENOENT|EACCES/.test(r.stderr))
    return { comando, ok: false, error_centro: true, codigo: null, salida: `El centro no pudo ejecutar la verificación: ${sinAnsi(r.stderr).trim().slice(-500)}` }
  return { comando, ok: r.exitCode === 0, codigo: r.exitCode, salida: sinAnsi(`${r.stdout}\n${r.stderr}`).trim().slice(-2500) }
}

// ---------- Ejecutar un encargo con un agente ----------
async function argvDe(c, tarea, cwd) {
  if (c.trabajador === 'ollama') return { argv: [ejecutable('ollama'), 'run', '--verbose', '--nowordwrap', '--hidethinking', c.modelo], stdin: tarea }
  // --standalone: con el servicio compartido de OpenCode, la carpeta de la copia queda abierta y no se puede borrar.
  if (c.trabajador === 'opencode')
    // La tarea va por stdin, con el protocolo para preguntar y pedir permiso (el servidor MCP del centro trae esas herramientas).
    return { argv: [ejecutable('opencode'), 'run', '--standalone', '--format', 'json', '-m', c.modelo], stdin: `${tarea}

${PROTOCOLO_AGENTE}` }
  if (c.trabajador === 'hermes') {
    const i = c.modelo.indexOf('/')
    const [prov, modelo] = i > 0 ? [c.modelo.slice(0, i), c.modelo.slice(i + 1)] : ['auto', c.modelo]
    // El protocolo trae las mismas reglas que con el jefe Claude: preguntar, pedir permiso y no editar mst-tareas.json.
    return { argv: [ejecutable('hermes'), 'chat', '--oneshot', '--query-file', '-', '--format', 'stream-json', '--yolo', '--provider', prov, '-m', modelo], stdin: `${tarea}

${PROTOCOLO_AGENTE}` }
  }
  if (c.trabajador === 'aider') {
    // Aider solo edita los archivos que recibe: se le pasan los que nombra la tarea y existen.
    const nombrados = [...new Set(tarea.match(/[\w./\\-]+\.[A-Za-z]\w{0,5}\b/g) ?? [])]
    const archivos = cwd ? nombrados.filter(a => fs.existsSync(path.join(cwd, a))) : []
    return { argv: [ejecutable('aider'), ...archivos, '--model', c.modelo, '--message', tarea, '--yes-always', '--no-git', '--no-pretty', '--no-stream', '--no-check-update', '--no-show-model-warnings', '--no-analytics', '--input-history-file', 'NUL', '--chat-history-file', 'NUL'] }
  }
  if (c.trabajador === 'codex') {
    // --json: un evento por línea. danger-full-access: en Windows su sandbox le impide escribir y ejecutar;
    // trabaja en su carpeta (o en su copia aislada), como los demás agentes. La tarea va por stdin.
    const local = c.modelo.startsWith('ollama/') ? ['--oss', '--local-provider', 'ollama', '-m', c.modelo.slice('ollama/'.length)] : c.modelo && c.modelo !== 'chatgpt' ? ['-m', c.modelo] : []
    return { argv: [...comandoNode('codex'), 'exec', '--json', '--sandbox', 'danger-full-access', '--skip-git-repo-check', ...local], stdin: `${tarea}

${PROTOCOLO_AGENTE}` }
  }
  return { argv: [ejecutable('claude'), '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--model', c.modelo], stdin: tarea }
}

async function intentar(c, input) {
  const quien = clave(c.trabajador, c.modelo)
  const id = `t${Date.now().toString(36)}${(seq++).toString(36)}`
  const t0 = Date.now()
  const trabajo = { id, trabajador: quien, categoria: input.categoria, tarea: corto(input.tarea), instruccion: input.tarea.slice(0, 1500), estado: 'corriendo', inicio: t0, subtarea: input.subtarea, ultimaActividad: t0, plan: plan?.objetivo }
  input.alLanzar?.(id)
  trabajos.push(trabajo)
  marcar(input.subtarea, { estado: 'en_proceso', quien })
  guardar()
  const { argv, stdin } = await argvDe(c, input.tarea, input.cwd)
  const env = {
    CENTRO_TRABAJADOR: '1',
    CENTRO_CHAT_DIR: DIR,
    CENTRO_TRABAJO: id,
    CENTRO_ESPERA_MS: String(ESPERA_RESPUESTA_MS),
    OLLAMA_API_BASE: 'http://127.0.0.1:11434',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    ...(process.env.HERMES_HOME ? {} : { HERMES_HOME: path.join(os.homedir(), '.hermes') }),
  }
  let ultimo = 0
  const r = await correr(argv, { cwd: input.cwd, stdin, env, esperando: () => esperaUsuario(id) }, crudo => {
    trabajo.ultimaActividad = Date.now()
    if (trabajo.ultimaActividad - ultimo < 1500) return
    ultimo = trabajo.ultimaActividad
    trabajo.salida = vistaDe(c.trabajador, crudo).slice(-1500)
    guardar()
  }, cortar => cortadores.set(id, cortar))
  cortadores.delete(id)
  const s =
    c.trabajador === 'ollama' ? leerOllama(r.stdout, r.stderr)
    : c.trabajador === 'opencode' ? leerOpencode(r.stdout)
    : c.trabajador === 'hermes' ? leerHermes(r.stdout)
    : c.trabajador === 'aider' ? leerAider(r.stdout)
    : c.trabajador === 'codex' ? leerCodex(r.stdout)
    : leerClaude(r.stdout)
  const sinTexto = ['hermes', 'aider', 'codex'].includes(c.trabajador) && !s.texto
  // Una salida que solo es un aviso del proveedor ("You need to be signed in to Ollama…") no es un éxito.
  const ok = r.exitCode === 0 && !r.cortado && !/^\[error\]/.test(s.texto.trim()) && !sinTexto && !esAvisoDelProveedor(s.texto)
  const err = ['ollama', 'hermes', 'aider', 'codex'].includes(c.trabajador) ? (ok ? '' : sinAnsi(r.stderr).trim()) : r.stderr.trim()
  if (r.cortado) s.texto += `\n[cortado: ${r.cortado}]`
  if (err) s.texto += `\n[stderr] ${corto(err, 1500)}`
  Object.assign(trabajo, { estado: ok ? 'listo' : 'error', ms: Date.now() - t0, tokensIn: s.tokensIn, tokensOut: s.tokensOut, costo: s.costo, salida: corto(s.texto.trim(), 1500) })
  guardar()
  return { id, ok, ms: Date.now() - t0, s, sinRed: !ok && esErrorDeRed(`${s.texto}\n${r.stderr}`) }
}

const marcar = (n, cambio) => {
  if (n === undefined || !plan) return
  plan.subtareas = plan.subtareas.map(s => (s.n === n ? { ...s, ...cambio } : s))
}
const caidosAhora = () => new Set([...caidos].filter(([, t]) => Date.now() - t < CAIDO_MS).map(([k]) => k))
const candidatos = () => TRABAJADORES.flatMap(t => (MODELOS[t] ?? []).map(modelo => ({ trabajador: t, modelo })))

async function delegarSinCerrojo(input, sinBloqueo = false) {
  const categoria = String(input.categoria ?? '').toLowerCase().trim() || 'general'
  let aviso_archivo
  const subPlan = input.subtarea === undefined ? undefined : plan?.subtareas.find(s => s.n === input.subtarea)
  if (input.subtarea !== undefined && subPlan?.manual) return { subtarea: input.subtarea, error: `La subtarea ${input.subtarea} es manual y no se delega` }
  if (input.subtarea !== undefined && !sinBloqueo) {
    const faltan = bloqueos(plan?.subtareas ?? [], input.subtarea)
    if (faltan.length) return { subtarea: input.subtarea, error: `La subtarea ${input.subtarea} espera a ${faltan.join(', ')}: lánzala cuando estén hechas.` }
  }
  const pedido = input.trabajador && input.trabajador !== 'auto' ? input.trabajador : undefined
  if (pedido && !TRABAJADORES.includes(pedido)) return { error: `Trabajador desconocido: ${pedido}` }
  const necesidades = input.necesita !== undefined ? input.necesita : detectarNecesidades(input.tarea, categoria)
  const catalogo = await leerCatalogoJefe()
  let todos = candidatos()
  // Copia aislada o verificación = se esperan cambios en archivos, y Ollama solo devuelve texto.
  if (input.aislar || input.verificar?.trim()) todos = todos.filter(c => c.trabajador !== 'ollama')
  const filtrado = filtrarPorCapacidad(todos, catalogo, necesidades)
  const modeloPedido = input.modelo?.trim()
  const forzado = modeloPedido ? todos.find(c => c.modelo === modeloPedido && (!pedido || c.trabajador === pedido)) : undefined
  // Un modelo pedido a propósito se usa aunque el catálogo no le confirme la capacidad; sin modelo, solo pasan los aptos.
  if (necesidades.length && forzado) todos = [forzado, ...todos.filter(c => c !== forzado)]
  else if (necesidades.length) {
    todos = filtrado.aptos
    if (!todos.length) {
      const nombres = necesidades.join(', ')
      return {
        subtarea: input.subtarea,
        error: `Ningún modelo conocido tiene la capacidad ${nombres}. Se descartaron ${filtrado.excluidos.filter(x => x.motivo === 'no_la_tiene').length} porque no la tienen y ${filtrado.excluidos.filter(x => x.motivo === 'desconocido').length} por capacidad desconocida. Catálogo: ${catalogo?.generado ?? 'aún no hay catálogo'}. Si crees que algún modelo puede hacerlo, fuérzalo con el campo modelo.`,
        necesita: necesidades,
        detectada: input.necesita === undefined,
      }
    }
  }
  const elegibles = todos.filter(c => !pedido || c.trabajador === pedido)
  if (modeloPedido && !elegibles.some(c => c.modelo === modeloPedido))
    return { error: `Modelo no permitido: ${modeloPedido}. Usa uno de: ${elegibles.map(c => clave(c.trabajador, c.modelo)).join(', ')}` }
  // La marca en el archivo va después de validar el encargo: si no se lanza nada, la subtarea no queda en proceso.
  if (input.subtarea !== undefined && plan?.tarea && plan?.raiz) {
    const estado = await transaccion(plan.raiz, path.basename(plan.raiz), { tipo: 'estado', id: `${plan.tarea}.${input.subtarea}`, estado: 'en_proceso', solo_si: 'pendiente' })
    if (!estado.ok) {
      if (estado.codigo === 'conflicto') return { subtarea: input.subtarea, error: `La subtarea ${input.subtarea} ya está en proceso (otro encargo u otro chat); no se lanza otra vez` }
      if (estado.codigo === 'bloqueada' && sinBloqueo) plan.subtareas = plan.subtareas.map(s => s.n === input.subtarea ? { ...s, estado: 'en_proceso' } : s)
      else if (estado.codigo === 'bloqueada') return { subtarea: input.subtarea, error: `La subtarea ${input.subtarea} espera a ${estado.mensaje.match(/Faltan dependencias: (.*)/)?.[1] ?? 'sus dependencias'}: lánzala cuando estén hechas.` }
      if (estado.codigo === 'manual') return { subtarea: input.subtarea, error: `La subtarea ${input.subtarea} es manual y no se delega` }
      if (estado.codigo !== 'bloqueada' || !sinBloqueo) aviso_archivo = estado.mensaje
    } else plan.subtareas = plan.subtareas.map(s => s.n === input.subtarea ? { ...s, estado: 'en_proceso' } : s)
  }
  if (input.subtarea !== undefined) encargos.set(input.subtarea, { ...input })
  const tabla = puntajes()
  const libre = c => !ocupados.get(clave(c.trabajador, c.modelo))
  // Si el cerebro recuerda que alguien lo hizo muy bien en algo parecido, empieza por él.
  const recuerdo = recomendar(leerCerebro(), categoria, input.tarea)
  const preparar = l => {
    const o = preferir(ordenar(tabla, categoria, l, caidosAhora(), catalogo), recuerdo)
    return [...o.filter(libre), ...o.filter(c => !libre(c))]
  }
  let cola = [...preparar(elegibles), ...(pedido ? preparar(todos.filter(c => c.trabajador !== pedido)) : [])]
  if (modeloPedido) cola = [...cola.filter(c => c.modelo === modeloPedido), ...cola.filter(c => c.modelo !== modeloPedido)]
  const tarea = `${input.tarea}\n\nResponde siempre en español.`

  // Rutas relativas respecto a la carpeta del proyecto (OpenCode arranca este servidor en ella).
  if (input.cwd) input = { ...input, cwd: path.resolve(input.cwd) }
  const copia = input.aislar && input.cwd ? await crearCopia(input.cwd, `s${input.subtarea ?? 'x'}-${Date.now().toString(36)}`) : undefined
  if (copia?.carpeta) copia.subtarea = input.subtarea
  const cwd = copia?.carpeta ?? input.cwd
  input.alReservar?.()

  const cambios = []
  const reintentos = []
  let r
  let rescate
  let elegido = cola[0]
  for (const c of cola) {
    if (cambios.length > MAX_CAMBIOS) break
    elegido = c
    const k = clave(c.trabajador, c.modelo)
    ocupados.set(k, (ocupados.get(k) ?? 0) + 1)
    try {
      let reintento = 0
      do {
        if (reintento) {
          reintentos.push(`${k} reintento ${reintento}: error de arranque`)
          await new Promise(resolve => setTimeout(resolve, 1000))
        }
        const liberar = await semaforoAgentes.tomar()
        try { r = await intentar(c, { ...input, categoria, tarea, cwd }) } finally { liberar() }
        if (r.ok || !esErrorDeArranque(r.s.texto) || reintento >= REINTENTOS_ARRANQUE) break
        reintento++
      } while (true)
    } finally {
      ocupados.set(k, (ocupados.get(k) ?? 1) - 1)
    }
    if (r.ok) break
    // Cancelado a mano desde la web: no se prueba otro modelo.
    if (r.s.texto.includes(`[cortado: ${CANCELADO}]`)) break
    // Cupo gratis agotado o modelo caído del proveedor: se aparta SOLO ese modelo el tiempo que toque y se pasa al siguiente sin gastar cambios.
    // Cupo gratis agotado o modelo caído del proveedor: errorTipo solo lo pone leerOpencode, así que solo afecta a opencode.
    const tipo = r.s.errorTipo
    const deProveedor = tipo === 'provider.free-limit' || tipo === 'provider.no-route' || (tipo === 'provider.invalid-request' && /unavailable/i.test(r.s.texto))
    if (deProveedor) {
      const ms = tipo === 'provider.free-limit' ? pausaPorCupoOpencode(r.s.reintentoMs) : 30 * 60_000
      caidos.set(k, Date.now() + ms - CAIDO_MS)
      motivo.set(c.trabajador, tipo === 'provider.free-limit' ? 'sin cupo gratis' : 'modelo no disponible')
    }
    // Si falló después de escribir una respuesta completa, esa respuesta es el resultado: no se descarta ni se pasa
    // al respaldo, y la auditoría queda a nombre de este trabajador (el id devuelto es el de este intento).
    if (respuestaRescatable(r.s.texto)) {
      const error = r.s.texto.match(/\[error\] ([^\n]*)/)?.[1] ?? r.s.texto.match(/\[stderr\] ([^\n]*)/)?.[1] ?? 'error al terminar'
      rescate = `${k} terminó con error (${corto(error, 160)}) después de responder; se conserva su respuesta.`
      r = { ...r, ok: true, s: { ...r.s, texto: `${textoUtil(r.s.texto)}\n\n[aviso del centro] ${rescate}` } }
      const t = trabajos.find(x => x.id === r.id)
      if (t) Object.assign(t, { estado: 'listo', salida: corto(r.s.texto.trim(), 1500) })
      guardar()
      break
    }
    if (deProveedor) continue
    if (esErrorDeCuenta(r.s.texto)) {
      for (const m of MODELOS[c.trabajador]) caidos.set(clave(c.trabajador, m), Date.now() + 60 * 60_000 - CAIDO_MS)
      motivo.set(c.trabajador, 'clave caducada')
    }
    const dePago = /free plan|upgrade|pro is \$/i.test(r.s.texto)
    caidos.set(k, dePago ? Date.now() + 24 * 60 * 60_000 - CAIDO_MS : Date.now())
    if (r.sinRed) for (const m of MODELOS[c.trabajador]) caidos.set(clave(c.trabajador, m), Date.now())
    cambios.push(`${k} falló: ${corto(r.s.texto.replace(/\s+/g, ' '), 120)}`)
  }
  if (!r) {
    if (copia?.carpeta) await borrarCopia(copia)
    if (input.subtarea !== undefined) {
      marcar(input.subtarea, { estado: 'pendiente' })
      await sincronizarEstado(input.subtarea, 'pendiente')
    }
    return { subtarea: input.subtarea, error: 'Todos los modelos posibles fallaron hace poco. Prueba otro trabajador o espera unos minutos.', ...(aviso_archivo ? { aviso_archivo } : {}) }
  }
  marcar(input.subtarea, { estado: r.ok ? 'realizado' : 'pendiente' })
  if (input.subtarea !== undefined) {
    const aviso = await sincronizarEstado(input.subtarea, r.ok ? 'realizado' : 'pendiente')
    aviso_archivo ??= aviso
  }
  const quien = clave(elegido.trabajador, elegido.modelo)
  const aislado = copia?.carpeta ? await cerrarCopia(copia, `mst: subtarea ${input.subtarea ?? '-'} (${quien})`) : copia
  if (aislado?.escalar?.includes('masiva') && !escaladasMasivas.has(r.id)) {
    escaladasMasivas.add(r.id)
    avisarWeb(`[Centro de agentes MST] ESCALADA (modificación masiva): ${quien}: ${aislado.aviso_masiva}. No conviene juntar la rama sin revisarla.`)
  }
  const verificacion = r.ok && input.verificar?.trim() ? await verificarEn(cwd, input.verificar.trim()) : undefined
  // El modelo pedido a propósito se usa aunque el catálogo no le confirme la capacidad; se avisa para que el jefe lo sepa.
  const modeloDe = forzado ?? todos.find(c => c.modelo === modeloPedido) ?? elegido
  const entradaPedida = modeloPedido && necesidades.length ? entradaDe(catalogo, modeloDe.trabajador, modeloDe.modelo) : undefined
  const avisoCapacidad = modeloPedido
    ? necesidades.map(cap => {
        const valor = entradaPedida?.capacidades[cap]
        return valor === true ? '' : `El catálogo no confirma que ${modeloPedido} tenga ${cap} (${valor === false ? 'no la tiene' : 'se desconoce'}); se usó porque lo pediste.`
      }).filter(Boolean).join(' ')
    : ''
  guardar()
  return {
    id: r.id,
    subtarea: input.subtarea,
    trabajador: quien,
    exito: r.ok,
    segundos: Math.round(r.ms / 1000),
    tokens: { entrada: r.s.tokensIn, salida: r.s.tokensOut },
    ...(necesidades.length ? { necesita: necesidades } : {}),
    ...(necesidades.length && input.necesita === undefined ? { detectada: true } : {}),
    ...(avisoCapacidad ? { aviso_capacidad: avisoCapacidad } : {}),
    ...(cambios.length ? { cambios } : {}),
    ...(reintentos.length ? { reintentos } : {}),
    ...(rescate ? { rescate } : {}),
    ...(input.tras ? { tras: input.tras } : {}),
    ...(aislado ? { copia: aislado } : {}),
    ...(aislado?.escalar ? { escalar: aislado.escalar, aviso_masiva: aislado.aviso_masiva } : {}),
    ...(verificacion ? { verificacion } : {}),
    salida: r.s.texto.slice(0, 30_000) || '(sin salida)',
    ...(aviso_archivo ? { aviso_archivo } : {}),
    aviso: verificacion
      ? verificacion.error_centro
        ? `El centro no pudo ejecutar la verificación "${verificacion.comando}" (fallo del centro, no del trabajo): verifícalo tú y llama a registrar_auditoria con este id.`
        : `Verificación ${verificacion.ok ? 'superada' : 'FALLIDA'} con "${verificacion.comando}". Revisa y llama a registrar_auditoria con este id.`
      : 'Resultado sin verificar. Audítalo y llama a registrar_auditoria con este id.',
  }
}

async function sincronizarEstado(n, estado) {
  if (!plan?.tarea || !plan?.raiz) return undefined
  const r = await transaccion(plan.raiz, path.basename(plan.raiz), { tipo: 'estado', id: `${plan.tarea}.${n}`, estado })
  if (!r.ok) return r.mensaje
  return undefined
}

// Carpeta compartida: sin "aislar", los agentes de una misma carpeta (y rama) esperan su turno solo si chocan en archivos.
// Con "archivos" declarados, los que tocan cosas distintas trabajan a la vez; sin ellos se toma todo el repo.
const cerrojos = new Cerrojos()
async function cambiosGit(cwd) {
  const r = await git(cwd, ['status', '--porcelain'])
  return r.exitCode === 0 ? archivosCambiados(r.stdout) : null
}
async function delegarUno(input, sinBloqueo = false) {
  if (!input.cwd || input.aislar) return delegarSinCerrojo(input, sinBloqueo)
  const cwd = path.resolve(input.cwd)
  const t0 = Date.now()
  const liberar = await cerrojos.tomar(process.platform === 'win32' ? cwd.toLowerCase() : cwd, input.archivos)
  const esperoSeg = Math.round((Date.now() - t0) / 1000)
  const antes = await cambiosGit(cwd)
  try {
    const r = await delegarSinCerrojo({ ...input, cwd }, sinBloqueo)
    const despues = antes && (await cambiosGit(cwd))
    const fuera = despues ? fueraDeAlcance(antes, despues, input.archivos?.length ? input.archivos : ['*'], cerrojos.deOtros(process.platform === 'win32' ? cwd.toLowerCase() : cwd, liberar.id, liberar.desde)) : []
    return {
      ...r,
      carpeta_compartida: { archivos: input.archivos?.length ? input.archivos : ['*'], ...(esperoSeg ? { esperoSeg } : {}) },
      ...(fuera.length ? { fuera_de_alcance: fuera, aviso: `${r.aviso ?? ''} OJO: el agente tocó archivos que no eran suyos: ${fuera.join(', ')}. Revísalos.`.trim() } : {}),
    }
  } finally {
    liberar()
  }
}

function avisarFinGrupo(grupo) {
  if (registro.avisarGrupo(grupo) && registro.delGrupo(grupo).some(e => e.trabajoId)) {
    const encargos = registro.delGrupo(grupo)
    avisarWeb(textoAvisoGrupo(grupo, encargos.map(e => ({ id: e.id, trabajoId: e.trabajoId, estado: e.estado, resultado: e.resultado }))))
  }
}

function lanzarEncargo(input, grupo, encargo, sinBloqueo = false) {
  let reservar
  const reservado = new Promise(resolve => { reservar = () => resolve(true) })
  const promesa = delegarUno({ ...input, alReservar: () => { reservar(); input.alReservar?.() }, alLanzar: id => { registro.marcar(encargo.id, 'corriendo', {}, Date.now()); input.alLanzar?.(id) } }, sinBloqueo).then(resultado => {
    registro.marcar(encargo.id, resultado?.id ? (resultado.exito ? 'terminado' : 'fallido') : 'fallido', { trabajoId: resultado?.id, resultado }, Date.now())
    if (encargo.trabajoId) {
      const fallos = registro.registrarFin(input.subtarea, Boolean(resultado?.id && resultado?.exito))
      if (!resultado?.exito && fallos === FALLOS_SEGUIDOS_ESCALA) avisarWeb(`[Centro de agentes MST] ESCALADA (fallos): la subtarea ${input.subtarea} lleva ${fallos} fallos seguidos. Modelos probados: ${Array.isArray(resultado?.cambios) && resultado.cambios.length ? resultado.cambios.join(', ') : resultado?.trabajador}. No la relances igual: cambia el enfoque o pregunta al usuario.`)
    }
    avisarFinGrupo(grupo)
    return resultado
  }, error => {
    const resultado = { error: String(error) }
    registro.marcar(encargo.id, 'fallido', { resultado }, Date.now())
    if (encargo.trabajoId) {
      const fallos = registro.registrarFin(input.subtarea, false)
      if (fallos === FALLOS_SEGUIDOS_ESCALA) avisarWeb(`[Centro de agentes MST] ESCALADA (fallos): la subtarea ${input.subtarea} lleva ${fallos} fallos seguidos. Modelos probados: ${input.trabajador ?? 'trabajador'}. No la relances igual: cambia el enfoque o pregunta al usuario.`)
    }
    avisarFinGrupo(grupo)
    return resultado
  })
  return { encargo, reservado, promesa }
}

function delegarVarios(lista) {
  const grupo = registro.nuevoGrupo(), subs = plan?.subtareas ?? []
  const encargos = lista.map(t => registro.nuevoEncargo({ grupo, subtarea: t.subtarea }, Date.now()))
  const enMarcha = new Map()
  const iniciar = (i, camino = new Set()) => {
    if (enMarcha.has(i)) return enMarcha.get(i)
    const t = lista[i], deps = t.subtarea === undefined ? [] : bloqueos(subs, t.subtarea)
    const lote = deps.map(n => lista.findIndex(x => x.subtarea === n)).filter(j => j >= 0 && j !== i && !camino.has(j))
    const p = (async () => {
      if (!deps.length || lote.length < deps.length) return lanzarEncargo(t, grupo, encargos[i])
      const previos = await Promise.all(lote.map(async j => ({ resultado: await (await iniciar(j, new Set([...camino, i]))).promesa, subtarea: lista[j].subtarea })))
      const mal = previos.filter(x => !x.resultado?.exito || (x.resultado?.verificacion?.ok === false && !x.resultado.verificacion.error_centro)).map(x => x.subtarea)
      if (mal.length) {
        const resultado = { subtarea: t.subtarea, error: `No se lanzó: la subtarea ${mal.join(', ')} de la que depende falló. Rehazla y vuelve a lanzar la ${t.subtarea}.` }
        registro.marcar(encargos[i].id, 'fallido', { resultado }, Date.now()); avisarFinGrupo(grupo)
        return { encargo: encargos[i], promesa: Promise.resolve(resultado), iniciado: Promise.resolve(false), resultadoInmediato: resultado }
      }
      return lanzarEncargo({ ...t, tras: lote.map(j => lista[j].subtarea) }, grupo, encargos[i], true)
    })()
    enMarcha.set(i, p); return p
  }
  const respuesta = Promise.all(lista.map(async (t, i) => {
    const deps = t.subtarea === undefined ? [] : bloqueos(subs, t.subtarea)
    const enLote = deps.some(n => lista.some(x => x.subtarea === n))
    const lanzamiento = iniciar(i)
    if (enLote) return { encargo: encargos[i].id, ...(t.subtarea === undefined ? {} : { subtarea: t.subtarea }), estado: 'en_espera' }
    const actual = await lanzamiento
    const inmediato = await Promise.race([actual.reservado.then(() => undefined), actual.promesa])
    const error = inmediato?.error
    return { encargo: encargos[i].id, ...(t.subtarea === undefined ? {} : { subtarea: t.subtarea }), estado: error ? 'fallido' : 'lanzado', ...(error ? { error } : {}) }
  }))
  return { grupo, encargos, respuesta }
}

function progreso() {
  const subs = plan?.subtareas ?? []
  return { hechas: subs.filter(s => s.estado === 'solucionado').length, total: subs.length, faltan: subs.filter(s => s.estado !== 'solucionado').map(s => s.n), lanzar_ya: listas(subs).map(s => s.n) }
}

function avisarSiTermino() {
  if (!plan?.subtareas.length || plan.subtareas.some(s => s.estado !== 'solucionado') || avisadoPara === plan.objetivo) return
  avisadoPara = plan.objetivo
  const ahorro = trabajos.filter(t => !t.trabajador.startsWith('claude:')).reduce((a, t) => a + costoComoClaude(t.tokensIn, t.tokensOut), 0)
  fs.mkdirSync(DIR, { recursive: true })
  fs.writeFileSync(path.join(DIR, 'informe.md'), informeMarkdown({ chat: `${CARPETA} · OpenCode jefe`, plan, trabajos, ahorro, fecha: new Date().toLocaleString('es') }))
  const tema = String(CONFIG.ntfyTema ?? '').trim()
  if (temaNtfyValido(tema))
    correr(['curl', '-s', '--max-time', '10', '-H', 'Title: Centro de agentes MST', '-d', `Todo listo: ${corto(plan.objetivo, 120)}`, `https://ntfy.sh/${tema}`], { timeoutMs: 15_000 })
}

// ---------- Web: el mismo servidor y el mismo índice de chats que el plugin ----------
function claveWeb() {
  const f = path.join(CASA, 'clave.txt')
  try {
    const c = fs.readFileSync(f, 'utf8').trim()
    if (c) return c
  } catch {}
  const c = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
  fs.mkdirSync(CASA, { recursive: true })
  fs.writeFileSync(f, c)
  return c
}
const urlWeb = () => `http://127.0.0.1:${PUERTO_WEB}/?t=${claveWeb()}&s=${ID}`
let webLista = false
async function asegurarWeb() {
  // CENTRO_SIN_WEB=1: pruebas con su propio servidor, sin tocar el que escucha en el puerto de siempre.
  if (webLista || process.env.CENTRO_SIN_WEB === '1') return
  webLista = true
  const vivo = await fetch(`http://127.0.0.1:${PUERTO_WEB}/version`, { signal: AbortSignal.timeout(1500) }).then(r => r.ok || r.status === 403, () => false)
  if (!vivo) {
    const servidor = fileURLToPath(new URL('../web/servidor.js', import.meta.url))
    const p = spawn(process.execPath, [servidor, String(PUERTO_WEB), path.join(CASA, 'clave.txt'), path.join(CASA, 'chats'), VERSION], { detached: true, stdio: 'ignore', windowsHide: true })
    p.unref()
  }
  setTimeout(() => {
    if (CONFIG.abrirWeb === false || process.env.CENTRO_SIN_NAVEGADOR === '1') return
    if (process.platform === 'win32') spawn('explorer', [urlWeb()], { detached: true, stdio: 'ignore' }).unref()
  }, 1200)
}

// La misma página que el plugin de Claude Code (grafo vivo, gráficas, tablas): hooks/vista.ts.
function pagina() {
  const ahorro = trabajos.filter(t => !t.trabajador.startsWith('claude:')).reduce((a, t) => a + costoComoClaude(t.tokensIn, t.tokensOut), 0)
  const estadoAgente = TRABAJADORES.filter(t => MODELOS[t]?.length).map(t => {
    const fuera = MODELOS[t].every(m => caidosAhora().has(clave(t, m)))
    return { nombre: t, ok: !fuera, nota: fuera ? (motivo.get(t) ?? 'apartado un rato') : `${MODELOS[t].length} modelos` }
  })
  const catalogo = catalogoParaPagina()
  return paginaCentro({
    clave: claveWeb(), chat: CARPETA, jefe: 'OpenCode', plan, planes, trabajos, agentes: estadoAgente, modelos: MODELOS,
    rendimiento: agregarRendimiento(puntajes(), 8), ahorro, version: VERSION,
    catalogo: {
      ...(catalogo?.generado ? { generado: catalogo.generado } : {}),
      filas: filasModelos(catalogo, puntajes()),
      fallos: (catalogo?.fuentes ?? []).filter(f => !f.ok).map(f => `${f.nombre}: ${f.nota ?? 'sin respuesta'}`),
    },
    cancelables: trabajos.filter(t => t.estado === 'corriendo' && cortadores.has(t.id)).map(t => ({ id: t.id, titulo: `${t.trabajador.split(':')[0]} · ${corto(t.tarea, 30)}` })),
    relanzables: (plan?.subtareas ?? []).filter(x => x.estado !== 'en_proceso' && x.estado !== 'realizado' && encargos.has(x.n)).map(x => ({ n: x.n, titulo: corto(x.titulo, 40) })),
    pendientes: abiertas(leerDir('consultas.jsonl'), leerDir('respuestas.jsonl'), leerDir('permisos.json'))
      .filter(c => trabajos.some(t => t.id === c.trabajo && t.estado === 'corriendo'))
      .map(c => ({ id: c.trabajo, consulta: c.id, agente: trabajos.find(t => t.id === c.trabajo).trabajador.split(':')[0], tipo: c.tipo, texto: c.texto, detalle: c.detalle, categoria: c.categoria, opciones: c.opciones, en: c.en })),
  })
}

let guardando
// Órdenes de la web: el servidor las deja en acciones.jsonl del chat. Se ignoran las anteriores al arrancar.
let leidoHasta = -1
function atenderAcciones() {
  let texto = ''
  try {
    texto = fs.readFileSync(path.join(DIR, 'acciones.jsonl'), 'utf8')
  } catch {}
  if (leidoHasta < 0) { leidoHasta = texto.length; return }
  const nuevas = texto.slice(leidoHasta)
  leidoHasta = texto.length
  for (const linea of nuevas.split('\n')) {
    if (!linea.trim()) continue
    let a
    try { a = JSON.parse(linea) } catch { continue }
    if (a.tipo === 'cancelar' && typeof a.id === 'string' && cortadores.has(a.id)) {
      cortadores.get(a.id)(CANCELADO)
      avisarWeb(`Cancelaste desde la web el trabajo ${a.id}.`)
    }
    if (a.tipo === 'jefe' && typeof a.texto === 'string' && a.texto.trim()) avisarWeb(`El usuario te escribe desde el tablero: "${a.texto}". Respóndele en el chat y, si pide algo, hazlo.`)
    // Una propuesta de modelo desde la web: se le pasa al jefe para que la pruebe cuando encaje.
    if (a.tipo === 'proponer' && typeof a.agente === 'string' && TRABAJADORES.includes(a.agente) && typeof a.modelo === 'string' && /^[\w.:\/@+-]{1,120}$/.test(a.modelo) && (MODELOS[a.agente] ?? []).includes(a.modelo))
      avisarWeb(`[Centro de agentes MST] El usuario propone probar el modelo ${a.modelo} (agente ${a.agente}) en la próxima tarea que le encaje. Compruébalo con la herramienta modelos, úsalo con delegar (campo modelo) cuando corresponda y puntúalo al auditar para que el cerebro aprenda.`)
    if (a.tipo === 'encargar' && TRABAJADORES.includes(a.agente) && typeof a.texto === 'string' && a.texto.trim()) {
      const sub = Number.isInteger(a.n) ? plan?.subtareas.find(x => x.n === a.n) : undefined
      const tarea = sub ? `${a.texto}\n\nContexto: esto es parte de la subtarea ${sub.n} del plan: "${sub.titulo}".` : a.texto
      avisarWeb(`El usuario le encargó a ${a.agente} desde el tablero${sub ? ` la subtarea ${sub.n}` : ''}: "${corto(a.texto, 200)}". Cuando termine, audítalo con registrar_auditoria.`)
      void delegarUno({ trabajador: a.agente, modelo: a.modelo, categoria: 'manual', tarea, subtarea: sub?.n, cwd: process.cwd() }).then(r => avisarWeb(`Resultado del encargo a ${a.agente} (id ${r.id ?? '-'}, ${r.exito ? 'terminó' : 'falló'}): audítalo con registrar_auditoria.`))
    }
    if (a.tipo === 'relanzar' && Number.isInteger(a.n) && encargos.has(a.n)) {
      avisarWeb(`Relanzando la subtarea ${a.n} desde la web: cuando termine, verifica su resultado y puntúalo.`)
      void delegarUno({ ...encargos.get(a.n) }).then(r => avisarWeb(`Resultado del relanzamiento de la subtarea ${a.n} (id ${r.id ?? '-'}, ${r.exito ? 'terminó' : 'falló'}): audítalo con registrar_auditoria.`))
    }
  }
}
setInterval(atenderAcciones, 1500).unref()

function guardar() {
  // Como mucho una escritura cada medio segundo: los agentes avisan de cada trozo de salida.
  if (guardando) return
  guardando = setTimeout(guardarYa, 500)
}
function guardarYa() {
  clearTimeout(guardando)
  guardando = undefined
  if (!plan && !trabajos.length) return
  try {
    fs.mkdirSync(DIR, { recursive: true })
    fs.writeFileSync(path.join(DIR, 'estado.json'), JSON.stringify({ plan, planes, trabajos, encargos: [...encargos], nombre: `OpenCode jefe · ${plan?.objetivo ?? ''}` }))
    fs.writeFileSync(path.join(DIR, 'centro.html'), pagina())
  } catch {}
}

// ---------- Herramientas MCP ----------
const SKILLS_NOTA = 'Skills que el agente debe seguir (solo las lee Claude Code; con OpenCode como jefe se ignoran).'
const CAMPOS_ENCARGO = {
  tarea: { type: 'string', description: 'Instrucción completa y autocontenida: el agente no ve esta conversación' },
  categoria: { type: 'string', description: 'Categoría corta: codigo, tests, docs, texto, analisis…' },
  subtarea: { type: 'number', description: 'Número de la subtarea del plan que cubre este trabajo' },
  trabajador: { type: 'string', enum: [...TRABAJADORES.filter(t => MODELOS[t]?.length), 'auto'], description: 'Vacío o auto: el centro elige el mejor según el ranking' },
  modelo: { type: 'string', description: 'Vacío = el centro elige el mejor modelo y cambia solo si falla' },
  necesita: { type: 'array', items: { type: 'string', enum: ['imagen', 'herramientas', 'razonamiento'] }, description: "Capacidades que debe tener el modelo (p. ej. ['imagen'] para transcribir imágenes). Si no lo pones, el centro detecta solo cuando la tarea habla de imágenes; pasa [] para no detectar nada" },
  cwd: { type: 'string', description: 'Carpeta de trabajo (existente). Distinta por tarea si varias editan archivos sin aislar' },
  aislar: { type: 'boolean', description: 'Si cwd es un repo git: el agente trabaja en su propia copia (git worktree, rama mst/...). Junta luego con "copia.juntar"' },
  verificar: { type: 'string', description: 'Comando que comprueba el resultado (p. ej. npm test); el centro lo ejecuta donde trabajó el agente' },
  archivos: { type: 'array', items: { type: 'string' }, description: 'Carpeta compartida (sin aislar): los archivos o carpetas que este agente puede tocar. Los que tocan cosas distintas trabajan a la vez en la misma rama; los que chocan esperan turno. Sin esto se reserva todo el repo y espera a los demás' },
  skills: { type: 'array', items: { type: 'string' }, description: SKILLS_NOTA },
}
const HERRAMIENTAS = [
  {
    name: 'planificar',
    description: 'Crea o carga una tarea del archivo mst-tareas.json, la reabre con reabrir y devuelve qué subtareas puedes lanzar ya.',
    inputSchema: {
      type: 'object',
      properties: {
        objetivo: { type: 'string', description: 'Resultado final en una frase' },
        subtareas: { type: 'array', items: { type: 'string' }, description: 'Títulos cortos, en orden' },
        dependencias: { type: 'object', description: 'Opcional. Qué subtareas espera cada una, p. ej. {"3": [1, 2]}' },
        manuales: { type: 'array', items: { type: 'number' }, description: 'Posiciones de subtareas manuales que no se delegan' },
        tarea: { type: 'string', description: 'Carga una tarea existente, p. ej. T2' },
        agregar: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'object', properties: { titulo: { type: 'string' }, depende_de: { type: 'array', items: { type: 'string' } }, manual: { type: 'boolean' } }, required: ['titulo'] }] } },
        ajustar: { type: 'object', description: 'Cambios por id de subtarea pendiente, p. ej. {"T2.1": { titulo, depende_de }}' },
        reabrir: { type: 'array', items: { type: 'string' }, description: 'Devuelve esas subtareas a pendiente para rehacerlas (y reabre su tarea si estaba solucionada). Úsalo cuando una tarea solucionada no cumplía lo pedido; si cumplía y hay trabajo nuevo, crea una tarea nueva con planificar.' },
        cwd: { type: 'string', description: 'Carpeta del proyecto donde vive mst-tareas.json' },
      },
    },
  },
  { name: 'tareas_estado', description: 'Resumen de mst-tareas.json del proyecto; solo lectura.', inputSchema: { type: 'object', properties: { cwd: { type: 'string', description: 'Carpeta del proyecto' } } } },
  { name: 'estado', description: 'Devuelve el estado y resultados de encargos recientes o filtrados por grupo o ids. esperar_seg espera como máximo 60 segundos y termina al completarse un encargo consultado o llegar un aviso web.', inputSchema: { type: 'object', properties: { grupo: { type: 'string', description: 'Grupo devuelto por delegar o delegar_varios' }, ids: { type: 'array', items: { type: 'string' }, description: 'Ids eN devueltos al lanzar' }, esperar_seg: { type: 'number', minimum: 0, maximum: 60, description: 'Segundos de espera; por defecto 0' } } } },
  {
    name: 'delegar',
    description: 'Lanza una tarea en segundo plano y devuelve su id de encargo al instante. Consulta estado y audita el resultado al terminar.',
    inputSchema: { type: 'object', properties: CAMPOS_ENCARGO, required: ['categoria', 'tarea'] },
  },
  {
    name: 'delegar_varios',
    description: 'Lanza varias tareas en segundo plano y devuelve sus ids al instante. Las dependencias del mismo lote arrancan cuando sus previas terminan bien; consulta estado para ver resultados.',
    inputSchema: { type: 'object', properties: { tareas: { type: 'array', items: { type: 'object', properties: CAMPOS_ENCARGO, required: ['tarea', 'categoria'] } } }, required: ['tareas'] },
  },
  {
    name: 'registrar_auditoria',
    description: 'Guarda tu nota (1-10) de un trabajo delegado. Con 6 o más su subtarea queda solucionada; con menos te sugiere otro modelo para rehacerla.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'id que devolvió delegar' }, puntaje: { type: 'number', minimum: 1, maximum: 10 }, nota: { type: 'string' } }, required: ['id', 'puntaje'] },
  },
  {
    name: 'cerrar_subtarea',
    description: 'Marca como solucionada una subtarea que hiciste tú como jefe (p. ej. juntar ramas o revisar el conjunto).',
    inputSchema: { type: 'object', properties: { subtarea: { type: 'number' }, nota: { type: 'string' } }, required: ['subtarea'] },
  },
  {
    name: 'juntar_copias',
    description: 'Junta en tu repositorio las ramas de las copias aisladas (aislar: true) de este chat y borra las copias. Úsalo al final, después de auditar. Si una rama choca con otra, no la junta y te dice por qué. Con "verificar", ejecuta ese comando en el repositorio ya junto.',
    inputSchema: { type: 'object', properties: { subtareas: { type: 'array', items: { type: 'number' }, description: 'Opcional: solo estas subtareas. Vacío = todas las pendientes de juntar' }, verificar: { type: 'string', description: 'Opcional: comando de tests a ejecutar tras juntar' } } },
  },
  {
    name: 'cerebro',
    description: 'Consulta el cerebro global: qué agente y modelo lo hicieron mejor en tareas parecidas de cualquier chat, y los casos más parecidos. Devuelve también el enlace web de este chat ("web").',
    inputSchema: { type: 'object', properties: { consulta: { type: 'string', description: 'Palabras clave de la tarea nueva' }, area: { type: 'string', description: 'Categoría si ya la sabes (css, javascript, tests, docs...)' } }, required: ['consulta'] },
  },
  {
    name: 'ranking',
    description: 'Nota media y tiempo medio de cada agente y modelo por categoría.',
    inputSchema: { type: 'object', properties: { categoria: { type: 'string' } } },
  },
  {
    name: 'modelos',
    description: 'Lista el catálogo de modelos conocidos con sus capacidades (imagen, herramientas, razonamiento), su nota media y cuántas veces se usaron. Filtra con agente o con necesita.',
    inputSchema: {
      type: 'object',
      properties: {
        agente: { type: 'string', enum: TRABAJADORES, description: 'Opcional: solo los modelos de ese agente' },
        necesita: { type: 'array', items: { type: 'string', enum: ['imagen', 'herramientas', 'razonamiento'] }, description: "Opcional: solo los que tengan TODAS esas capacidades (solo cuenta 'sí'; desconocido no vale), p. ej. ['imagen']" },
      },
    },
  },
]

const lista = v => (typeof v === 'string' ? JSON.parse(v) : (v ?? []))
// ---------- Herramientas de un agente trabajador: preguntar y pedir_permiso ----------
// El centro que lanza al agente le pasa en el entorno la carpeta de su chat (CENTRO_CHAT_DIR), su trabajo (CENTRO_TRABAJO) y
// cuánto esperar (CENTRO_ESPERA_MS). La consulta se escribe en consultas.jsonl; la web la muestra y la respuesta del usuario llega a
// respuestas.jsonl. Claude no interviene: no gasta tokens mientras el usuario piensa.
const CHAT_DIR = process.env.CENTRO_CHAT_DIR
const TRABAJO = process.env.CENTRO_TRABAJO
const ESPERA_MS = Number(process.env.CENTRO_ESPERA_MS) > 0 ? Number(process.env.CENTRO_ESPERA_MS) : ESPERA_RESPUESTA_MS
const HERRAMIENTAS_AGENTE = [
  {
    name: 'preguntar',
    description: 'Pregunta algo al usuario y espera su respuesta. Úsala cuando te falte una decisión que no puedes deducir del encargo, en vez de adivinar. Espera hasta que el usuario conteste, así que no la uses para cosas triviales.',
    inputSchema: {
      type: 'object',
      properties: {
        pregunta: { type: 'string', description: 'La pregunta, clara y corta' },
        detalle: { type: 'string', description: 'Contexto opcional para decidir' },
        opciones: { type: 'array', items: { type: 'string' }, description: 'Respuestas posibles, si las hay (el usuario también puede escribir otra)' },
      },
      required: ['pregunta'],
    },
  },
  {
    name: 'pedir_permiso',
    description: 'Pide permiso al usuario ANTES de hacer algo delicado: comandos destructivos (borrar archivos, formatear, forzar git), instalar software global, usar la red de forma inesperada o escribir fuera de la carpeta de trabajo. Devuelve APROBADO o DENEGADO; si es DENEGADO, no lo hagas.',
    inputSchema: {
      type: 'object',
      properties: {
        accion: { type: 'string', description: 'Qué vas a hacer, en una frase' },
        detalle: { type: 'string', description: 'El comando o la ruta exactos' },
        categoria: { type: 'string', enum: CATEGORIAS, description: 'Tipo de acción' },
      },
      required: ['accion', 'categoria'],
    },
  },
]
const leerArchivo = nombre => {
  try {
    return fs.readFileSync(path.join(CHAT_DIR, nombre), 'utf8')
  } catch {
    return ''
  }
}
const dormir = ms => new Promise(r => setTimeout(r, ms))

async function consultar(nombre, a) {
  if (!CHAT_DIR || !TRABAJO) return { error: 'Esta herramienta solo funciona dentro del Centro de agentes.' }
  const tipo = nombre === 'pedir_permiso' ? 'permiso' : 'pregunta'
  const texto = corto(String(tipo === 'permiso' ? a.accion ?? '' : a.pregunta ?? '').trim(), 600)
  if (!texto) return { error: tipo === 'permiso' ? 'Falta la acción.' : 'Falta la pregunta.' }
  const categoria = tipo === 'permiso' ? (CATEGORIAS.includes(a.categoria) ? a.categoria : 'otro') : undefined
  // Lo que el usuario ya permitió "siempre en esta petición" no se vuelve a preguntar (lo destructivo nunca se permite así).
  if (tipo === 'permiso' && permitidaSiempre(leerArchivo('permisos.json'), categoria)) return 'APROBADO por el usuario (permitido siempre en esta petición). Puedes continuar.'
  const c = {
    id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    trabajo: TRABAJO,
    tipo,
    texto,
    ...(a.detalle ? { detalle: corto(String(a.detalle), 800) } : {}),
    ...(categoria ? { categoria } : {}),
    ...(tipo === 'pregunta' && Array.isArray(a.opciones) && a.opciones.length ? { opciones: a.opciones.slice(0, 6).map(o => corto(String(o), 80)) } : {}),
    en: Date.now(),
  }
  fs.mkdirSync(CHAT_DIR, { recursive: true })
  fs.appendFileSync(path.join(CHAT_DIR, 'consultas.jsonl'), JSON.stringify(c) + '\n')
  while (Date.now() - c.en < ESPERA_MS) {
    const r = respuestaDe(leerArchivo('respuestas.jsonl'), c.id)
    if (r) return resultadoParaAgente(c, r, false)
    await dormir(500)
  }
  // Sin respuesta a tiempo: se cierra la consulta (la web deja de mostrarla) y el agente sigue por lo más seguro.
  fs.appendFileSync(path.join(CHAT_DIR, 'respuestas.jsonl'), JSON.stringify({ id: c.id, decision: 'denegar', texto: 'sin respuesta a tiempo', vencida: true, en: Date.now() }) + '\n')
  return resultadoParaAgente(c, undefined, true)
}

async function llamar(nombre, a) {
  if (ES_TRABAJADOR) return nombre === 'preguntar' || nombre === 'pedir_permiso' ? consultar(nombre, a) : { error: `Herramienta desconocida: ${nombre}` }
  if (nombre === 'planificar') {
    const modos = ['tarea', 'agregar', 'ajustar', 'reabrir'].filter(k => a[k] !== undefined)
    const crear = a.objetivo !== undefined || a.subtareas !== undefined
    if (modos.length + Number(crear) !== 1) return { error: 'Elige un solo modo: objetivo/subtareas, tarea, agregar, ajustar o reabrir.' }
    const actualPrevio = plan
    const raiz = path.resolve(typeof a.cwd === 'string' ? a.cwd : plan?.raiz ?? process.cwd())
    let nuevo, metaArchivo, aviso_archivo
    const montar = t => ({ objetivo: t.titulo, tarea: t.id, raiz, subtareas: t.subtareas.map(s => ({ id: s.id, n: Number(s.id.split('.').at(-1)), titulo: s.titulo, estado: s.estado === 'cerrado' ? 'solucionado' : s.estado, ...(s.depende_de.length ? { espera: s.depende_de.map(d => Number(d.split('.').at(-1))) } : {}), ...(s.manual ? { manual: true } : {}) })) })
    if (crear) {
      let titulos
      try { titulos = typeof a.subtareas === 'string' ? JSON.parse(a.subtareas) : a.subtareas } catch { return { error: 'El modo crear requiere objetivo y subtareas (una lista).' } }
      if (typeof a.objetivo !== 'string' || !Array.isArray(titulos)) return { error: 'El modo crear requiere objetivo y subtareas (una lista).' }
      const dep = leerDependencias(a.dependencias, titulos.length)
      nuevo = { objetivo: corto(a.objetivo, 120), raiz, subtareas: titulos.map((titulo, i) => ({ n: i + 1, titulo: corto(String(titulo), 80), estado: 'pendiente', ...(dep.has(i + 1) ? { espera: dep.get(i + 1) } : {}), ...(Array.isArray(a.manuales) && a.manuales.includes(i + 1) ? { manual: true } : {}) })) }
      const r = await transaccion(raiz, path.basename(raiz), { tipo: 'crear_tarea', titulo: nuevo.objetivo, subtareas: nuevo.subtareas.map(s => ({ titulo: s.titulo, depende_de: s.espera, manual: s.manual })) })
      if (r.ok) {
        const t = r.archivo.tareas.find(x => x.id === (r.cambios[0]?.match(/(?:crea|reutiliza) (T\d+)/)?.[1]))
        if (t) nuevo = montar(t)
        metaArchivo = { creado: !!r.creado, gitignore: r.gitignore ?? null, avisos: r.avisos ?? [] }
      } else aviso_archivo = r.mensaje
    } else if (modos[0] === 'tarea') {
      if (typeof a.tarea !== 'string') return { error: 'El modo tarea requiere un id, p. ej. T2.' }
      const r = await leerTareas(raiz, path.basename(raiz))
      const t = r.archivo?.tareas.find(x => x.id === a.tarea)
      if (!t) return { error: `No existe la tarea ${a.tarea} en mst-tareas.json.` }
      nuevo = montar(t); metaArchivo = { creado: false, gitignore: null, avisos: r.avisos ?? [] }
    } else if (modos[0] === 'agregar') {
      if (!Array.isArray(a.agregar) || !a.agregar.length) return { error: 'El modo agregar requiere una lista de títulos u objetos.' }
      if (!actualPrevio?.tarea) return { error: 'No hay una tarea activa del archivo; carga una con planificar { tarea: "Tn" }.' }
      const subs = a.agregar.map(x => typeof x === 'string' ? { titulo: x } : x)
      if (subs.some(x => !x || typeof x.titulo !== 'string')) return { error: 'Cada elemento de agregar necesita un título.' }
      const r = await transaccion(raiz, path.basename(raiz), { tipo: 'agregar', tarea: actualPrevio.tarea, subtareas: subs })
      if (r.ok) { nuevo = montar(r.archivo.tareas.find(x => x.id === actualPrevio.tarea)); metaArchivo = { creado: false, gitignore: null, avisos: r.avisos ?? [] } } else aviso_archivo = r.mensaje
    } else if (modos[0] === 'ajustar') {
      if (!a.ajustar || typeof a.ajustar !== 'object' || !Object.keys(a.ajustar).length) return { error: 'El modo ajustar requiere un objeto con ids y cambios.' }
      if (!actualPrevio?.tarea) return { error: 'No hay una tarea activa del archivo; carga una con planificar { tarea: "Tn" }.' }
      let archivo
      for (const [id, cambio] of Object.entries(a.ajustar)) {
        const r = await transaccion(raiz, path.basename(raiz), { tipo: 'ajustar', id, ...cambio })
        if (!r.ok) { aviso_archivo = r.mensaje; break }
        archivo = r.archivo; metaArchivo = { creado: false, gitignore: null, avisos: r.avisos ?? [] }
      }
      if (archivo) nuevo = montar(archivo.tareas.find(x => x.id === actualPrevio.tarea))
    } else {
      if (!Array.isArray(a.reabrir) || !a.reabrir.length || a.reabrir.some(id => typeof id !== 'string')) return { error: 'El modo reabrir requiere una lista de ids de tarea o subtareas.' }
      const ids = a.reabrir
      const tareas = ids.map(id => /^(T[1-9]\d*)(?:\.([1-9]\d*))?$/.exec(id)?.[1])
      if (tareas.some(id => !id)) return { error: 'Cada id de reabrir debe ser una tarea o subtarea válida, p. ej. T2.3.' }
      if (new Set(tareas).size !== 1) return { error: 'Reabre subtareas de una sola tarea por llamada.' }
      const reabiertas = []
      for (const id of ids) {
        const r = await transaccion(raiz, path.basename(raiz), { tipo: 'estado', id, estado: 'pendiente' })
        if (!r.ok) return { error: `No se pudo reabrir ${id}: ${r.mensaje}. Reabiertas: ${reabiertas.join(', ') || 'ninguna'}.` }
        reabiertas.push(id)
        metaArchivo = { creado: false, gitignore: null, avisos: r.avisos ?? [] }
      }
      const recarga = await leerTareas(raiz, path.basename(raiz))
      const tarea = recarga.archivo?.tareas.find(t => t.id === tareas[0])
      if (!tarea) return { error: `No se pudo recargar la tarea ${tareas[0]} tras reabrir ${reabiertas.join(', ')}.` }
      nuevo = montar(tarea)
      metaArchivo = { creado: false, gitignore: null, avisos: recarga.avisos ?? [] }
      nuevo.reabiertas = reabiertas
    }
    if (!nuevo) return { error: aviso_archivo ?? 'No se pudo construir el plan.' }
    const mismo = (x, y) => x.trim() === y.trim()
    planes = [...planes.filter(p => !mismo(p.objetivo, nuevo.objetivo) && !(actualPrevio && mismo(p.objetivo, actualPrevio.objetivo))), ...(actualPrevio && !mismo(actualPrevio.objetivo, nuevo.objetivo) ? [actualPrevio] : [])].slice(-6)
    plan = nuevo
    avisadoPara = ''
    await asegurarWeb()
    guardar()
    return { guardado: true, ...(nuevo.tarea ? { tarea: nuevo.tarea, ids: nuevo.subtareas.map(s => s.id) } : {}), ...(metaArchivo ? { archivo: metaArchivo } : {}), ...(aviso_archivo ? { aviso_archivo } : {}), web: urlWeb(), subtareas: nuevo.subtareas.map(s => ({ n: s.n, titulo: s.titulo, estado: s.estado, ...(s.espera ? { espera: s.espera } : {}), ...(s.manual ? { manual: true } : {}) })), lanzar_ya: listas(nuevo.subtareas).map(s => s.n), ...(nuevo.reabiertas ? { reabiertas: nuevo.reabiertas } : {}) }
  }
  if (nombre === 'tareas_estado') {
    const raiz = path.resolve(typeof a.cwd === 'string' ? a.cwd : plan?.raiz ?? process.cwd())
    const r = resumenDe(raiz, path.basename(raiz))
    return r.existe ? r : { existe: false, aviso: 'Aún no hay plan guardado: se crea con el primer planificar.' }
  }
  if (nombre === 'delegar') {
    void asegurarWeb().catch(() => undefined)
    const grupo = registro.nuevoGrupo()
    const encargo = registro.nuevoEncargo({ grupo, subtarea: a.subtarea }, Date.now())
    const lanzamiento = lanzarEncargo(a, grupo, encargo)
    const primero = await Promise.race([lanzamiento.reservado.then(() => 'lanzado'), lanzamiento.promesa.then(resultado => ({ resultado }))])
    if (primero !== 'lanzado') return primero.resultado
    return { encargo: encargo.id, grupo, ...(a.subtarea === undefined ? {} : { subtarea: a.subtarea }), estado: 'lanzado', aviso: 'Trabajando en segundo plano. Recibirás UN aviso cuando termine el grupo; consulta estado si necesitas el resultado.' }
  }
  if (nombre === 'delegar_varios') {
    const tareas = lista(a.tareas)
    if (!tareas.length) return { error: 'Pasa al menos una tarea en "tareas".' }
    void asegurarWeb().catch(() => undefined)
    const lote = delegarVarios(tareas)
    return { grupo: lote.grupo, encargos: await lote.respuesta, aviso: 'Trabajando en segundo plano. Recibirás UN aviso cuando termine todo el grupo; consulta estado si necesitas los resultados.' }
  }
  if (nombre === 'estado') {
    const segundos = Math.max(0, Math.min(60, Number(a.esperar_seg) || 0))
    const seleccionar = () => {
      const todos = registro.todos()
      return a.ids?.length ? todos.filter(e => a.ids.includes(e.id)) : a.grupo ? todos.filter(e => e.grupo === a.grupo) : todos.slice(-30)
    }
    // Espera a que termine OTRO encargo más (o llegue un aviso): si ya había terminado alguno, volver al instante haría que el jefe sondeara en bucle.
    const acabados = () => seleccionar().filter(e => e.estado === 'terminado' || e.estado === 'fallido').length
    const acabadosAntes = acabados()
    const avisosAntes = avisosVersion
    if (segundos > 0 && acabadosAntes < seleccionar().length) {
      const fin = Date.now() + segundos * 1000
      while (Date.now() < fin) {
        await new Promise(resolve => setTimeout(resolve, Math.min(100, fin - Date.now())))
        if (acabados() > acabadosAntes || avisosVersion > avisosAntes) break
      }
    }
    const encargos = seleccionar()
    return { encargos: resumenEstado(encargos, Date.now()), corriendo: encargos.filter(e => e.estado === 'corriendo').length, en_cola: encargos.filter(e => e.estado === 'en_cola').length, terminados: encargos.filter(e => e.estado === 'terminado').length, fallidos: encargos.filter(e => e.estado === 'fallido').length }
  }
  if (nombre === 'registrar_auditoria') {
    const encargo = /^e\d+$/.test(a.id) ? registro.obtener(a.id) : undefined
    if (/^e\d+$/.test(a.id) && encargo && !encargo.trabajoId) return { error: `El encargo ${a.id} todavía no terminó` }
    const t = trabajos.find(x => x.id === (encargo?.trabajoId ?? a.id))
    if (!t) return { error: `No existe el trabajo ${a.id}` }
    const p = Math.max(1, Math.min(10, Math.round(Number(a.puntaje))))
    const tabla = puntajes()
    const c = ((tabla[t.categoria] ??= {})[t.trabajador] ??= { n: 0, suma: 0, msTotal: 0 })
    c.n += 1
    c.suma += p
    c.msTotal += t.ms ?? 0
    fs.mkdirSync(CASA, { recursive: true })
    fs.writeFileSync(ARCHIVO_PUNTAJES, JSON.stringify(tabla))
    const [agente, ...modelo] = t.trabajador.split(':')
    fs.writeFileSync(ARCHIVO_CEREBRO, JSON.stringify(registrar(leerCerebro(), { en: Date.now(), area: t.categoria, tarea: t.tarea, agente, modelo: modelo.join(':'), nota: p, ms: t.ms, tokens: (t.tokensIn ?? 0) + (t.tokensOut ?? 0), chat: ID, leccion: a.nota })))
    t.puntaje = p
    marcar(t.subtarea, { estado: p >= 6 ? 'solucionado' : 'pendiente', quien: t.trabajador, puntaje: p })
    const aviso_archivo = t.subtarea === undefined ? undefined : await sincronizarEstado(t.subtarea, p >= 6 ? 'solucionado' : 'pendiente')
    avisarSiTermino()
    guardar()
    const siguiente = p < 6 ? ordenar(tabla, t.categoria, candidatos(), new Set([...caidosAhora(), t.trabajador]))[0] : undefined
    return {
      guardado: true, trabajador: t.trabajador, puntaje: p, progreso: progreso(),
      ...(aviso_archivo ? { aviso_archivo } : {}),
      ...(siguiente ? { siguiente, aviso: `Rinde poco: vuelve a delegar con trabajador "${siguiente.trabajador}" y modelo "${siguiente.modelo}" diciendo qué falló.` } : {}),
    }
  }
  if (nombre === 'cerrar_subtarea') {
    const n = Number(a.subtarea)
    if (!plan?.subtareas.some(s => s.n === n)) return { error: `No existe la subtarea ${a.subtarea} en el plan` }
    marcar(n, { estado: 'solucionado', quien: 'jefe' })
    const aviso_archivo = await sincronizarEstado(n, 'solucionado')
    avisarSiTermino()
    guardar()
    return { hecha: n, progreso: progreso(), ...(aviso_archivo ? { aviso_archivo } : {}) }
  }
  if (nombre === 'juntar_copias') {
    if (!porJuntar.length) return { aviso: 'No hay copias con cambios pendientes de juntar en este chat.' }
    const repos = [...new Set(porJuntar.map(c => c.repo))]
    const resultados = await juntarCopias(lista(a.subtareas).map(Number))
    const verificacion = a.verificar?.trim() ? await Promise.all(repos.map(r => verificarEn(r, a.verificar.trim()))) : undefined
    guardar()
    return { resultados, ...(verificacion ? { verificacion } : {}), pendientes: porJuntar.map(c => c.rama) }
  }
  if (nombre === 'cerebro') return { web: urlWeb(), ...consultarCerebro(leerCerebro(), String(a.consulta ?? ''), a.area) }
  if (nombre === 'ranking') {
    const tabla = puntajes()
    return Object.entries(tabla)
      .filter(([cat]) => !a.categoria || cat === a.categoria)
      .map(([categoria, fila]) => ({
        categoria,
        trabajadores: Object.entries(fila)
          .map(([trabajador, c]) => ({ trabajador, media: Math.round((c.suma / c.n) * 10) / 10, n: c.n, segundosMedios: Math.round(c.msTotal / c.n / 1000) }))
          .sort((x, y) => y.media - x.media),
      }))
  }
  if (nombre === 'modelos') {
    const catalogo = await leerCatalogoJefe()
    if (!catalogo) return { existe: false, aviso: 'Aún no hay catálogo: se genera al iniciar la sesión (puede tardar unos segundos).' }
    // Filtrar las filas equivale a consultar el catálogo: 'si' es capacidades[cap] === true y el agente no cambia.
    const modelos = filasModelos(catalogo, puntajes()).filter(f => (!a.agente || f.agente === a.agente) && (a.necesita ?? []).every(cap => f[cap] === 'si'))
    return { generado: catalogo.generado, fuentes: catalogo.fuentes, total: modelos.length, modelos }
  }
  return { error: `Herramienta desconocida: ${nombre}` }
}

// ---------- Protocolo MCP por stdio ----------
const enviar = m => process.stdout.write(JSON.stringify(m) + '\n')
async function atender(m) {
  if (m.id === undefined) return // notificaciones (initialized, cancelled…): nada que responder
  try {
    if (m.method === 'initialize')
      return enviar({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'centro-agentes', version: VERSION } } })
    if (m.method === 'ping') return enviar({ jsonrpc: '2.0', id: m.id, result: {} })
    if (m.method === 'tools/list') return enviar({ jsonrpc: '2.0', id: m.id, result: { tools: ES_TRABAJADOR ? HERRAMIENTAS_AGENTE : HERRAMIENTAS } })
    if (m.method === 'tools/call') {
      let r = await llamar(m.params?.name, m.params?.arguments ?? {})
      if (avisosWeb.length && r && typeof r === 'object' && !Array.isArray(r)) r = { ...r, avisos_web: avisosWeb.splice(0) }
      return enviar({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 1) }], isError: !!r?.error } })
    }
    enviar({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Método no soportado: ${m.method}` } })
  } catch (e) {
    enviar({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `Error del centro: ${String(e?.stack ?? e)}` }], isError: true } })
  }
}

let resto = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', trozo => {
  resto += trozo
  let i
  while ((i = resto.indexOf('\n')) >= 0) {
    const linea = resto.slice(0, i).trim()
    resto = resto.slice(i + 1)
    if (!linea) continue
    let m
    try {
      m = JSON.parse(linea)
    } catch {
      continue
    }
    void atender(m)
  }
})
// Al cerrarse el cliente se guarda lo último antes de salir (la escritura normal espera medio segundo).
process.stdin.on('end', () => {
  guardarYa()
  process.exit(0)
})
