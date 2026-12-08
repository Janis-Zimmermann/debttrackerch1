# DebtTracker

DebtTracker ist eine kostenlose, responsive Progressive Web App für private Schulden zwischen Freunden sowie externe Personen und Organisationen. Die App verwendet React, TypeScript, Vite, Tailwind CSS, Supabase und lokale OCR mit Tesseract.js. Es gibt keine kostenpflichtigen APIs.

## Lokal starten

Voraussetzung: Node.js 20.19+ oder 22.12+ und npm.

```bash
npm.cmd install
npm.cmd run dev
```

Vite zeigt die lokale Adresse an (standardmässig `http://localhost:5173`). Ohne Supabase-Konfiguration zeigt DebtTracker eine Einrichtungsseite statt erfundener Personen oder Schulden.

## Supabase einrichten

1. Erstelle ein kostenloses Projekt im [Supabase Dashboard](https://supabase.com/dashboard).
2. Öffne **SQL Editor** und führe zuerst `supabase/migrations/20261208000000_initial_schema.sql` aus. Für bestehende Installationen, bei denen diese Migration bereits ausgeführt wurde, diesen Schritt nicht wiederholen.
3. Führe anschliessend einmal `supabase/migrations/20261209000000_installment_plans.sql` aus. Sie ergänzt Ratenpläne, Zahlungstermine und bestätigungspflichtige Planänderungen; bestehende Schulden und Zahlungen werden nicht gelöscht.
4. Führe danach einmal `supabase/migrations/20261210000000_external_contacts_and_receipts.sql` aus. Diese additive Migration ergänzt private externe Kontakte und Ratenpläne, Belegpositionen sowie die abgesicherten RPCs und RLS-Regeln. Sie verlangt, dass die Ratenplan-Migration bereits angewendet wurde, und löscht oder überschreibt keine bestehenden Datensätze.
5. Führe einmal `supabase/migrations/20261211000000_invitation_acceptance_flow.sql` aus. Sie ergänzt die ausdrückliche Annahme/Ablehnung von Einladungen und schränkt den direkten Zugriff auf Einladungstoken ein; vorhandene Schulden und Einladungen bleiben erhalten.
6. Führe danach einmal `supabase/migrations/20261212000000_link_based_friend_invitations.sql` aus. Sie behebt die Linkprüfung ohne E-Mail-Bindung, ergänzt bei Bedarf die fehlende `declined_at`-Spalte und lässt bestehende Einladungen/Freundschaften bestehen.
7. Führe einmal `supabase/migrations/20261213000000_friend_aliases_and_removal.sql` aus. Sie ergänzt private eigene Freundesnamen mit RLS und eine Funktion zum Entfernen ausschliesslich der Freundschaft; Schulden und Zahlungen bleiben erhalten.
8. Öffne **Project Settings → API** und kopiere die **Project URL** sowie den öffentlichen **anon/publishable key**. Verwende niemals den `service_role`-Schlüssel im Browser.
9. Kopiere `.env.example` nach `.env.local` und trage Werte ein:

   ```env
   VITE_SUPABASE_URL=https://dein-projekt.supabase.co
   VITE_SUPABASE_ANON_KEY=dein-anon-oder-publishable-key
   ```

10. Unter **Authentication → URL Configuration** die tatsächliche Cloudflare-Live-URL als **Site URL** sowie als erlaubte Redirect-URL (z. B. `https://dein-projekt.pages.dev/**`) eintragen. Für lokale Entwicklung zusätzlich `http://localhost:5173/**` als erlaubte Redirect-URL eintragen. Bestätigungs- und Passwort-Reset-Links kehren zur Origin der App zurück, von der sie angefordert wurden.
11. Starte Vite neu. Anschliessend kannst du ein Konto erstellen. Neue Konten benötigen gegebenenfalls die E-Mail-Bestätigung, die in Supabase Authentication konfiguriert ist.

Die Datenbank erzwingt private Zugriffe per Row Level Security. Schulden können nur zwischen verknüpften Freunden erstellt werden und zählen erst nach Bestätigung durch die andere Person. Ersteller können ausstehende Schulden bearbeiten oder löschen; bestätigte Beträge sind unveränderlich. Teilzahlungen werden über eine transaktionale Datenbankfunktion protokolliert. Einladungen verfallen nach sieben Tagen; eingeloggte Personen mit dem Link können ihn einmalig annehmen. Das Token selbst wird nie in der Datenbank gespeichert.

Ratenpläne erreichst du über **Ratenzahlungen**. Gemeinsame Pläne und deren Änderungen benötigen weiterhin die Bestätigung der anderen Person. Für externe Personen oder Organisationen lassen sich private Pläne ohne Konto oder Einladung erstellen; externe Kontakte sind nur für den Besitzer sichtbar. Zahlungen werden ausschliesslich manuell erfasst, als Historie gespeichert und können mit einem Korrekturgrund nachvollziehbar storniert werden. Zukünftige Raten werden nie automatisch als bezahlt verbucht. Die Restschuld gemeinsamer Pläne bleibt mit der bestehenden Schuld verknüpft und wird nicht doppelt gezählt.

## OCR und Datenschutz

Die Texterkennung läuft im Browser mit Tesseract.js und den kostenlosen deutschen/englischen Sprachdaten. Geschäft, Datum, Positionen, Menge und Preise können geprüft und korrigiert werden; unsichere Positionen werden nicht vorausgewählt. Die Aufteilung unterstützt globale und individuelle Prozente mit Rappen-genauer Rundung. DebtTracker-Freunde erhalten ausstehende Schulden zur Bestätigung; externe Personen erzeugen private Schulden. Das Belegbild wird im privaten Storage-Bucket gespeichert und die Positionen werden mit RLS geschützt. Beim ersten Scan lädt der Browser Tesseract-Laufzeit und Sprachdaten vom öffentlichen jsDelivr-CDN; das Belegbild wird dafür nicht hochgeladen. Die Supabase-Konfiguration und ein angemeldetes Konto sind für App-Daten erforderlich.

## PWA installieren

- **Android/Desktop (Chrome/Edge):** App-Menü → „Installieren“ oder „DebtTracker installieren“.
- **iPhone/iPad (Safari):** Teilen → „Zum Home-Bildschirm“.

Die App-Shell wird für den Offline-Aufruf gecacht. Anmeldung, Datenbankfunktionen und Synchronisierung benötigen eine Netzwerkverbindung.

## Cloudflare Pages

DebtTracker ist eine statische Vite-App und kann ohne Worker oder kostenpflichtige APIs auf Cloudflare Pages gehostet werden. Es ist keine zusätzliche Wrangler-Konfiguration nötig. Die Datei `public/_headers` wird beim Build als Pages-Sicherheitsheader veröffentlicht.

1. Lege das GitHub-Repository `DebtTracker` als **privates** Repository an und pushe den Projektstand dorthin. `.env.local`, andere `.env.*`-Dateien, `node_modules` und `dist` sind vom Git-Commit ausgeschlossen.
2. Erstelle im Cloudflare-Dashboard ein **Pages**-Projekt und verbinde dein GitHub-Konto. Erlaube Cloudflare den Zugriff auf das private Repository und wähle `DebtTracker`.
3. Verwende diese Build-Einstellungen:
   - Framework preset: **Vite**
   - Production branch: **main**
   - Build command: `npm run build`
   - Build output directory: `dist`
   - Root directory: `/` (Projektverzeichnis)
4. Trage unter **Settings → Environment variables** für **Production** und bei Bedarf **Preview** ein:

   ```env
   VITE_SUPABASE_URL=https://dein-projekt.supabase.co
   VITE_SUPABASE_ANON_KEY=dein-anon-oder-publishable-key
   VITE_PUBLIC_APP_URL=https://dein-projekt.pages.dev
   ```

   `VITE_PUBLIC_APP_URL` ist die kanonische öffentliche Adresse für geteilte Freundeseinladungen. Ersetze den Beispielwert durch die tatsächliche Pages- oder Custom-Domain. Verwende ausschliesslich den öffentlichen anon/publishable Key. Vite bettet `VITE_`-Variablen in das Browser-Bundle ein; sie sind dort nicht geheim. Der `service_role`-Schlüssel gehört niemals in GitHub, Cloudflare Pages oder den Frontend-Code. Der Schutz privater Daten muss durch Supabase Row Level Security erfolgen.
5. Starte das Deployment. Nach dem ersten erfolgreichen Build erhältst du eine `*.pages.dev`-Adresse.
6. Ergänze diese Adresse unter **Supabase → Authentication → URL Configuration** als **Site URL** sowie als erlaubte Redirect-URL (z. B. `https://dein-projekt.pages.dev/**`). Aktualisiere die URLs bei einer eigenen Domain entsprechend.

Für spätere Änderungen genügt ein Push auf `main`; Cloudflare Pages baut und veröffentlicht die neue Version automatisch. Pull-Request-Branches können als Preview-Deployments getestet werden.

## Befehle

- `npm.cmd run dev` – lokale Entwicklung (Windows PowerShell)
- `npm.cmd run build` – TypeScript-Prüfung und Produktions-Build
- `npm.cmd run preview` – Produktions-Build lokal ansehen
- `npm.cmd run lint` – Oxlint
- `npm.cmd run test:invitations` – Tests für sichere Einladungs- und Redirect-URLs

In der Windows-Eingabeaufforderung, macOS oder Linux kannst du jeweils `npm` statt `npm.cmd` verwenden.
