#!/usr/bin/env bash
# pull-from-pi.sh – holt den aktuellen Stand vom Pi ins Repo (auf dem Mac ausführen).
#
# Auf dem Pi wird nichts verändert, es wird nur gelesen. Danach mit
# «git diff» anschauen, was sich geändert hat, und committen.
#
# Voraussetzung: «ssh rov» funktioniert (Eintrag in ~/.ssh/config).
#
# Nicht mitkopiert werden:
#   - venv/ und __pycache__/  (wird auf dem Pi neu erzeugt)
#   - settings.json           (gemerkte Einstellungen, Laufzeitdaten)
#   - backup-*                (Sicherungskopien auf dem Pi)
#   - Schlüssel und Zertifikate (*.key, *.crt, *.pem)
#
# Achtung: Die Kommentare in pi/systemd/ und pi/mediamtx/ gibt es nur im Repo.
# Die Dateien werden darum NICHT automatisch überschrieben, nur verglichen.

set -euo pipefail
cd "$(dirname "$0")/.."

rsync -av --delete \
  --exclude venv --exclude __pycache__ --exclude settings.json \
  --exclude 'backup-*' \
  --exclude '*.key' --exclude '*.crt' --exclude '*.pem' \
  --exclude requirements.txt \
  rov:rov/ pi/rov/

# Benutzername und Heimordner auf dem Pi, um die Vorlagen (@USER@, @HOME@)
# im Repo mit den echten Dateien auf dem Pi vergleichen zu können
PI_USER="$(ssh rov 'id -un')"
PI_HOME="$(ssh rov 'echo $HOME')"

# Konfiguration nur vergleichen: zeigt Unterschiede ohne Kommentarzeilen
strip() { grep -v '^[[:space:]]*#' | grep -v '^[[:space:]]*$' | sed 's/[[:space:]]*#.*//'; }
compare() {   # compare <datei auf dem Pi> <datei im Repo>
  if ! diff <(ssh rov cat "$1" | strip) \
            <(sed -e "s#@USER@#$PI_USER#g" -e "s#@HOME@#$PI_HOME#g" "$2" | strip) >/dev/null; then
    echo "ANDERS: $1 (Pi) ↔ $2 (Repo) – bitte von Hand nachführen"
  fi
}
compare /usr/local/etc/mediamtx.yml pi/mediamtx/mediamtx.yml
compare /etc/systemd/system/rov.service pi/systemd/rov.service
compare /etc/systemd/system/mediamtx.service pi/systemd/mediamtx.service

git status --short
