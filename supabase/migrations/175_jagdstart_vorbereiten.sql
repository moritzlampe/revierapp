-- 175: Geplante Jagd geht zum Termin live -- Vorbereitung, noch OHNE Wirkung (CN-460).
--
-- Moritz 14.12.2026: "ja automatisch live gehen waere doch das sinnvollste".
-- Bauplan: quickhunt-native/docs/konzepte/QuickHunt_Bauplan_Jagd_Auto_Start_V1.md (E1, E2, E4, E5, E8)
-- Begruendung und Pruefkette: quickhunt-native/docs/migrationen/175_jagdstart_vorbereiten.md
--
-- 175 legt an, was Route und App brauchen. Umgeschaltet wird erst mit 176
-- (der Cron `activate-scheduled-hunts` startet zum Termin statt 4 h danach).
-- Bis die Route `jagdstart_beanspruchen()` ruft, ruft sie niemand.
--
-- ⚠ Die Funktionen werfen nicht, auch nicht bei Unsinn in `hunts`: der Cron
-- und die Route fassen alle Jagden in EINER Anweisung an, und Ersteller und
-- Jagdleiter duerfen `scheduled_for`, `started_at` und `live_automatisch_am`
-- frei schreiben. Eine Jagd im Jahr 294276 oder am Tag 'infinity' hielte sonst
-- jeden Start und jede Push aller anderen auf.
--
-- ⚠ Deshalb haengt an `live_automatisch_am` auch nie ein RECHT (E2). Wer sie
-- faelscht (nur Ersteller und Leitung), loest je Schreibvorgang hoechstens eine
-- Push zu viel oder zu wenig in der EIGENEN Jagd aus, auch an Teilnehmer.
--
-- Kein `\set ON_ERROR_STOP` in der Datei (120-Muster); Aufruf: .review/m175/.

begin;

-- ⚠ Die zwei ALTER sperren nacheinander, und im Live-Verkehr gibt es BEIDE
-- Reihenfolgen (die Policies auf `hunts` lesen `hunt_participants` und
-- umgekehrt): keine Folge ist frei von Deadlocks, auch kein `lock table a, b`.
-- Der Schutz ist die Kuerze, dazu `lock_timeout` und das Tor "keine laufende
-- Jagd" im Laufskript. Schlimmster Fall: die Migration bricht ab und laeuft neu.
alter table public.hunt_participants
  add column jagdstart_erinnert_fuer timestamptz;
comment on column public.hunt_participants.jagdstart_erinnert_fuer is
  'CN-460 (175): Startzeit, fuer die zuletzt eine Push zum Jagdstart beansprucht wurde. Setzt jagdstart_beanspruchen(); nach einem Fehlschlag setzt die Route auf 1 ms davor zurueck. NULL = nie.';

alter table public.hunts
  add column live_automatisch_am timestamptz;
comment on column public.hunts.live_automatisch_am is
  'CN-460 (175): wann der Cron die geplante Jagd gestartet hat (volle Millisekunden), NULL = von Hand oder vor 176. Traegt kein Recht.';

-- 1. Wann geht die Jagd live? --------------------------------------------------

create or replace function public.jagd_live_ab(
  p_beginn     timestamptz,
  p_ende       timestamptz,
  p_jagdzeiten jsonb
)
returns timestamptz
language sql
stable
set search_path = public, pg_temp
as $$
  -- Frühester Zeitpunkt ab dem Beginn, der in einer Jagdzeit liegt, sonst der
  -- Beginn selbst. Trifft kein Fenster mehr vor dem geplanten Ende: das Ende —
  -- dann beendet `auto-end-planned-hunts` die Gruppenjagd eine Minute später.
  -- `greatest`: weder ein schon laufendes Fenster noch ein Ende VOR dem Beginn
  -- zieht den Start vor.
  select greatest(p_beginn, least(p_ende,
           case when p_jagdzeiten is null
                  or p_beginn not between timestamptz '2000-01-01 00:00+00' and timestamptz '2200-01-01 00:00+00'
                then p_beginn
                else (
                  -- Instanzen wie in 145: Datum plus Uhrzeit, nie '24 hours'
                  -- (Zeitumstellung); `ende > beginn` verwirft ein Fenster ganz
                  -- in der übersprungenen Stunde. Bis übermorgen: fällt die
                  -- Instanz von morgen so aus, trägt die nächste.
                  select min(i.beginn)
                    from (select (t.d + (e ->> 'von')::time) at time zone 'Europe/Berlin' as beginn,
                                 (t.d + case when (e ->> 'bis')::time < (e ->> 'von')::time then 1 else 0 end
                                      + (e ->> 'bis')::time) at time zone 'Europe/Berlin' as ende
                            from (select (p_beginn at time zone 'Europe/Berlin')::date + n as d
                                    from generate_series(-1, 2) n) t
                           cross join jsonb_array_elements(p_jagdzeiten) e) i
                   where i.ende > i.beginn
                     and i.ende > p_beginn)
           end))
   where p_beginn is not null;
