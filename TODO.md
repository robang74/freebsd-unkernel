# TODO

## Kernel memory

- [High] `sys/wasm` phantom KVA: Binaryen's `--memory64-lowering` turns
  64-bit addresses into 32-bit ones. Check whether a load from a phantom
  address (above 2^40) still traps after lowering or wraps into real memory;
  if it wraps, place the phantom range so that its low 32 bits fall into
  the unused first 64 KiB, or lower with bounds checks.
- [Medium] `sys/wasm` the first 64 KiB of memory stay unused so NULL
  dereferences read zeros; nothing checks yet that they stay zero. Check
  at a periodic point (the poll) and panic if not.

## Function types

- [Low] `sys/sys/kernel.h` SYSINIT: nothing stops a new SYSINIT naming a
  `void (void)` function, which traps on wasm when called. Add a
  compile-time type check of the function to the SYSINIT macro.

## pmap and user access (`sys/wasm/wasm/pmap.c`, `uaccess.c`)

- [Medium] `reclaim_pv_chunk()` panics (inherited from riscv): a user that
  drives memory low can panic the kernel from `pmap_enter`. Port amd64's
  reclaim, or preallocate pv entries with `vm_wait` before taking locks.
- [Low] every uaccess (nofault variants too) takes the pmap mutex; a caller
  holding a spin lock would deadlock.
- [Low] `dmap_phys_max` comes from available memory, not the hardware
  size: a region excluded at the top of memory falls outside the DMAP.
- [Low] switching to a kernel thread and back reloads the root and flushes
  kwemu's TLB; track the root kwemu has loaded instead.
- [Low] kept from riscv: `pmap_clear_modify` clears W as well as D;
  `pmap_remove` flushes each page twice.

## User ABI (`sys/wasm/wasm/exec_machdep.c`)

- [Medium] keeping `tf_spsr` NZCV-only and FPCR/FPSR masked depends on
  every writer of the trap frame; the masks are copied by hand from kwemu.
  Export `KW_FPCR_MASK`/`KW_FPSR_MASK`/NZCV mask from `kw_emu.h`, or mask
  once on the return-to-user path (trap.c masks NZCV today).
- [Low] `mc_esr` is never filled, so a SIGSEGV handler cannot tell a read
  from a write fault; build an arm64 data-abort ESR from kwemu's `ev.access`.
- [Low] single step (PT_STEP) is unsupported; it would be `kw_run()` with a
  budget of one instruction.
