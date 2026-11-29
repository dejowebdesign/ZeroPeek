# Phase 6.16 – Oberflächensprache pro Account (Deutsch/Englisch)

Branch: `feat/i18n-de-en` (Basis: `origin/main`)
Status: **Arbeit fertig, wartet auf Freigabe.** Nicht gemergt, nicht deployt.

---

## 1. Auftrag und Abgrenzung

ZeroPeek war bisher einsprachig Deutsch, mit englischen Texten direkt im Code. Diese Phase macht die
Oberfläche zweisprachig: **Deutsch bleibt Default**, Englisch ist eine Option. Die Wahl hängt am
**Konto**, nicht am Spiel und nicht am Browser.

Verbindlich aus dem Auftrag:

- Sprache **pro Account** gespeichert, nicht pro Gerät und nicht pro Sitzungscookie.
- **Spieler- und Host-Sprache getrennt**: ein Host-Konto und ein Spielerkonto können im selben
  Browser gleichzeitig in verschiedenen Sprachen arbeiten.
- Bestehende Strukturen als Anker (User/PlayerProfile), **kein paralleles System**.
- Deutsch ist Default — eine Spracheinstellung ist nie Voraussetzung fürs Spielen.

Nicht Teil dieser Phase: Inhalte (Quizfragen, Antworten, Kategorien), Beamer-Text eines laufenden
Spiels, E-Mails, Serverfehlermeldungen im Wire-Format, neue Sprachen, automatische
Browser-Spracherkennung.

## 2. Entscheidung: wo die Sprache lebt

Die Sprache liegt als Spalte `users.language` am **Konto** — nicht am `PlayerProfile`.

Begründung: ein Host-Konto spielt nicht zwingend mit, hat aber eine Oberfläche, die eine Sprache
braucht. Läge der Wert am Profil, wäre die Host-Oberfläche sprachlos oder bräuchte eine zweite
Ablage. Am Konto gibt es **eine** Quelle für alle Oberflächen desselben Kontos; getrennt bleiben sie,
weil Host und Spieler über **verschiedene Sessions** angesprochen werden (`/api/auth/*` vs.
`/api/player-auth/*`) und jede Session ihren eigenen `language`-Wert mitführt.

Das Profil bleibt damit unverändert — keine Migration an `player_profiles`, keine neue Tabelle, kein
Duplikat.

## 3. Gemeinsamer Vertrag

Neu: `packages/shared/src/language.ts` — von Backend und Frontend importiert.

| Export                | Bedeutung                                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `Language`            | `'de' \| 'en'`                                                                                                                              |
| `DEFAULT_LANGUAGE`    | `'de'`                                                                                                                                      |
| `LANGUAGES`           | `['de', 'en']`, Reihenfolge = Anzeigereihenfolge                                                                                            |
| `LANGUAGE_NAMES`      | `{ de: 'Deutsch', en: 'English' }` — jede Sprache in ihrer eigenen Schreibweise, damit ein Spieler die falsch gesetzte Sprache wiederfindet |
| `isLanguage()`        | strikte Prüfung: genau `'de'` oder `'en'`, keine Case-Varianten, kein `en-US`                                                               |
| `normaliseLanguage()` | gibt immer eine gültige Sprache zurück, sonst `de`                                                                                          |

`normaliseLanguage` ist die einzige Stelle, an der ein unbekannter Wert zu etwas Gültigem wird. Sie
wird an **jeder** Lesestelle benutzt (Session-Auflösung, API-Serialisierung), damit ein Wert aus
einem älteren Build oder ein handgeänderter Request nie als unbenutzbare Sprache an eine Oberfläche
gelangt.

Bewusst **nicht** im Vertrag: Sprache als Teil von Spielzustand, Snapshot oder Socket-Events. Ein
laufendes Spiel hat keine Sprache — die Beamer-Anzeige zeigt Fragen in der Sprache, in der sie
geschrieben wurden.

