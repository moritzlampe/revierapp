// Gegenprobe fuer das Verteilen der Schuetzen (Portal P2a, Bauplan Verteilen V2.2).
//
//   node --experimental-strip-types "app/zentrale/jagden/[id]/verteilen.selftest.ts"
//
// Laeuft ohne Ausgabe durch, wenn alles stimmt; wirft sonst.
// Teil 1 sind die 17 Faelle aus quickhunt-native
// `src/lib/hunt/__tests__/assignment.test.ts` (Stand 71c36f2) — Faelle und
// Zusicherungen wie dort, nur ohne `coord` (s. Kopf von verteilen.ts).
import assert from 'node:assert/strict'
import {
  adhocPunkte,
  angebote,
  antwortText,
  baueMatrix,
  listeLeerText,
  namePasst,
  schuetzenFiltern,
  bild,
  buildHuntSeating,
  entfernenAngebot,
  effectiveStand,
  gleichesBild,
  JAGDWEIT,
  kartenNamen,
  leerenText,
  naechsterStand,
  personGrund,
  standGrund,
  standLabels,
  standprobleme,
  sperreUngewiss,
  toDriveStand,
  umsetzFehler,
  UmsetzenUnbestaetigt,
  besetzungVorschlagen,
  nochGleich,
  geltendeSpalte,
  planwechsel,
  standAufnehmbar,
  treibenInKraft,
  zuweisbar,
  ZIEL_RADIUS_PX,
  type DriveRow,
  type DriveStand,
  type HuntDrive,
  type SeatRow,
  type VerteilenDaten,
} from './verteilen.ts'

// ===========================================================================
// Teil 1 — die 17 Faelle der App
// ===========================================================================

const stand = (over: Partial<DriveStand> & { standId: string }): DriveStand => ({
  id: `row-${over.standId}`,
  kind: 'fixed',
  participantId: null,
  name: over.standId,
  ...over,
})

const drive = (stands: DriveStand[]): HuntDrive => ({
  id: 'd1',
  name: 'Treiben 1',
  sequence: 1,
  status: 'active',
  stands,
})

const assignedSeat = (id: string, userId: string, seatId: string, name: string): SeatRow => ({
  id,
  user_id: userId,
  seat_id: seatId,
  seat_type: 'assigned',
  seat_name: null,
  position_lat: null,
  position_lng: null,
  map_objects: { name },
})

const adhocSeat = (id: string, userId: string | null, name: string): SeatRow => ({
  id,
  user_id: userId,
  seat_id: null,
  seat_type: 'adhoc',
  seat_name: name,
  position_lat: 53.1,
  position_lng: 10.5,
  map_objects: null,
})

const PARTICIPANTS = [
  { participantId: 'p-heinrich', userId: 'u-heinrich' },
  { participantId: 'p-moritz', userId: 'u-moritz' },
  { participantId: 'p-gast', userId: null },
]

const NAMES: Record<string, string> = { 'p-heinrich': 'Heinrich', 'p-moritz': 'Moritz' }
const nameOf = (participantId: string) => NAMES[participantId]

// --- buildHuntSeating (3) ---
{
  const seating = buildHuntSeating([assignedSeat('s1', 'u-heinrich', 'mo-nord', 'Kanzel Nord')], PARTICIPANTS)
  assert.deepEqual(seating.get('p-heinrich'), { standId: 'mo-nord', kind: 'fixed', name: 'Kanzel Nord' })
}
{
  const seating = buildHuntSeating([adhocSeat('s2', 'u-moritz', 'Bruch Süd')], PARTICIPANTS)
  assert.deepEqual(seating.get('p-moritz'), { standId: 's2', kind: 'adhoc', name: 'Bruch Süd' })
}
{
  const seating = buildHuntSeating(
    [assignedSeat('s1', 'u-fremd', 'mo-nord', 'Kanzel Nord'), { ...adhocSeat('s3', 'u-moritz', 'Frei'), seat_type: 'free_pos' }],
    PARTICIPANTS,
  )
  assert.equal(seating.size, 0, 'skips rows whose user is no participant, and free_pos rows')
}

// --- effectiveStand (6) ---
{
  const seating = buildHuntSeating([assignedSeat('s1', 'u-heinrich', 'mo-nord', 'Kanzel Nord')], PARTICIPANTS)

  const active1 = drive([stand({ standId: 'mo-sued', name: 'Kanzel Süd', participantId: 'p-heinrich' })])
  assert.deepEqual(effectiveStand('p-heinrich', active1, seating), { standId: 'mo-sued', kind: 'fixed', name: 'Kanzel Süd' })

  const active2 = drive([stand({ standId: 'mo-sued' })])
  assert.equal(effectiveStand('p-heinrich', active2, seating)?.standId, 'mo-nord', 'falls back when the drive leaves him unseated')

  assert.equal(effectiveStand('p-heinrich', null, seating)?.standId, 'mo-nord', 'falls back when no drive runs')

  const active3 = drive([stand({ standId: 'seat-adhoc', name: 'Bruch Süd', participantId: 'p-heinrich' })])
  const e = effectiveStand('p-heinrich', active3, seating)
  assert.equal(e?.standId, 'seat-adhoc')
  assert.equal(e?.name, 'Bruch Süd')

  assert.equal(effectiveStand('p-moritz', null, seating), null)
  assert.equal(effectiveStand(null, drive([]), seating), null)

  const active4 = drive([stand({ standId: 'mo-sued', participantId: null })])
  assert.equal(effectiveStand('p-moritz', active4, new Map()), null, 'null once the participant left')
}

// --- standLabels (8) ---
{
  const seating = buildHuntSeating(
    [assignedSeat('s1', 'u-heinrich', 'mo-nord', 'Kanzel Nord'), adhocSeat('s2', 'u-moritz', 'Bruch Süd')],
    PARTICIPANTS,
  )

  assert.deepEqual(standLabels(null, seating, nameOf), { 'mo-nord': 'Heinrich', s2: 'Moritz' })

  {
    const labels = standLabels(drive([stand({ standId: 'mo-sued', participantId: 'p-heinrich' })]), seating, nameOf)
    assert.equal(labels['mo-sued'], 'Heinrich')
    assert.equal(labels['mo-nord'], undefined, 'the old hunt stand goes quiet')
    assert.equal(labels.s2, 'Moritz')
  }
  {
    const labels = standLabels(drive([stand({ standId: 's2', name: 'Bruch Süd', participantId: 'p-heinrich' })]), seating, nameOf)
    assert.equal(labels.s2, 'Heinrich')
    assert.equal(labels['mo-nord'], undefined)
  }
  assert.equal(standLabels(drive([stand({ standId: 'mo-nord' })]), seating, nameOf)['mo-nord'], 'Heinrich')

  {
    const planning = drive([stand({ standId: 'mo-sued', participantId: 'p-heinrich' })])
    assert.equal(standLabels(null, seating, nameOf, planning)['mo-sued'], 'Heinrich')
  }
  {
    const planning = drive([stand({ standId: 'mo-sued', participantId: 'p-heinrich' })])
    const labels = standLabels(null, seating, nameOf, planning)
    assert.equal(labels['mo-nord'], undefined, 'denselben Menschen nicht zweimal')
    assert.equal(labels.s2, 'Moritz')
  }
  {
    const planning = drive([stand({ standId: 'mo-sued', participantId: null })])
    assert.equal(standLabels(null, seating, nameOf, planning)['mo-sued'], undefined)
  }
  {
    const active = drive([stand({ standId: 'mo-nord', participantId: 'p-heinrich' })])
    const planning = drive([stand({ standId: 'mo-sued', participantId: 'p-moritz' })])
    const labels = standLabels(active, seating, nameOf, planning)
    assert.equal(labels['mo-nord'], 'Heinrich')
    assert.equal(labels['mo-sued'], 'Moritz')
  }
}

