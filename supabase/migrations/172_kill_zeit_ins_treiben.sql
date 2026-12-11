-- 172: kill_zeit_ins_treiben -- legt jemand ein Stueck in ein Treiben, dessen Zeit weit ausserhalb davon liegt, rueckt
-- die Erlegungszeit an den naechsten Rand dieses Treibens (CN-647). Dazu die Korrektur zweier Polen-Stuecke.
-- Freigabe der Regel: Moritz 11.12.2026 („1. ja" -- Zeit an den naechsten Rand des Treibens; „2. ja" -- nur die zwei
-- Stuecke am falschen Tag korrigieren). Begruendung: quickhunt-native/docs/migrationen/172_kill_zeit_ins_treiben.md
--
-- ANLASS
--   Feedback #79 (Polen 07.-09.12.2026): die Statistik zeigte ein Treiben am falschen Tag. Wer ein Stueck in ein
--   anderes Treiben legt, aendert nur `drive_id`, `erlegt_am` bleibt stehen. Die Statistik nimmt den Tag aus
--   `erlegt_am`, das Treiben aus `drive_id`. Gemessen 11.12.2026: 9 Stuecke liegen ausserhalb der Spanne ihres
--   Treibens (Polen 5, Soeder Nov26 3, Braudel 1 -- je umgehaengt oder nachgetragen), 2 davon am falschen Tag.
--
-- REGEL
--   „Ausserhalb" heisst: vor Beginn - 30 min oder nach Ende + 15 min. Das ist dieselbe Spanne, in der
--   `set_kill_drive_id` eine Meldung selbst einem Treiben zuordnet und `backfill_kills_on_drive_start` nachzieht --
--   innerhalb davon bleibt die Zeit, wie sie ist (eine Meldung kurz nach dem Treiben ist keine falsche Zeit).
--   Ausserhalb rueckt sie auf den Beginn bzw. das Ende des Treibens. Gerechnet wird immer aus der GEMELDETEN Zeit:
--   weicht `erlegt_am` ab, steht sie in `erlegt_am_gemeldet` (Schlusslesung F1, Moritz 11.12. „b"). Zurueck ins alte
--   Treiben, auf „Ohne Treiben" oder in ein Treiben ohne brauchbare Zeiten -- die gemeldete Zeit kommt wieder, die
--   Spalte wird leer. A -> B -> A und null -> B -> null sind damit verlustfrei.
--   Nur wenn sich das Treiben AENDERT, oder beim Anlegen mit Treiben (Eintrag der Leitung). Unberuehrt bleiben:
--   `drive_id` null, ein Treiben ohne `started_at` (noch nicht begonnen), ein Treiben einer anderen Jagd, und jedes
--   Stueck, dessen Berechtigung am Tag von `erlegt_am` haengt (087/152 -- die Zeit verschiebt hier niemand automatisch):
--   mit Begehungsschein (gemessen: 1 mit Treiben) oder eigene Meldung des Erstellers im fremden Revier (gemessen: 0).
--
-- INHALT: eine Spalte (`kills.erlegt_am_gemeldet`, nullable, additiv), eine Triggerfunktion, ein BEFORE-Trigger an
--   `kills`, eine Datenkorrektur (genau 2 Zeilen). Keine Policy, kein Grant, keine bestehende Funktion geaendert, kein
--   Client-Code. Die Spalte schreibt nur der Trigger: INSERT setzt sie leer, ein UPDATE behaelt den alten Wert (darum
--   `update of drive_id, erlegt_am_gemeldet`).
--
-- FALLEN
--   * `set_kill_herkunft` (152, `trg_kills_herkunft`) verbietet im UPDATE jede Aenderung von `erlegt_am` -- fuer
--     JEDEN Aufrufer, auch DEFINER und postgres. Der neue Trigger setzt die Zeit deshalb NACH ihm: BEFORE-Trigger
--     feuern ALPHABETISCH (096), `trg_kills_treiben_zeit` > `trg_kills_herkunft`. Ein Name zwischen `trg_kills_a…` und
--     `trg_kills_herkunft` bricht JEDES Umhaengen mit „Der Zeitpunkt einer Erlegung steht mit der Meldung fest".
--     Die Sperre aus 152 bleibt fuer Clients wirksam: sie vergleicht, was der Aufrufer schickt; die Zeit leitet hier der
--     Server aus `hunt_drives` ab. Deren Zeiten schreibt das Geraet der Leitung (`startDrive`/`endDrive`, Geraeteuhr) und
--     koennte sie per API frei setzen -- die Leitung lenkt damit mittelbar `erlegt_am` (Schlusslesung 172, F2). Riegel:
--     kein Ruecken bei Ende vor Beginn und nie in die Zukunft (+15 min wie beim Melden, 152).
--   * Beim Anlegen feuert er auch nach `trg_kills_set_drive_id` (s < t). Die Reihenfolge ist dort gleichgueltig:
--     `set_kill_drive_id` waehlt nur Treiben innerhalb der Spanne, dieser Trigger aendert an solchen nichts.
--   * `trg_kills_kontrolle` (k) prueft VOR diesem Trigger. Ein Client (`authenticated`) kann `drive_id` an einem
--     kontrollierten Stueck ohnehin nicht aendern; die RPCs (`erlegung_kontrollieren`, `eigenes_stueck_aendern`) laufen
--     als DEFINER und sind dort ausgenommen.
--   * Folgen: `trg_kills_sync_wild_event` (AFTER) zieht `wild_events.occurred_at` mit. `kill_verlauf_schreiben`
--     schreibt fuer die Zeit allein keinen Eintrag (`erlegt_am` steht nicht im Schnappschuss); das Umhaengen selbst
--     steht als `geaendert` drin. Die RPC-Antworten (`stand`) tragen `erlegt_am` nicht -- das aendernde Geraet laedt
--     nach, andere Geraete sehen die neue Zeit beim naechsten Laden (die App abonniert an `kills` nur INSERT/DELETE,
--     die PWA alles).
--   * Referenzaktion ON DELETE SET NULL (Treiben geloescht) feuert `update of drive_id` -- `drive_id` null: ein
--     verschobenes Stueck bekommt seine gemeldete Zeit zurueck, alle anderen bleiben, wie sie sind.
--   * Die Datenkorrektur kann wegen 152 nicht als gewoehnliches UPDATE von `erlegt_am` laufen. Sie schaltet
--     `trg_kills_herkunft` NUR innerhalb dieser Transaktion ab (`disable`/`enable trigger`, Sperre auf `kills` bis zum
--     commit, Millisekunden) und prueft die Zeilenzahl hart. Alle anderen Trigger laufen mit; `trg_kills_treiben_zeit`
--     feuert nicht (nur `erlegt_am` im SET). `erlegt_am_gemeldet` bleibt dort leer -- die korrigierte Zeit gilt als
--     gemeldet; die alten Werte waren selbst schon Artefakte (Beginn Treiben 3, Jagdende).
--
-- SPERRE: ADD COLUMN, CREATE TRIGGER und DISABLE/ENABLE TRIGGER sperren `kills` bis zum commit. Nur bei 0 laufenden
-- Jagden.

begin;

-- Die gemeldete Zeit, solange die Erlegungszeit wegen eines Treibenwechsels von ihr abweicht (Schlusslesung 172, F1;
-- Moritz 11.12.2026 „b"): legt jemand das Stueck zurueck oder auf „Ohne Treiben", kommt sie wieder.
alter table public.kills add column erlegt_am_gemeldet timestamptz;
comment on column public.kills.erlegt_am_gemeldet is
  'Gemeldete Erlegungszeit, solange erlegt_am wegen eines Treibenwechsels davon abweicht (172). Schreibt nur trg_kills_treiben_zeit.';

create function public.kill_zeit_ins_treiben()
 returns trigger
 language plpgsql
 security definer
 set search_path = public, pg_temp
as $function$
declare
  v_basis  timestamptz;
  v_beginn timestamptz;
  v_ende   timestamptz;
  v_ziel   timestamptz;
begin
  -- `erlegt_am_gemeldet` schreibt nur dieser Trigger -- was ein Client mitschickt, gilt nicht.
  if tg_op = 'INSERT' then
    new.erlegt_am_gemeldet := null;
  else
    new.erlegt_am_gemeldet := old.erlegt_am_gemeldet;
    if new.drive_id is not distinct from old.drive_id then
      return new;
    end if;
  end if;
  if new.hunting_license_id is not null then
    return new;
  end if;
  -- Codex 172 (hoch): auch OHNE `hunting_license_id` haengt die Meldung am Tag, wenn der Ersteller im fremden Revier
  -- SELBST meldet -- `set_kill_herkunft` prueft dann einen am Erlegungstag gueltigen Schein. Dieselbe Bedingung wie
  -- dort (eigene Meldung, kein Fremdeintrag; Ersteller; Revier gehoert ihm nicht).
  if exists (select 1 from public.hunts h
              where h.id = new.hunt_id
                and h.creator_id = new.reporter_id
                and h.district_id is not null
                and not exists (select 1 from public.districts dd
                                 where dd.id = h.district_id and dd.owner_id = new.reporter_id))
     and (new.participant_id is null
          or exists (select 1 from public.hunt_participants p
                      where p.id = new.participant_id and p.user_id = new.reporter_id)) then
    return new;
  end if;

  -- Gerechnet wird immer aus der GEMELDETEN Zeit, nie aus einer schon verschobenen.
  v_basis := coalesce(new.erlegt_am_gemeldet, new.erlegt_am);
  v_ziel  := v_basis;

  select d.started_at, d.ended_at
    into v_beginn, v_ende
    from public.hunt_drives d
   where d.id = new.drive_id
     and d.hunt_id = new.hunt_id;
  -- Ohne Treiben, Treiben einer anderen Jagd oder noch nicht begonnen (Codex 172: nicht auf ended_at verlassen), Ende
  -- vor Beginn (Schlusslesung 172, F2: die Zeiten schreibt das Geraet der Leitung, ein CHECK fehlt): die gemeldete Zeit.
  if v_beginn is not null and (v_ende is null or v_ende >= v_beginn) then
    if v_basis < v_beginn - interval '30 minutes' then
      v_ziel := v_beginn;
    elsif v_ende is not null and v_basis > v_ende + interval '15 minutes' then
      v_ziel := v_ende;
    end if;
    -- Nie in die Zukunft (Schlusslesung 172, F2) -- dieselbe Grenze wie beim Melden (152).
    if v_ziel > now() + interval '15 minutes' then
      v_ziel := v_basis;
    end if;
  end if;

  new.erlegt_am := v_ziel;
  new.erlegt_am_gemeldet := case when v_ziel is distinct from v_basis then v_basis end;
  return new;
end;
$function$;

revoke all on function public.kill_zeit_ins_treiben() from public, anon, authenticated, service_role;

-- `update of erlegt_am_gemeldet` nur, damit ein Client die Spalte nicht schreiben kann (die Funktion setzt sie zurueck).
create trigger trg_kills_treiben_zeit
  before insert or update of drive_id, erlegt_am_gemeldet on public.kills
  for each row execute function public.kill_zeit_ins_treiben();

-- Datenkorrektur (Freigabe Moritz 11.12.2026, „2. ja"): die zwei Polen-Stuecke am falschen Tag, nach derselben Regel.
--   Frischling ca7e1d1a: Mo 07.12. 10:47 -> Beginn Treiben 9, Di 08.12. 11:09
--   Rottier    6f60dafa: Mi 09.12. 17:00 -> Ende Treiben 8,   Di 08.12. 11:00
-- Compare-and-Swap auf Treiben und alte Zeit: hat sich eines inzwischen geaendert, bricht die ganze Migration ab.
alter table public.kills disable trigger trg_kills_herkunft;

do $korrektur$
declare
  n int;
begin
  -- Neuaufbau aus den Migrationen: die Stuecke gibt es dort nicht -- dann nichts tun. In der Produktion muessen es
  -- genau 2 sein.
  select count(*) into n from public.kills
   where id in ('ca7e1d1a-1f89-4172-a76a-53465b72863e', '6f60dafa-beb8-468a-9686-12d797685884');
  if n = 0 then
    raise notice '172 Datenkorrektur: Stuecke nicht vorhanden (Neuaufbau) -- uebersprungen';
    return;
  end if;

  update public.kills k
     set erlegt_am = case when k.erlegt_am < d.started_at - interval '30 minutes' then d.started_at
                          else d.ended_at end
    from public.hunt_drives d
   where d.id = k.drive_id
     and d.hunt_id = k.hunt_id
     and (k.id, k.drive_id, k.erlegt_am) in (
           ('ca7e1d1a-1f89-4172-a76a-53465b72863e'::uuid, '4d0c9dc9-1bfc-461e-b28b-5f7c537f7c50'::uuid,
            '2026-12-07 09:47:24.856+00'::timestamptz),
           ('6f60dafa-beb8-468a-9686-12d797685884'::uuid, 'abac8a0e-76ff-47bd-8ef7-537c1a13626e'::uuid,
            '2026-12-09 16:00:00+00'::timestamptz));
  get diagnostics n = row_count;
  if n <> 2 then
    raise exception '172 Datenkorrektur: % statt 2 Zeilen -- abgebrochen', n;
  end if;
end;
$korrektur$;

alter table public.kills enable trigger trg_kills_herkunft;

commit;