## 4. Datenmodell und Migration

```prisma
model User {
  // …
  language String @default("de")
}
```

Migration `20261113120000_phase_6_16_account_language`:

```sql
ALTER TABLE "users" ADD COLUMN "language" TEXT NOT NULL DEFAULT 'de';
```

Rein additiv: eine Spalte mit Default, **kein Backfill nötig**, keine andere Tabelle, Spalte oder
Constraint berührt. Bestehende Zeilen sind sofort gültig und lesen sich als `de` — also genau das
Verhalten, das diese Konten vorher hatten.

## 5. Server

- `sessions.ts`: `SessionUser` führt `language` mit; der Wert wird bei der Session-Auflösung aus dem
  Konto gelesen und normalisiert. Damit kann jede Oberfläche in der Sprache ihres Kontos rendern,
  **ohne** einen zweiten Request. Host- und Spieler-Session im selben Browser tragen getrennte Werte.
- `userService.setLanguage(id, language)`: prüft den Wert (`badRequest` bei Unbekanntem — ein
  Client-Fehler soll auffallen, nicht stillschweigend gespeichert werden), schreibt nur die eine
  Zeile.
- `PUT /api/profile/language` (Spieler-Session): Konto kommt aus der Session, nicht aus dem Body —
  kein Konto kann die Sprache eines anderen ändern.
- `PUT /api/host/language` (Host-/Admin-Session): derselbe Dienst, ebenfalls mit der Konto-ID aus der
  Session. Bewusst **nicht** in den User-Management-Block gelegt: die Route ändert genau eine Sache
  am eigenen Konto und braucht kein Admin-Recht.

  Korrektur im Lauf dieser Phase: die Route hing zunächst an `requireAdmin` und antwortete einem
  normalen Trainer/Host mit **403**. Das ist genau der Fall, den der Auftrag verlangt (Host-Sprache
  getrennt, ohne Admin-Recht), deshalb jetzt `requireStaff(config)` — Session und CSRF bleiben
  geprüft, nur die Rollenschwelle ist die richtige. Aufgefallen ist das durch den neuen
  Integrationstest, nicht durch die Oberfläche: die Admin-Karte funktionierte, weil dort ohnehin ein
  Admin sitzt.

Autorisierung: beide Routen sind an die jeweilige Session gebunden. Es gibt **keinen** Pfad, über den
ein Konto die Sprache eines anderen setzt — auch nicht als Admin.

## 6. Client

`packages/frontend/src/i18n.ts` ist die Laufzeit:

| Funktion               | Verhalten                                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `apply(language)`      | setzt die aktive Sprache, normalisiert `undefined`/Unbekanntes zu `de`, benachrichtigt Zuhörer                                               |
| `t(key, params)`       | holt den Text, ersetzt `{platzhalter}`; fehlt ein Schlüssel in der aktiven Sprache, greift der deutsche Default, danach der Schlüssel selbst |
| `onLanguageChange(cb)` | registriert einen Zuhörer und gibt eine **Abmeldefunktion** zurück                                                                           |
| `currentLanguage()`    | aktive Sprache                                                                                                                               |

`messages.ts` hält die beiden Kataloge als typisiertes `Record<MessageKey, string>`. Dadurch ist ein
fehlender Schlüssel ein **Typecheck-Fehler**, nicht ein leerer Bildschirm: der englische Katalog muss
jeden deutschen Schlüssel abdecken.

Oberflächen, die umgestellt sind: Login/Registrierung/Bestätigung, Spieler-Lobby, Profil, Inventar,
Editor, Admin, Host-Konsole, Einstellungen, Navigation und die gemeinsamen Komponenten (`ui.ts`,
`hostView.ts`, `questionForm.ts`, `showScenes.ts`).