// --- toDriveStand: ein Schluesselraum fuer beide Spalten ---
assert.deepEqual(
  toDriveStand({ id: 'r', map_object_id: 'mo', seat_assignment_id: null, participant_id: 'p', map_objects: null, hunt_seat_assignments: null }),
  { id: 'r', standId: 'mo', kind: 'fixed', participantId: 'p', name: 'Stand' },
  'Embed null (Papierkorb) heisst in der App "Stand"',
)
assert.equal(
  toDriveStand({ id: 'r', map_object_id: null, seat_assignment_id: 'sa', participant_id: null, map_objects: null, hunt_seat_assignments: { seat_name: 'Bruch' } })?.standId,
  'sa',
)

// ===========================================================================
// Teil 2 — Matrix, Bindung, Rueckfall, Angebote
// ===========================================================================

const objekt = (id: string) => ({ id, name: id })

const zeile = (id: string, moId: string, pid: string | null, name = moId): DriveRow['hunt_drive_stands'][number] => ({
  id,
  map_object_id: moId,
  seat_assignment_id: null,
  participant_id: pid,
  map_objects: { name },
  hunt_seat_assignments: null,
})

/**
 * Grundaufstellung: A (Heinrich) jagdweit auf K1, B (Moritz) jagdweit auf K2,
 * G Gast ohne Konto, T Treiber. Treiben 1 setzt B auf K1 (B4: A erbt K1, die
 * App gibt K1 aber B), Treiben 2 hat K3 frei.
 */
const basis = (): VerteilenDaten => ({
  teilnehmer: [
    { id: 'pA', user_id: 'uA', role: 'schuetze', status: 'joined', entfernt_am: null },
    { id: 'pB', user_id: 'uB', role: 'jagdleiter', status: 'joined', entfernt_am: null },
    { id: 'pG', user_id: null, role: 'schuetze', status: 'invited', entfernt_am: null },
    { id: 'pT', user_id: 'uT', role: 'treiber', status: 'joined', entfernt_am: null },
  ],
  namen: new Map([
    ['pA', 'Anna'],
    ['pB', 'Bernd'],
    ['pG', 'Gast'],
    ['pT', 'Theo'],
  ]),
  sitze: [assignedSeat('sA', 'uA', 'K1', 'K1'), assignedSeat('sB', 'uB', 'K2', 'K2')],
  treiben: [
    { id: 't1', name: 'Treiben 1', sequence: 1, status: 'pending', hunt_drive_stands: [zeile('r1', 'K1', 'pB'), zeile('r2', 'K3', null)] },
    { id: 't2', name: 'Treiben 2', sequence: 2, status: 'pending', hunt_drive_stands: [zeile('r3', 'K3', null)] },
  ],
  objekte: ['K1', 'K2', 'K3', 'K4'].map(objekt),
  pruefung: new Map(),
})

// --- Matrix: Zeilen, Sortierung, Spalten ---
{
  const m = baueMatrix(basis())
  assert.deepEqual(m.zeilen.map((z) => z.name), ['Anna', 'Bernd', 'Gast', 'Theo'], 'Treiber unter den Schuetzen')
  assert.deepEqual(m.spalten.map((s) => s.schluessel), [JAGDWEIT, 't1', 't2'])
  assert.equal(m.laeuft, null)
  assert.ok(m.spalten.every((s) => s.schreibbar))
  assert.equal(m.ausgeschiedene.length, 0)

  const anna = m.zeilen[0]
  assert.equal(anna.zellen[JAGDWEIT].direkt?.stand?.standId, 'K1')
  // B4: Anna erbt K1 in Treiben 1, die App gibt K1 dort aber Bernd → rot.
  assert.equal(anna.zellen.t1.direkt, null)
  assert.equal(anna.zellen.t1.geerbt?.stand.standId, 'K1')
  assert.equal(anna.zellen.t1.geerbt?.belegtVon, 'Bernd', 'B4: zwei Schuetzen, ein Stand')
  assert.equal(anna.zellen.t1.geerbt?.ausserhalb, false)
  // Treiben 2 hat K1 nicht in der Standmenge → gelb, nicht rot.
  assert.equal(anna.zellen.t2.geerbt?.belegtVon, null)
  assert.equal(anna.zellen.t2.geerbt?.ausserhalb, true)

  const bernd = m.zeilen[1]
  assert.equal(bernd.zellen.t1.direkt?.stand?.standId, 'K1')
  assert.equal(bernd.zellen.t2.geerbt?.stand.standId, 'K2', 'erbt seinen jagdweiten Stand')

  // Zaehler: jagdweit sind K3, K4 frei; ohne Stand Gast und Theo.
  const [jw, t1, t2] = m.spalten
  assert.equal(jw.frei, 2)
  assert.equal(jw.ohneStand, 2)
  // Treiben 1: K1 (Bernd direkt) belegt, K3 frei. Ohne Stand: Gast, Theo — Anna erbt K1.
  assert.equal(t1.frei, 1)
  assert.equal(t1.ohneStand, 2)
  assert.equal(t2.frei, 1)
}

// --- "frei" aus der effektiven Belegung: wer jagdweit dort steht, belegt (E4) ---
{
  const d = basis()
  d.treiben[1].hunt_drive_stands.push(zeile('r4', 'K2', null))
  const t2 = baueMatrix(d).spalten[2]
  assert.equal(t2.frei, 1, 'K2 traegt in der App Bernd, obwohl die Standzeile leer ist')
}

// --- laufendes Treiben: ganze Matrix read-only (B9) ---
{
  const d = basis()
  d.treiben[1].status = 'active'
  const m = baueMatrix(d)
  assert.equal(m.laeuft, 'Treiben 2')
  assert.ok(m.spalten.every((s) => !s.schreibbar), 'auch jagdweit und das geplante Treiben')
}
{
  const d = basis()
  d.treiben[0].status = 'completed'
  const m = baueMatrix(d)
  assert.equal(m.laeuft, null)
  assert.deepEqual(m.spalten.map((s) => s.schreibbar), [true, false, true], 'beendetes Treiben read-only')
}

