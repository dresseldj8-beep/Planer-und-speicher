# Planer & Speicher

Eine responsive Web-App / installierbare PWA für Kalender, Erinnerungen, Teamkonten und Cloud-Dateien. Backend: Node.js + Express. Authentifizierung, Daten und Dateien: Firebase Authentication, Cloud Firestore und Firebase Storage.

## Enthalten
- Anmeldung mit Benutzername und Passwort (Firebase Authentication mit internem E-Mail-Alias)
- Einmalige Owner-Ersteinrichtung über `/setup`
- Owner/Admin kann Teamkonten erstellen und deaktivieren
- Monatskalender, Termine, Beschreibung, Beginn/Ende und Browser-Erinnerungen
- Datei-Upload und Download, Ordner erstellen und verwalten
- PWA-Manifest und Service Worker
- Firestore- und Storage-Sicherheitsregeln

## 1. Firebase einrichten
1. Öffne https://console.firebase.google.com/ und erstelle ein Firebase-Projekt.
2. Unter **Authentication → Sign-in method** aktiviere **E-Mail/Passwort**.
3. Unter **Firestore Database** erstelle eine Datenbank (Produktionsmodus).
4. Unter **Storage** richte einen Storage-Bucket ein.
5. Unter **Projekteinstellungen → Allgemein → Deine Apps** erstelle eine Web-App und kopiere die Konfigurationswerte.
6. Veröffentliche `firebase/firestore.rules` unter Firestore → Regeln.
7. Veröffentliche `firebase/storage.rules` unter Storage → Rules.
8. Erstelle unter Projekteinstellungen → Dienstkonten einen privaten Schlüssel. Bewahre ihn sicher auf.

## 2. Umgebungsvariablen setzen
Kopiere `.env.example` als Vorlage. In Railway unter Service → Variables setze:

- `FIREBASE_API_KEY`
- `FIREBASE_AUTH_DOMAIN`
- `FIREBASE_PROJECT_ID`
- `FIREBASE_STORAGE_BUCKET`
- `FIREBASE_MESSAGING_SENDER_ID`
- `FIREBASE_APP_ID`
- `FIREBASE_SERVICE_ACCOUNT` – kompletten Service-Account-JSON-Inhalt als einzeiligen JSON-String
- `OWNER_SETUP_SECRET` – ein langes, zufälliges Geheimnis
- `APP_ORIGIN` – deine öffentliche Railway-Adresse
- `PORT` wird von Railway bereitgestellt

**Wichtig:** Den Service-Account-Schlüssel und `OWNER_SETUP_SECRET` niemals in GitHub committen oder in Frontend-Dateien eintragen.

## 3. Lokal starten
Voraussetzung: Node.js 20 oder neuer.

```bash
npm install
cp .env.example .env
# .env mit Firebase-Werten befüllen
npm start
```

Dann `http://localhost:3000` öffnen.

## 4. Erstes Owner-Konto
1. Stelle sicher, dass `OWNER_SETUP_SECRET` gesetzt ist.
2. Öffne `https://DEINE-DOMAIN/setup`.
3. Trage exakt denselben Setup-Schlüssel, einen Benutzernamen und ein Passwort mit mindestens 10 Zeichen ein.
4. Melde dich anschließend mit Benutzername und Passwort an.
5. **Entferne `OWNER_SETUP_SECRET` anschließend aus den Railway-Variablen und starte den Dienst neu.** Der Server sperrt das Setup außerdem, sobald ein Owner existiert.

Es gibt absichtlich kein voreingestelltes Passwort.

## 5. GitHub und Railway
1. Lade den Inhalt dieses ZIP-Archivs in das Repository `dresseldj8-beep/Planer-und-speicher` auf den Branch `main`.
2. Railway: New/Existing Project → Deploy from GitHub Repo → dieses Repository auswählen.
3. Railway erkennt `package.json` und führt `npm start` aus.
4. Variablen aus Abschnitt 2 setzen und Deploy abwarten.
5. `/health` sollte `{"ok":true,"firebaseReady":true,...}` zurückgeben.

## Sicherheitshinweise / Grenzen dieser ersten Version
- Der Server verifiziert Firebase-ID-Tokens. Admin-SDK-Schlüssel bleiben serverseitig.
- Teamkonten werden vom Server angelegt; Firestore-User-Dokumente sind clientseitig schreibgeschützt.
- Dateien sind auf 100 MB pro Datei begrenzt (Storage Rules).
- Erinnerungen per Browser-Benachrichtigung funktionieren, wenn die App im Browser geöffnet ist und Benachrichtigungen erlaubt sind. Für zuverlässige Push-Erinnerungen bei geschlossenem Browser ist zusätzlich Firebase Cloud Messaging plus ein serverseitiger Scheduler erforderlich.
- Das PWA-Installieren hängt vom Browser/Betriebssystem ab. Dieses Projekt erzeugt eine installierbare Web-App, aber keine native Windows-EXE oder iOS-App.
- In dieser Version sind Teamdateien für angemeldete aktive Nutzer lesbar; private Ordnerrechte und feinere Freigaben können als nächste Ausbaustufe ergänzt werden.
- Für produktiven Betrieb zusätzlich Firebase App Check, regelmäßige Backups, Monitoring und ein Passwort-Reset-Verfahren einrichten.
