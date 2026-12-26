#!/usr/bin/env python3
"""Not-Stopp: setzt alle Motoren auf «Stopp» und endet.

systemd ruft das nach jedem Ende des Servers auf (ExecStopPost in rov.service),
auch nach einem Absturz. Ohne das liefe der letzte Fahrbefehl weiter, bis der
Server wieder da ist. Von Hand: ~/rov/venv/bin/python ~/rov/motoren_stopp.py
"""
import time

from mixer import CHANNELS, NEUTRAL_US
from pca9685 import PCA9685

for versuch in range(20):                # bis zu 2 Sekunden lang probieren
    try:
        board = PCA9685()
        for kanal in CHANNELS:
            board.set_us(kanal, NEUTRAL_US)
        print("Motoren auf Stopp", flush=True)
        break
    except OSError:
        time.sleep(0.1)
else:
    print("Kein PWM-Board erreichbar", flush=True)
