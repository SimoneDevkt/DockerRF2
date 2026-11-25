#!/usr/bin/env python3
"""Disassembles the small functions (<= N bytes) in an RVA range: python3 smallfuncs.py <exe> <from> <to> [N]"""
import sys, os
sys.path.insert(0, os.path.dirname(__file__))
from pe_find import PE, fmt
pe = PE(sys.argv[1])
lo, hi = int(sys.argv[2], 16), int(sys.argv[3], 16)
n = int(sys.argv[4]) if len(sys.argv) > 4 else 64
for b, e in pe.funcs:
    if lo <= b < hi and e - b <= n:
        print(f'== {b:#x}')
        for ins in pe.md.disasm(pe.read(pe.base + b, e - b), pe.base + b):
            print('  ' + fmt(ins))