Jede Seite macht dasselbe: beim Boot die Sprache des eigenen Kontos laden und `apply()`en, dann
`onLanguageChange` registrieren und neu rendern. Beim Abmelden wird auf `DEFAULT_LANGUAGE`
zurückgesetzt und der Zuhörer **abgemeldet** — sonst würde ein Sprachwechsel nach dem Abmelden ein
Profil nachladen, für das keine Session mehr existiert.

Ein Wechsel wirkt sofort, ohne Neuladen: `apply()` benachrichtigt, die Seite rendert neu.

`<html lang>` wird bei **jedem** `apply()` gesetzt, auch wenn sich die Sprache nicht ändert. Grund:
der häufigste Fall ist der erste Aufruf mit dem Default, und der ändert nichts — ohne diese Zeile
bliebe die Seite dann auf dem `lang`-Wert des Markups stehen, und ein Screenreader würde einer
deutschen Oberfläche englische Aussprache geben. Die statischen Einstiegspunkte stehen deshalb
zusätzlich auf `lang="de"`, dem Produktdefault.

## 7. Trennung Host/Spieler — was das konkret heißt

| Oberfläche                    | Sprache kommt aus           | Wirkung auf andere                            |
| ----------------------------- | --------------------------- | --------------------------------------------- |
| Host-Konsole/Admin            | Host-Session                | keine — Spieler und Beamer unberührt          |
| Spieler-Lobby/Profil/Inventar | Spieler-Session             | keine — Host-Oberfläche unberührt             |
| Beamer-/Show-Ansicht          | Host-Session (Präsentation) | keine — zeigt Inhalte, nicht Bedienoberfläche |
| Einstellungen                 | eigene Session              | schreibt nur das eigene Konto                 |

Ein Spieler kann also Englisch eingestellt haben, während der Host auf Deutsch bedient. Die
Show-Texte (Szenentitel, Bedienelemente) folgen der Host-Sprache; die Fragen und Antworten folgen
dem Quiz.

Gäste haben kein Konto: sie sehen durchgehend den Default Deutsch, und die Sprachauswahl in den
Einstellungen ist sichtbar **deaktiviert** mit einem ehrlichen Hinweis, statt eine Speicherung
vorzutäuschen.

## 8. Einstellungen

`settings.html` / `pages/settings.ts` ist der Ort für die Wahl. Die Karte ist eine `<section>`, kein
`<form>` — die Seite hat eigene Formulare, und ein verschachteltes Formular würde deren Absenden
abfangen.

Ablauf: Auswahl → `PUT` an den passenden Endpunkt → die Antwort ist maßgeblich (`apply(response.language)`),
nicht die lokale Auswahl. Ein Fehler wird als Toast gemeldet und die Auswahl fällt auf den
gespeicherten Wert zurück.

Drei Einstiegspunkte, **zwei** Endpunkte (je Session-Art einer) und **eine** Ablage:

| Ort                      | Endpunkt                    | Zielgruppe                             |
| ------------------------ | --------------------------- | -------------------------------------- |
| Einstellungen (Spieler)  | `PUT /api/profile/language` | Spieler-Konto                          |
| Admin-Karte „Sprache"    | `PUT /api/host/language`    | Staff, die ihre Admin-Seiten umstellen |
| Host-Kopfzeile (Auswahl) | `PUT /api/host/language`    | Host im laufenden Betrieb, ohne Umweg  |

Die Host-Kopfzeile ist eine Abkürzung, kein zweites System: derselbe Aufruf, dieselbe Spalte,
dieselbe Antwort. Sie ist kompakt gestaltet (`.input--compact`), damit die Kopfzeile nicht höher
wird, und trägt ein `aria-label`, weil sie keinen sichtbaren Text hat. Ein 401 beim Speichern führt
zurück auf die Anmeldung statt in einen stillen Fehler.

Gäste: die Auswahl in den Einstellungen ist deaktiviert, die Seite ruft trotzdem `apply(undefined)`
auf — so steht auch dort `lang="de"` am Dokument statt eines leeren oder veralteten Werts.

## 9. Tests

