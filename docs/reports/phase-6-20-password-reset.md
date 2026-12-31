# Phase 6.20 – Passwort-Zurücksetzen per E-Mail (Brevo-Vorbereitung)

Status: implementiert auf `feat/email-registration-brevo`, PR offen. Nicht gemerged, nicht deployed.

## Ziel

Das ZeroPeek-E-Mail-System wird um das Self-Service-Passwort-Zurücksetzen
erweitert. Registrierung und E-Mail-Verifizierung (Phase 6.3) bleiben
unverändert erhalten; Reset und Verifizierung teilen sich denselben Mailer,
dasselbe E-Mail-Design und dieselben Token-Regeln. Zusätzlich wird die
SMTP-Konfiguration flexibel (Brevo-fähig), ohne die bestehende
`SMTP_URL`-Rückwärtskompatibilität anzufassen.

## Verbindliche Entscheidungen (Freigabe)

- Self-Service-Reset für alle Rollen: PLAYER, TRAINER, ADMIN – Voraussetzung:
  hinterlegte E-Mail-Adresse.
- Nach erfolgreichem Reset werden sämtliche Sessions des Kontos widerrufen.
- Reset-Token: 60 Minuten gültig, kryptografisch sicher (256 Bit),
  Speicherung ausschließlich als SHA-256-Hash, einmalige Verwendung, alte
  Tokens werden bei Neuausstellung gelöscht, der Token wird nach Erfolg
  gelöscht.

## Umsetzung

### SMTP / Brevo

- `resolveSmtpUrl` in `config.ts`: Ein nicht leerer `SMTP_URL` gewinnt immer
  (Override, unverändert rückwärtskompatibel). Sonst wird die URL aus
  `SMTP_HOST` + `SMTP_USER` + `SMTP_PASS` zusammengesetzt
  (`SMTP_PORT`-Default 587, `SMTP_SECURE`-Default false = STARTTLS).
  Zugangsdaten werden percent-kodiert, damit Sonderzeichen die URL nicht
  kaputten oder einen neuen Host einschleusen.
- STARTTLS wird für jede `smtp://`-Verbindung erzwungen (`requireTLS`);
  `smtps://` (implizites TLS) wird nicht doppelt verschlüsselt. Nur ein
  explizites `SMTP_REQUIRE_TLS=false` (lokaler Testrelay) relaxed das.
- Ohne jegliche SMTP-Konfiguration bleibt alles ein No-op wie bisher –
  Registrierung (und die Antwort auf Reset-Anfragen) funktioniert ohne Mail.
- Brevo-Beispiel dokumentiert: `SMTP_HOST=smtp-relay.brevo.com`,
  `SMTP_PORT=587`, `SMTP_SECURE=false`, Absender über `MAIL_FROM`
  (verifizierte Versanddomain). Credentials ausschließlich als
  Environment-Variablen, nie in Git, Logs oder Doku.

### Datenbank

- Genau eine neue Tabelle `password_reset_tokens` (id, user_id FK mit
  `onDelete: Cascade`, `token_hash` unique, `expires_at`, `created_at`,
  Indizes auf `user_id` und `expires_at`), plus eine Migration
  `20261231120000_phase_6_20_password_reset`. Bestehende Tabellen bleiben
  unangetastet (per `prisma migrate diff` verifiziert: nur additive
  Statements).

### Backend

- Neu `services/passwordReset.ts`:
  - `forgot-password`: immer identische Antwort, unabhängig davon, ob ein
    Konto existiert oder deaktiviert ist; Token-Arbeiten passieren auf beiden
    Pfaden; Mailversand nur bei echtem Konto; SMTP-Fehler werden geloggt
    (ohne Token, ohne Adresse im Log) und scheitern die Anfrage nie.
  - `reset-password`: neue Passwortvalidierung mit den bestehenden
    Registrierungsregeln, Argon2id-Hashing, Gültigkeit/Ablauf/Einmaligkeit des
    Tokens, anschließendes Löschen aller Sessions und des Tokens in einer
    Transaktion. Abgelaufene Tokens werden beim Prüfversuch gelöscht.
- Routen in `authRoutes.ts`: `POST /api/auth/forgot-password`
  (Rate-Limit 5/min) und `POST /api/auth/reset-password` (Rate-Limit 10/min).
- Mailer: gemeinsame ZeroPeek-Design-Shell für Verifizierungs- und
  Reset-Mail (HTML + Text, sicheres HTML-Escaping), neu `resetEmail()`.
  Der Reset-Link zeigt ausschließlich auf `APP_BASE_URL`
  (`…/auth.html#reset=<token>`); Tokens erscheinen in keinen Logs.

### Frontend

- ausschließlich Erweiterung des bestehenden `auth.html`/`pages/auth.ts`:
  „Passwort vergessen?“ auf dem Login, E-Mail-Formular, neutrale
  Erfolgsanzeige („wenn ein Konto existiert …“), Reset-Maske über
  `#reset=<token>` mit Doppel-Passwort-Feldern, Erfolgsmaske, Zurück zum
  Login. Keine neue parallele Authentifizierungsoberfläche.
- DE/EN-Keys parallel in `messages.ts` ergänzt.

## Tests

- Backend-Unit (lokal): 116/116 bestanden – neu: `config.test.ts`
  (SMTP-Priorität, encoding, requireTLS-Default, TTL),
  `mailer.test.ts` (reset-Design, Escaping, geteilte Shell,
  `buildTransportOptions`), `deployment.compose.test.ts`
  (Durchleitung aller SMTP-Variablen in beiden Compose-Dateien, keine `:?`-
  Guards, Doku-Abgleich).
- Frontend (lokal, jsdom): 853/853 bestanden, davon 8 neue
  `auth.test.ts`-Fälle (Forgot-Flow, Reset-Flow, Fehleranzeigen,
  client-seitige Validierung ohne API-Call).
- Integration (CI gegen echte PostgreSQL): `password-reset.integration.test.ts`
  – Erfolg, unbekannte Adresse (identische Antwort, keine Mail),
  Deaktiviertes Konto, Re-Issue ersetzt Tokens, Normalisierung,
  gültiger/abgelaufener/wiederverwendeter/unbekannter Token, schwaches
  Passwort, Session-Widerruf, alle drei Rollen, SMTP-Ausfall, fehlende
  SMTP-Konfiguration, Rate-Limit.
- Typecheck (Backend + Frontend), `npm run lint`, `npm run format:check` und
  Frontend-Build grün; `auth__forgot` im Auth-Bundle nachgewiesen.

## Offene Punkte

- Brevo-Zugangsdaten (`SMTP_USER`, `SMTP_PASS`) und `MAIL_FROM` müssen in
  der Zielumgebung als Environment-Variablen gesetzt werden (nicht in Git).
- Die Migration läuft beim Deployment automatisch über den Backend-Start
  (`prisma migrate deploy`); an der laufenden Installation ändert diese
  Phase nichts, solange sie nicht deployed wird.
