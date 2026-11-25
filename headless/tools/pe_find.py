#!/usr/bin/env python3
"""Static analysis tool for rFactor2 Dedicated.exe (without Ghidra).

  python3 pe_find.py <exe> str  "<text>"       -> address of the string and the functions using it
  python3 pe_find.py <exe> fn   <address>      -> disassembly of the function containing the address
  python3 pe_find.py <exe> refs <address>      -> instructions referencing the address (RIP-relative and call/jmp)
  python3 pe_find.py <exe> bytes <address> <n>

Function boundaries come from the .pdata table (RUNTIME_FUNCTION), so they are exact.
"""
import bisect
import struct
import sys

from capstone import CS_ARCH_X86, CS_MODE_64, Cs
from capstone.x86 import X86_OP_MEM, X86_REG_RIP


class PE:
    def __init__(self, path):
        self.d = open(path, 'rb').read()
        d = self.d
        p = struct.unpack_from('<I', d, 0x3c)[0]
        opt = p + 24
        self.base = struct.unpack_from('<Q', d, opt + 24)[0]
        nsec = struct.unpack_from('<H', d, p + 6)[0]
        optsz = struct.unpack_from('<H', d, p + 20)[0]
        self.secs = []
        for i in range(nsec):
            name, vs, va, rs, ro = struct.unpack_from('<8sIIII', d, opt + optsz + i * 40)
            self.secs.append((name.rstrip(b'\0').decode(), va, vs, ro, rs))
        exc_rva, exc_sz = struct.unpack_from('<II', d, opt + 112 + 3 * 8)
        self.funcs = []
        o = self.off(exc_rva)
        for i in range(exc_sz // 12):
            b, e, _ = struct.unpack_from('<III', d, o + i * 12)
            self.funcs.append((b, e))
        self.funcs.sort()
        self.fstarts = [f[0] for f in self.funcs]
        self.md = Cs(CS_ARCH_X86, CS_MODE_64)
        self.md.detail = True

    def sec(self, name):
        return next(s for s in self.secs if s[0] == name)

    def off(self, rva):
        for _, va, vs, ro, rs in self.secs:
            if va <= rva < va + max(vs, rs):
                return rva - va + ro
        raise ValueError(hex(rva))

    def read(self, va, n):
        o = self.off(va - self.base)
        return self.d[o:o + n]

    def func_of(self, va):
        rva = va - self.base
        i = bisect.bisect_right(self.fstarts, rva) - 1
        if i >= 0 and self.funcs[i][0] <= rva < self.funcs[i][1]:
            # merging contiguous "chained" blocks is not needed: the start of the primary block is enough
            return self.base + self.funcs[i][0], self.base + self.funcs[i][1]
        return None

    def find_string(self, text):
        b = text.encode()
        out = []
        start = 0
        while True:
            i = self.d.find(b, start)
            if i < 0:
                return out
            for name, va, vs, ro, rs in self.secs:
                if ro <= i < ro + rs:
                    out.append(self.base + va + i - ro)
            start = i + 1

    def text_refs(self, target):
        """Finds RIP-relative (disp32) and call/jmp rel32 references to target in .text, by brute force."""
        _, va, vs, ro, rs = self.sec('.text')
        d = self.d
        hits = []
        tb = self.base + va
        # scan: every position i with a disp32 such that i+4+disp == target (instruction end ~ i+4..i+5)
        for i in range(ro, ro + rs - 4):
            disp = struct.unpack_from('<i', d, i)[0]
            here = tb + (i - ro)
            for tail in (4, 5):  # disp followed by 0 or 1 immediate byte
                if here + tail + disp == target:
                    hits.append(here)
        # confirm with the disassembler
        ok = []
        for h in hits:
            for back in range(1, 12):
                code = self.read(h - back, 16)
                ins = next(self.md.disasm(code, h - back), None)
                if ins is None or ins.address + ins.size <= h:
                    continue
                if ins.address + ins.size > h + 3 and ins_refs(ins, target):
                    ok.append(ins)
                    break
        seen = set()
        res = []
        for ins in ok:
            if ins.address not in seen:
                seen.add(ins.address)
                res.append(ins)
        return res

    def disasm_func(self, va):
        f = self.func_of(va)
        if not f:
            raise SystemExit('no .pdata function contains ' + hex(va))
        b, e = f
        return list(self.md.disasm(self.read(b, e - b), b))


def ins_refs(ins, target):
    for op in ins.operands:
        if op.type == X86_OP_MEM and op.mem.base == X86_REG_RIP:
            if ins.address + ins.size + op.mem.disp == target:
                return True
    if ins.mnemonic in ('call', 'jmp') and ins.op_str.startswith('0x'):
        return int(ins.op_str, 16) == target
    return False


def fmt(ins):
    return f'{ins.address:#x}: {ins.bytes.hex(" "):<34} {ins.mnemonic} {ins.op_str}'


def main():
    pe = PE(sys.argv[1])
    cmd = sys.argv[2]
    if cmd == 'str':
        for a in pe.find_string(sys.argv[3]):
            print(f'string @ {a:#x}')
            for ins in pe.text_refs(a):
                f = pe.func_of(ins.address)
                print(f'  ref {fmt(ins)}   function {f[0]:#x}' if f else f'  ref {fmt(ins)}')
    elif cmd == 'fn':
        for ins in pe.disasm_func(int(sys.argv[3], 16)):
            print(fmt(ins))
    elif cmd == 'refs':
        t = int(sys.argv[3], 16)
        for ins in pe.text_refs(t):
            f = pe.func_of(ins.address)
            print(f'{fmt(ins)}   function {f[0]:#x}' if f else fmt(ins))
    elif cmd == 'bytes':
        print(pe.read(int(sys.argv[3], 16), int(sys.argv[4])).hex(' '))


if __name__ == '__main__':
    main()


def dis_raw(pe, va, n):
    """Disassembles n bytes from va up to the first ret (for leaf functions without .pdata)."""
    for ins in pe.md.disasm(pe.read(va, n), va):
        print(fmt(ins))
        if ins.mnemonic in ('ret', 'jmp') and not ins.op_str.startswith('qword'):
            break


if __name__ == '__main__' and len(sys.argv) > 2 and sys.argv[2] == 'dis':
    dis_raw(PE(sys.argv[1]), int(sys.argv[3], 16), int(sys.argv[4]) if len(sys.argv) > 4 else 96)


def strings_in_func(pe, va, limit=12):
    """ASCII strings referenced (lea/mov RIP-relative) by the function containing va."""
    f = pe.func_of(va)
    if not f:
        return None, []
    out = []
    for ins in pe.md.disasm(pe.read(f[0], f[1] - f[0]), f[0]):
        for op in ins.operands:
            if op.type == X86_OP_MEM and op.mem.base == X86_REG_RIP:
                t = ins.address + ins.size + op.mem.disp
                try:
                    b = pe.read(t, 80)
                except ValueError:
                    continue
                s = b.split(b'\0')[0]
                if len(s) >= 4 and all(32 <= c < 127 for c in s):
                    out.append(s.decode())
    seen = []
    for s in out:
        if s not in seen:
            seen.append(s)
    return f, seen[:limit]


if __name__ == '__main__' and len(sys.argv) > 2 and sys.argv[2] == 'who':
    pe = PE(sys.argv[1])
    for a in sys.argv[3:]:
        va = int(a, 16) + (pe.base if int(a, 16) < pe.base else 0)
        f, ss = strings_in_func(pe, va)
        print(f'{va - pe.base:#x}: function {f[0] - pe.base:#x}-{f[1] - pe.base:#x}' if f else f'{va:#x}: ?', '|', ' ; '.join(ss))


if __name__ == '__main__' and len(sys.argv) > 2 and sys.argv[2] == 'find':
    pe = PE(sys.argv[1])
    pat = bytes.fromhex(sys.argv[3].replace(' ', ''))
    _, va, vs, ro, rs = pe.sec('.text')
    i = ro
    while True:
        i = pe.d.find(pat, i, ro + rs)
        if i < 0:
            break
        a = pe.base + va + i - ro
        f = pe.func_of(a)
        print(f'{a:#x}' + (f'  function {f[0]:#x}' if f else ''))
        i += 1
