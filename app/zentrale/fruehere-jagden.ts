/**
 * Beendete Jagden eines Reviers, die der Nutzer selbst geleitet hat — Quelle für
 * „Aus früherer Jagd" (Standgruppen) und den Besetzungsvorschlag.
 *
 * **Nur geleitete:** Ein Schütze liest nur die Stände, die seine Sicht erlaubt
 * (Migration 141). Eine gekürzte Menge sähe aus wie die vollständige.
 */

import type { createClient } from '@/lib/supabase/client'
import { vollstaendig } from './laden'

export interface FruehereJagd {
  id: string
  name: string | null
  scheduled_for: string | null
  started_at: string | null
  creator_id: string
}

export const beginn = (j: FruehereJagd) => j.scheduled_for ?? j.started_at

/** Neueste zuerst. Wirft bei Ladefehler oder Kappung. */
export async function fruehereJagden(
  client: ReturnType<typeof createClient>,
  revierId: string,
  eigeneId: string,
): Promise<FruehereJagd[]> {
  const alle = vollstaendig<FruehereJagd>(
    await client
      .from('hunts')
      .select('id, name, scheduled_for, started_at, creator_id', { count: 'exact' })
      .eq('district_id', revierId)
      .eq('kind', 'group')
      .in('status', ['completed', 'auto_completed']),
    'Frühere Jagden',
  )
  // Gefragt wird nur für fremd angelegte. Wer nach der Jagd ausgetreten ist, war
  // trotzdem Leitung und behält deren volle Sicht (128, `sicht_stufe` in 141).
  const fremde = alle.filter((j) => j.creator_id !== eigeneId).map((j) => j.id)
  const geleitet = fremde.length
    ? vollstaendig<{ hunt_id: string }>(
        await client
          .from('hunt_participants')
          .select('hunt_id', { count: 'exact' })
          .in('hunt_id', fremde)
          .eq('user_id', eigeneId)
          .eq('role', 'jagdleiter')
          .or('status.eq.joined,and(status.eq.left,joined_at.not.is.null,entfernt_am.is.null)'),
        'Jagdleitungen',
      )
    : []
  const leitung = new Set(geleitet.map((t) => t.hunt_id))
  return alle
    .filter((j) => j.creator_id === eigeneId || leitung.has(j.id))
    .sort((a, b) => (beginn(b) ?? '').localeCompare(beginn(a) ?? ''))
}
