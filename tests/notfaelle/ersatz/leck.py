"""Ersatz für leck.py: liest aus einer Datei, was der Fühler «misst»."""
import json
import os
import sys
import time

while True:
    with open(os.environ["ROV_TEST_LECK"]) as f:
        was = f.read().strip()
    if was == "kaputt":
        sys.exit("Fühler kaputt")
    if was != "stumm":
        nass = 10 if was == "nass" else 0
        print(json.dumps({"vorne": {"nass": nass, "ms": 0.0 if nass else 4.5}}), flush=True)
    time.sleep(0.2)
