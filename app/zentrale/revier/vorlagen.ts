/**
 * Vorlagen — Standgruppen aus vorhandenen Treiben (23.12.2026).
 *
 * Eine Vorlage IST eine Standgruppe, keine neue Art von Daten. Zwei Wege führen
 * hierher: „Aus früherer Jagd" unter „Revier" und „Stände als Vorlage speichern"
 * am Treiben. Beide schreiben über `speichereVorlagen`.
 *
 * Nur Typ-Importe, wie `standgruppen.ts` und `treiben.ts`: prüfbar mit
 * `node --experimental-strip-types` (`vorlagen.selftest.ts`).
 */
import type { createClient } from '@/lib/supabase/client'
import type { Standgruppe } from './standgruppen'

/** Ein Treiben einer früheren Jagd, auf das reduziert, was eine Vorlage braucht. */
export interface TreibenQuelle {
  id: string
  name: string
  hunt_drive_stands: { map_object_id: string | null }[]
}

export interface Vorlage {
  treibenId: string
  treibenName: string
  /** Was übernommen wird: feste Stände, die heute auf der Revierkarte wählbar sind. */
  staende: string[]
  /** Alle festen Stände des Treibens. Improvisierte Sitze gehören zu einer Jagd und zählen nicht. */
  fest: number
}

/**
 * Nur wählbare Stände: einen Stand im Papierkorb lehnt der Trigger aus 112 ab,
 * und zwar mit dem ganzen Satz. Einer, der kein Standtyp mehr ist, fiele beim
 * Laden der Vorlage still weg.
 */
export function vorlagenAus(
  treiben: readonly TreibenQuelle[],
  waehlbar: ReadonlySet<string>,
): Vorlage[] {
  return treiben.map((t) => {
    const fest = t.hunt_drive_stands.flatMap((s) => (s.map_object_id ? [s.map_object_id] : []))
    return {
      treibenId: t.id,
      treibenName: t.name,
      staende: fest.filter((id) => waehlbar.has(id)),
      fest: fest.length,
    }
  })
}

/**
 * Vorbelegung des Namensfelds. Den Standardnamen der App („Treiben 1",
 * `treibenStandardName` dort) trägt jede Jagd; als Vorlage sagt er nichts, das
 * Feld bleibt dann leer.
 */
export function namensVorbelegung(treibenName: string): string {
  return /^Treiben \d+$/.test(treibenName.trim()) ? '' : treibenName
}

/** Einwand gegen einen Vorlagennamen oder `null`. Alle Namen schon durch `sichtbarerName()`. */
export function namensEinwand(
  name: string,
  gruppen: readonly Standgruppe[],
  andere: readonly string[] = [],
): string | null {
  if (name.length === 0) return 'Bitte einen Namen eingeben.'
  if (gruppen.some((g) => g.name === name)) return 'In diesem Revier gibt es schon eine Gruppe mit diesem Namen.'
  if (andere.includes(name)) return 'Dieser Name steht zweimal in der Auswahl.'
  return null
}

export interface Auftrag {
  name: string
  staende: readonly string[]
}

export type Ergebnis = 'gespeichert' | 'leer' | 'anders' | 'fehlt' | 'vergeben' | 'unklar'

/**
 * Legt je Auftrag eine Standgruppe mit ihren Ständen an und sagt danach, was
 * wirklich in der Datenbank steht.
 *
 * **Berichtet wird das NACHGELESENE, nicht die Antwort des Schreibens.** Geht
 * eine Antwort verloren, steht die Gruppe womöglich trotzdem da. Der Satz mit
 * den Ständen ist ein Statement, gelingt also ganz oder gar nicht.
 *
 * **Die Kennung vergibt der Browser, nicht die Datenbank**, damit die eigene
 * Gruppe von einer fremden gleichen Namens zu unterscheiden ist. Chromium
 * wiederholt ein POST nach einem Verbindungsabbruch von selbst; der zweite
 * Versuch endet dann mit 23505 an der EIGENEN Zeile (im Browser gemessen,
 * 23.12.2026). Aus demselben Grund laufen die Stände auch nach einem Fehler der
 * Gruppe: steht sie, kommen sie an, steht sie nicht, lehnt der Trigger aus 112
 * sie ab.
 *
 * Wertet Schreibfehler nur über das Nachlesen: ein Fehler bei Vorlage 2 soll
 * nicht verschweigen, dass Vorlage 1 gespeichert ist.
 */
export async function speichereVorlagen(
  client: ReturnType<typeof createClient>,
  revierId: string,
  auftraege: readonly Auftrag[],
): Promise<Ergebnis[]> {
  const versuche: { id: string; staende: readonly string[]; vergeben: boolean }[] = []
  for (const { name, staende } of auftraege) {
    const id = crypto.randomUUID()
    const { error } = await client
      .from('standgruppen')
      .insert({ id, district_id: revierId, name })
      .select('id')
    versuche.push({ id, staende, vergeben: error?.code === '23505' })
    await client
      .from('standgruppen_staende')
      .insert(staende.map((map_object_id) => ({ gruppe_id: id, map_object_id })))
      .select('map_object_id')
  }

  const { data, error } = await client
    .from('standgruppen')
    .select('id, standgruppen_staende ( map_object_id )')
    .in('id', versuche.map((v) => v.id))
  if (error) return versuche.map(() => 'unklar')

  return versuche.map(({ id, staende, vergeben }) => {
    const da = data.find((g) => g.id === id)
    if (!da) return vergeben ? 'vergeben' : 'fehlt'
    const drin = new Set(da.standgruppen_staende.map((s) => s.map_object_id))
    if (drin.size === staende.length && staende.every((s) => drin.has(s))) return 'gespeichert'
    // Nicht leer, aber anders: jemand hat die Gruppe inzwischen bearbeitet.
    return drin.size === 0 ? 'leer' : 'anders'
  })
}

export function ergebnisText(e: Ergebnis, anzahl: number): string {
  switch (e) {
    case 'gespeichert':
      return `gespeichert, ${anzahl} ${anzahl === 1 ? 'Stand' : 'Stände'}`
    case 'leer':
      return 'leer angelegt, die Stände fehlen. Bitte die Gruppe unter „Revier“ löschen und neu übernehmen.'
    case 'anders':
      return 'angelegt, enthält aber andere Stände als ausgewählt. Bitte unter „Revier“ prüfen.'
    case 'fehlt':
      return 'nicht gespeichert. Bitte noch einmal übernehmen.'
    case 'vergeben':
      return 'nicht gespeichert, der Name ist inzwischen vergeben.'
    case 'unklar':
      return 'Ergebnis unklar. Bitte die Seite neu laden und die Standgruppen ansehen.'
  }
}
