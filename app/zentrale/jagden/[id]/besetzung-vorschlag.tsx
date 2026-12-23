'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { beginn, fruehereJagden, type FruehereJagd } from '../../fruehere-jagden'
import { vollstaendig } from '../../laden'
import { terminText } from '../jagden'
import {
  besetzungVorschlagen,
  nochGleich,
  ohneNeuenVorbehalt,
  type Besetzung,
  type FruehererStand,
  type HuntDrive,
  type VerteilenDaten,
} from './verteilen'

/**
 * „Wer saß im November wo?" — die Einteilung eines früheren Treibens als
 * Vorschlag für ein geplantes (Notiz Söder §5.2). Vor dem Klick wird nichts
 * geschrieben; die Regeln stehen in `verteilen.ts`, Teil 4.
 *
 * **Geschrieben wird NICHT über `treiben_stand_umsetzen`** (141/164): die RPC
 * überschreibt den Inhaber und räumt die Person von ihrem anderen Stand. Hier
 * steht „ist noch leer" im Schreibbefehl selbst, die Datenbank prüft es also
 * erneut, auch wenn App und zweiter Browser gleichzeitig arbeiten. Dass niemand
 * zweimal im selben Treiben steht, hält der Index aus 061.
 */

type FrueheresTreiben = { id: string; name: string; hunt_drive_stands: FruehererStand[] }
type Geladen<T> = 'laedt' | 'fehler' | T[]
type Ausgang = 'uebernommen' | 'uebersprungen' | 'fehlgeschlagen' | 'unbekannt'

const AUSGAENGE: { ausgang: Ausgang; titel: string }[] = [
  { ausgang: 'uebernommen', titel: 'übernommen' },
  { ausgang: 'uebersprungen', titel: 'übersprungen' },
  { ausgang: 'fehlgeschlagen', titel: 'fehlgeschlagen' },
  { ausgang: 'unbekannt', titel: 'unbekannt, bitte in der Tabelle nachsehen' },
]

