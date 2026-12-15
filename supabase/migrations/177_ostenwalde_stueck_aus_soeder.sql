-- 177: Datenkorrektur (CN-664) -- das Ostenwalde-Stueck verlaesst die Strecke von Soeder. Genau 1 Zeile in `kills`,
-- kein Schema, keine Funktion, keine Policy.
-- Richtung freigegeben: Moritz 15.12.2026 („3. ja" -- Revier und Schein des Stuecks entfernen). Begruendung:
-- quickhunt-native/docs/migrationen/177_ostenwalde_stueck_aus_soeder.md
--
-- ANLASS
--   Bauplan CN-641, Messung M2 (15.12.2026): Gruppenjagd ohne Revier „Ostenwalde 30.11.26", ein Stueck des
--   Scheininhabers mit seinem Begehungsschein fuer Soeder gemeldet. Der Schein war in der App vorgewaehlt, ohne dass der
--   Melder getippt hat (CN-641). Nach 087 Stufe 1 setzte `set_kill_herkunft` daraus `kills.district_id` = Soeder. Das
--   Stueck liegt 117 km ausserhalb der Grenze von Soeder und zaehlt seitdem in dessen Strecke.
--   Gemessen 15.12.2026: es ist das EINZIGE Stueck der Datenbank mit `hunting_license_id`, und das einzige mit Schein,
--   das mehr als 2 km ausserhalb seines Reviers liegt.
--
-- WAS SICH AENDERT
--   `district_id` und `hunting_license_id` werden leer -- so, wie das Stueck ohne vorgewaehlten Schein angelegt worden
--   waere (`set_kill_herkunft`: ohne Schein gilt das Revier der Jagd, hier keines). Das Stueck bleibt in der Jagd
--   Ostenwalde, beim Melder, im Treiben und mit allen anderen Werten unveraendert -- bis auf `updated_at`, das
--   `trg_kills_updated` setzt. Es verschwindet aus der Strecke von
--   Soeder und aus der Strecke des Scheins. Sichtbar bleibt es fuer alle Teilnehmer der Jagd (der Besitzer von Soeder
--   ist Teilnehmer).
--
-- FALLEN
--   * `set_kill_herkunft` (087/090/152, `trg_kills_herkunft`) verbietet im UPDATE jede Aenderung von
--     `hunting_license_id` und `district_id` -- fuer JEDEN Aufrufer, auch postgres. Die Korrektur schaltet diesen einen
--     Trigger NUR innerhalb dieser Transaktion ab (Bauform 172) und prueft die Zeilenzahl hart.
--   * Compare-and-Swap auf Jagd, Revier und Schein: hat sich an dem Stueck inzwischen etwas davon geaendert, bricht die
--     ganze Migration ab, statt eine andere Zeile oder einen anderen Zustand zu ueberschreiben.
--   * Die uebrigen UPDATE-Trigger laufen mit (Definitionen samt `UPDATE OF`/`WHEN` gelesen 15.12.2026) und aendern
--     ausser `updated_at` nichts: `trg_kills_a_nicht_geloescht` und `trg_kills_treiben_zeit` feuern nur bei `UPDATE OF
--     id` bzw. `drive_id, erlegt_am_gemeldet`; `kill_kontrolle_schutz` und `set_kill_katalog` kehren fuer postgres sofort
--     zurueck; `kills_wild_event_id_ist_server_sache` laesst `wild_event_id` unveraendert durch; `set_trichinen_pflicht`
--     setzt bei Frischling `true` -- steht schon; `kill_verlauf_schreiben` schreibt nichts (keine seiner Spalten
--     aendert sich); `update_hunt_last_activity` nur bei offener Jagd (Ostenwalde endete 30.11.);
--     `sync_wild_event_for_kill` aendert `wild_events` nur bei `hunt_id`, `wild_art`, Zeit oder Position -- keine davon;
--     `trg_kills_updated` setzt `updated_at`. `set_kill_drive_id` feuert nur beim INSERT.
--   * Danach greift fuer dieses Stueck `kill_zeit_ins_treiben` wie fuer jedes Stueck ohne Schein (172: Stuecke MIT
--     Schein nimmt er aus). Haengt es spaeter jemand in ein anderes Treiben, kann die Zeit an dessen Rand ruecken.
--   * Realtime: die App abonniert an `kills` nur INSERT/DELETE, sie sieht die Aenderung beim naechsten Laden; die PWA
--     bekommt das UPDATE.
--
-- SPERRE: DISABLE/ENABLE TRIGGER nimmt SHARE ROW EXCLUSIVE auf `kills` bis zum commit. Eine gleichzeitige Meldung
--   wartet und laeuft danach mit aktivem `set_kill_herkunft` (Codex 177, Punkt 4). `lock_timeout` 5 s: haengt eine
--   lange Transaktion an `kills`, bricht die Korrektur ab, statt die Warteschlange fuer alle Meldungen aufzustauen.
--   Nur bei 0 laufenden Jagden.
-- APPLY: psql -X -v ON_ERROR_STOP=1 -f <diese Datei>, danach Registrierung in supabase_migrations.schema_migrations.
-- WIEDERAUFNAHME: Lief die Korrektur durch, aber die Registrierung fehlt, endet ein zweiter Lauf mit einem NOTICE
--   „schon korrigiert" statt am Compare-and-Swap (Codex 177, S9).

begin;

set local lock_timeout = '5s';

alter table public.kills disable trigger trg_kills_herkunft;

do $korrektur$
declare
  n int;
begin
  -- Neuaufbau aus den Migrationen: weder Jagd noch Stueck gibt es dort -- dann nichts tun. Gibt es die Jagd, aber
  -- das Stueck nicht, ist das die Produktion mit einem inzwischen geloeschten Stueck: abbrechen, nicht still
  -- weiterlaufen (Codex 177, Punkt 1/S1).
  select count(*) into n from public.kills where id = '71076ef3-f948-45f6-a5e3-d1999786f83e';
  if n = 0 then
    if exists (select 1 from public.hunts where id = '5b4b513c-2ae1-4d71-8d30-fc791bf4ea03') then
      raise exception '177 Datenkorrektur: Jagd vorhanden, Stueck fehlt -- abgebrochen';
    end if;
    raise notice '177 Datenkorrektur: Stueck nicht vorhanden (Neuaufbau) -- uebersprungen';
    return;
  end if;

  -- Zweiter Lauf nach erfolgreichem ersten (Registrierung fehlte): nichts mehr zu tun.
  if exists (select 1 from public.kills
              where id = '71076ef3-f948-45f6-a5e3-d1999786f83e'
                and hunt_id = '5b4b513c-2ae1-4d71-8d30-fc791bf4ea03'
                and district_id is null and hunting_license_id is null) then
    raise notice '177 Datenkorrektur: schon korrigiert -- uebersprungen';
    return;
  end if;

  update public.kills
     set district_id = null,
         hunting_license_id = null
   where id = '71076ef3-f948-45f6-a5e3-d1999786f83e'
     and hunt_id = '5b4b513c-2ae1-4d71-8d30-fc791bf4ea03'
     and district_id = 'fdaf24a7-6467-40e7-952b-91deceaae53e'
     and hunting_license_id = '7420f93e-434c-4c68-a7e5-7986ab2d2ad2';
  get diagnostics n = row_count;
  if n <> 1 then
    raise exception '177 Datenkorrektur: % statt 1 Zeile -- abgebrochen', n;
  end if;
end;
$korrektur$;

alter table public.kills enable trigger trg_kills_herkunft;

commit;
