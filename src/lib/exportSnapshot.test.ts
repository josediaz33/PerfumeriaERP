import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../db/db'
import { buildSnapshot, downloadSnapshot, type EncodedBlob } from './exportSnapshot'

const IMAGE_BYTES = new Uint8Array(100_000).map((_, i) => i % 256)

// Carga al menos una fila en cada tabla, para que ninguna quede sin probar
async function seed() {
  for (const table of db.tables) {
    if (table.name === 'images') {
      await table.add({ id: 'img-1', blob: new Blob([IMAGE_BYTES], { type: 'image/png' }), mime: 'image/png', createdAt: '2026-01-01' })
    } else if (table.name === 'categories') {
      await table.add({ id: 'masculino', name: 'Masculino', type: 'gender', sortOrder: 1 })
    } else if (table.name === 'products') {
      await table.add({ name: 'A', brand: 'B', price3ML: 1, price5ML: 2, price10ML: 3, price30ML: 4, stockSealed: 2, stockOpenML: 56, catalogVisible: false, categoryIds: ['masculino'], imageIds: ['img-1'] })
    } else if (table.name === 'localOrders') {
      await table.add({ customerName: 'C', status: 'pending', advancePayments: [{ amount: 1000, accountId: 1 }] })
    } else {
      await table.add({ note: table.name })
    }
  }
}

async function dump() {
  const rows = await Promise.all(db.tables.map(async t => [t.name, await t.toArray()] as const))
  return JSON.stringify(rows)
}

beforeEach(async () => {
  await db.delete()
  await db.open()
  await seed()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// Dexie guarda una referencia a IDBDatabase.transaction al abrir: el espía va antes de reabrir
async function spyTransactions() {
  db.close()
  const spy = vi.spyOn(IDBDatabase.prototype, 'transaction')
  await db.open()
  spy.mockClear()
  return spy
}

describe('buildSnapshot: solo lectura', () => {
  it('no escribe en Dexie ni abre transacciones de escritura', async () => {
    const before = await dump()
    const transaction = await spyTransactions()
    const writes = [
      vi.spyOn(IDBObjectStore.prototype, 'add'),
      vi.spyOn(IDBObjectStore.prototype, 'put'),
      vi.spyOn(IDBObjectStore.prototype, 'delete'),
      vi.spyOn(IDBObjectStore.prototype, 'clear'),
      vi.spyOn(IDBCursor.prototype, 'update'),
      vi.spyOn(IDBCursor.prototype, 'delete'),
    ]

    await buildSnapshot()

    for (const spy of writes) expect(spy).not.toHaveBeenCalled()
    expect(transaction).toHaveBeenCalled()
    for (const [, mode] of transaction.mock.calls) expect(mode).toBe('readonly')
    expect(await dump()).toBe(before)
  })

  it('descargar el archivo tampoco escribe', async () => {
    const before = await dump()
    const link = { href: '', download: '', click: vi.fn() }
    vi.stubGlobal('document', { createElement: () => link })
    const transaction = await spyTransactions()

    await downloadSnapshot()

    expect(link.click).toHaveBeenCalledOnce()
    expect(link.download).toMatch(/^snapshot-\d{8}\.json$/)
    for (const [, mode] of transaction.mock.calls) expect(mode).toBe('readonly')
    expect(await dump()).toBe(before)
  })

  it('los espías detectan una escritura real (control del test anterior)', async () => {
    const transaction = await spyTransactions()
    const add = vi.spyOn(IDBObjectStore.prototype, 'add')
    await db.config.add({ key: 'k', value: 'v' })
    expect(add).toHaveBeenCalled()
    expect(transaction.mock.calls.some(([, mode]) => mode === 'readwrite')).toBe(true)
  })
})

describe('buildSnapshot: contenido', () => {
  it('no exporta credenciales y lo declara', async () => {
    await db.config.bulkAdd([{ key: 'github_token', value: 'secreto-1' }, { key: 'pin_code', value: 'secreto-2' }])
    const snapshot = await buildSnapshot()

    expect(JSON.stringify(snapshot)).not.toContain('secreto-')
    expect(snapshot.redacted.sort()).toEqual(['config.github_token', 'config.pin_code'])
    expect(snapshot.counts.config).toBe(snapshot.tables.config.length)
    expect(await db.config.where('key').equals('pin_code').count()).toBe(1)
  })

  it('registra los NaN que JSON escribiría como null', async () => {
    const id = await db.sales.add({ accountId: NaN } as never)
    const snapshot = await buildSnapshot()

    const index = (snapshot.tables.sales as { id: number }[]).findIndex(s => s.id === id)
    expect(snapshot.nonFinite).toEqual([`sales[${index}].accountId = NaN`])
  })

  it('incluye todas las tablas, metadatos y conteos', async () => {
    const snapshot = await buildSnapshot()
    const names = db.tables.map(t => t.name).sort()

    expect(snapshot.schemaVersion).toBe(db.verno)
    expect(new Date(snapshot.exportedAt).toISOString()).toBe(snapshot.exportedAt)
    expect(Object.keys(snapshot.tables).sort()).toEqual(names)
    for (const name of names) {
      expect(snapshot.counts[name]).toBe(1)
      expect(snapshot.tables[name]).toHaveLength(1)
    }
  })

  it('conserva el detalle de cada fila y las imágenes en base64 tras pasar por JSON', async () => {
    const snapshot = JSON.parse(JSON.stringify(await buildSnapshot()))

    for (const name of Object.keys(snapshot.tables)) {
      if (name === 'images') continue
      expect(snapshot.tables[name]).toEqual(await db.table(name).toArray())
    }
    const blob: EncodedBlob = snapshot.tables.images[0].blob
    expect(blob.type).toBe('image/png')
    expect(Buffer.from(blob.base64, 'base64').equals(Buffer.from(IMAGE_BYTES))).toBe(true)
  })
})