// --- gesperrt, unbekannt, geerbt gesperrt (E4, E6) ---
{
  const d = basis()
  d.pruefung = new Map([['K1', { status: 'gesperrt', checked_at: '2026-10-01', pruefer: 'X' }]])
  const anna = baueMatrix(d).zeilen[0]
  assert.equal(anna.zellen[JAGDWEIT].direkt?.sperre, 'gesperrt')
  assert.equal(anna.zellen.t2.geerbt?.sperre, 'gesperrt', 'auch geerbt rot gesperrt')
  d.pruefung = null
  assert.equal(baueMatrix(d).zeilen[0].zellen[JAGDWEIT].direkt?.sperre, 'unbekannt', 'Ladefehler ist nie offen')
}

// --- nicht verfuegbar (B6, B13) ---
{
  const d = basis()
  d.objekte = d.objekte.filter((o) => o.id !== 'K1') // K1 im Papierkorb oder fremd
  const m = baueMatrix(d)
  assert.equal(m.zeilen[0].zellen[JAGDWEIT].direkt?.verfuegbar, false)
  assert.equal(m.zeilen[1].zellen.t1.direkt?.verfuegbar, false)
  assert.equal(m.spalten[1].frei, 1, 'K1 zaehlt nie als frei')
  // Auch geerbt: Anna erbt K1 in Treiben 2 — die Zelle sagt "nicht verfuegbar" (Codex A2).
  assert.equal(m.zeilen[0].zellen.t2.geerbt?.verfuegbar, false)
  assert.equal(baueMatrix(basis()).zeilen[0].zellen.t2.geerbt?.verfuegbar, true)
  assert.ok(!angebote(d, 't1', 'pA').some((a) => a.standId === 'K1'), 'nicht angeboten')
  assert.ok(!angebote(d, JAGDWEIT, 'pA').some((a) => a.standId === 'K1'))
}
{
  // assigned ohne seat_id: die App zeigt nichts, das Portal "nicht verfuegbar" mit "leeren".
  const d = basis()
  d.sitze[0] = { ...d.sitze[0], seat_id: null, map_objects: null }
  const c = baueMatrix(d).zeilen[0].zellen[JAGDWEIT]
  assert.equal(c.direkt?.stand, null)
  assert.equal(c.direkt?.verfuegbar, false)
  assert.equal(baueMatrix(d).zeilen[0].zellen.t1.geerbt, null, 'kein Rueckfall, wie in der App')
}
{
  // Ad-hoc-Sitz im Treiben: gueltig nur als adhoc dieser Jagd mit Position, ohne seat_id.
  const d = basis()
  d.sitze.push(adhocSeat('sx', null, 'Bruch'))
  d.treiben[1].hunt_drive_stands.push({
    id: 'r5', map_object_id: null, seat_assignment_id: 'sx', participant_id: 'pG',
    map_objects: null, hunt_seat_assignments: { seat_name: 'Bruch' },
  })
  assert.equal(baueMatrix(d).zeilen[2].zellen.t2.direkt?.verfuegbar, true)
  d.sitze[2] = { ...d.sitze[2], seat_type: 'assigned' }
  assert.equal(baueMatrix(d).zeilen[2].zellen.t2.direkt?.verfuegbar, false, 'assigned als Sitzreferenz ist ungueltig')
  d.sitze.pop()
  assert.equal(baueMatrix(d).zeilen[2].zellen.t2.direkt?.verfuegbar, false, 'Sitz einer fremden Jagd')
}

// --- ausgeschieden mit Zuweisung (B11, E5) ---
{
  const d = basis()
  d.teilnehmer[0] = { ...d.teilnehmer[0], status: 'left', entfernt_am: '2026-10-20' }
  const m = baueMatrix(d)
  assert.ok(!m.zeilen.some((z) => z.teilnahmeId === 'pA'))
  assert.deepEqual(m.ausgeschiedene.map((z) => z.name), ['Anna'])
  // Sie haelt K1 jagdweit weiter: der Stand ist nicht frei, und wer ihn will, verdraengt sie.
  assert.equal(m.spalten[0].frei, 2)
  assert.equal(angebote(d, JAGDWEIT, 'pT').find((a) => a.standId === 'K1')?.inhaber?.name, 'Anna')
  const b = bild(d, JAGDWEIT, 'pT', 'K1')
  assert.match(b?.frage ?? '', /Anna hat dann keinen jagdweiten Stand/)
  // Ohne Zuweisung taucht ein Ausgeschiedener nicht auf.
  d.sitze = d.sitze.filter((s) => s.user_id !== 'uA')
  assert.equal(baueMatrix(d).ausgeschiedene.length, 0)
}

// --- Angebote ---
{
  const d = basis()
  const jw = angebote(d, JAGDWEIT, 'pT')
  assert.deepEqual(jw.map((a) => a.standId), ['K1', 'K2', 'K3', 'K4'])
  assert.equal(jw.find((a) => a.standId === 'K3')?.zeileId, null, 'Sitzzeile fehlt — E2 legt sie an')
  assert.equal(jw.find((a) => a.standId === 'K1')?.zeileId, 'sA')

  const t1 = angebote(d, 't1', 'pT')
  assert.deepEqual(t1.map((a) => a.standId), ['K1', 'K3'], 'nur die Standmenge')
  assert.equal(t1.find((a) => a.standId === 'K1')?.inhaber?.name, 'Bernd')
  // K3 in Treiben 1 erbt niemand; K1 erbt Anna nicht, weil Bernd ihn direkt haelt — aber sie steht jagdweit dort.
  const d2 = basis()
  d2.treiben[0].hunt_drive_stands[0].participant_id = null
  assert.equal(angebote(d2, 't1', 'pT').find((a) => a.standId === 'K1')?.erbtHier, 'Anna', 'B4-Hinweis')
  assert.equal(angebote(d2, 't1', 'pA').find((a) => a.standId === 'K1')?.erbtHier, 'Anna')
}

