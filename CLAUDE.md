# freebsd-unkernel working agreement

freebsd-unkernel ports the FreeBSD kernel to WebAssembly the way unkernel
ported Linux: the kernel is a wasm64 module (lowered to wasm32), and
FreeBSD/arm64 user space runs on kwemu, unkernel's AArch64 EL0 emulator.
[PLAN.md](PLAN.md) holds the design, the reuse map, the phases and the
owner's decisions; read it before changing architecture or interfaces.

Layout:

* `freebsd-src/` -- FreeBSD main, branch `wasm`. New arch in `sys/wasm`,
  build glue in `sys/conf/{files,options,Makefile}.wasm` and `kern.mk`.
* `unkernel/` -- upstream unkernel (kwemu in `src/`, the kernel/emulator
  contract in `include/kw_emu.h`, the JS host in `js/`). Read its
  `AGENTS.md` and `.agents/*.md` before touching it.
* `scripts/` -- build and test drivers (`kbuild.sh` builds the kernel).

## Collaboration

* Ask, don't assume. If something is unclear, ask before writing code.
  Never make silent assumptions about intent, architecture or requirements.
* Flag uncertainty explicitly. If you are not confident about an approach or
  a technical detail, say so before proceeding.
* Suggest better ways of doing things, especially ones with lasting impact
  over a tactical change.
* Security is on equal footing with correctness: the kernel is the only
  thing between untrusted guest code and the host's import ABI.
* **If you discover a bug, discrepancy or something unexpected, fix it**,
  whether or not it relates to the task at hand, if it is straightforward
  or needed to make progress; otherwise record it in `TODO.md`.
* Read this file again after each context compaction.

## Licensing

* GPL is fine. Copy code from unkernel's Linux patches and kwemu freely;
  keep their SPDX and copyright notices. Nothing here is meant for
  upstreaming to FreeBSD.
* New files written from scratch use `SPDX-License-Identifier:
  BSD-2-Clause` and `Copyright (c) 2026 Stanislav Sedov
  <stas@deglitch.com>`. A file derived from GPL code keeps the GPL notice
  of its source.
* If a development tool is missing, install it with Homebrew (Mac) or pkg
  (the build host), or ask. Do not work around a missing tool.

## Hosts and toolchain

* Edit on the Mac. Build the kernel on the FreeBSD build host
  (16-CURRENT/amd64; its address and ssh key are in `CLAUDE.local.md` and
  `scripts/local.env`, both git-ignored; its shell is tcsh, so send
  scripts through `bash -s` or `sh -s`): `scripts/kbuild.sh` syncs `sys/`,
  runs `config` and `make` with LLVM 23 (`/usr/local/llvm23`).
* unkernel itself builds in the colima container `unkernel-build` (Ubuntu
  24.04, LLVM 22, Zig 0.16, Node 26), on the docker volume
  `unkernel-work` at `/work/unkernel`; the Mac tree is mounted read-only at
  `/host`.
* The Mac's own wasm-capable LLVM is Homebrew's (`/usr/local/opt/llvm/bin`);
  Apple clang has no wasm target.
* Scratch, build output and logs go to `/Volumes/Optaine/fbsd-unkernel`,
  never into the repositories.

## Design

* Code should be simple and clean; never over-complicate things.
* **Reuse before writing.** The plan's reuse map decides what is copied
  from riscv (pmap), arm64 (user ABI) and unkernel (kwemu, host contract,
  drivers). A new mechanism needs a reason the existing one does not fit.
* **Weigh mechanism against what it buys.** Before adding a concept, state,
  option or rule, name the concrete failure it prevents and how likely it
  is. If the gain is small, document the limitation, skip the case or
  defer it.
* **Judge complexity by the model a maintainer must understand**, not by
  lines of code. Moving the same obligations behind a new interface does
  not remove them.
* **Keep MI changes small and separable.** Changes outside `sys/wasm` (the
  flat KVA, linker class, function-type fixes, poll hooks) are separate
  commits that say why wasm needs them.
* If a design accumulates special cases, step back and ask whether changing
  the architecture would make them disappear. Prefer properties that hold
  *by construction* over lists of callers that must each remember a rule.

## Code

* Kernel code follows style(9). Machine headers keep FreeBSD's names and
  interfaces; the user-visible ABI (signal frames, `ucontext`, `reg`, ELF
  notes) is arm64's, bit for bit.
* No inline assembly in C for the wasm target; use compiler builtins, or
  wasm `.S` files where unkernel does.
* Do not leave temporal or campaign-specific marks in code, comments or
  docs ("now fixed", "as of <date>", "Phase 2 hack"). Code describes the
  current state; history belongs in commit messages.
* Source and build files are ASCII-only. Markdown prose is exempt.

## Tests

* Each phase has an exit test (PLAN.md section 4). Add tests as features
  land and keep them runnable from `scripts/`.
* When fixing a non-trivial bug, write a regression test FIRST, confirm it
  fails on the unfixed tree, then fix and confirm it passes.
* Run tests in proportion to the change: the affected test while
  developing, the full set once before committing.
* Send long build and test output to a log file under
  `/Volumes/Optaine/fbsd-unkernel/logs` and read the failures from it.

## Committing

* Commit each solid piece of progress. History is linear: rebase, then
  `git merge --ff-only`; no merge commits. Never push unless asked.
* Before committing code, launch a code-review subagent first, before
  running tests. Ask it to enumerate bugs, design issues and security /
  information-leak concerns (frame the security pass explicitly) and to
  judge readability with specific functions as evidence. Address every
  CRITICAL and HIGH finding before committing; note MEDIUM ones in
  `TODO.md` or the commit message.

## Documents

* [PLAN.md](PLAN.md) is the design and phase plan. It describes the target
  design in the present tense; edit decisions in place when they change.
* A value or approach that no experiment has confirmed yet is marked
  provisional, names the experiment (spike) that settles it, and says what
  the design does if the experiment fails.
* Open work goes in `TODO.md` with a `[Severity]` tag (Critical / High /
  Medium / Low) and a component pointer. Delete items when closed.
