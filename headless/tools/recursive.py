#!/usr/bin/env python3
"""Lists the functions (from .pdata) that call themselves directly in an RVA range.
   python3 recursive.py <exe> <rva_from> <rva_to>"""
import sys
sys.path.insert(0, __import__('os').path.dirname(__file__))
from pe_find import PE

pe = PE(sys.argv[1])
lo, hi = int(sys.argv[2], 16), int(sys.argv[3], 16)
for b, e in pe.funcs:
    if not (lo <= b < hi):
        continue
    va = pe.base + b
    for ins in pe.md.disasm(pe.read(va, e - b), va):
        if ins.mnemonic == 'call' and ins.op_str == hex(va):
            print(f'{b:#x}-{e:#x} calls itself at {ins.address - pe.base:#x}')
            break
