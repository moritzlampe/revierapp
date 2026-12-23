'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { terminText } from '../jagden/jagden'
import { beginn, fruehereJagden, type FruehereJagd } from '../fruehere-jagden'
import { vollstaendig } from '../laden'
import { sichtbarerName } from '../namen'
import type { Standgruppe } from './standgruppen'
import {
  ergebnisText,
  namensEinwand,
  namensVorbelegung,
  speichereVorlagen,
  vorlagenAus,
  type Ergebnis,
  type TreibenQuelle,
} from './vorlagen'

/** Ein Ladefehler ist nie eine leere Liste — deshalb drei Zustände, nicht zwei. */
type Geladen<T> = 'laedt' | 'fehler' | T[]

/**
 * „Aus früherer Jagd": Treiben einer beendeten Jagd als Standgruppen übernehmen.
 *
 * Steht in der Spalte an der Stelle der Liste. Solange sie offen ist, sperrt der
 * Modus `uebernehmen` Reiterleiste und Klapp-Winkel (`gruppeOffen` in
 * `../revierkarte.tsx`), die Auswahl kann also nicht unterwegs verschwinden und
 * darf hier liegen.
 */
export default function AusJagd({
  revierId,
  eigeneId,
  gruppen,
  waehlbareIds,
  busy,
  fuehreAus,
  aufSchliessen,
}: {
  revierId: string
  eigeneId: string
  gruppen: Standgruppe[]
  waehlbareIds: string[]
  busy: boolean
  fuehreAus: (was: string, arbeit: () => Promise<void>, danach: () => void) => Promise<void>
  aufSchliessen: () => void
}) {
  const [jagden, setJagden] = useState<Geladen<FruehereJagd>>('laedt')
  const [jagdId, setJagdId] = useState('')
  const [treiben, setTreiben] = useState<Geladen<TreibenQuelle>>([])
  // Abgeleitet, nicht gespeichert: wird ein Stand bei offener Auswahl umgetypt
  // oder gelöscht, fällt er mit dem nächsten Laden heraus.
  const vorlagen = useMemo(
    () => (Array.isArray(treiben) ? vorlagenAus(treiben, new Set(waehlbareIds)) : treiben),
    [treiben, waehlbareIds],
  )
  /** treibenId → getippter Name. Nur Angekreuzte stehen darin. */
  const [auswahl, setAuswahl] = useState<ReadonlyMap<string, string>>(new Map())
  const [bericht, setBericht] = useState<{ id: string; name: string; text: string; ergebnis: Ergebnis }[] | null>(null)
  /** Entwertet die Antwort zu einer inzwischen abgewählten Jagd. */
  const anfrage = useRef(0)
  /** Der Knopf, der hierher führte, ist weg — der Fokus muss mit, auch zum Bericht und zurück. */
  const rahmen = useRef<HTMLDivElement>(null)
  const zeigtBericht = bericht !== null
  useEffect(() => rahmen.current?.focus(), [zeigtBericht])

  const ladeJagden = useCallback(async () => {
    try {
      setJagden(await fruehereJagden(createClient(), revierId, eigeneId))
    } catch {
      setJagden('fehler')
    }
  }, [revierId, eigeneId])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- setzt erst nach der Antwort
    void ladeJagden()
  }, [ladeJagden])

  async function waehleJagd(id: string) {
    const nr = ++anfrage.current
    setJagdId(id)
    setAuswahl(new Map())
    if (!id) {
      setTreiben([])
      return
    }
    setTreiben('laedt')
    try {
      const zeilen = vollstaendig<TreibenQuelle>(
        await createClient()
          .from('hunt_drives')
          .select('id, name, hunt_drive_stands ( map_object_id )', { count: 'exact' })
          .eq('hunt_id', id)
          .order('sequence', { ascending: true })
          .order('created_at', { ascending: true }),
        'Treiben',
      )
      if (nr === anfrage.current) setTreiben(zeilen)
    } catch {
      if (nr === anfrage.current) setTreiben('fehler')
    }
  }

  function setzeName(id: string, name: string | null) {
    setAuswahl((vorher) => {
      const nachher = new Map(vorher)
      if (name === null) nachher.delete(id)
      else nachher.set(id, name)
      return nachher
    })
  }

  const gewaehlt = (Array.isArray(vorlagen) ? vorlagen : [])
    .filter((v) => auswahl.has(v.treibenId) && v.staende.length > 0)
    .map((v) => ({ ...v, name: sichtbarerName(auswahl.get(v.treibenId) ?? '') }))
  const einwaende = new Map(
    gewaehlt.map((v) => [
      v.treibenId,
      namensEinwand(
        v.name,
        gruppen,
        gewaehlt.filter((x) => x.treibenId !== v.treibenId).map((x) => x.name),
      ),
    ]),
  )
  const bereit = gewaehlt.length > 0 && [...einwaende.values()].every((e) => e === null)

  function speichern() {
    if (!bereit) return
    void fuehreAus(
      'Das Übernehmen',
      async () => {
        const ergebnisse = await speichereVorlagen(createClient(), revierId, gewaehlt)
        setBericht(
          gewaehlt.map((v, i) => ({
            id: v.treibenId,
            name: v.name,
            ergebnis: ergebnisse[i],
            text: ergebnisText(ergebnisse[i], v.staende.length),
          })),
        )
      },
      () => {},
    )
  }

  if (bericht) {
    // Nur was sicher nicht dasteht, lässt sich gefahrlos noch einmal versuchen.
    const offen = new Set(bericht.filter((b) => b.ergebnis === 'fehlt' || b.ergebnis === 'vergeben').map((b) => b.id))
    return (
      <div className="revier-aus-jagd" ref={rahmen} tabIndex={-1} aria-label="Ergebnis der Übernahme">
        <ul className="revier-aus-jagd-liste" role="status">
          {bericht.map((b) => (
            <li key={b.id} className={b.ergebnis === 'gespeichert' ? undefined : 'zentrale-fehler'}>
              <strong>{b.name}</strong>: {b.text}
            </li>
          ))}
        </ul>
        <div className="revier-aus-jagd-fuss">
          {offen.size > 0 && (
            <button
              type="button"
              className="zentrale-knopf"
              onClick={() => {
                setAuswahl((vorher) => new Map([...vorher].filter(([id]) => offen.has(id))))
                setBericht(null)
              }}
              disabled={busy}
            >
              Zurück zur Auswahl
            </button>
          )}
          <button
            type="button"
            className={offen.size > 0 ? 'zentrale-abbrechen' : 'zentrale-knopf'}
            onClick={aufSchliessen}
            disabled={busy}
          >
            Zurück zur Liste
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="revier-aus-jagd" ref={rahmen} tabIndex={-1} aria-label="Aus früherer Jagd">
      <p className="zentrale-sub">
        Die Stände früherer Treiben als Standgruppen speichern. Sie stehen danach bei jedem Treiben als Vorlage bereit.
      </p>

      {jagden === 'laedt' ? (
        <p className="zentrale-sub">Jagden werden geladen …</p>
      ) : jagden === 'fehler' ? (
        <p className="zentrale-fehler" role="alert">
          Die früheren Jagden ließen sich nicht laden.{' '}
          <button
            type="button"
            className="zentrale-abbrechen"
            onClick={() => {
              setJagden('laedt')
              void ladeJagden()
            }}
          >
            Erneut versuchen
          </button>
        </p>
      ) : jagden.length === 0 ? (
        <p className="zentrale-leer">Keine beendete Jagd in diesem Revier, die du geleitet hast.</p>
      ) : (
        <label className="revier-gruppen-feld">
          <span>Jagd</span>
          <select value={jagdId} onChange={(e) => void waehleJagd(e.target.value)} disabled={busy}>
            <option value="">Bitte wählen</option>
            {jagden.map((j) => (
              <option key={j.id} value={j.id}>
                {terminText(beginn(j), false)} · {j.name ?? 'Ohne Namen'}
              </option>
            ))}
          </select>
        </label>
      )}

      {jagdId === '' ? null : vorlagen === 'laedt' ? (
        <p className="zentrale-sub">Treiben werden geladen …</p>
      ) : vorlagen === 'fehler' ? (
        <p className="zentrale-fehler" role="alert">
          Die Treiben ließen sich nicht laden.{' '}
          <button type="button" className="zentrale-abbrechen" onClick={() => void waehleJagd(jagdId)}>
            Erneut versuchen
          </button>
        </p>
      ) : vorlagen.length === 0 ? (
        <p className="zentrale-leer">Keine Treiben gefunden oder nicht lesbar.</p>
      ) : (
        <ul className="revier-aus-jagd-liste">
          {vorlagen.map((v) => {
            const an = auswahl.has(v.treibenId)
            const einwand = einwaende.get(v.treibenId) ?? null
            const rest = v.fest - v.staende.length
            const hinweisId = `aus-jagd-${v.treibenId}`
            return (
              <li key={v.treibenId}>
                <label className="revier-aus-jagd-wahl">
                  <input
                    type="checkbox"
                    checked={an}
                    disabled={busy || v.staende.length === 0}
                    onChange={(e) =>
                      setzeName(v.treibenId, e.target.checked ? namensVorbelegung(v.treibenName) : null)
                    }
                  />
                  <span>
                    {v.treibenName}
                    <small>
                      {v.staende.length} von {v.fest} {v.fest === 1 ? 'Stand' : 'Ständen'} übernehmbar
                      {rest > 0 ? ` · ${rest} nicht mehr wählbar` : ''}
                    </small>
                  </span>
                </label>
                {an && (
                  <label className="revier-gruppen-feld">
                    <span>Name der Vorlage</span>
                    <input
                      type="text"
                      value={auswahl.get(v.treibenId) ?? ''}
                      onChange={(e) => setzeName(v.treibenId, e.target.value)}
                      disabled={busy}
                      aria-invalid={einwand !== null}
                      aria-describedby={einwand ? hinweisId : undefined}
                    />
                  </label>
                )}
                {einwand && (
                  <p className="zentrale-hinweis" id={hinweisId}>
                    {einwand}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}

      <div className="revier-aus-jagd-fuss">
        <button type="button" className="zentrale-knopf" onClick={speichern} disabled={busy || !bereit}>
          {busy ? 'Speichert …' : 'Übernehmen'}
        </button>
        <button type="button" className="zentrale-abbrechen" onClick={aufSchliessen} disabled={busy}>
          Abbrechen
        </button>
      </div>
    </div>
  )
}
