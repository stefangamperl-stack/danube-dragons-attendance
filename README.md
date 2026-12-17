# Salix

Salix ist die Anwesenheits- und Trainingsapp der Danube Dragons. Die Anwendung läuft als statische Web App auf Vercel und nutzt Supabase für Anmeldung, Rollen und Datenhaltung.

## PWA

Die App ist als Progressive Web App installierbar. Sie enthält:

* ein Web App Manifest mit Icons für Android und iOS
* einen Service Worker für App Shell und statische Dateien
* eine Installationsschaltfläche in unterstützten Browsern
* einen Hinweis bei fehlender Internetverbindung
* eine Aktualisierungsanzeige, sobald eine neue Version bereitsteht
* eine mobile Navigation mit sicheren Abständen für Geräte mit Displayaussparungen

Die Benutzeroberfläche kann nach dem ersten Laden auch ohne Verbindung geöffnet werden. Anmeldung, aktuelle Supabase Daten und Änderungen benötigen weiterhin Internet. Es werden bewusst keine Trainingsantworten offline zwischengespeichert, damit keine widersprüchlichen Daten entstehen.

## Lokale Entwicklung

Die PWA muss über HTTP auf `localhost` oder über HTTPS geladen werden. Das direkte Öffnen von `index.html` als Datei reicht für Service Worker nicht aus.

```bash
python3 -m http.server 4173
```

Danach ist die App unter `http://localhost:4173` erreichbar.

## Bereitstellung

Vercel stellt die App automatisch über HTTPS bereit. `vercel.json` sorgt dafür, dass Browser Aktualisierungen des Service Workers und des Manifests zuverlässig erkennen. Bei Änderungen am App Shell muss auch `CACHE_NAME` in `service-worker.js` erhöht werden.

## Sicherheit

Im Frontend darf ausschließlich der öffentliche Supabase Anon Key verwendet werden. Der Service Role Key gehört nur in geschützte Vercel Umgebungsvariablen. Zugriffsrechte müssen zusätzlich über Supabase Row Level Security abgesichert sein.

## Dokumente

Die sichtbaren Rollen Coach und Admin entsprechen weiterhin den gespeicherten Werten `adminCoach` und `headAdmin`. Beide dürfen die Ablage verwalten. Die zweite Unit erweitert nur den Dokumentzugriff. Spieler brauchen über den gesamten Ordnerpfad bis zum PDF eine gemeinsame freigegebene Unit. Ohne ausgewählte Unit sehen nur Coaches und Admins den Eintrag. Neue Downloadlinks werden bei jedem Öffnen geprüft und gelten 90 Sekunden.

Im privaten Bucket `salix-documents` liest Salix die vorhandenen Dateien `_meta/folders.json`, `_meta/files.json` und `_meta/player-units.json` bis zur ersten Änderung. Danach ist die neueste nummerierte JSON-Datei unter `_meta/revisions` maßgeblich. Eine Speicherung legt eine gemeinsame Version ohne Überschreiben an. Bei Konflikten werden neue Ordner erneut geprüft. Bei konkurrierenden Bearbeitungen lädt die App den aktuellen Stand. Salix behält die vorherige Version und entfernt ältere Zwischenstände. Die PDFs bleiben beim Verschieben am bisherigen privaten Speicherort.

Vor der ersten Änderung in Produktion die Vorschau mit getrenntem Testspeicher verwenden. Nach der Umstellung würde eine alte API nur die ursprünglichen Indizes lesen. Für einen Rückwechsel den Schreibzugriff anhalten und zuerst die aktuellen Ordner, Dateien und Unit-Zuordnungen aus der neuesten Version übernehmen. Ein Verzeichnis enthält keine Sicherung der PDF-Inhalte. Bei einer unterbrochenen Löschung zeigt die App „Löschen abschließen“ an und sperrt neue Downloads. Der Speicherbalken zählt registrierte PDFs gegen das konfigurierte Limit `SALIX_DOCUMENT_STORAGE_LIMIT_BYTES` (standardmäßig 1 GiB). Nicht abgeschlossene Übertragungen und Verzeichnisdateien sind darin nicht enthalten.

## Tests

`npm ci` installiert die Abhängigkeiten. `npm test` prüft die API und die Zugriffsregeln mit isolierten Daten. `npm run test:documents` prüft zusätzlich die Oberfläche mit Chromium bei 320, 390 und 1280 Pixeln Breite. Bei Bedarf lässt sich der Pfad zur Chromium-Datei über `CHROMIUM_PATH` setzen. Die Tests simulieren die Antworten des Speicherdienstes. Die absichtlich ausgelösten Verbindungsfehler erscheinen im Testprotokoll.