| Datei                                            | Inhalt                                                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `shared/src/language.test.ts` (neu, 9)           | Vertrag: Default, Reihenfolge, strikte Prüfung (keine Case-Varianten), immer gültiges Ergebnis   |
| `frontend/src/i18n.test.ts` (16)                 | `apply`/`t`/Platzhalter/Fallback/Abmelden, `lang`-Spiegelung auch beim No-op-Aufruf              |
| `frontend/src/settings.test.ts` (neu, 6)         | Gast gesperrt, Konto-Sprache übernommen, Speichern über die Route, Fehlerfall, Calm bleibt lokal |
| `frontend/src/hostPage.test.ts` (33)             | Host-Konsole inkl. Sprachauswahl in der Kopfzeile (`PUT /api/host/language`)                     |
| `backend/src/language.integration.test.ts` (neu) | beide Routen gegen echte DB, inkl. Trainer-Recht auf `/api/host/language`                        |
| Frontend gesamt (815)                            | alle Oberflächen in beiden Sprachen, inkl. Abmelde-Rücksetzung und Session-Verdrahtung           |
| Shared gesamt (221)                              | unverändert grün                                                                                 |
| Backend gesamt (466, mit DB)                     | unverändert grün                                                                                 |

Testregel, die sich bewährt hat: **angemeldete Sitzungen bekommen in den Fixtures `language: 'en'`**,
damit die Verdrahtung geprüft wird und die englischen Erwartungen gültig bleiben; **abgemeldete
Ansichten und die Auth-Seite erwarten Deutsch**, weil dort kein Konto existiert.

## 10. Risiken und ihre Behandlung

| Risiko                                                 | Behandlung                                                                                          |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Unbekannter Wert aus Altbestand bricht die Oberfläche  | `normaliseLanguage` an jeder Lesestelle; die Spalte hat einen Default, also kein Backfill nötig     |
| Ein Konto ändert die Sprache eines anderen             | Konto-ID kommt ausschließlich aus der Session; kein Body-/Pfad-Parameter                            |
| Spieler-Sprache färbt auf den Beamer ab                | Sprache wird pro Oberfläche aus der **eigenen** Session geladen; Beamer liest die Host-Session      |
| Sprachwechsel nach Abmelden lädt für eine tote Session | Zuhörer wird beim Abmelden abgemeldet (`profile.ts`)                                                |
| Fehlender englischer Schlüssel zeigt leeren Text       | typisierter Katalog + Typecheck; zur Laufzeit Fallback auf Deutsch, dann auf den Schlüssel          |
| Doppelte Schlüssel im Katalog                          | TypeScript meldet sie als Fehler (`TS1117`) — im Lauf dieser Phase mehrfach aufgetreten und behoben |

## 11. Bewusst offen gelassen

- **Spracherkennung beim ersten Besuch** (`Accept-Language`). Der Auftrag sagt Default Deutsch; eine
  automatische Erkennung ist eine Produktentscheidung.
- **E-Mails** (Bestätigung, Passwort-Reset) — eigener Textbestand, eigenes Template-System.
- **Serverfehlermeldungen** im Wire-Format bleiben englisch; die Oberfläche übersetzt anhand des
  Fehlercodes. Für Codes ohne eigenen Text greift die Servermeldung.
- **Inhalte** (Quizfragen, Kategorien, Hintergrundnamen) werden nicht übersetzt — sie gehören dem
  Autor.
- **Weitere Sprachen**: der Vertrag ist eine Liste, aber jede neue Sprache braucht einen vollständigen
  Katalog; das ist bewusst kein Feature-Flag.

## 12. Nicht angefasst

Kein Quiz, keine Frage, keine Antwort, kein Konto, keine Rolle, kein Recht, keine Spielhistorie,
keine laufende Spiellogik, keine API-Antwort eines bestehenden Endpunkts (die Sprache kommt additiv
dazu), keine Produktivkonfiguration, kein Portainer.