// --- Bild und Rueckfrage (E3) ---
{
  const d = basis()
  // Theo auf K1 in Treiben 1: verdraengt Bernd, der auf K2 (jagdweit) zurueckfaellt.
  const b = bild(d, 't1', 'pT', 'K1')
  assert.equal(b?.verdraengt?.name, 'Bernd')
  assert.equal(b?.frage, 'Bernd fällt in Treiben 1 auf den jagdweiten Stand K2 zurück.')

  // Faellt er auf einen Stand, den das Treiben einem anderen gibt → "dort steht dann auch".
  const d2 = basis()
  d2.treiben[0].hunt_drive_stands.push(zeile('r6', 'K2', 'pT'))
  assert.equal(
    bild(d2, 't1', 'pA', 'K1')?.frage,
    'Bernd fällt in Treiben 1 auf den jagdweiten Stand K2 zurück — dort steht dann auch Theo.',
  )

  // Gesperrter Rueckfallstand wird genannt.
  const d3 = basis()
  d3.pruefung = new Map([['K2', { status: 'gesperrt', checked_at: '2026-10-01', pruefer: null }]])
  assert.match(bild(d3, 't1', 'pT', 'K1')?.frage ?? '', /K2 ist gesperrt\.$/)

  // Ein Gast hat nie einen jagdweiten Rueckfall.
  const d4 = basis()
  d4.treiben[1].hunt_drive_stands[0].participant_id = 'pG'
  assert.equal(bild(d4, 't2', 'pT', 'K3')?.frage, 'Gast hat in Treiben 2 dann keinen Stand.')

  // Freier Stand, eigener Stand: keine Rueckfrage.
  assert.equal(bild(d, 't1', 'pT', 'K3')?.frage, null)
  assert.equal(bild(d, 't1', 'pB', 'K1')?.verdraengt, null, 'wer schon dort steht, verdraengt sich nicht')

  // Jagdweit: Gast ist kein Empfaenger (B1), ein Abgesagter auch nicht (Codex R3-7).
  assert.equal(bild(d, JAGDWEIT, 'pG', 'K3')?.empfaengerZuweisbar, false)
  assert.equal(bild(d, 't2', 'pG', 'K3')?.empfaengerZuweisbar, true, 'je Treiben schon')
  const d5 = basis()
  d5.teilnehmer[3] = { ...d5.teilnehmer[3], status: 'declined' }
  assert.equal(bild(d5, 't2', 'pT', 'K3')?.empfaengerZuweisbar, false)

  // Leeren nennt den Rueckfall; Bernd faellt auf K2.
  assert.equal(leerenText(d, 't1', 'pB'), 'Treiben-Zuweisung entfernen — fällt auf K2 (jagdweit) zurück')
  assert.equal(bild(d, 't1', 'pB', null)?.zeileId, 'r1')
  assert.equal(bild(d, 't1', 'pA', null), null, 'eine geerbte Zelle hat nichts zu leeren (E5)')
}

// --- gleichesBild: E10 ---
{
  const vorher = bild(basis(), 't1', 'pT', 'K1')
  // Unveraendert → gleich.
  assert.ok(gleichesBild(vorher, bild(basis(), 't1', 'pT', 'K1')))
  // Inhaber gewechselt → abweichend.
  const d = basis()
  d.treiben[0].hunt_drive_stands[0].participant_id = 'pA'
  assert.ok(!gleichesBild(vorher, bild(d, 't1', 'pT', 'K1')))
  // Rueckfall des Verdraengten gewechselt (Codex R3-2) → abweichend.
  const d2 = basis()
  d2.sitze[1] = assignedSeat('sB', 'uB', 'K4', 'K4')
  assert.ok(!gleichesBild(vorher, bild(d2, 't1', 'pT', 'K1')))
  // Sitzzeile inzwischen leer angelegt → gleich (E2).
  const jw = bild(basis(), JAGDWEIT, 'pT', 'K3')
  const d3 = basis()
  d3.sitze.push({ ...assignedSeat('neu', 'x', 'K3', 'K3'), user_id: null })
  assert.ok(gleichesBild(jw, bild(d3, JAGDWEIT, 'pT', 'K3')))
  // ... aber mit Person darauf nicht (Fable R3-6).
  d3.sitze[d3.sitze.length - 1].user_id = 'uA'
  assert.ok(!gleichesBild(jw, bild(d3, JAGDWEIT, 'pT', 'K3')))
}

// --- free_pos mit Person ist in der App kein Stand — im Portal auch nicht (Schlusslesung F4) ---
{
  const d = basis()
  d.sitze.push({ ...adhocSeat('fp', 'uT', 'frei'), seat_type: 'free_pos' })
  const theo = baueMatrix(d).zeilen.find((z) => z.teilnahmeId === 'pT')
  assert.equal(theo?.zellen[JAGDWEIT].direkt, null)
  assert.equal(bild(d, JAGDWEIT, 'pT', null), null, 'nichts zu leeren')
}

// --- gleichesBild: unbekannt -> offen ist kein Abbruch, unbekannt -> gesperrt schon (Schlusslesung F5) ---
{
  const d = basis()
  d.pruefung = null
  const vorher = bild(d, 't1', 'pT', 'K1')
  assert.equal(vorher?.zielSperre, 'unbekannt')
  assert.ok(gleichesBild(vorher, bild(basis(), 't1', 'pT', 'K1')), 'offen statt unbekannt')
  const d2 = basis()
  d2.pruefung = new Map([['K1', { status: 'gesperrt', checked_at: '2026-10-01', pruefer: null }]])
  assert.ok(!gleichesBild(vorher, bild(d2, 't1', 'pT', 'K1')), 'gesperrt statt unbekannt')
  // Rueckfall-Sperre ebenso: Bernd faellt auf K2.
  const d3 = basis()
  d3.pruefung = new Map([['K2', { status: 'gesperrt', checked_at: '2026-10-01', pruefer: null }]])
  assert.ok(!gleichesBild(vorher, bild(d3, 't1', 'pT', 'K1')))
  // Umgekehrt (offen vorher, unbekannt jetzt) bleibt Abweichung.
  assert.ok(!gleichesBild(bild(basis(), 't1', 'pT', 'K1'), vorher))
}

// --- Kartennamen wie die App beim Verteilen ---
{
  const d = basis()
  assert.deepEqual(kartenNamen(d, JAGDWEIT), { K1: 'Anna', K2: 'Bernd' })
  assert.deepEqual(kartenNamen(d, 't1'), { K1: 'Bernd' }, 'Bernd zieht nach K1, sein K2 wird still')
}

// --- umsetzFehler ---
assert.match(umsetzFehler(new UmsetzenUnbestaetigt()), /nicht bestätigt/)
assert.match(umsetzFehler({ code: 'P0002', message: 'x' }), /gibt es nicht mehr/)
assert.match(umsetzFehler({ code: '42501', message: 'x' }), /nicht zuteilen/)
assert.equal(umsetzFehler({ code: 'XX', message: 'kaputt' }), 'Die Zuteilung ist fehlgeschlagen: kaputt')

