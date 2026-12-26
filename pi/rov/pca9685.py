"""Minimaler Treiber für das PCA9685-PWM-Board (I2C).

Wozu das Board? Der Motorregler versteht nur ein bestimmtes Signal:
alle 20 Millisekunden einen kurzen Stromstoss. Wie lang dieser Stoss ist,
sagt dem Motor, was er tun soll (1,5 ms = stehen, länger = vorwärts,
kürzer = rückwärts). Dieses Signal muss sehr gleichmässig sein. Das
PWM-Board erzeugt es zuverlässig für bis zu 16 Motoren gleichzeitig.

Wie redet der Pi mit dem Board? Über I2C, eine einfache Verbindung mit
zwei Drähten (SDA trägt die Daten, SCL gibt den Takt). Das Board hat die
«Hausnummer» 0x40. Der Pi schreibt dort Zahlen in kleine Speicherfelder
(«Register»), zum Beispiel «Kanal 0: Stoss 1,5 ms lang». Danach macht das
Board das Signal selbständig weiter, bis der Pi etwas anderes hinschreibt.
"""
import time
from smbus2 import SMBus   # Python-Bibliothek für den I2C-Bus


# Takt des blauen Boards – EINZIGE Stelle, an der er steht. Alle Programme
# (server.py, tools/langsam_test.py …) übernehmen ihn von hier.
# Laut Datenblatt wären es 25 MHz; dieses Board läuft schneller. Am 23.12.2026
# nachgemessen (Signal von Kanal 0 auf GPIO17 zurückgeführt, tools/pwm_measure.py):
# 26,785 MHz. Mit 25 MHz kam «Stopp» als 1395 statt 1500 µs am Regler an und der
# Motor lief von selbst. Neues Board? -> neu messen und hier eintragen.
OSC_HZ = 26_785_000


class PCA9685:
    # Registeradressen aus dem Datenblatt:
    # MODE1 = Betriebsart, PRESCALE = Frequenzteiler,
    # LED0_ON_L = erstes Register von Kanal 0 (jeder Kanal hat 4 Register)
    # ALL_OFF_H = schaltet alle 16 Kanäle auf einmal aus
    MODE1, PRESCALE, LED0_ON_L, ALL_OFF_H = 0x00, 0xFE, 0x06, 0xFD

    def __init__(self, bus=1, address=0x40, freq_hz=50, osc_hz=OSC_HZ):
        # osc_hz: Takt des Chips (Standard: der gemessene Wert oben).
        self.bus = SMBus(bus)      # I2C-Bus 1 = Pins 3 (SDA) und 5 (SCL) am Pi
        self.addr = address

        # Teiler, damit das Board 50 Pulse pro Sekunde macht (alle 20 ms einer),
        # der Standard für Servos und Motorregler:
        # 26,785 MHz / (4096 Schritte * 50 Hz) - 1 = 130
        prescale = round(osc_hz / (4096 * freq_hz)) - 1
        # Tatsächliche Länge einer Periode in µs (ca. 20 000), für set_us()
        self.period_us = 1_000_000 * 4096 * (prescale + 1) / osc_hz

        try:
            self._einrichten(prescale)
        except OSError:
            self.bus.close()      # Board antwortet nicht: Bus wieder freigeben
            raise

    def _einrichten(self, prescale):
        # Den Teiler darf man nur schreiben, während der Chip schläft:
        self.bus.write_byte_data(self.addr, self.MODE1, 0x10)   # schlafen legen
        self.bus.write_byte_data(self.addr, self.PRESCALE, prescale)
        # Alte Werte löschen. Sonst liefe nach einem Absturz beim Wecken
        # der letzte Fahrbefehl kurz weiter.
        self.bus.write_byte_data(self.addr, self.ALL_OFF_H, 0x10)
        self.bus.write_byte_data(self.addr, self.MODE1, 0x20)   # wecken, Auto-Increment
        time.sleep(0.005)                                       # Oszillator anlaufen lassen
        self.bus.write_byte_data(self.addr, self.MODE1, 0xA0)   # Neustart + Auto-Increment
        # Auto-Increment: mehrere Register in einem Rutsch schreiben (siehe set_us)

    def wach(self):
        """Läuft das Board noch so, wie wir es eingerichtet haben? Nach einem
        Stromunterbruch schläft es (Bit 0x10) und gibt kein Signal mehr aus."""
        return self.bus.read_byte_data(self.addr, self.MODE1) & 0x30 == 0x20

    def close(self):
        self.bus.close()

    def set_us(self, channel, us):
        """Pulsbreite in Mikrosekunden setzen (1500 = Motor steht).

        Für den Motorregler gilt: 1500 µs = Stopp, mehr = vorwärts,
        weniger = rückwärts (Bereich etwa 1100-1900 µs).
        """
        # Jede 20-ms-Periode ist in 4096 Schritte geteilt.
        # 1500 µs entsprechen also rund 307 Schritten.
        ticks = int(us * 4096 / self.period_us)
        # Die 4 Register des gewünschten Kanals: ON_L, ON_H, OFF_L, OFF_H
        reg = self.LED0_ON_L + 4 * channel
        # Puls geht bei Schritt 0 an und nach 'ticks' Schritten aus.
        # Werte sind 12 Bit, darum aufgeteilt in unteres und oberes Byte.
        self.bus.write_i2c_block_data(self.addr, reg, [0, 0, ticks & 0xFF, ticks >> 8])
