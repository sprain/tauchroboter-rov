#!/usr/bin/env bash
# install.sh – richtet einen frischen Raspberry Pi 4 als ROV ein.
#
# Voraussetzungen:
#   - Raspberry Pi OS Lite (64 Bit, Debian 13 «trixie»), mit dem Raspberry Pi
#     Imager aufgespielt. Dort gleich Hostname «rov», Benutzer und SSH setzen.
#   - Kamera (Camera Module 3) angeschlossen, Pi per Netzwerkkabel am Router.
#   - Dieses Repo liegt auf dem Pi, z.B. kopiert vom Mac mit:
#       scp -r tauchroboter-rov rov.local:
#
# Aufruf auf dem Pi:
#   cd ~/tauchroboter-rov && ./setup/install.sh
#
# Was das Skript macht (jeder Schritt ist unten kommentiert):
#   1. Pakete installieren (Python, I2C-Werkzeuge, Kamera-Programme)
#   2. I2C einschalten (Verbindung zum PCA9685-Board)
#   3. Steuer-Server nach ~/rov kopieren und Python-Bibliotheken installieren
#   4. MediaMTX (Video-Server) herunterladen und einrichten
#   5. Erlaubnis zum Ausschalten und Neustarten ohne Passwort (Knöpfe auf der Bedienseite)
#   6. Beide Dienste beim Booten automatisch starten
#
# Das Skript ändert nichts, wenn ~/rov schon existiert (Schutz vor dem
# Überschreiben einer laufenden Installation). Mit --force trotzdem.

set -euo pipefail   # bei jedem Fehler sofort abbrechen

MEDIAMTX_VERSION="v1.22.1"                  # getestete Version
REPO="$(cd "$(dirname "$0")/.." && pwd)"    # Ordner dieses Repos
TARGET="$HOME/rov"                          # hierhin kommt der Steuer-Server
ME="$(id -un)"                              # aktueller Benutzername

# Vorlagen ausfüllen: @USER@ -> Benutzername, @HOME@ -> Heimordner
fill() { sed -e "s#@USER@#$ME#g" -e "s#@HOME@#$HOME#g" "$1"; }

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }   # farbige Überschrift

if [[ -e "$TARGET" && "${1:-}" != "--force" ]]; then
  echo "$TARGET existiert schon. Abbruch, damit nichts überschrieben wird."
  echo "Wer wirklich neu installieren will: $0 --force"
  exit 1
fi

# --- 1. Pakete -----------------------------------------------------------
say "Pakete installieren"
sudo apt-get update
# python3-venv: eigene Python-Umgebung für den Server
# i2c-tools:    i2cdetect, um das PCA9685-Board zu finden
# rpicam-apps-lite: rpicam-still für Fotos in voller Auflösung
# python3-lgpio: GPIO-Stifte lesen, für den Lecksensor (leck.py)
sudo apt-get install -y python3-venv python3-lgpio i2c-tools rpicam-apps-lite curl

# --- 2. I2C --------------------------------------------------------------
say "I2C einschalten"
# Gleich wie in «sudo raspi-config» → Interface Options → I2C → Ja.
# Wirkt nach dem nächsten Neustart.
sudo raspi-config nonint do_i2c 0
sudo usermod -aG i2c "$ME"     # Benutzer darf den I2C-Bus benutzen

# --- 3. Steuer-Server ----------------------------------------------------
say "Steuer-Server nach $TARGET kopieren"
mkdir -p "$TARGET"
cp -R "$REPO/pi/rov/." "$TARGET/"
mkdir -p "$HOME/photos" "$HOME/recordings"   # hier landen Fotos und Videos

say "Python-Umgebung einrichten"
# Eine «virtuelle Umgebung» (venv) ist ein eigener Python-Ordner nur für
# dieses Projekt. So stören sich Bibliotheken verschiedener Programme nicht.
python3 -m venv "$TARGET/venv"
"$TARGET/venv/bin/pip" install --upgrade pip
"$TARGET/venv/bin/pip" install -r "$TARGET/requirements.txt"

# --- 4. MediaMTX ---------------------------------------------------------
say "MediaMTX $MEDIAMTX_VERSION installieren"
TMP="$(mktemp -d)"
FILE="mediamtx_${MEDIAMTX_VERSION}_linux_arm64.tar.gz"
curl -fL -o "$TMP/$FILE" \
  "https://github.com/bluenviron/mediamtx/releases/download/${MEDIAMTX_VERSION}/${FILE}"
tar -xzf "$TMP/$FILE" -C "$TMP"
sudo install -m 755 "$TMP/mediamtx" /usr/local/bin/mediamtx
sudo install -m 644 "$REPO/pi/mediamtx/mediamtx.yml" /usr/local/etc/mediamtx.yml
rm -rf "$TMP"

# --- 5. Ausschalten und Neustarten ohne Passwort -----------------------
say "Erlaubnis für «PI AUSSCHALTEN» und «PI NEU STARTEN»"
for RULE in rov-poweroff rov-reboot; do
  TMPRULE="$(mktemp)"
  fill "$REPO/pi/sudoers/$RULE" > "$TMPRULE"   # @USER@ einsetzen
  # visudo prüft die Datei, bevor sie aktiv wird. Eine fehlerhafte Datei
  # in /etc/sudoers.d könnte sonst sudo ganz blockieren.
  sudo visudo -cf "$TMPRULE"
  sudo install -m 440 -o root -g root "$TMPRULE" "/etc/sudoers.d/$RULE"
  rm -f "$TMPRULE"
done

# --- 6. Dienste ----------------------------------------------------------
say "Dienste einrichten und starten"
sudo install -m 644 "$REPO/pi/systemd/mediamtx.service" /etc/systemd/system/
fill "$REPO/pi/systemd/rov.service" | sudo tee /etc/systemd/system/rov.service >/dev/null
sudo systemctl daemon-reload                  # systemd liest die neuen Dateien
sudo systemctl enable --now mediamtx rov      # jetzt starten und bei jedem Boot

say "Fertig"
echo "Jetzt einmal neu starten (sudo reboot), damit I2C aktiv wird."
echo "Danach auf dem iPad in Safari öffnen: http://$(hostname).local:8080"
