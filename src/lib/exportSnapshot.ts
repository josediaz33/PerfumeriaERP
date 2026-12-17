// Snapshot completo de la base local, para la migración al ERP nuevo (WP-D01).
// SOLO LECTURA: todo se lee dentro de una transacción 'r', en la que IndexedDB rechaza escrituras.
import type { Dexie } from 'dexie'
import { db as appDb } from '../db/db'
import { today } from './format'

export interface Snapshot {
  schemaVersion: number
  exportedAt: string
  counts: Record<string, number>
  tables: Record<string, unknown[]>
  redacted: string[]    // credenciales presentes en la base que no se exportan
  nonFinite: string[]   // NaN / Infinity: JSON los escribe como null, acá queda registrado cuál era
}

// Claves de 'config' que son credenciales, no datos del negocio
const SECRET_CONFIG_KEYS = ['github_token', 'pin_code']

export interface EncodedBlob {
  type: string    // MIME
  base64: string
}

async function encodeBlob(blob: Blob): Promise<EncodedBlob> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  // De a tramos: pasar todos los bytes juntos desborda la pila con imágenes grandes
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return { type: blob.type, base64: btoa(binary) }
}

// JSON no puede representar un Blob (quedaría {}), así que se reemplaza por su base64
async function encodeValue(value: unknown, path: string, nonFinite: string[]): Promise<unknown> {
  if (value instanceof Blob) return encodeBlob(value)
  if (typeof value === 'number' && !Number.isFinite(value)) nonFinite.push(`${path} = ${value}`)
  if (Array.isArray(value)) return Promise.all(value.map((v, i) => encodeValue(v, `${path}[${i}]`, nonFinite)))
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = await Promise.all(
      Object.entries(value).map(async ([key, v]) => [key, await encodeValue(v, `${path}.${key}`, nonFinite)] as const),
    )
    return Object.fromEntries(entries)
  }
  return value
}

export async function buildSnapshot(db: Dexie = appDb): Promise<Snapshot> {
  const tables: Record<string, unknown[]> = {}
  const counts: Record<string, number> = {}

  // Una sola transacción: foto consistente de todas las tablas, incluidas las que se agreguen
  await db.transaction('r', db.tables, async () => {
    for (const table of db.tables) {
      tables[table.name] = await table.toArray()
      counts[table.name] = await table.count()
    }
  })

  const redacted: string[] = []
  if (tables.config) {
    tables.config = (tables.config as { key: string }[]).filter(row => {
      if (!SECRET_CONFIG_KEYS.includes(row.key)) return true
      redacted.push(`config.${row.key}`)
      return false
    })
    counts.config = tables.config.length
  }

  // La conversión de Blobs va fuera: esperar algo ajeno a Dexie cerraría la transacción
  const nonFinite: string[] = []
  for (const name of Object.keys(tables)) {
    tables[name] = (await encodeValue(tables[name], name, nonFinite)) as unknown[]
  }

  return { schemaVersion: db.verno, exportedAt: new Date().toISOString(), counts, tables, redacted, nonFinite }
}

export async function downloadSnapshot(): Promise<Snapshot> {
  const snapshot = await buildSnapshot()
  const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot)], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = `snapshot-${today().replaceAll('-', '')}.json`
  a.click()
  // Revocar enseguida puede cancelar la descarga de archivos grandes en algunos navegadores
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return snapshot
}