// --- Faelle aus der Mutationsprobe (28.10.2026): je einer, der sonst gruen blieb ---
// entfernt_am entscheidet, nicht nur der Status.
assert.equal(zuweisbar({ status: 'joined', entfernt_am: '2026-10-20' }), false)
assert.equal(zuweisbar({ status: 'invited', entfernt_am: null }), true)
{
  // Ad-hoc mit seat_id ist keine gueltige Sitzreferenz (B6).
  const d = basis()
  d.sitze.push({ ...adhocSeat('sy', null, 'Bruch'), seat_id: 'K4' })
  d.treiben[1].hunt_drive_stands.push({
    id: 'r8', map_object_id: null, seat_assignment_id: 'sy', participant_id: 'pG',
    map_objects: null, hunt_seat_assignments: { seat_name: 'Bruch' },
  })
  assert.equal(baueMatrix(d).zeilen[2].zellen.t2.direkt?.verfuegbar, false)
}
{
  // Die RPC raeumt den Empfaenger aus seiner alten Zeile: steht Theo auf K3 und
  // faellt Bernd jagdweit auf K3 zurueck, ist K3 danach frei — kein "dort steht auch".
  const d = basis()
  d.sitze[1] = assignedSeat('sB', 'uB', 'K3', 'K3')
  d.treiben[0].hunt_drive_stands[1].participant_id = 'pT'
  assert.equal(bild(d, 't1', 'pT', 'K1')?.frage, 'Bernd fällt in Treiben 1 auf den jagdweiten Stand K3 zurück.')
}
{
  // Treiber stehen unter den Schuetzen, auch wenn der Name vorne liegt.
  const d = basis()
  d.namen = new Map([...d.namen, ['pT', 'Aaron']])
  assert.deepEqual(baueMatrix(d).zeilen.map((z) => z.name), ['Anna', 'Bernd', 'Gast', 'Aaron'])
}
{
  // Wer im Treiben direkt steht, erbt seinen jagdweiten Stand dort nicht.
  const d = basis()
  d.treiben[0].hunt_drive_stands.push(zeile('r7', 'K2', null))
  assert.equal(angebote(d, 't1', 'pT').find((a) => a.standId === 'K2')?.erbtHier, null)
}
{
  // "Stand 2" vor "Stand 10" — Revierstaende sind durchnummeriert.
  const d = basis()
  d.objekte = [{ id: 'a', name: 'Stand 10' }, { id: 'b', name: 'Stand 2' }]
  assert.deepEqual(angebote(d, JAGDWEIT, 'pT').map((a) => a.name), ['Stand 2', 'Stand 10'])
}

// ===========================================================================
// Teil 3 — Karte als Eingabe (P2b, Bauplan §12)
// ===========================================================================

// --- naechsterStand: der naechste im Radius, NICHT der naechste angebotene (Codex B1) ---
{
  const punkte = [
    { id: 'gesperrt', x: 103, y: 100 },
    { id: 'frei', x: 110, y: 100 },
  ]
  assert.equal(naechsterStand(punkte, { x: 100, y: 100 }), 'gesperrt', 'kein Ueberspringen zum Nachbarn')
  assert.equal(naechsterStand(punkte, { x: 112, y: 100 }), 'frei')
  assert.equal(naechsterStand([{ id: 'a', x: 100 + ZIEL_RADIUS_PX, y: 100 }], { x: 100, y: 100 }), 'a', 'Rand zaehlt')
  assert.equal(naechsterStand([{ id: 'a', x: 100 + ZIEL_RADIUS_PX + 0.5, y: 100 }], { x: 100, y: 100 }), null, 'ausserhalb')
  assert.equal(naechsterStand([], { x: 0, y: 0 }), null)
  // Feste Zahlen, nicht die Konstante — sonst wanderte der Test mit ihr (Codex P2b A8).
  assert.equal(naechsterStand([{ id: 'a', x: 0, y: 24 }], { x: 0, y: 0 }), 'a', '24 px senkrecht')
  assert.equal(naechsterStand([{ id: 'a', x: 0, y: 25 }], { x: 0, y: 0 }), null, '25 px senkrecht')
  assert.equal(naechsterStand([{ id: 'a', x: 18, y: 18 }], { x: 0, y: 0 }), null, 'schraeg 25,5 px')
  assert.equal(naechsterStand([{ id: 'a', x: 16, y: 16 }], { x: 0, y: 0 }), 'a', 'schraeg 22,6 px')
  assert.equal(naechsterStand([{ id: 'nah-x', x: 2, y: 20 }, { id: 'nah', x: 5, y: 5 }], { x: 0, y: 0 }), 'nah', 'y zaehlt mit')
  assert.equal(naechsterStand([{ id: 'a', x: 5, y: 0 }, { id: 'b', x: -5, y: 0 }], { x: 0, y: 0 }), 'a', 'gleich weit: der erste')
}

// --- adhocPunkte: jede adhoc-Zeile mit Position, auch ohne Person (E15) ---
{
  const ohnePos: SeatRow = { ...adhocSeat('s3', 'u3', 'Ohne Ort'), position_lat: null }
  const ohneLng: SeatRow = { ...adhocSeat('s6', 'u6', 'Ohne Laenge'), position_lng: null }
  const mitSeat: SeatRow = { ...adhocSeat('s4', 'u4', 'Mit Seat'), seat_id: 'K1' }
  const p = adhocPunkte([adhocSeat('s1', null, 'Leer'), adhocSeat('s2', 'u2', 'Besetzt'), ohnePos, ohneLng, mitSeat, assignedSeat('s5', 'u5', 'K1', 'K1')])
  assert.deepEqual(p.map((x) => x.id), ['s1', 's2'], 'geleert zaehlt, ohne Ort / mit seat_id / assigned nicht')
  assert.deepEqual(p[0], { id: 's1', name: 'Leer', lat: 53.1, lng: 10.5 })
}

// --- standGrund: nicht angeboten oder gesperrt, sonst null (E12) ---
{
  const d = basis()
  assert.equal(standGrund(d, 't1', 'K4', 'K4'), 'K4 gehört nicht zur Standmenge von Treiben 1')
  assert.equal(standGrund(d, 't1', 'K3', 'K3'), null)
  assert.equal(standGrund(d, JAGDWEIT, 'K4', 'K4'), null, 'jagdweit jeder Revierstand')
  assert.deepEqual([standAufnehmbar(d, 't1', 'K4'), standAufnehmbar(d, 't1', 'K3'), standAufnehmbar(d, JAGDWEIT, 'K4'), standAufnehmbar(d, 't1', 's-adhoc')], [true, false, false, false])
  assert.equal(standGrund(d, JAGDWEIT, 's-adhoc', 'Kanzel Bach'), 'Kanzel Bach: Ad-hoc-Sitz — jagdweit nur in der App umzusetzen')
  d.pruefung = new Map([['K3', { status: 'gesperrt', checked_at: '2026-10-01', pruefer: null }]])
  assert.match(standGrund(d, 't1', 'K3', 'K3') ?? '', /^K3: gesperrt seit /)
  // Unbekannt ist kein Abweisungsgrund — `waehlen` fragt dann nach, wie die Matrix.
  d.pruefung = null
  assert.equal(standGrund(d, 't1', 'K3', 'K3'), null)
}