export default function BesetzungVorschlag({
  revierId,
  eigeneId,
  daten,
  treiben,
  gesperrt,
  frischLesen,
  mitRiegel,
}: {
  revierId: string
  eigeneId: string
  daten: VerteilenDaten
  /** Geplante Treiben mit gespeicherten Ständen; leer, solange eines läuft. */
  treiben: HuntDrive[]
  gesperrt: boolean
  frischLesen: (client: ReturnType<typeof createClient>) => Promise<VerteilenDaten>
  /** Der eine Schreibriegel der Seite samt Neuladen; gibt die Fehlermeldung zurück. */
  mitRiegel: (arbeit: () => Promise<void>) => Promise<string | null>
}) {
  const [jagden, setJagden] = useState<Geladen<FruehereJagd> | null>(null)
  const [jagdId, setJagdId] = useState('')
  const [altes, setAltes] = useState<Geladen<FrueheresTreiben>>([])
  const [altesId, setAltesId] = useState('')
  const [zielWahl, setZielWahl] = useState('')
  /**
   * Von Hand gesetzt, je Standzeile: abgewählt, oder angehakt mit dem Stand, der
   * dabei zu sehen war. Kommt ein Vorbehalt dazu, gilt der Haken nicht mehr.
   */
  const [haken, setHaken] = useState<ReadonlyMap<string, false | Besetzung>>(new Map())
  const [bericht, setBericht] = useState<{ ausgang: Ausgang; text: string }[] | null>(null)
  const [fehler, setFehler] = useState<string | null>(null)
  /** Läuft das Übernehmen, steht hier der Fortschritt. */
  const [schreibt, setSchreibt] = useState<string | null>(null)
  /** Entwertet Antworten zu einer abgewählten Jagd und nach „Schließen“. */
  const anfrage = useRef(0)
  /** Der geklickte Knopf ist nach dem Lauf oft weg oder gesperrt, der Fokus geht zum Ergebnis. */
  const ergebnis = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (bericht || fehler) ergebnis.current?.focus()
  }, [bericht, fehler])
  /** Öffnen und Schließen nehmen den geklickten Knopf weg, der Fokus zieht mit um. */
  const bereich = useRef<HTMLElement>(null)
  const ausloeser = useRef<HTMLButtonElement>(null)
  const offen = jagden !== null
  const warOffen = useRef(false)
  useEffect(() => {
    if (offen === warOffen.current) return
    warOffen.current = offen
    if (offen) bereich.current?.focus()
    else ausloeser.current?.focus()
  }, [offen])

  // Verschwindet das gewählte Treiben, wird nicht still ein anderes Ziel daraus.
  const zielId = treiben.some((t) => t.id === zielWahl) ? zielWahl : ''
  const quelle = Array.isArray(altes) ? altes.find((t) => t.id === altesId) : undefined
  const vorschlag = useMemo(
    () => (zielId && quelle ? besetzungVorschlagen(daten, zielId, quelle.hunt_drive_stands) : null),
    [daten, zielId, quelle],
  )
  const angehakt = (v: Besetzung) => {
    const h = haken.get(v.zeileId)
    return v.waehlbar && h !== false && (v.sicher || (!!h && ohneNeuenVorbehalt(h, v)))
  }
  const gewaehlt = vorschlag?.vorschlaege.filter(angehakt) ?? []

  async function oeffnen() {
    const nr = ++anfrage.current
    bereich.current?.focus()
    setJagden('laedt')
    try {
      const liste = await fruehereJagden(createClient(), revierId, eigeneId)
      if (nr === anfrage.current) setJagden(liste)
    } catch {
      if (nr === anfrage.current) setJagden('fehler')
    }
  }

  function zuruecksetzen() {
    setHaken(new Map())
    setBericht(null)
    setFehler(null)
  }

  async function waehleJagd(id: string) {
    const nr = ++anfrage.current
    setJagdId(id)
    setAltesId('')
    zuruecksetzen()
    if (!id) {
      setAltes([])
      return
    }
    setAltes('laedt')
    try {
      const client = createClient()
      const zeilen = vollstaendig<FrueheresTreiben>(
        await client
          .from('hunt_drives')
          .select(
            'id, name, hunt_drive_stands ( map_object_id, participant_id, map_objects ( name ), hunt_participants ( user_id, kontakt_id, role ) )',
            { count: 'exact' },
          )
          .eq('hunt_id', id)
          .order('sequence', { ascending: true })
          .order('created_at', { ascending: true }),
        'Treiben',
      )
      // Wer die Leitung inzwischen verloren hat, bekäme eine still gekürzte Menge.
      if (!(await fruehereJagden(client, revierId, eigeneId)).some((j) => j.id === id)) throw new Error('nicht mehr geleitet')
      if (nr === anfrage.current) setAltes(zeilen)
    } catch {
      if (nr === anfrage.current) setAltes('fehler')
    }
  }

  async function uebernehmen() {
    if (!quelle || gewaehlt.length === 0 || schreibt) return
    // Ein alter Bericht darf nicht neben einem neuen Fehler stehen bleiben.
    setBericht(null)
    setFehler(null)
    setSchreibt('Wird übernommen …')
    const meldung = await mitRiegel(async () => {
      const client = createClient()
      const zeilen: { ausgang: Ausgang; text: string }[] = []
      for (const [i, v] of gewaehlt.entries()) {
        setSchreibt(`Wird übernommen, ${i + 1} von ${gewaehlt.length} …`)
        const wer = `${v.name} auf ${v.standName}`
        // Alles, worauf die Vorschau beruht, vor JEDEM Stand frisch: die Datenbank
        // prüft beim Schreiben nur „noch leer", nicht ob die Person noch dabei, der
        // Stand gesperrt oder das Treiben gestartet ist. Ganz schliessen lässt sich
        // das Fenster ohne Migration nicht.
        let neu: VerteilenDaten
        try {
          neu = await frischLesen(client)
        } catch (e) {
          if (zeilen.length === 0) throw e
          zeilen.push({ ausgang: 'uebersprungen', text: `${wer} (vorher nicht zu prüfen, oder die Jagd ist gestartet)` })
          continue
        }
        // Wie beim Einteilen von Hand (B9): läuft irgendein Treiben, wird nicht verteilt.
        if (!verteilbar(neu.treiben, zielId)) {
          zeilen.push({ ausgang: 'uebersprungen', text: `${wer} (das Treiben ist nicht mehr geplant, oder ein anderes läuft)` })
          continue
        }
        if (!nochGleich(v, besetzungVorschlagen(neu, zielId, quelle.hunt_drive_stands))) {
          zeilen.push({ ausgang: 'uebersprungen', text: `${wer} (hat sich inzwischen geändert)` })
          continue
        }
        const ergebnisZeile = await einteilen(client, zielId, v, wer)
        zeilen.push(ergebnisZeile)
        // Erledigt: wird der Stand später wieder frei, gilt der alte Haken nicht mehr.
        if (ergebnisZeile.ausgang === 'uebernommen')
          setHaken((h) => {
            const rest = new Map(h)
            rest.delete(v.zeileId)
            return rest
          })
      }
      // Die Haken bleiben: wer den Rest nachholt, soll Abgewähltes nicht wieder angehakt finden.
      setBericht(zeilen)
    })
    setFehler(meldung)
    setSchreibt(null)
  }

  if (jagden === null) {
    return (
      <div className="jagd-besetzung">
        <button
          ref={ausloeser}
          type="button"
          className="zentrale-abbrechen"
          onClick={() => void oeffnen()}
          disabled={gesperrt || treiben.length === 0}
        >
          Besetzung aus früherer Jagd vorschlagen
        </button>
        {treiben.length === 0 && (
          <p className="zentrale-sub">Dafür braucht es ein geplantes Treiben mit gespeicherten Ständen.</p>
        )}
      </div>
    )
  }

  return (
    <section ref={bereich} tabIndex={-1} className="jagd-besetzung" aria-label="Besetzung aus früherer Jagd">
      <p className="zentrale-sub">
        Zeigt, wer damals eingeteilt war und wieder dabei ist. Bestehende Einteilungen bleiben, geschrieben wird erst
        mit „übernehmen“.
      </p>
      {jagden === 'laedt' && <p className="zentrale-sub">Frühere Jagden werden geladen …</p>}
      {jagden === 'fehler' && (
        <p className="zentrale-fehler" role="alert">
          Frühere Jagden ließen sich nicht laden.{' '}
          <button type="button" className="zentrale-abbrechen" onClick={() => void oeffnen()}>
            Erneut versuchen
          </button>
        </p>
      )}
      {Array.isArray(jagden) && jagden.length === 0 && (
        <p className="zentrale-sub">Keine beendete Jagd in diesem Revier, die du geleitet hast.</p>
      )}
      {Array.isArray(jagden) && jagden.length > 0 && (
        <div className="jagd-besetzung-wahl">
          <label>
            <span>Frühere Jagd</span>
            <select value={jagdId} onChange={(e) => void waehleJagd(e.target.value)} disabled={gesperrt}>
              <option value="">Bitte wählen</option>
              {jagden.map((j) => (
                <option key={j.id} value={j.id}>
                  {terminText(beginn(j), false)} · {j.name ?? 'Ohne Namen'}
                </option>
              ))}
            </select>
          </label>
          {Array.isArray(altes) && altes.length > 0 && (
            <label>
              <span>Treiben damals</span>
              <select
                value={altesId}
                onChange={(e) => {
                  setAltesId(e.target.value)
                  zuruecksetzen()
                }}
                disabled={gesperrt}
              >
                <option value="">Bitte wählen</option>
                {altes.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.hunt_drive_stands.filter((s) => s.participant_id).length} eingeteilt)
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            <span>Für das neue Treiben</span>
            <select
              value={zielId}
              onChange={(e) => {
                setZielWahl(e.target.value)
                zuruecksetzen()
              }}
              disabled={gesperrt}
            >
              <option value="">Bitte wählen</option>
              {treiben.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {altes === 'laedt' && <p className="zentrale-sub">Treiben werden geladen …</p>}
      {altes === 'fehler' && (
        <p className="zentrale-fehler" role="alert">
          Die Treiben ließen sich nicht laden.{' '}
          <button type="button" className="zentrale-abbrechen" onClick={() => {
              bereich.current?.focus()
              void waehleJagd(jagdId)
            }}>
            Erneut versuchen
          </button>
        </p>
      )}
      {jagdId && Array.isArray(altes) && altes.length === 0 && (
        <p className="zentrale-sub">Keine Treiben gefunden oder nicht lesbar.</p>
      )}

      <div ref={ergebnis} tabIndex={-1} role="status" className="jagd-besetzung-ergebnis">
        {schreibt && <p className="zentrale-sub">{schreibt}</p>}
        {fehler && <p className="zentrale-fehler">{fehler}</p>}
        {bericht &&
          AUSGAENGE.map(({ ausgang, titel }) => {
            const zeilen = bericht.filter((b) => b.ausgang === ausgang)
            if (zeilen.length === 0) return null
            return (
              <p key={ausgang} className={ausgang === 'uebernommen' ? 'zentrale-hinweis' : 'zentrale-fehler'}>
                {zeilen.length} {titel}: {zeilen.map((z) => z.text).join(', ')}
              </p>
            )
          })}
      </div>

      {vorschlag && (
        <>
          {vorschlag.vorschlaege.length === 0 && <p className="zentrale-sub">Kein weiterer Vorschlag.</p>}
          <ul role="list" className="jagd-besetzung-liste">
            {vorschlag.vorschlaege.map((v) => (
              <li key={v.zeileId}>
                <label>
                  <input
                    type="checkbox"
                    checked={angehakt(v)}
                    disabled={gesperrt || !v.waehlbar}
                    onChange={(e) => {
                      const an = e.target.checked
                      setHaken((h) => new Map(h).set(v.zeileId, an && v))
                    }}
                  />{' '}
                  <strong>{v.standName}</strong>: {v.name}
                  {v.hinweise.length > 0 && <span className="zentrale-sub"> ({v.hinweise.join('; ')})</span>}
                </label>
              </li>
            ))}
          </ul>
          {vorschlag.uebrig.length > 0 && (
            <ul className="zentrale-sub">
              {vorschlag.uebrig.map((u) => (
                <li key={u}>{u}</li>
              ))}
            </ul>
          )}
        </>
      )}

      <div className="jagd-treiben-knoepfe">
        {vorschlag && vorschlag.vorschlaege.length > 0 && (
          <button
            type="button"
            className="zentrale-knopf"
            onClick={() => void uebernehmen()}
            disabled={gesperrt || gewaehlt.length === 0}
          >
            {gewaehlt.length} übernehmen
          </button>
        )}
        <button
          type="button"
          className="zentrale-abbrechen"
          onClick={() => {
            anfrage.current++
            setJagden(null)
            setJagdId('')
            setAltes([])
            setAltesId('')
            setZielWahl('')
            zuruecksetzen()
          }}
          disabled={gesperrt}
        >
          Schließen
        </button>
      </div>
    </section>
  )
}

function verteilbar(treiben: readonly { id: string; status: string }[], zielId: string): boolean {
  return treiben.every((t) => (t.id === zielId ? t.status === 'pending' : t.status !== 'active')) && treiben.some((t) => t.id === zielId)
}

/** Ein Stand, eine bedingte Änderung. Was wirklich dasteht, entscheidet die Kontroll-Lesung. */
async function einteilen(
  client: ReturnType<typeof createClient>,
  treibenId: string,
  v: Besetzung,
  wer: string,
): Promise<{ ausgang: Ausgang; text: string }> {
  const { data, error } = await client
    .from('hunt_drive_stands')
    .update({ participant_id: v.teilnahmeId })
    .eq('id', v.zeileId)
    .eq('drive_id', treibenId)
    .is('participant_id', null)
    .select('participant_id')
  if (!error && data.length === 1) return { ausgang: 'uebernommen', text: wer }
  if (error?.code === '23505') return { ausgang: 'uebersprungen', text: `${wer} (steht schon in diesem Treiben)` }
  if (error?.code) return { ausgang: 'fehlgeschlagen', text: `${wer} (${error.message})` }

  // 0 Zeilen oder verlorene Antwort. Der Browser wiederholt ein abgebrochenes
  // Schreiben von selbst; dann trifft der zweite Versuch die eigene Einteilung.
  const da = await client.from('hunt_drive_stands').select('participant_id').eq('id', v.zeileId).maybeSingle()
  if (da.error) return { ausgang: 'unbekannt', text: wer }
  if (da.data?.participant_id === v.teilnahmeId) return { ausgang: 'uebernommen', text: wer }
  // Ein leerer Stand belegt nicht, dass nichts ankam: das Schreiben kann noch warten.
  if (error) return { ausgang: 'unbekannt', text: `${wer} (keine Verbindung)` }
  return { ausgang: 'uebersprungen', text: `${wer} (inzwischen besetzt oder nicht mehr änderbar)` }
}
