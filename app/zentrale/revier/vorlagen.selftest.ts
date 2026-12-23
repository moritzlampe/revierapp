import assert from 'node:assert/strict'
import { ergebnisText, namensEinwand, namensVorbelegung, speichereVorlagen, vorlagenAus } from './vorlagen.ts'

// --- Was übernommen wird ----------------------------------------------------
{
  const [v] = vorlagenAus(
    [{ id: 't', name: 'Nord', hunt_drive_stands: [{ map_object_id: 'a' }, { map_object_id: 'weg' }, { map_object_id: null }] }],
    new Set(['a', 'b']),
  )
  assert.deepEqual(v, { treibenId: 't', treibenName: 'Nord', staende: ['a'], fest: 2 })
}

// --- Namen ------------------------------------------------------------------
assert.equal(namensVorbelegung('Treiben 1'), '')
assert.equal(namensVorbelegung('Treiben 12 '), '')
assert.equal(namensVorbelegung('Treiben Nord'), 'Treiben Nord')
assert.equal(namensVorbelegung('1. Treiben 2'), '1. Treiben 2')
{
  const g = [{ id: 'g', name: 'Nord', staende: [] }]
  assert.match(namensEinwand('', g) ?? '', /Namen eingeben/)
  assert.match(namensEinwand('Nord', g) ?? '', /schon eine Gruppe/)
  assert.match(namensEinwand('Süd', g, ['Süd']) ?? '', /zweimal/)
  assert.equal(namensEinwand('nord', g, ['Süd']), null) // zeichengenau wie der Constraint
}

// --- Schreiben gegen eine Attrappe ------------------------------------------
type Stoerung = { gruppe?: 'fehler' | 'verloren' | 'wiederholt'; staende?: 'fehler' | 'verloren'; lesen?: 'fehler'; fremdeAenderung?: (g: Gruppe) => void }
type Gruppe = { id: string; name: string; staende: string[] }

/** Kleinste Attrappe mit den Regeln aus 112: Name eindeutig, Stände alles oder nichts, nur an vorhandene Gruppen. */
function attrappe(db: Gruppe[], stoerung: Stoerung = {}) {
  const netz = { data: null, error: { message: 'Failed to fetch', code: '' } }
  const dup = { data: null, error: { message: 'dup', code: '23505' } }
  return {
    from: (tabelle: string) => ({
      insert: (w: { id: string; name: string } | { gruppe_id: string; map_object_id: string }[]) => ({
        select: async () => {
          if (tabelle === 'standgruppen' && !Array.isArray(w)) {
            if (stoerung.gruppe === 'fehler') return netz
            if (db.some((g) => g.name === w.name)) return dup
            db.push({ id: w.id, name: w.name, staende: [] })
            if (stoerung.gruppe === 'wiederholt') return dup
            return stoerung.gruppe === 'verloren' ? netz : { data: [{ id: w.id }], error: null }
          }
          const zeilen = w as { gruppe_id: string; map_object_id: string }[]
          if (stoerung.staende === 'fehler') return netz
          const g = db.find((x) => x.id === zeilen[0].gruppe_id)
          if (!g) return { data: null, error: { message: 'Stand gehoert nicht', code: '42501' } }
          g.staende.push(...zeilen.map((z) => z.map_object_id))
          return stoerung.staende === 'verloren' ? netz : { data: zeilen, error: null }
        },
      }),
      select: () => ({
        in: async (_: string, ids: string[]) => {
          if (stoerung.fremdeAenderung) db.forEach(stoerung.fremdeAenderung)
          return stoerung.lesen
            ? netz
            : {
                data: db
                  .filter((g) => ids.includes(g.id))
                  .map((g) => ({ id: g.id, standgruppen_staende: g.staende.map((map_object_id) => ({ map_object_id })) })),
                error: null,
              }
        },
      }),
    }),
  } as never
}
const zwei = [
  { name: 'Nord', staende: ['a', 'b'] },
  { name: 'Süd', staende: ['c'] },
]
const fremd = (): Gruppe => ({ id: 'fremd', name: 'Nord', staende: [] })
async function erwarte(db: Gruppe[], s: Stoerung, soll: string[]) {
  assert.deepEqual(await speichereVorlagen(attrappe(db, s), 'r', zwei), soll)
  return db
}

{
  const db = await erwarte([], {}, ['gespeichert', 'gespeichert'])
  assert.deepEqual(db.map((g) => g.staende), [['a', 'b'], ['c']])
  // Zweiter Versuch legt nichts doppelt an und ändert nichts.
  await erwarte(db, {}, ['vergeben', 'vergeben'])
  assert.deepEqual(db.map((g) => g.staende), [['a', 'b'], ['c']])
}
// Name inzwischen vergeben: der zweite kommt trotzdem an, die fremde Gruppe bleibt leer.
assert.deepEqual((await erwarte([fremd()], {}, ['vergeben', 'gespeichert']))[0], fremd())
await erwarte([], { gruppe: 'fehler' }, ['fehlt', 'fehlt'])
await erwarte([], { gruppe: 'verloren' }, ['gespeichert', 'gespeichert'])
// Der Browser wiederholt das POST: 23505 an der eigenen Zeile ist kein „vergeben".
await erwarte([], { gruppe: 'wiederholt' }, ['gespeichert', 'gespeichert'])
await erwarte([], { staende: 'fehler' }, ['leer', 'leer'])
await erwarte([], { staende: 'verloren' }, ['gespeichert', 'gespeichert'])
// Zweites Fenster ändert die Gruppe vor dem Nachlesen: gleiche Anzahl ist nicht gleiche Menge.
await erwarte([], { fremdeAenderung: (g) => g.staende.splice(-1, 1, 'x') }, ['anders', 'anders'])
await erwarte([], { fremdeAenderung: (g) => g.name === 'Nord' && g.staende.pop() }, ['anders', 'gespeichert'])
assert.doesNotMatch(ergebnisText('anders', 2), /löschen/)
await erwarte([], { lesen: 'fehler' }, ['unklar', 'unklar'])

assert.equal(ergebnisText('gespeichert', 1), 'gespeichert, 1 Stand')
assert.equal(ergebnisText('gespeichert', 27), 'gespeichert, 27 Stände')

console.log('vorlagen: Selbsttest gruen')