// --- personGrund: was bild() ablehnt, steht vorher da (Fable F2) ---
{
  const d = basis()
  assert.equal(personGrund(d, JAGDWEIT, 'pG', 'K3'), 'ohne Konto nur je Treiben')
  assert.equal(personGrund(d, 't1', 'pG', 'K3'), null, 'je Treiben geht der Gast')
  assert.equal(personGrund(d, JAGDWEIT, 'pA', 'K1'), 'steht schon hier')
  assert.equal(personGrund(d, 't1', 'pB', 'K1'), 'steht schon hier')
  assert.equal(personGrund(d, 't1', 'pA', 'K1'), null, 'umsetzen ist erlaubt, die Rueckfrage kommt aus bild()')
  assert.equal(personGrund(d, 't1', 'pA', 'K4'), 'hier nicht wählbar')
  d.teilnehmer[3] = { ...d.teilnehmer[3], status: 'left', entfernt_am: '2026-10-28' }
  assert.equal(personGrund(d, 't1', 'pT', 'K3'), 'nicht mehr zuweisbar')
  assert.equal(personGrund(d, JAGDWEIT, 'pT', 'K3'), 'nicht mehr zuweisbar', 'ausgeschieden mit Konto ist kein Gast')
}

// --- entfernenAngebot: nur direkter Inhaber, Text nennt den Rueckfall (E13) ---
{
  const d = basis()
  const t1 = entfernenAngebot(d, 't1', 'K1')
  assert.equal(t1?.teilnahmeId, 'pB')
  assert.equal(t1?.text, `Bernd: ${leerenText(d, 't1', 'pB')}`)
  assert.match(t1?.text ?? '', /fällt auf K2 \(jagdweit\) zurück/)
  assert.deepEqual(entfernenAngebot(d, JAGDWEIT, 'K1'), { teilnahmeId: 'pA', text: 'Anna: Jagdweiten Stand entfernen' })
  assert.equal(entfernenAngebot(d, 't1', 'K3'), null, 'frei')
  // Geerbt: Anna steht jagdweit auf K1 und erbt ihn in Treiben 1 — dort leert man nichts.
  d.treiben[0].hunt_drive_stands[0].participant_id = null
  assert.equal(entfernenAngebot(d, 't1', 'K1'), null)
  // Jagdweit ein Sitz einer Person, die nicht zur Jagd gehoert (B6): kein Name, kein Entfernen.
  d.sitze.push(assignedSeat('sX', 'u-fremd', 'K4', 'K4'))
  assert.equal(entfernenAngebot(d, JAGDWEIT, 'K4'), null)
}

// --- Schützenliste: Suche und Filter (Paket 2a) ---
{
  // Vergleichsformen: Umlaute ausgeschrieben UND vereinfacht, ß, Akzente, Ł, Trennzeichen.
  assert.ok(namePasst('Müller', 'mueller'))
  assert.ok(namePasst('Müller', 'muller'))
  assert.ok(namePasst('Mueller', 'müller'))
  assert.ok(namePasst('Weiß', 'weiss'))
  assert.ok(namePasst('René', 'rene'))
  assert.ok(namePasst('Łukasz', 'lukasz'))
  assert.ok(namePasst('Karl-Heinz', 'karlheinz'))
  assert.ok(namePasst('O’Connor', "o'connor"))
  assert.ok(namePasst('O’Connor', 'oconnor'))
  // Die zwei Fälle, an denen eine einzige verlustbehaftete Form scheiterte (Codex-Delta 2a und 2):
  assert.ok(namePasst('Anna-Eva', 'eva'))
  assert.ok(namePasst('Anna-Elisabeth', 'annaelisabeth'))
  assert.ok(namePasst('Udo-Ernst', 'udoernst'))
  assert.ok(namePasst('Michael', 'micha'))
  assert.ok(!namePasst('Anna', 'bernd'))
  // Codex-Delta 3: zerlegter Umlaut, typografischer Bindestrich, gemischte Formen über Bindestrich.
  assert.ok(namePasst('Mu\u0308ller', 'mueller'))
  assert.ok(namePasst('Karl\u2011Heinz', 'karlheinz'))
  const mg = [{ teilnahmeId: 'm', status: 'joined', name: 'Müller-Günther' }]
  assert.equal(schuetzenFiltern(mg, 'alle', new Set(), 'mueller-gunther').length, 1)
  assert.equal(schuetzenFiltern(mg, 'alle', new Set(), 'muller-guenther').length, 1)
  // Ein Suchwort nur aus Trennzeichen filtert nichts weg.
  assert.deepEqual(schuetzenFiltern([{ teilnahmeId: 'x', status: 'joined', name: 'Anna' }], 'alle', new Set(), ' - '), [{ teilnahmeId: 'x', status: 'joined', name: 'Anna' }])

  // `ohne` ist genau die Menge hinter `ohneStand` — Kopfzahl und Filter laufen nie auseinander.
  const m = baueMatrix(basis())
  for (const s of m.spalten) assert.equal(s.ohne.length, s.ohneStand, `ohne = ohneStand in ${s.schluessel}`)
  assert.deepEqual(m.spalten[0].ohne, ['pG', 'pT'], 'jagdweit ohne Stand: Gast und Theo')
  assert.equal(m.zeilen[2].status, 'invited', 'Status reist mit der Zeile')

  const jw = new Set(m.spalten[0].ohne)
  const namen = (zs: { name: string }[]) => zs.map((z) => z.name)
  assert.deepEqual(namen(schuetzenFiltern(m.zeilen, 'alle', jw, '')), ['Anna', 'Bernd', 'Gast', 'Theo'])
  assert.deepEqual(namen(schuetzenFiltern(m.zeilen, 'ohne', jw, '')), ['Gast', 'Theo'])
  assert.deepEqual(namen(schuetzenFiltern(m.zeilen, 'zugesagt', jw, '')), ['Anna', 'Bernd', 'Theo'])
  assert.deepEqual(namen(schuetzenFiltern(m.zeilen, 'offen', jw, '')), ['Gast'])
  // Suche: Teilwort, Gross/klein, mehrere Wörter müssen alle passen, Filter UND Suche.
  assert.deepEqual(namen(schuetzenFiltern(m.zeilen, 'alle', jw, ' an ')), ['Anna'])
  assert.deepEqual(namen(schuetzenFiltern(m.zeilen, 'alle', jw, 'E')), ['Bernd', 'Theo'])
  assert.deepEqual(namen(schuetzenFiltern(m.zeilen, 'ohne', jw, 'the')), ['Theo'])
  assert.deepEqual(namen(schuetzenFiltern(m.zeilen, 'ohne', jw, 'anna')), [])
  assert.deepEqual(namen(schuetzenFiltern([{ teilnahmeId: 'x', status: 'joined', name: 'Hans Müller' }], 'alle', jw, 'muell hans')), ['Hans Müller'])

  assert.equal(antwortText('joined'), 'zugesagt')
  assert.equal(antwortText('invited'), 'offen')
  assert.equal(antwortText('declined'), null)

  // Leertext nennt den Suchtext, damit er nicht wie „niemand da" liest.
  assert.equal(listeLeerText('alle', ' xy '), 'Niemand passt zu „xy".')
  assert.equal(listeLeerText('ohne', 'xy'), 'Niemand passt zu „xy" unter „Ohne Stand".')
  assert.equal(listeLeerText('ohne', ''), 'Alle haben einen Stand.')
}

