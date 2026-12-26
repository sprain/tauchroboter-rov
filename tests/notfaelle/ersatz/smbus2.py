"""Ersatz für die Bibliothek smbus2, nur für die Notfall-Tests.

server.py merkt keinen Unterschied: pca9685.py schreibt seine Register wie immer,
nur landen sie nicht auf dem I2C-Bus, sondern beim nachgebildeten Board in
pruefstand.py. Das Board läuft in einem anderen Programm. Darum behält es, wie
das echte, seine letzten Werte, wenn server.py abstürzt.
"""
import json
import os
import socket


class SMBus:
    def __init__(self, bus):
        self.s = socket.socket(socket.AF_UNIX)
        self.s.connect(os.environ["ROV_TEST_BOARD"])
        self.f = self.s.makefile("rw")

    def _frage(self, *was):
        self.f.write(json.dumps(was) + "\n")
        self.f.flush()
        antwort = json.loads(self.f.readline())
        if antwort == "fehler":
            raise OSError(121, "Remote I/O error")   # wie bei einem Wackelkontakt
        return antwort

    def write_byte_data(self, adr, reg, wert):
        self._frage("w", reg, [wert])

    def write_i2c_block_data(self, adr, reg, werte):
        self._frage("w", reg, list(werte))

    def read_byte_data(self, adr, reg):
        return self._frage("r", reg)

    def close(self):
        self.s.close()
