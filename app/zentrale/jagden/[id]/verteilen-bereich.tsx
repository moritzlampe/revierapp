'use client'

import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import { useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { createPortal } from 'react-dom'
import { createClient } from '@/lib/supabase/client'
import { vollstaendig } from '../../laden'
import { STAND_TYPEN } from '../../objekte'
import type { AblageProps, Punkt } from '../../revierkarte-map'
import { schreibe, SchreibFehler } from '../../schreiben'
import { vorbereitbar } from '../jagden'
import BesetzungVorschlag from './besetzung-vorschlag'
import StaendeFreigabe, { type FreigabeDaten } from './staende-freigabe'
import {
  adhocPunkte,
  angebotAus,
  angebote,
  antwortText,
  LISTEN_FILTER,
  listeLeerText,
  passtFilter,
  schuetzenFiltern,
  type ListenFilter,
  baueMatrix,
  bild,
  entfernenAngebot,
  gleichesBild,
  JAGDWEIT,
  STAND_AUFNEHMEN,
  geltendeSpalte,
  standAufnehmbar,
  type StandAufnehmen,
  kartenNamen,
  leerenText,
  naechsterStand,
  personGrund,
  standGrund,
  standprobleme,
  sperreUngewiss,
  umsetzFehler,
  UmsetzenUnbestaetigt,
  ZUG_TYP,
  zuweisbar,
  type Angebot,
  type Bild,
  type DriveRow,
  type Pruefung,
  type SeatRow,
  type Sperre,
  type Spalte,
  type TeilnehmerRoh,
  type VerteilenDaten,
  type Zeile,
  type Zelle,
} from './verteilen'

/**
 * Schützen verteilen — Portal P2a (Bauplan Verteilen V2.2, E1–E10).
 *
 * Eine Matrix Schützen × (Jagdweit, Treiben 1…n); die Karte zeigt die gewählte
 * Spalte mit Namen. Geschrieben wird nur über die RPCs aus 141
 * (`stand_umsetzen`, `treiben_stand_umsetzen`) — sie setzen um, sie tauschen
 * nicht (D3). Die Rechenregeln stehen in `verteilen.ts`, hier nur Anzeige und
 * Schreibweg.
 *
 * **Seit P2b (Bauplan §12) ist die Karte auch Eingabe:** Stand anklicken, dann
 * einen Namen in der Schützenliste (E13), oder einen Namen auf einen Stand
 * ziehen (E14). Beide münden in `waehlen()` — dieselbe Rückfrage, derselbe
 * Riegel, derselbe Schreibweg wie die Matrix (E12).
 */

const Karte = dynamic(() => import('../../revierkarte-map'), {
  ssr: false,
  loading: () => <div className="jagd-treiben-karte-platzhalter">Karte wird geladen …</div>,
})

/**
 * **Ein Write zur Zeit auf der ganzen Seite, nicht je Zelle** (E1). Sonst
 * laufen zwei Zellen auf denselben Stand, und die Kontroll-Lesung der ersten
 * meldet einen gelungenen, aber überschriebenen Write als „nicht bestätigt".
 * Auf Modulebene wie in `vorlage-speichern.tsx`: eine neu gemountete Instanz
 * bekäme sonst einen frischen Riegel, während der alte Write noch läuft.
 */
let schreibtGerade = false

/** Was die Seite serverseitig lädt — serialisierbar, die Maps baut der Client. */
export interface VerteilenProps {
  jagdId: string
  revierId: string
  eigeneId: string
  teilnehmer: TeilnehmerRoh[]
  namen: Record<string, string>
  sitze: SeatRow[]
  treiben: DriveRow[]
  objekte: { id: string; name: string }[]
  /** `null` = der Prüfstand war nicht ladbar (S4). */
  pruefung: Record<string, Pruefung> | null
  punkte: Punkt[]
  grenze: [number, number][][] | null
  /** Freigabe der Stände (CP-116): Kopfdaten der Jagd. */
  freigabe: FreigabeDaten
}

const SITZ_SELECT = 'id, user_id, seat_id, seat_type, seat_name, position_lat, position_lng, map_objects ( name )'
const TREIBEN_SELECT =
  'id, name, sequence, status, hunt_drive_stands ( id, map_object_id, seat_assignment_id, participant_id, map_objects ( name ), hunt_seat_assignments ( seat_name ) )'
const TEILNEHMER_SELECT = 'id, user_id, role, status, entfernt_am, kontakt_id'

/** Eine offene Rückfrage — sie hängt an IDs und am Bild, nicht an der Zeilenposition (E1). */
interface Frage {
  teilnahmeId: string
  spalte: string
  standId: string | null
  bild: Bild
  /** Die Kartenspalte war nicht gewählt, sondern die geltende: wechselt sie, wird nicht geschrieben (K2). */
  automatisch: boolean
}

/** Die Rückfrage gilt nicht mehr — nichts geschrieben (E10). */
class Abweichung extends Error {}

/**
 * Nur „gesperrt" heisst etwas anderes tun (entsperren); ein Prüfstand, der
 * erst bei der frischen Lesung nicht ladbar war, heisst „gleich noch einmal"
 * (Delta-Schlusslesung, S4); alles andere heisst neu wählen.
 */
function abweichungsText(vorher: Bild, nachher: Bild | null): string {
  if (nachher?.zielSperre === 'gesperrt') return 'Der Stand ist inzwischen gesperrt. Nichts geschrieben.'
  const neuUnbekannt = (a: Sperre | undefined, b: Sperre | undefined) => b === 'unbekannt' && a !== 'unbekannt'
  if (
    nachher &&
    (neuUnbekannt(vorher.zielSperre, nachher.zielSperre) ||
      neuUnbekannt(vorher.rueckfall?.sperre, nachher.rueckfall?.sperre))
  )
    return 'Ob der Stand gesperrt ist, ließ sich gerade nicht feststellen. Nichts geschrieben — bitte noch einmal wählen.'
  return 'Die Belegung hat sich inzwischen geändert. Nichts geschrieben — bitte neu wählen.'
}

export default function VerteilenBereich(props: VerteilenProps) {
  const { jagdId, revierId } = props
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [laeuftZelle, setLaeuftZelle] = useState<string | null>(null)
  const [fehler, setFehler] = useState<string | null>(null)
  const [frage, setFrage] = useState<Frage | null>(null)
  const [offen, setOffen] = useState<{ teilnahmeId: string; spalte: string; ort: DOMRect } | null>(null)
  /** Nur die EIGENE Wahl; `null` = die Karte folgt der Spalte, die in der App gilt (K2). */
  const [kartenWahl, setKartenWahl] = useState<string | null>(null)
  /** Wohin der Fokus nach Escape oder einer abgeschlossenen Auswahl zurückkehrt (E1). */
  const fokusZiel = useRef<string | null>(null)
  /**
   * Wo die letzte Eingabe herkam — Fehler und Rückfrage stehen dort, wo
   * hingesehen wird. Nach einer Ablage auf der Karte stünde die Rückfrage
   * sonst über der Matrix, ausserhalb des Bildes.
   */
  const [herkunft, setHerkunft] = useState<'matrix' | 'karte'>('matrix')
  /** Der auf der Karte gewählte Stand, für den ein Name gesucht wird (E13). */
  const [standwahlRoh, setStandwahl] = useState<{ standId: string; spalte: string } | null>(null)
  /**
   * Der laufende Zug (E14). **Getrennt von der Standwahl** (Codex D1): die
   * Karte bekommt `zug?.ziel ?? standwahl` als `auswahlId`, und ein Zug
   * beendet die Standwahl, statt sie zu überschreiben.
   */
  const [zug, setZug] = useState<{ nr: number; teilnahmeId: string; spalte: string; ziel: string | null } | null>(null)
  /**
   * Die Nummer des gültigen Zugs. Sie reist im `dataTransfer` mit (Codex D3),
   * und jede Änderung der Daten zählt sie hoch: `dragend` kommt nicht, wenn
   * die Quelle mitten im Zug den DOM verlässt (Codex B3, Fable F5) — ein
   * späterer `drop` mit alter Nummer schreibt dann nicht.
   */
  const zugNr = useRef(0)
  /** Warum gerade nicht abgelegt oder gewählt werden kann — steht über der Karte, nie still (E12). */
  const [kartenHinweis, setKartenHinweisRoh] = useState<{
    text: string
    aufnehmen: StandAufnehmen | null
    /** Der Hinweis gilt nur, solange die Karte diese Spalte zeigt. */
    spalte: string
  } | null>(null)
  const setKartenHinweis = (text: string | null, aufnehmen: StandAufnehmen | null = null) =>
    // Gleicher Hinweis, gleiches Objekt: `dragover` feuert fortlaufend und zeichnete sonst jedes Mal neu.
    setKartenHinweisRoh((h) =>
      text === null
        ? null
        : h?.text === text && h.spalte === kartenSpalte && h.aufnehmen?.standId === aufnehmen?.standId
          ? h
          : { text, aufnehmen, spalte: kartenSpalte },
    )
  /** Der Weg in den Editor überlebt das Ende des Zugs, sonst wäre der Knopf nie zu erreichen. */
  const kartenHinweisNachZug = () => setKartenHinweisRoh((h) => (h?.aufnehmen ? h : null))

  const daten: VerteilenDaten = useMemo(
    () => ({
      teilnehmer: props.teilnehmer,
      namen: new Map(Object.entries(props.namen)),
      sitze: props.sitze,
      treiben: props.treiben,
      objekte: props.objekte,
      pruefung: props.pruefung ? new Map(Object.entries(props.pruefung)) : null,
    }),
    [props.teilnehmer, props.namen, props.sitze, props.treiben, props.objekte, props.pruefung],
  )
  const matrix = useMemo(() => baueMatrix(daten), [daten])
  const probleme = standprobleme(matrix)
  const betroffen = new Set(probleme.flatMap((p) => p.personen.map((x) => x.teilnahmeId))).size
  const busy = laeuftZelle !== null || pending

  /**
   * **Die Kartenspalte muss es geben** (Fable F1) — abgeleitet beim Rendern,
   * nicht per Effekt nachgezogen. Verschwindet ihr Treiben (gelöscht, dann
   * Refresh), gilt wieder die geltende Spalte; ein Effekt käme einen Render zu spät, und in dem
   * griffe die Schützenliste auf die Zelle eines Treibens, das es nicht mehr
   * gibt (im Klicktest so abgestürzt). Vorbestehend seit P2a: die Karte zeigte
   * dann jagdweite Schilder unter dem alten Titel.
   */
  const geltend = geltendeSpalte(props.treiben)
  const kartenSpalte = kartenWahl !== null && matrix.spalten.some((s) => s.schluessel === kartenWahl) ? kartenWahl : geltend
  const spalteVon = (schluessel: string) => matrix.spalten.find((s) => s.schluessel === schluessel)
  const kartenTitel = spalteVon(kartenSpalte)?.titel ?? 'Jagdweit'
  /**
   * Die Standwahl gilt nur, solange die Kartenspalte den Stand noch anbietet
   * (E13) — und nur in der Spalte, in der sie begann: wechselt diese von selbst,
   * schriebe ein Name sonst in einen anderen Plan (Schlusslesung P2b F1). Der
   * Daten-Effekt räumt den Rohwert danach ab.
   */
  const standwahl =
    standwahlRoh &&
    standwahlRoh.spalte === kartenSpalte &&
    angebote(daten, kartenSpalte, '').some((a) => a.standId === standwahlRoh.standId)
      ? standwahlRoh.standId
      : null

  // Nach jedem Refresh: eine offene Rückfrage, deren Ausgangszustand nicht mehr
  // gilt, schliesst sich mit Hinweis statt zu schreiben (E1, E10). Eine offene
  // Liste schliesst sich immer.
  useEffect(() => {
    if (frage && !gleichesBild(frage.bild, bild(daten, frage.spalte, frage.teilnahmeId, frage.standId))) {
      setFrage(null)
      setFehler('Die Belegung hat sich inzwischen geändert — die Rückfrage ist geschlossen. Bitte neu wählen.')
    } else if (frage?.automatisch && frage.spalte !== kartenSpalte) {
      setFrage(null)
      setFehler('In der App gilt inzwischen ein anderer Plan — die Rückfrage ist geschlossen. Bitte neu wählen.')
    }
    // Jede offene Liste schliesst: neue Daten können das Layout verschieben,
    // und die Liste stünde dann über einer fremden Zeile (Codex Delta 2).
    if (offen) setOffen(null)
    // Ein laufender Zug gilt nicht mehr (E14).
    zugNr.current++
    setZug(null)
    // Der Weg in den Editor galt den alten Daten, jeder Hinweis seiner Spalte.
    setKartenHinweisRoh((h) => (h?.aufnehmen || h?.spalte !== kartenSpalte ? null : h))
    // Eine Standwahl, deren Stand die Spalte nicht mehr anbietet, ist vorbei —
    // auch der Rohwert, sonst lebte sie beim Wiederhinzufügen ungefragt auf
    // (Codex P2b B-S7).
    if (standwahlRoh && !standwahl) {
      setStandwahl(null)
      if (standwahlRoh.spalte !== kartenSpalte)
        setKartenHinweis(`Die Karte zeigt jetzt „${kartenTitel}“ — bitte den Stand neu wählen.`)
    }
    // Eine Wahl, deren Treiben weg ist, ist vorbei: sonst lebte sie ungefragt wieder auf.
    if (kartenWahl !== null && kartenWahl !== kartenSpalte) setKartenWahl(null)
    // Nur auf neue Daten reagieren, nicht auf das Öffnen selbst.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [daten])

  // Fokus zurück auf die Zelle — über IDs bestimmt, auch nach einem Refresh (E1).
  useEffect(() => {
    if (busy || offen || frage || !fokusZiel.current) return
    document.querySelector<HTMLElement>(`[data-zelle="${CSS.escape(fokusZiel.current)}"]`)?.focus()
    fokusZiel.current = null
  })

  // Escape hebt die Standwahl auf, ohne Write (E13) — außer jemand hat es
  // schon behandelt: Escape im Suchfeld der Schützenliste leert nur die Suche.
  // `stopPropagation()` dort genügt NICHT: Next hängt React an `document`,
  // also an denselben Knoten wie dieser Listener (Klicktest 17.11.2026).
  // Reacts Listener ist seit der Hydrierung registriert und läuft deshalb vor
  // diesem; `defaultPrevented` ist hier also schon gesetzt.
  useEffect(() => {
    if (!standwahl) return
    const taste = (e: KeyboardEvent) => {
      // `repeat`: ein gehaltenes Escape, das zuerst die Suche leerte, soll
      // nicht im nächsten Wiederholungs-Tastendruck die Standwahl nehmen (Codex 2a/B F1).
      if (e.key === 'Escape' && !e.defaultPrevented && !e.repeat) setStandwahl(null)
    }
    document.addEventListener('keydown', taste)
    return () => document.removeEventListener('keydown', taste)
  }, [standwahl])


  /**
   * Auswahl in einer Zelle. Erst die Rückfrage aus dem GELADENEN Bild (E3,
   * E6) — gelesen wird erst nach der Bestätigung (E10), weil eine Rückfrage
   * beliebig lange offen stehen kann.
   */
  function waehlen(teilnahmeId: string, spalte: string, standId: string | null, von: 'matrix' | 'karte' = 'matrix') {
    // **Von der Karte kein Fokusziel** (Codex B5, Fable F3): der Effekt oben
    // fokussierte sonst die Matrixzelle, und die Seite spränge nach jeder
    // Ablage von der Karte weg.
    fokusZiel.current = von === 'matrix' ? `${teilnahmeId}|${spalte}` : null
    setHerkunft(von)
    setOffen(null)
    setFehler(null)
    setKartenHinweis(null)
    const b = bild(daten, spalte, teilnahmeId, standId)
    if (!b) return
    const automatisch = von === 'karte' && kartenWahl === null
    if (b.frage || b.zielSperre === 'unbekannt') {
      setFrage({ teilnahmeId, spalte, standId, bild: b, automatisch })
      return
    }
    void schreiben({ teilnahmeId, spalte, standId, bild: b, automatisch })
  }

  /**
   * Der Schreibriegel für Arbeiten ausserhalb einer Zelle (Besetzungsvorschlag).
   * Gibt die Fehlermeldung zurück: sie gehört dorthin, wo geklickt wurde.
   */
  async function mitRiegel(arbeit: () => Promise<void>): Promise<string | null> {
    if (schreibtGerade) return 'Es wird gerade noch etwas anderes geschrieben. Bitte gleich noch einmal.'
    schreibtGerade = true
    setFehler(null)
    setStandwahl(null)
    setLaeuftZelle('besetzung')
    try {
      await arbeit()
      return null
    } catch (e) {
      return e instanceof Abweichung ? e.message : umsetzFehler(e)
    } finally {
      schreibtGerade = false
      setLaeuftZelle(null)
      startTransition(() => router.refresh())
    }
  }

  async function schreiben(f: Frage) {
    if (schreibtGerade) return
    schreibtGerade = true
    setFrage(null)
    setLaeuftZelle(`${f.teilnahmeId}|${f.spalte}`)
    try {
      const client = createClient()
      const frisch = await frischLesen(client)

      // Gates (B9): Jagd vorbereitbar, kein Treiben läuft, Zieltreiben geplant.
      const laufend = frisch.treiben.find((t) => t.status === 'active')
      if (laufend) throw new Abweichung(`${laufend.name} läuft in der App — verteilen erst wieder, wenn es beendet ist.`)
      if (f.spalte !== JAGDWEIT && frisch.treiben.find((t) => t.id === f.spalte)?.status !== 'pending')
        throw new Abweichung('Dieses Treiben ist nicht mehr geplant (gelöscht, gestartet oder beendet). Nichts geschrieben.')

      // Auf der Karte ohne eigene Wahl heisst „dort, wo es gilt". Das Portal hat
      // kein Realtime: legt die App inzwischen ein Treiben an, gilt anderes.
      if (f.automatisch && geltendeSpalte(frisch.treiben) !== f.spalte)
        throw new Abweichung('In der App gilt inzwischen ein anderer Plan. Nichts geschrieben — bitte neu wählen.')

      const neu = bild(frisch, f.spalte, f.teilnahmeId, f.standId)
      if (!neu || !gleichesBild(f.bild, neu)) throw new Abweichung(abweichungsText(f.bild, neu))
      // Doppelt zum Bildvergleich, mit Absicht: D2 ist der eine harte Riegel
      // („wie die App sperren") und soll nicht davon abhängen, dass Vergleich
      // und Oberfläche fehlerfrei sind.
      if (!neu.empfaengerZuweisbar) throw new Abweichung(abweichungsText(f.bild, neu))
      if (neu.zielSperre === 'gesperrt') throw new Abweichung('Der Stand ist gesperrt. Nichts geschrieben.')

      if (f.spalte === JAGDWEIT) {
        const t = frisch.teilnehmer.find((x) => x.id === f.teilnahmeId)
        const nutzer = f.standId === null ? null : (t?.user_id ?? null)
        const sitzId = neu.zeileId ?? (await sitzAnlegen(client, f.standId as string))
        await umsetzen(client, 'stand_umsetzen', { p_sitz: sitzId, p_nutzer: nutzer as string }, 'hunt_seat_assignments', 'user_id', sitzId, nutzer)
      } else {
        const person = f.standId === null ? null : f.teilnahmeId
        await umsetzen(
          client,
          'treiben_stand_umsetzen',
          { p_stand: neu.zeileId as string, p_teilnahme: person as string },
          'hunt_drive_stands',
          'participant_id',
          neu.zeileId as string,
          person,
        )
      }
    } catch (e) {
      setFehler(e instanceof Abweichung ? e.message : umsetzFehler(e))
    } finally {
      schreibtGerade = false
      setLaeuftZelle(null)
      // Auch nach einem Fehlschlag neu laden: das Bild ist dann ohnehin veraltet.
      startTransition(() => router.refresh())
    }
  }

  /**
   * Alles, wovon die Rückfrage abhing, frisch und unabhängig in EINEM
   * `Promise.all` (E10): Jagdzustand, alle Treiben samt Ständen, Sitzordnung,
   * alle Teilnehmer, Prüfstand — **und die Objektliste**: sie ist die Bindung
   * an das Revier (B6), und ein Stand, der seit dem Laden im Papierkorb liegt,
   * fiele sonst nicht auf (Codex A1/B3). Mit Zähler wie beim Laden der Seite
   * (`vollstaendig`, Codex B1): eine gekappte Liste ist kein Bild.
   */
  async function frischLesen(client: ReturnType<typeof createClient>): Promise<VerteilenDaten> {
    const [jagd, treiben, sitze, teilnehmer, objekte, pruefung] = await Promise.all([
      client.from('hunts').select('status').eq('id', jagdId).maybeSingle(),
      client.from('hunt_drives').select(TREIBEN_SELECT, { count: 'exact' }).eq('hunt_id', jagdId),
      client.from('hunt_seat_assignments').select(SITZ_SELECT, { count: 'exact' }).eq('hunt_id', jagdId),
      client.from('hunt_participants').select(TEILNEHMER_SELECT, { count: 'exact' }).eq('hunt_id', jagdId),
      client.from('map_objects').select('id, name', { count: 'exact' }).eq('district_id', revierId).in('type', STAND_TYPEN),
      client
        .from('map_object_letzte_pruefung')
        .select('map_object_id, status, checked_at', { count: 'exact' })
        .eq('district_id', revierId),
    ])
    if (jagd.error) throw new Error(`Der Zustand der Jagd war nicht zu prüfen: ${jagd.error.message}`)
    if (!jagd.data) throw new Abweichung('Diese Jagd ist nicht mehr erreichbar — gelöscht, oder die Leitung liegt nicht mehr bei dir.')
    if (!vorbereitbar(jagd.data.status))
      throw new Abweichung('Diese Jagd wurde inzwischen gestartet oder beendet. Ab da gehört sie der Feld-App.')
    // Ein Ladefehler oder eine Kappung des Prüfstands ist „unbekannt", nie
    // „nicht gesperrt" (S4) — wie in `page.tsx`. Den Prüfer braucht die
    // Rückfrage nicht, nur den Status.
    let pruefstand: VerteilenDaten['pruefung'] = null
    try {
      pruefstand = new Map(
        vollstaendig<{ map_object_id: string; status: string; checked_at: string }>(pruefung, 'Prüfstand').map((p) => [
          p.map_object_id,
          { status: p.status, checked_at: p.checked_at, pruefer: null },
        ]),
      )
    } catch {
      pruefstand = null
    }
    return {
      ...daten,
      treiben: vollstaendig<DriveRow>(treiben, 'Die Treiben'),
      sitze: vollstaendig<SeatRow>(sitze, 'Die Sitzordnung'),
      teilnehmer: vollstaendig<TeilnehmerRoh>(teilnehmer, 'Die Teilnehmer'),
      objekte: vollstaendig<{ id: string; name: string }>(objekte, 'Die Stände'),
      pruefung: pruefstand,
    }
  }

  /**
   * Die jagdweite Sitzzeile anlegen, wo sie fehlt (E2). `23505` heisst „gibt
   * es schon": dann nur eine `assigned`-Zeile ohne Person weiterbenutzen —
   * einen anderen Typ lehnt das Portal ab (die App ignorierte die Zuteilung),
   * und eine inzwischen besetzte ist eine neue Lage (Fable R3-6).
   */
  async function sitzAnlegen(client: ReturnType<typeof createClient>, standId: string): Promise<string> {
    try {
      const neu = await schreibe('Der Sitz', () =>
        client
          .from('hunt_seat_assignments')
          .insert({ hunt_id: jagdId, seat_id: standId, seat_type: 'assigned' })
          .select('id'),
      )
      return (neu as { id: string }).id
    } catch (e) {
      if (!(e instanceof SchreibFehler) || e.code !== '23505') throw e
      const { data, error } = await client
        .from('hunt_seat_assignments')
        .select('id, seat_type, user_id')
        .eq('hunt_id', jagdId)
        .eq('seat_id', standId)
        .maybeSingle()
      if (error || !data) throw new Abweichung('Der Sitz ließ sich weder anlegen noch lesen. Nichts geschrieben.')
      if (data.seat_type !== 'assigned')
        throw new Abweichung('Auf diesem Stand liegt ein Sitz anderer Art (aus der App) — bitte dort prüfen.')
      if (data.user_id !== null) throw new Abweichung('Auf dem Stand steht inzwischen jemand. Nichts geschrieben — bitte neu wählen.')
      return data.id as string
    }
  }

  /** RPC, dann Kontroll-Lesung — `204` ohne Inhalt bestätigt nichts (S1, wie nativ). */
  async function umsetzen(
    client: ReturnType<typeof createClient>,
    rpc: 'stand_umsetzen' | 'treiben_stand_umsetzen',
    args: Record<string, string>,
    tabelle: 'hunt_seat_assignments' | 'hunt_drive_stands',
    spalte: 'user_id' | 'participant_id',
    zeileId: string,
    erwartet: string | null,
  ) {
    const { error } = await client.rpc(rpc, args)
    // **Nur eine Antwort des Servers ist eine Ablehnung** (SQLSTATE im `code`).
    // Ohne Code — Netz weg, Antwort verloren, Kante der Cloudflare — ist offen,
    // ob die Transaktion lief (Codex B2): dann entscheidet die Kontroll-Lesung,
    // und scheitert auch sie, heisst es „nicht bestätigt", nicht „fehlgeschlagen".
    if (error?.code) throw error
    const { data, error: leseFehler, status } = await client.from(tabelle).select(spalte).eq('id', zeileId).maybeSingle()
    const wert = (data as Record<string, string | null> | null)?.[spalte]
    if (leseFehler || status !== 200 || !data || wert !== erwartet) throw new UmsetzenUnbestaetigt()
  }

  const belegung = useMemo(() => kartenNamen(daten, kartenSpalte), [daten, kartenSpalte])

  /**
   * Die Punkte der Verteilen-Karte: Revierstände plus Ad-hoc-Sitze (E15).
   * **Hier angehängt, nie in `page.tsx`** (Fable F11): dort ist `punkte` ein
   * Array für beide Karten, und der Treiben-Bereich leitet daraus ab, was er
   * speichern darf — eine Sitz-PK landete sonst als `map_object_id` in
   * `standDiff`.
   */
  const kartenPunkte = useMemo<Punkt[]>(
    () => [
      ...props.punkte,
      ...adhocPunkte(props.sitze).map((p) => ({
        ...p,
        typ: 'adhoc',
        beschreibung: null,
        fotoUrl: null,
        pruefung: null,
      })),
    ],
    [props.punkte, props.sitze],
  )
  const standName = (id: string) => kartenPunkte.find((p) => p.id === id)?.name ?? 'Stand'
  const kartenSchreibbar = !!spalteVon(kartenSpalte)?.schreibbar
  const eingabeFrei = kartenSchreibbar && !busy && frage === null

  /** Warum diese Person nicht auf diesen Stand kann — `null` = sie kann (E12). */
  const zielGrund = (teilnahmeId: string, standId: string) =>
    standGrund(daten, kartenSpalte, standId, standName(standId)) ?? personGrund(daten, kartenSpalte, teilnahmeId, standId)

  /** Der Grund als Hinweis, bei einem fehlenden Stand mit dem Weg in den Treiben-Editor. */
  const grundZeigen = (grund: string | null, standId: string | null) =>
    setKartenHinweis(
      grund,
      grund && standId && standAufnehmbar(daten, kartenSpalte, standId)
        ? { treibenId: kartenSpalte, standId, standName: standName(standId) }
        : null,
    )

  function standKlick(standId: string) {
    if (!kartenSchreibbar) {
      setKartenHinweis(
        matrix.laeuft
          ? `${matrix.laeuft} läuft in der App — verteilen erst wieder, wenn es beendet ist.`
          : `${kartenTitel} ist nicht mehr geplant — dort wird nicht mehr verteilt.`,
      )
      return
    }
    if (!eingabeFrei) return
    if (standwahl === standId) {
      setStandwahl(null)
      return
    }
    setFehler(null)
    // Nicht angeboten → nur der Grund, keine Wahl. Gesperrt → Wahl mit Grund,
    // „entfernen" bleibt möglich, Namen sind gesperrt (wie die Matrix-Liste).
    if (!angebote(daten, kartenSpalte, '').some((a) => a.standId === standId)) {
      setStandwahl(null)
      grundZeigen(standGrund(daten, kartenSpalte, standId, standName(standId)), standId)
      return
    }
    setKartenHinweis(null)
    setStandwahl({ standId, spalte: kartenSpalte })
  }

  function nameWaehlen(teilnahmeId: string) {
    if (!standwahl || !eingabeFrei) return
    const grund = zielGrund(teilnahmeId, standwahl)
    if (grund) {
      setKartenHinweis(grund)
      return
    }
    const stand = standwahl
    setStandwahl(null)
    waehlen(teilnahmeId, kartenSpalte, stand, 'karte')
  }

  function entfernen(teilnahmeId: string) {
    if (!eingabeFrei) return
    setStandwahl(null)
    waehlen(teilnahmeId, kartenSpalte, null, 'karte')
  }

  function zugStart(e: React.DragEvent, teilnahmeId: string) {
    if (!eingabeFrei) {
      e.preventDefault()
      return
    }
    const nr = ++zugNr.current
    e.dataTransfer.setData(ZUG_TYP, String(nr))
    e.dataTransfer.effectAllowed = 'move'
    setStandwahl(null)
    setKartenHinweis(null)
    setFehler(null)
    setZug({ nr, teilnahmeId, spalte: kartenSpalte, ziel: null })
  }

  function zugEnde() {
    zugNr.current++
    setZug(null)
    kartenHinweisNachZug()
  }

  /**
   * Die Ablage (E14). Ziel ist der NÄCHSTE sichtbare Stand im Radius, und
   * erst danach wird gefragt, ob er ablegbar ist (Codex B1). Ohne Ziel oder
   * mit Grund: `false`, die Karte zeigt „verboten", und der Grund steht schon
   * beim Überfahren da (Codex D5) — ein `drop` kommt dann gar nicht.
   * Nur gesetzt, solange geschrieben werden darf: sonst nimmt die Karte
   * nichts an (Riegel wie die Matrix).
   */
  const ablage: AblageProps | undefined = eingabeFrei
    ? {
        typ: ZUG_TYP,
        aufUeber: (zeiger, punkte) => {
          if (!zug) {
            setKartenHinweis('Die Daten haben sich während des Ziehens geändert — bitte noch einmal ziehen.')
            return false
          }
          const ziel = naechsterStand(punkte, zeiger)
          // Nur bei Wechsel (Fable F8): Firefox feuert `dragover` fortlaufend.
          setZug((z) => (z && z.ziel !== ziel ? { ...z, ziel } : z))
          const grund = ziel ? zielGrund(zug.teilnahmeId, ziel) : null
          grundZeigen(grund, ziel)
          return ziel !== null && grund === null
        },
        aufAblage: (zeiger, punkte, roh) => {
          setZug(null)
          setKartenHinweis(null)
          // Auch die Spalte: sie kann mit neuen Daten wechseln, bevor der Effekt den Zug entwertet.
          if (!zug || zug.spalte !== kartenSpalte || Number(roh) !== zugNr.current) {
            setKartenHinweis('Die Daten haben sich während des Ziehens geändert — bitte noch einmal ziehen.')
            return
          }
          const ziel = naechsterStand(punkte, zeiger)
          if (!ziel) return
          const grund = zielGrund(zug.teilnahmeId, ziel)
          if (grund) {
            grundZeigen(grund, ziel)
            return
          }
          waehlen(zug.teilnahmeId, kartenSpalte, ziel, 'karte')
        },
        aufVerlassen: () => {
          setZug((z) => (z && z.ziel !== null ? { ...z, ziel: null } : z))
          // Loslassen auf einem verbotenen Ziel meldet der Browser auch als Verlassen.
          kartenHinweisNachZug()
        },
      }
    : undefined

  const meldungen = (
    <>
      {fehler && (
        <p className="zentrale-fehler" role="alert">
          {fehler}
        </p>
      )}

      {frage && (
        <div className="jagd-verteilen-frage" role="alertdialog" aria-labelledby="jagd-verteilen-frage-text">
          <p id="jagd-verteilen-frage-text">
            {frage.bild.zielSperre === 'unbekannt' &&
              'Ob dieser Stand gesperrt ist, lässt sich gerade nicht feststellen. Trotzdem einteilen? '}
            {frage.bild.frage}
          </p>
          <div className="jagd-treiben-knoepfe">
            <button type="button" className="zentrale-knopf" onClick={() => void schreiben(frage)} disabled={busy}>
              {frage.bild.verdraengt ? `${frage.bild.verdraengt.name} umsetzen` : 'Trotzdem einteilen'}
            </button>
            <button type="button" className="zentrale-abbrechen" onClick={() => setFrage(null)} disabled={busy}>
              Abbrechen
            </button>
          </div>
        </div>
      )}
    </>
  )

  return (
    <section className="jagd-verteilen" aria-labelledby="jagd-verteilen-titel">
      <h2 id="jagd-verteilen-titel" className="jagden-abschnitt">
        Schützen verteilen
      </h2>

      {/* Wer was sieht, sagt seit CP-116 (Migration 146) die Freigabe — hier
          stand bis dahin „Zugesagte Schützen sehen derzeit sofort …" (Bauplan
          Verteilen §9 D1). Satz und Schalter leben in `staende-freigabe.tsx`. */}
      <StaendeFreigabe
        jagdId={jagdId}
        daten={props.freigabe}
        treibenGestartet={props.treiben.some((t) => t.status !== 'pending')}
        erstBeimStart={props.treiben.length > 0 && geltend === JAGDWEIT}
      />

      {matrix.laeuft && (
        <p className="zentrale-fehler" role="status">
          {matrix.laeuft} läuft in der App — verteilen erst wieder, wenn es beendet ist.
        </p>
      )}

      {matrix.spalten.length > 1 && !matrix.laeuft && (
        <p className="zentrale-sub">
          {geltend === JAGDWEIT
            ? 'Solange kein Treiben läuft, gilt in der App „Jagdweit“.'
            : `In der App gilt „${spalteVon(geltend)?.titel}“: Wer dort einen Stand hat, steht dort. „Jagdweit“ zählt nur für die übrigen.`}
        </p>
      )}

      {/* Der Knoten steht immer da, sonst sagt ein Screenreader das Erscheinen nicht an. */}
      <div role="status">
        {probleme.length > 0 && (
          <div className="zentrale-fehler">
            <p>
              {betroffen === 1 ? '1 Person ist' : `${betroffen} Personen sind`} auf einem gelöschten oder gesperrten Stand
              eingeteilt. Die App weist nicht ausdrücklich darauf hin. Bitte umsetzen oder den Stand unter „Revier“
              wiederherstellen oder neu prüfen.
            </p>
            <ul className="jagd-verteilen-probleme" role="list">
              {probleme.map((p) => (
                <li key={p.schluessel}>
                  <strong>{p.spalte}:</strong> {p.personen.map((x) => `${x.name} (${x.grund})`).join(', ')}
                </li>
              ))}
            </ul>
          </div>
        )}
        {sperreUngewiss(matrix) && (
          <p className="zentrale-fehler">
            Ob eingeteilte Stände gesperrt sind, ist gerade nicht feststellbar. Bitte die Seite neu laden.
          </p>
        )}
      </div>

      {herkunft === 'matrix' && meldungen}

      {matrix.zeilen.length === 0 ? (
        <p className="zentrale-sub">Noch niemand eingeladen — wer zusagt oder eingeladen ist, steht hier.</p>
      ) : (
        <Tabelle
          zeilen={matrix.zeilen}
          spalten={matrix.spalten}
          laeuftZelle={laeuftZelle}
          gesperrt={busy || frage !== null}
          kartenSpalte={kartenSpalte}
          geltend={matrix.spalten.length > 1 ? geltend : null}
          aufKarte={(s) => {
            setKartenWahl(s)
            setStandwahl(null)
            setKartenHinweis(null)
          }}
          // Die Fehlerzeile bleibt beim Öffnen stehen: verschwände sie, rutschte
          // die Tabelle nach dem Messen von `ort` nach oben, und die Liste stünde
          // über einer fremden Zeile. Geleert wird sie erst beim Wählen.
          aufOeffnen={(teilnahmeId, spalte, ort) => setOffen({ teilnahmeId, spalte, ort })}
        />
      )}

      <BesetzungVorschlag
        revierId={revierId}
        eigeneId={props.eigeneId}
        daten={daten}
        treiben={matrix.spalten.flatMap((s) => (s.treiben && s.schreibbar && s.treiben.stands.length > 0 ? [s.treiben] : []))}
        gesperrt={busy || frage !== null}
        frischLesen={frischLesen}
        mitRiegel={mitRiegel}
      />

      {matrix.ausgeschiedene.length > 0 && (
        <div className="jagd-verteilen-ausgeschieden">
          <p className="zentrale-sub">
            Ausgeschieden, hält in der App aber noch einen Stand — abgesagt, ausgetreten oder entfernt:
          </p>
          <ul role="list">
            {matrix.ausgeschiedene.map((z) =>
              matrix.spalten.map((s) => {
                const d = z.zellen[s.schluessel].direkt
                if (!d) return null
                return (
                  <li key={`${z.teilnahmeId}|${s.schluessel}`}>
                    ausgeschieden: {z.name} — {s.titel}: {d.stand?.name ?? 'Stand nicht verfügbar'}{' '}
                    <button
                      type="button"
                      className="zentrale-abbrechen"
                      data-zelle={`${z.teilnahmeId}|${s.schluessel}`}
                      disabled={busy || frage !== null || !s.schreibbar}
                      onClick={() => waehlen(z.teilnahmeId, s.schluessel, null)}
                    >
                      entfernen
                    </button>
                  </li>
                )
              }),
            )}
          </ul>
        </div>
      )}

      <p className="zentrale-sub">
        <strong>Karte: {kartenTitel}</strong> — Spaltenkopf anklicken, um eine andere Belegung zu sehen. Einteilen: einen
        Namen auf einen Stand ziehen, oder Stand anklicken und dann einen Namen.
      </p>
      {herkunft === 'karte' && meldungen}
      <div className="jagd-verteilen-karte">
        <Schuetzenliste
          zeilen={matrix.zeilen}
          spalte={kartenSpalte}
          ohne={spalteVon(kartenSpalte)?.ohne ?? []}
          standwahl={standwahl}
          standwahlName={standwahl ? standName(standwahl) : ''}
          standwahlInhaber={standwahl ? (belegung[standwahl] ?? null) : null}
          standwahlGrund={standwahl ? standGrund(daten, kartenSpalte, standwahl, standName(standwahl)) : null}
          entfernen={standwahl ? entfernenAngebot(daten, kartenSpalte, standwahl) : null}
          personGrund={(teilnahmeId) => (standwahl ? personGrund(daten, kartenSpalte, teilnahmeId, standwahl) : null)}
          gesperrt={!eingabeFrei}
          aufZugStart={zugStart}
          aufZugEnde={zugEnde}
          aufName={nameWaehlen}
          aufEntfernen={entfernen}
          aufAufheben={() => setStandwahl(null)}
        />
        <div className="zentrale-karte-kasten">
          <div className="zentrale-karte-buehne">
            <Karte
              grenze={props.grenze}
              punkte={kartenPunkte}
              belegung={belegung}
              auswahlId={zug?.ziel ?? standwahl}
              aufAuswahl={standKlick}
              ablage={ablage}
            />
          </div>
          {kartenHinweis && (
            <p className="zentrale-karte-hinweis" role="status">
              {kartenHinweis.text}
              {kartenHinweis.aufnehmen && !zug && (
                <>
                  {' '}
                  <button
                    type="button"
                    className="zentrale-abbrechen"
                    onClick={() => {
                      window.dispatchEvent(new CustomEvent(STAND_AUFNEHMEN, { detail: kartenHinweis.aufnehmen }))
                      setKartenHinweis(null)
                    }}
                  >
                    Stand ins Treiben aufnehmen
                  </button>
                </>
              )}
            </p>
          )}
        </div>
      </div>

      {offen && (
        <Liste
          daten={daten}
          zeile={matrix.zeilen.concat(matrix.ausgeschiedene).find((z) => z.teilnahmeId === offen.teilnahmeId) ?? null}
          spalte={spalteVon(offen.spalte) ?? null}
          ort={offen.ort}
          aufWahl={(standId) => waehlen(offen.teilnahmeId, offen.spalte, standId)}
          aufSchliessen={(zurueck) => {
            if (zurueck) fokusZiel.current = `${offen.teilnahmeId}|${offen.spalte}`
            setOffen(null)
          }}
        />
      )}
    </section>
  )
}

/**
 * Die Schützenliste neben der Karte (E13, E14). Ohne Standwahl: Namen zum
 * Ziehen. Mit Standwahl: dieselben Namen als Knöpfe — „wer kommt auf diesen
 * Stand?". Eine Liste für beide Wege, keine zweite über der Karte (Fable F14).
 * Reihenfolge wie die Matrix; den Zähler „ohne Stand" trägt deren Spaltenkopf.
 *
 * **Suche und Filter (Paket 2a, 17.11.2026):** reine Ansicht über derselben
 * Liste; ein ausgeblendeter Name bleibt in der Matrix. Beides bleibt bei einer
 * Standwahl stehen — wer „Ohne Stand" sucht, will genau aus dieser Menge
 * wählen. Der Zustand lebt hier und überlebt `router.refresh()`.
 */
function Schuetzenliste({
  zeilen,
  spalte,
  ohne,
  standwahl,
  standwahlName,
  standwahlInhaber,
  standwahlGrund,
  entfernen,
  personGrund,
  gesperrt,
  aufZugStart,
  aufZugEnde,
  aufName,
  aufEntfernen,
  aufAufheben,
}: {
  zeilen: Zeile[]
  spalte: string
  /** `Spalte.ohne` der Kartenspalte — dieselbe Menge wie deren Kopfzahl. */
  ohne: string[]
  standwahl: string | null
  standwahlName: string
  standwahlInhaber: string | null
  /** Stand gesperrt (oder nicht angeboten): Namen gesperrt, „entfernen" bleibt. */
  standwahlGrund: string | null
  entfernen: { teilnahmeId: string; text: string } | null
  personGrund: (teilnahmeId: string) => string | null
  gesperrt: boolean
  aufZugStart: (e: React.DragEvent, teilnahmeId: string) => void
  aufZugEnde: () => void
  aufName: (teilnahmeId: string) => void
  aufEntfernen: (teilnahmeId: string) => void
  aufAufheben: () => void
}) {
  const [suche, setSuche] = useState('')
  const [filter, setFilter] = useState<ListenFilter>('alle')
  const ohneMenge = useMemo(() => new Set(ohne), [ohne])
  const sichtbar = schuetzenFiltern(zeilen, filter, ohneMenge, suche)

  return (
    <div className="jagd-verteilen-schuetzen" aria-label="Schützen">
      <div className="jagd-verteilen-suche">
        <select
          value={filter}
          aria-label="Schützen filtern"
          autoComplete="off"
          onChange={(e) => setFilter(e.target.value as ListenFilter)}
        >
          {LISTEN_FILTER.map((f) => (
            <option key={f.wert} value={f.wert}>
              {f.label} ({zeilen.filter((z) => passtFilter(z, f.wert, ohneMenge)).length})
            </option>
          ))}
        </select>
        <input
          type="search"
          value={suche}
          placeholder="Name suchen …"
          aria-label="Schützen nach Namen suchen"
          autoComplete="off"
          onChange={(e) => setSuche(e.target.value)}
          onKeyDown={(e) => {
            // Escape leert das Feld — von Hand, Firefox tut es bei `search`
            // nicht. `preventDefault` sagt dem Standwahl-Listener am
            // `document`, dass dieses Escape erledigt ist (Schlusslesung F6;
            // `stopPropagation` allein trug nicht, s. dort).
            if (e.key === 'Escape' && suche) {
              e.preventDefault()
              setSuche('')
            }
          }}
        />
      </div>
      {standwahl ? (
        <div className="jagd-verteilen-schuetzen-kopf">
          <strong>Wer kommt auf {standwahlName}?</strong>
          {standwahlInhaber && <span className="jagd-verteilen-rolle"> · jetzt {standwahlInhaber}</span>}
          {standwahlGrund && <span className="jagd-verteilen-grund"> — {standwahlGrund}</span>}
          <div className="jagd-treiben-knoepfe">
            {entfernen && (
              <button type="button" className="zentrale-abbrechen" disabled={gesperrt} onClick={() => aufEntfernen(entfernen.teilnahmeId)}>
                {entfernen.text}
              </button>
            )}
            <button type="button" className="zentrale-abbrechen" onClick={aufAufheben}>
              aufheben
            </button>
          </div>
        </div>
      ) : (
        <p className="jagd-verteilen-schuetzen-kopf zentrale-sub">Auf einen Stand ziehen</p>
      )}
      {/* `role="status"` steht immer da, damit Screenreader das Erscheinen der Meldung ansagen (Codex 2a/B F2). */}
      <p role="status" className={`jagd-verteilen-status${sichtbar.length === 0 ? ' jagd-verteilen-schuetzen-kopf zentrale-sub' : ''}`}>
        {sichtbar.length === 0 ? listeLeerText(filter, suche) : null}
      </p>
      <ul role="list">
        {sichtbar.map((z) => {
          const antwort = antwortText(z.status)
          const ohneKonto = spalte === JAGDWEIT && z.userId === null
          const ziehbar = !gesperrt && !ohneKonto
          // Mit Standwahl ist dieselbe Zeile zusätzlich ein Knopf — und bleibt
          // ziehbar, damit ein Zug die Standwahl beenden kann (Codex D1, P2b B2).
          // Ein `<button>` ginge nicht: Firefox startet an ihm kein HTML5-Ziehen.
          const grund = standwahl ? (standwahlGrund ? 'Stand gesperrt' : personGrund(z.teilnahmeId)) : null
          const waehlbar = standwahl !== null && !gesperrt && grund === null
          const waehle = () => {
            if (waehlbar) aufName(z.teilnahmeId)
          }
          // Das `li` bleibt Listenelement; Rolle, Fokus und Ziehen trägt das
          // innere Element (Codex P2b Delta 1, Punkt 4).
          return (
            <li key={z.teilnahmeId}>
              <div
                className={`jagd-verteilen-schuetze${ziehbar ? ' ziehbar' : ''}${waehlbar ? ' waehlbar' : ''}${standwahl && !waehlbar ? ' aus' : ''}`}
                draggable={ziehbar}
                title={grund ?? (ohneKonto ? 'Ohne Konto nur je Treiben' : undefined)}
                role={standwahl ? 'button' : undefined}
                tabIndex={waehlbar ? 0 : undefined}
                aria-disabled={standwahl ? !waehlbar : undefined}
                onClick={waehle}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    waehle()
                  }
                }}
                onDragStart={(e) => aufZugStart(e, z.teilnahmeId)}
                onDragEnd={aufZugEnde}
              >
                {z.name}{' '}
                <span className="jagd-verteilen-rolle">
                  {antwort && <span className={`jagd-verteilen-antwort ist-${z.status}`}>· {antwort} </span>}·{' '}
                  {grund ?? (ohneKonto ? 'nur je Treiben' : <Inhalt zelle={z.zellen[spalte]} />)}
                </span>
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function Tabelle({
  zeilen,
  spalten,
  laeuftZelle,
  gesperrt,
  kartenSpalte,
  geltend,
  aufKarte,
  aufOeffnen,
}: {
  zeilen: Zeile[]
  spalten: Spalte[]
  laeuftZelle: string | null
  gesperrt: boolean
  kartenSpalte: string
  /** `null` = nur eine Spalte, nichts zu kennzeichnen. */
  geltend: string | null
  aufKarte: (s: string) => void
  aufOeffnen: (teilnahmeId: string, spalte: string, ort: DOMRect) => void
}) {
  return (
    <div className="jagd-verteilen-rahmen">
      <table className="zentrale-tabelle jagd-verteilen-tabelle">
        <thead>
          <tr>
            <th scope="col">Schütze</th>
            {spalten.map((s) => (
              <th key={s.schluessel} scope="col" aria-current={s.schluessel === kartenSpalte ? 'true' : undefined}>
                {/* Gesperrt wie die Zellen: während einer Rückfrage ist die
                    Kartenspalte ihr Kontext (Schlusslesung P2b F2). */}
                <button
                  type="button"
                  className="jagd-verteilen-kopf"
                  disabled={gesperrt}
                  onClick={() => aufKarte(s.schluessel)}
                >
                  {s.titel}
                </button>
                <span className="jagd-verteilen-zaehler">
                  {s.schluessel === geltend && <strong>gilt in der App · </strong>}
                  {s.ohneStand} ohne Stand · {s.frei} frei
                  {!s.schreibbar && s.treiben && s.treiben.status !== 'pending' ? ` · ${s.treiben.status}` : ''}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {zeilen.map((z) => (
            <tr key={z.teilnahmeId}>
              <th scope="row">
                {z.name}
                {z.rolle === 'treiber' || z.rolle === 'jagdleiter' ? (
                  <span className="jagd-verteilen-rolle"> · {z.rolle === 'treiber' ? 'Treiber' : 'Jagdleiter'}</span>
                ) : null}
              </th>
              {spalten.map((s) => {
                const schluessel = `${z.teilnahmeId}|${s.schluessel}`
                const ohneKonto = s.schluessel === JAGDWEIT && z.userId === null
                return (
                  <td key={s.schluessel}>
                    <button
                      type="button"
                      className="jagd-verteilen-zelle"
                      data-zelle={schluessel}
                      disabled={gesperrt || !s.schreibbar || ohneKonto}
                      title={ohneKonto ? 'Ohne Konto nur je Treiben' : undefined}
                      aria-haspopup="listbox"
                      onClick={(e) => aufOeffnen(z.teilnahmeId, s.schluessel, e.currentTarget.getBoundingClientRect())}
                    >
                      {laeuftZelle === schluessel ? 'speichert …' : ohneKonto ? 'nur je Treiben' : <Inhalt zelle={z.zellen[s.schluessel]} />}
                    </button>
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Inhalt({ zelle }: { zelle: Zelle }) {
  const { direkt, geerbt } = zelle
  if (direkt) {
    return (
      <>
        {direkt.verfuegbar && direkt.stand ? (
          <span>{direkt.stand.name}</span>
        ) : (
          <span className="jagd-verteilen-rot">Stand nicht verfügbar</span>
        )}
        {direkt.sperre === 'gesperrt' && <span className="jagd-verteilen-rot"> gesperrt</span>}
      </>
    )
  }
  if (geerbt) {
    return (
      <>
        <span className="jagd-verteilen-geerbt">
          ↳ {geerbt.verfuegbar ? geerbt.stand.name : <span className="jagd-verteilen-rot">Stand nicht verfügbar</span>} (jagdweit)
        </span>
        {geerbt.belegtVon && <span className="jagd-verteilen-rot"> auch {geerbt.belegtVon}</span>}
        {geerbt.sperre === 'gesperrt' && <span className="jagd-verteilen-rot"> gesperrt</span>}
        {geerbt.ausserhalb && <span className="jagd-verteilen-gelb"> nicht in der Standmenge</span>}
      </>
    )
  }
  return <span className="jagd-verteilen-geerbt">—</span>
}

/**
 * Die Auswahlliste einer Zelle (E1, Eingabe-Vertrag). **Kein natives
 * `<select>`:** dort ändert eine Pfeiltaste in Firefox und Chrome/Windows den
 * Wert, und jede Taste wäre ein Write. Hier bewegen Pfeile nur die Markierung;
 * geschrieben wird erst bei Klick oder Enter auf einen Eintrag. Escape, Tab,
 * Fokusverlust und Klick ausserhalb schliessen ohne Write; der Fokus kehrt nur
 * nach Escape zur Zelle zurück. Gerendert ausserhalb des scrollenden Rahmens
 * (`createPortal` nach `.zentrale`, `position: fixed`), sonst schnitte
 * `overflow` sie ab.
 */
function Liste({
  daten,
  zeile,
  spalte,
  ort,
  aufWahl,
  aufSchliessen,
}: {
  daten: VerteilenDaten
  zeile: Zeile | null
  spalte: Spalte | null
  ort: DOMRect
  aufWahl: (standId: string | null) => void
  aufSchliessen: (fokusZurueck: boolean) => void
}) {
  const liste = useRef<HTMLUListElement>(null)
  // -1: nichts markiert — Enter wählt erst, wenn eine Pfeiltaste oder die Maus markiert hat.
  const [aktiv, setAktiv] = useState(-1)

  const eintraege: { schluessel: string; text: string; standId: string | null; aus: string | null }[] = []
  if (zeile && spalte) {
    const zelle = zeile.zellen[spalte.schluessel]
    if (zelle.direkt) {
      eintraege.push({ schluessel: 'leeren', text: leerenText(daten, spalte.schluessel, zeile.teilnahmeId), standId: null, aus: null })
    }
    // Ausgeschiedene bekommen nichts Neues, nur „entfernen" (E5).
    const t = daten.teilnehmer.find((x) => x.id === zeile.teilnahmeId)
    if (t && zuweisbar(t)) {
      for (const a of angebote(daten, spalte.schluessel, zeile.teilnahmeId)) {
        eintraege.push({ schluessel: a.standId, text: angebotText(a), standId: a.standId, aus: angebotAus(a, daten) })
      }
    }
  }

  useEffect(() => {
    // Ohne `preventScroll` könnte das Fokussieren die Seite bewegen — und das
    // Scrollen schlösse die Liste sofort wieder (s. unten).
    liste.current?.focus({ preventScroll: true })
  }, [])

  // Klick ausserhalb schliesst ohne Write, ohne den Fokus zu verbiegen.
  // **Scrollen ausserhalb ebenso** (Codex Delta 2): die Liste steht fest
  // (`position: fixed`), die Zeile darunter wandert — gewählt würde für die
  // ursprüngliche Person, sichtbar wäre eine andere. Ein Scrollen IN der Liste
  // schliesst nicht. `scroll` blubbert nicht, deshalb in der Capture-Phase.
  useEffect(() => {
    // Bei `resize` ist das Ziel das `window`, kein DOM-Knoten — `contains()`
    // würfe dort (Codex Delta 3). Was kein Knoten ist, gilt als „außerhalb".
    const weg = (e: Event) => {
      const ziel = e.target
      if (!(ziel instanceof Node) || !liste.current?.contains(ziel)) aufSchliessen(false)
    }
    document.addEventListener('mousedown', weg)
    window.addEventListener('scroll', weg, true)
    window.addEventListener('resize', weg)
    return () => {
      document.removeEventListener('mousedown', weg)
      window.removeEventListener('scroll', weg, true)
      window.removeEventListener('resize', weg)
    }
  }, [aufSchliessen])

  if (!zeile || !spalte) return null

  const waehlbar = (i: number) => eintraege[i] && eintraege[i].aus === null
  const bewege = (schritt: number) => {
    if (eintraege.length === 0) return
    let i = aktiv < 0 && schritt < 0 ? 0 : aktiv
    for (let n = 0; n < eintraege.length; n++) {
      i = (i + schritt + eintraege.length) % eintraege.length
      if (waehlbar(i)) break
    }
    setAktiv(i)
  }

  const oben = Math.min(ort.bottom + 2, window.innerHeight - 320)
  return createPortal(
    <ul
      ref={liste}
      role="listbox"
      tabIndex={-1}
      aria-label={`${zeile.name} — ${spalte.titel}`}
      aria-activedescendant={eintraege[aktiv] ? `jagd-verteilen-eintrag-${aktiv}` : undefined}
      className="jagd-verteilen-liste"
      style={{ position: 'fixed', top: Math.max(8, oben), left: Math.min(ort.left, window.innerWidth - 340) }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          bewege(1)
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          bewege(-1)
        } else if (e.key === 'Enter') {
          e.preventDefault()
          // `repeat`: ein gehaltenes Enter — oder das, das die Liste geöffnet hat
          // und weiterläuft — darf nicht als Auswahl durchfallen (Fable Delta 7).
          if (!e.repeat && waehlbar(aktiv)) aufWahl(eintraege[aktiv].standId)
        } else if (e.key === 'Escape') {
          e.preventDefault()
          aufSchliessen(true)
        } else if (e.key === 'Tab') {
          aufSchliessen(false)
        }
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) aufSchliessen(false)
      }}
    >
      {/* Für wen gewählt wird, sichtbar — nicht nur im aria-label. */}
      <li role="presentation" className="jagd-verteilen-listenkopf">
        {zeile.name} · {spalte.titel}
      </li>
      {eintraege.length === 0 && <li className="jagd-verteilen-eintrag-aus">Keine Stände in dieser Spalte.</li>}
      {eintraege.map((e, i) => (
        <li
          key={e.schluessel}
          id={`jagd-verteilen-eintrag-${i}`}
          role="option"
          aria-selected={i === aktiv}
          aria-disabled={e.aus !== null}
          className={`jagd-verteilen-eintrag${i === aktiv ? ' aktiv' : ''}${e.aus !== null ? ' aus' : ''}`}
          onMouseEnter={() => setAktiv(i)}
          onClick={() => {
            if (e.aus === null) aufWahl(e.standId)
          }}
        >
          {e.text}
          {e.aus && <span className="jagd-verteilen-grund"> — {e.aus}</span>}
        </li>
      ))}
    </ul>,
    // In `.zentrale`, nicht in `body`: die Palette ist dort gescopet
    // (`zentrale.css`), an `body` hätte die Liste keinen Hintergrund.
    document.querySelector('.zentrale') ?? document.body,
  )
}

function angebotText(a: Angebot): string {
  let text = a.name
  if (a.inhaber) text += ` · ${a.inhaber.name}`
  if (a.erbtHier) text += ` · jagdweit ${a.erbtHier}`
  return text
}