// --- Teil 4: Besetzung aus einer frueheren Jagd -----------------------------
{
  const t = (id: string, mehr: object = {}) => ({ id, user_id: `u-${id}`, role: 'schuetze', status: 'joined', entfernt_am: null, kontakt_id: null, ...mehr })
  const gast = (id: string, kontakt_id: string | null, mehr: object = {}) => t(id, { user_id: null, kontakt_id, ...mehr })
  const stand = (n: number, participant_id: string | null = null) => ({
    id: `z${n}`, map_object_id: `o${n}`, seat_assignment_id: null, participant_id, map_objects: { name: `Stand ${n}` }, hunt_seat_assignments: null,
  })
  const daten = (mehr: Partial<VerteilenDaten> = {}): VerteilenDaten => ({
    teilnehmer: [t('a'), gast('g', 'k1'), t('b')],
    namen: new Map([['a', 'Anton'], ['g', 'Gast'], ['b', 'Berta']]),
    sitze: [],
    treiben: [{ id: 'neu', name: 'Treiben 1', sequence: 1, status: 'pending', hunt_drive_stands: [1, 2, 3].map((n) => stand(n)) }],
    objekte: [1, 2, 3, 4].map((n) => ({ id: `o${n}`, name: `Stand ${n}` })),
    pruefung: new Map(),
    ...mehr,
  })
  const damals = (n: number, user_id: string | null, kontakt_id: string | null = null, role = 'schuetze') => ({
    map_object_id: `o${n}`, participant_id: 'alt', map_objects: { name: `Stand ${n}` }, hunt_participants: { user_id, kontakt_id, role },
  })
  const rechne = (alt: Parameters<typeof besetzungVorschlagen>[2], d = daten()) => besetzungVorschlagen(d, 'neu', alt)

  // Konto und Gast ueber ihre Kennung, Reihenfolge nach Stand.
  const r = rechne([damals(2, null, 'k1'), damals(1, 'u-a')])
  assert.deepEqual(r.vorschlaege.map((v) => [v.standName, v.name, v.sicher]), [['Stand 1', 'Anton', true], ['Stand 2', 'Gast', true]])
  assert.deepEqual(r.uebrig, [])

  // Nie ueber den Namen: Gast ohne Kennung, fremder Kontakt, Gast mit inzwischen eigenem Konto.
  for (const alt of [damals(1, null, null), damals(1, null, 'k9')]) {
    assert.equal(rechne([alt]).vorschlaege.length, 0)
    assert.match(rechne([alt]).uebrig[0], /nicht zugeordnet/)
  }
  assert.equal(rechne([damals(1, null, 'k1')], daten({ teilnehmer: [t('g', { kontakt_id: 'k1' })] })).vorschlaege.length, 0)
  assert.match(rechne([damals(1, null, 'k1')], daten({ teilnehmer: [gast('g', 'k1'), gast('h', 'k1')] })).uebrig[0], /nicht eindeutig/)

  assert.match(rechne([{ ...damals(1, 'u-a'), hunt_participants: null }]).uebrig[0], /nicht lesbar/)

  // Abgesagt, ausgetreten, entfernt.
  for (const mehr of [{ status: 'declined' }, { status: 'left' }, { entfernt_am: '2027-01-01' }])
    assert.match(rechne([damals(1, 'u-a')], daten({ teilnehmer: [t('a', mehr)] })).uebrig[0], /abgesagt/)

  // Stand fehlt im Treiben, im Papierkorb, improvisiert, damals leer.
  assert.match(rechne([damals(4, 'u-a')]).uebrig[0], /nicht in diesem Treiben: Stand 4/)
  assert.match(rechne([damals(1, 'u-a')], daten({ objekte: [] })).uebrig[0], /nicht in diesem Treiben/)
  assert.match(rechne([{ ...damals(1, 'u-a'), map_object_id: null, map_objects: null }]).uebrig[0], /improvisiert/)
  assert.match(rechne([{ ...damals(1, null), participant_id: null, hunt_participants: null }]).uebrig[0], /ohne Einteilung/)

  // Bestehendes bleibt: Stand besetzt, Person schon im Treiben.
  const belegt = (n: number, wer: string) => daten({ treiben: [{ id: 'neu', name: 'T', sequence: 1, status: 'pending', hunt_drive_stands: [1, 2, 3].map((i) => stand(i, i === n ? wer : null)) }] })
  assert.match(rechne([damals(1, 'u-a')], belegt(1, 'b')).uebrig[0], /schon besetzt: Stand 1/)
  assert.match(rechne([damals(1, 'u-a')], belegt(2, 'a')).uebrig[0], /schon in diesem Treiben eingeteilt: Anton/)

  // Vorbehalte: waehlbar, aber nicht angehakt; gesperrt gar nicht waehlbar.
  const eins = (d: VerteilenDaten, alt = damals(1, 'u-a')) => rechne([alt], d).vorschlaege[0]
  assert.deepEqual([eins(daten(), damals(1, 'u-a', null, 'treiber')).sicher, eins(daten(), damals(1, 'u-a', null, 'treiber')).waehlbar], [false, true])
  assert.deepEqual([eins(daten({ pruefung: null })).sicher, eins(daten({ pruefung: null })).waehlbar], [false, true])
  assert.equal(eins(daten({ pruefung: new Map([['o1', { status: 'gesperrt', checked_at: '2027-01-01', pruefer: null }]]) })).waehlbar, false)
  const sitz = (user_id: string, n: number): SeatRow => ({ id: `s${n}`, user_id, seat_id: `o${n}`, seat_type: 'assigned', seat_name: null, position_lat: null, position_lng: null, map_objects: { name: `Stand ${n}` } })
  assert.equal(eins(daten({ sitze: [sitz('u-b', 1)] })).sicher, false)
  assert.match(eins(daten({ sitze: [sitz('u-b', 1)] })).hinweise[0], /jagdweit an Berta/)
  assert.deepEqual([eins(daten({ sitze: [sitz('u-a', 1)] })).sicher, eins(daten({ sitze: [sitz('u-a', 1)] })).hinweise.length], [true, 0])
  assert.deepEqual([eins(daten({ sitze: [sitz('u-a', 3)] })).sicher, eins(daten({ sitze: [sitz('u-a', 3)] })).hinweise.length], [true, 1])
  assert.deepEqual([eins(daten({ teilnehmer: [t('a', { status: 'invited' })] })).sicher, eins(daten({ teilnehmer: [t('a', { status: 'invited' })] })).hinweise.length], [true, 1])

  // Frisch gerechnet: gleich bleibt gleich, jede Aenderung faellt heraus.
  assert.equal(nochGleich(r.vorschlaege[0], r), true)
  // Weniger Vorbehalt ist mehr Wissen, keine Abweichung; ein neuer schon.
  assert.equal(nochGleich(eins(daten({ pruefung: null })), r), true)
  assert.equal(nochGleich(r.vorschlaege[0], rechne([damals(1, 'u-a')], daten({ pruefung: null }))), false)
  assert.equal(nochGleich(r.vorschlaege[0], rechne([damals(1, 'u-a')], belegt(1, 'b'))), false)
  assert.equal(nochGleich(r.vorschlaege[0], rechne([damals(1, 'u-a')], daten({ sitze: [sitz('u-b', 1)] }))), false)
  // Rolle noch einmal gewechselt, und ein anderer Inhaber gleichen Namens.
  const alsRolle = (role: string) => rechne([damals(1, 'u-a')], daten({ teilnehmer: [t('a', { role })] }))
  assert.equal(nochGleich(alsRolle('jagdleiter').vorschlaege[0], alsRolle('jagdleiter')), true)
  assert.equal(nochGleich(alsRolle('jagdleiter').vorschlaege[0], alsRolle('treiber')), false)
  const vonB = rechne([damals(1, 'u-a')], daten({ sitze: [sitz('u-b', 1)] }))
  assert.equal(nochGleich(vonB.vorschlaege[0], vonB), true)
  assert.equal(nochGleich({ ...vonB.vorschlaege[0], jagdweitVon: ['anderer'] }, vonB), false)
}