$$;
comment on function public.jagd_live_ab(timestamptz, timestamptz, jsonb) is
  'CN-460 (175): wann eine geplante Jagd von selbst live geht -- frühester Zeitpunkt ab p_beginn in einer Jagdzeit, spätestens p_ende. Nur fuer den Cron (176) und Proben.';
revoke execute on function public.jagd_live_ab(timestamptz, timestamptz, jsonb)
  from public, anon, authenticated, service_role;

-- 2. Wer bekommt die Push zum Jagdstart? ---------------------------------------

create or replace function public.jagdstart_beanspruchen(
  p_jetzt timestamptz default now()
)
returns table (user_id uuid, hunt_id uuid, jagdname text, startzeit timestamptz,
               empfaenger text, gueltig_bis timestamptz)
language sql
volatile
security invoker
set search_path = public, pg_temp
as $$
  -- ⚠ Jede Teilnahme-Bedingung steht in DIESEM WHERE, keine in einem CTE
  -- davor (wie 144/145): nach einer Sperrwartezeit prüft Postgres nur sie
  -- gegen die neue Zeile.
  -- Volle Millisekunden: die Route gibt einen gescheiterten Anspruch per
  -- Vergleich auf Millisekunden zurück, Mikrosekunden träfe sie nie.
  update public.hunt_participants hp
     set jagdstart_erinnert_fuer = s.start
    from public.hunts h
   cross join lateral (
     select date_trunc('milliseconds', coalesce(h.live_automatisch_am, h.started_at)) as start
   ) s
   where hp.hunt_id = h.id
     and h.status = 'active'
     and (h.scheduled_until is null or h.scheduled_until > p_jetzt)
     and hp.status = 'joined'
     and hp.user_id is not null
     and (hp.jagdstart_erinnert_fuer is null or hp.jagdstart_erinnert_fuer < s.start)
     and s.start <= p_jetzt          -- auch gegen 'infinity'
     and case when hp.role = 'jagdleiter' then
           -- E4: nur wenn niemand von Hand gestartet hat
           h.live_automatisch_am is not null
           and s.start > p_jetzt - interval '30 minutes'
         else
           -- E5: wer ortet, aber noch keinen Standort gesendet hat
           h.kind = 'group'
           and s.start > p_jetzt - interval '3 hours'
           and greatest(s.start, hp.joined_at) <= p_jetzt - interval '5 minutes'
           and hp.position_consent is distinct from 'none'
           and hp.ortung_pausiert_seit is null
           and hp.sparmodus_seit is null
           and not exists (select 1 from public.positions p where p.participant_id = hp.id)
           -- Von selbst gestartet: erst wenn die Jagd lebt. Eine vergessene
           -- oder abgesagte Jagd fordert sonst alle auf. ZWEI Standorte: einer
           -- entsteht ohne Absicht (das Handy in Reviernähe geht mit „Immer"
           -- von selbst in die Ortung; die Leitung öffnet die Jagd, um sie zu
           -- beenden). Chat zählt NICHT — dort steht gerade die Absage.
           and (h.live_automatisch_am is null
                or (select count(*) from public.hunt_participants x
                     where x.hunt_id = h.id
                       and exists (select 1 from public.positions p where p.participant_id = x.id)) >= 2
                or exists (select 1 from public.hunt_drives d
                            where d.hunt_id = h.id and d.status <> 'pending'))
         end
  returning hp.user_id, hp.hunt_id, h.name, hp.jagdstart_erinnert_fuer,
            case when hp.role = 'jagdleiter' then 'leitung' else 'teilnehmer' end,
            least(h.scheduled_until, p_jetzt + interval '1 hour');
$$;
comment on function public.jagdstart_beanspruchen(timestamptz) is
  'CN-460 (175): beansprucht je Jagdstart genau einmal die Push an die Leitung (nur nach automatischem Start) und an Teilnehmer ohne Standort. gueltig_bis = wie lange sie zustellbar bleibt. Nur service_role (PWA-Route /api/push/ortung). p_jetzt nur fuer Proben.';
revoke execute on function public.jagdstart_beanspruchen(timestamptz)
  from public, anon, authenticated;
grant execute on function public.jagdstart_beanspruchen(timestamptz)
  to service_role;

commit;
