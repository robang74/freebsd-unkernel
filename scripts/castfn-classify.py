#!/usr/bin/env python3
# SPDX-License-Identifier: BSD-2-Clause
#
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Read clang -Wcast-function-type-strict warnings from a build log and
# report the casts whose wasm signatures differ: those trap with "indirect
# call signature mismatch" if the function is called through the cast type.
# Pointer types all lower to i64 on wasm64, so most casts are harmless.
# Usage: castfn-classify.py build.log
import re
import sys

I32 = {"int", "unsigned int", "u_int", "short", "u_short", "char", "u_char",
       "signed char", "unsigned char", "unsigned short", "_Bool", "bool",
       "uint8_t", "uint16_t", "uint32_t", "int8_t", "int16_t", "int32_t",
       "u_int8_t", "u_int16_t", "u_int32_t", "pid_t", "uid_t", "gid_t",
       "mode_t", "dev_t32", "lwpid_t", "accmode_t", "boolean_t", "int32",
       "u_int32", "sbintime_t32"}

WARN = re.compile(r"^(\S+?):(\d+):\d+: warning: cast from '(.*?)'(?: \(aka '(.*?)'\))? "
                  r"to '(.*?)'(?: \(aka '(.*?)'\))? converts to incompatible function type")


def lower(t):
    t = t.strip()
    if not t or t == "void":
        return ""
    if "*" in t or "[" in t:
        return "i64"
    t = re.sub(r"\b(const|volatile|struct|union|enum|register)\b", "", t).strip()
    if t in I32 or t.startswith("enum"):
        return "i32"
    if t in ("float",):
        return "f32"
    if t in ("double",):
        return "f64"
    return "i64"


def split_params(s):
    depth, cur, out = 0, "", []
    for ch in s:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        if ch == "," and depth == 0:
            out.append(cur)
            cur = ""
        else:
            cur += ch
    out.append(cur)
    return out


def sig(fn):
    # "ret (*)(params)" or "ret (params)"
    m = re.match(r"^(.*?)\s*(?:\(\*\)\s*)?\((.*)\)$", fn.strip())
    if not m:
        return None
    ret, params = m.groups()
    ps = [lower(p) for p in split_params(params)]
    ps = [p for p in ps if p]
    if params.strip().endswith("..."):
        ps.append("...")
    return (lower(ret), tuple(ps))


seen = set()
bad = []
for line in open(sys.argv[1], errors="replace"):
    m = WARN.match(line)
    if not m:
        continue
    path, ln, a, a_aka, b, b_aka = m.groups()
    key = (path, ln, a, b)
    if key in seen:
        continue
    seen.add(key)
    sa, sb = sig(a_aka or a), sig(b_aka or b)
    if sa is None or sb is None:
        bad.append((path, ln, a, b, "unparsed"))
    elif sa != sb:
        bad.append((path, ln, a, b, f"{sa} vs {sb}"))

print(f"{len(seen)} casts, {len(bad)} with a different wasm signature")
for path, ln, a, b, why in bad:
    print(f"{re.sub(r'^.*?/sys/', '', path)}:{ln}: {a} -> {b}: {why}")