// --- Treiben in Kraft (K2), Faelle aus der App (`treiben-in-kraft.test.ts`) ---
{
  const d = (id: string, status: string) => ({ id, name: id.toUpperCase(), status })
  assert.equal(treibenInKraft([]), null)
  assert.equal(geltendeSpalte([d('a', 'pending')]), 'a')
  assert.equal(geltendeSpalte([d('a', 'active')]), 'a')
  assert.equal(geltendeSpalte([d('a', 'completed')]), JAGDWEIT)
  assert.equal(geltendeSpalte([d('a', 'pending'), d('b', 'active')]), 'b')
  assert.equal(geltendeSpalte([d('a', 'pending'), d('b', 'pending')]), JAGDWEIT)
  assert.equal(geltendeSpalte([d('a', 'completed'), d('b', 'pending')]), JAGDWEIT, 'eins beendet, eins geplant: wie die App')

  const [a, b, c] = [d('a', 'pending'), d('b', 'pending'), d('c', 'pending')]
  assert.match(planwechsel([], [a]) ?? '', /sofort der Plan von „A“/)
  assert.match(planwechsel([a], [a, b]) ?? '', /„Jagdweit“/)
  assert.match(planwechsel([a, b], [b]) ?? '', /sofort der Plan von „B“/)
  assert.equal(planwechsel([a], []), 'Danach gilt in der App „Jagdweit“.')
  assert.equal(planwechsel([a, b], [a, b, c]), null)
  assert.equal(planwechsel([d('x', 'completed')], [d('x', 'completed'), a]), null)
}

// --- Eingeteilt auf geloeschtem oder gesperrtem Stand (S-1) ---
{
  const kurz = (d: VerteilenDaten) =>
    standprobleme(baueMatrix(d)).map((p) => [p.spalte, ...p.personen.map((x) => `${x.name}: ${x.grund}`)])
  const gesperrt = (...ids: string[]) =>
    new Map(ids.map((id) => [id, { status: 'gesperrt', checked_at: '2027-01-01', pruefer: null }] as const))
  const ohne = (...ids: string[]) => basis().objekte.filter((o) => !ids.includes(o.id))
  const WEG = 'Stand gelöscht oder nicht mehr verfügbar'

  assert.deepEqual(kurz(basis()), [], 'niemand betroffen: keine Zeile')
  assert.equal(sperreUngewiss(baueMatrix(basis())), false)

  // K1: Anna jagdweit, Bernd in Treiben 1. Annas geerbter Stand steht nur unter Jagdweit.
  assert.deepEqual(kurz({ ...basis(), objekte: ohne('K1') }), [['Jagdweit', `Anna: ${WEG}`], ['Treiben 1', `Bernd: ${WEG}`]])
  assert.deepEqual(kurz({ ...basis(), pruefung: gesperrt('K1') }), [['Jagdweit', 'Anna: K1 gesperrt'], ['Treiben 1', 'Bernd: K1 gesperrt']])
  assert.deepEqual(kurz({ ...basis(), pruefung: gesperrt('K2') }), [['Jagdweit', 'Bernd: K2 gesperrt']], 'nur jagdweit')
  assert.deepEqual(kurz({ ...basis(), pruefung: gesperrt('K3', 'K4') }), [], 'gesperrt, aber niemand eingeteilt')

  // Früher hart gelöscht: die Sitzzeile bleibt ohne `seat_id` stehen (054).
  const leer = { ...basis(), sitze: basis().sitze.map((s) => (s.id === 'sA' ? { ...s, seat_id: null, map_objects: null } : s)) }
  assert.deepEqual(kurz(leer), [['Jagdweit', `Anna: ${WEG}`]])
  assert.deepEqual(standprobleme(baueMatrix(leer)).map((p) => [p.schluessel, p.personen[0].teilnahmeId]), [[JAGDWEIT, 'pA']])

  // Prüfstand nicht ladbar: keine Entwarnung, und Gelöschtes wird trotzdem gemeldet.
  const blind = { ...basis(), pruefung: null }
  assert.deepEqual([kurz(blind), sperreUngewiss(baueMatrix(blind))], [[], true])
  assert.deepEqual(kurz({ ...blind, objekte: ohne('K2') }), [['Jagdweit', `Bernd: ${WEG}`]])
  assert.equal(sperreUngewiss(baueMatrix({ ...blind, sitze: [], treiben: [] })), false, 'niemand eingeteilt: nichts ungewiss')

  // Nur Gelöschtes: das steht schon in der Warnung, ungewiss ist daran nichts.
  assert.equal(sperreUngewiss(baueMatrix({ ...blind, objekte: [] })), false)

  // Laufendes Treiben zählt; Ausgeschiedene stehen in ihrem eigenen Block.
  const mit = (status: string) => ({ ...basis(), sitze: [], treiben: basis().treiben.map((t) => ({ ...t, status })), pruefung: gesperrt('K1') })
  assert.deepEqual(kurz(mit('active')), [['Treiben 1', 'Bernd: K1 gesperrt']])
  const weg = { ...mit('pending'), teilnehmer: basis().teilnehmer.map((t) => (t.id === 'pB' ? { ...t, status: 'left' } : t)) }
  assert.deepEqual(kurz(weg), [])

  // Beendete Treiben zählen nicht mehr.
  const beendet = { ...basis(), sitze: [], treiben: basis().treiben.map((t) => ({ ...t, status: 'completed' })) }
  assert.deepEqual(kurz({ ...beendet, objekte: [] }), [])
  assert.equal(sperreUngewiss(baueMatrix({ ...beendet, pruefung: null })), false)
}
