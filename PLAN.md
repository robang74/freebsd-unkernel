# FreeBSD unkernel: plan

Goal: the FreeBSD kernel compiled to a single wasm module with a real MMU,
running unmodified **FreeBSD/aarch64** user space on kwemu, in Node and in
browsers, the way unkernel does it for Linux. Reuse unkernel's CPU, host
runtime, toolchain and device protocols wherever possible; replace only
the Linux kernel side.

Sources examined (2026-11-30): `unkernel/` (Linux 7.3.4 plus the series in
`unkernel/kernel/patches/linux/`, kwemu ABI 4) and `freebsd-src/` at
`a9067a537fb2` (main, `__FreeBSD_version` 1600032).

---

## 1. How unkernel works

unkernel has four layers. Only the first is Linux-specific.

| Layer | Where | Size | What it does |
| --- | --- | --- | --- |
| Linux `arch/wasm` and drivers | `kernel/patches/linux/` (40 patches) | arch patch ~10.5k added lines; drivers ~6.5k; generic mm/sched/kthread hooks ~1.5k | The kernel compiled to wasm64. Its MMU code writes RISC-V Sv48 page tables, and the user-mode loop calls `kw_run()`. Tasks switch through JSPI. Devices are host imports. |
| **kwemu** | `src/` (Zig), contract `include/kw_emu.h` (ABI 4) | large | An AArch64 EL0 CPU: a reference interpreter, a decoded-op tier and a wasm JIT. It walks Sv48 page tables, never writes a PTE, and returns events (`SYSCALL`, `FAULT`, `ILLEGAL`, `BREAKPOINT`, `MISALIGNED`, `BUDGET`, `INTERRUPT`). It has no allocator and no globals; the kernel owns all of its state. |
| JS host and SDK | `js/core/` (~50k lines of TS) | | WASI preview1 subset, the `unkernel.*` imports, task switching (`wasm_switch_to`, `ret_from_fork`), IRQ bits in `wasm_host_irqs`, device backends (block, net with a user-mode TCP/IP stack and Wisp, fb, input, sound, virtio, 9p, …), JIT module compilation, snapshots, the worker mode. |
| Guest and web | `guest/`, `web/` | | A busybox initramfs, Alpine and Debian erofs images, guest agents (kwtty over vsock, kw9p, …), the page. |

Some design points carry over to FreeBSD unchanged:

- **The kernel never emulates the guest.** A syscall returns from
  `kw_run()` into native wasm kernel code. There is no emulated trap or
  kernel mode, which is why syscalls cost about as much as native.
- **The kernel runs only in the direct map** (virtual = physical = linear
  address, `phys_base` 0). The software MMU covers user space only.
- **uaccess is software.** `copy_{to,from}_user` walk the user page tables
  and fault pages in (`arch/wasm/mm/fault.c`), so there is no
  `pcb_onfault`-style recovery.
- **Each task has its own wasm stack.** `__switch_to` calls a suspending
  import (`wasm_switch_to`). A new task starts on a fresh stack through the
  promising export `ret_from_fork`.
- **Interrupts are polled.** Bits in `wasm_host_irqs` are checked when a
  200k-instruction slice ends, in idle (`poll_oneoff`) and in
  `cond_resched()`. The timer is a one-shot deadline against the host
  monotonic clock.
- **Kernel memory is flat.** `VMALLOC_FLAT` returns physically contiguous
  direct-mapped memory, and `vmap()` of scattered pages is not supported.
- **There are two builds.** The wasm64 `vmlinux` is lowered to 32-bit
  memory with Binaryen (`--memory64-lowering --table64-lowering -O2`), and
  the bundle carries the initramfs, the cmdline and an SMP patch in custom
  sections.

The host↔kernel contract is small. The host reads the exports `_start`,
`ret_from_fork`, `kw_resume`, `wasm_host_irqs`, `linux_banner`, `_end` and
`__heap_base`. It provides the WASI preview1 calls and the `unkernel.*`
imports. A device whose `wasm_driver_*_init` the kernel never imports
simply does not exist.

---

## 2. Reuse map

| Component | Reuse | Notes |
| --- | --- | --- |
| kwemu (`src/`, `include/kw_emu.h`, `build.zig`, JIT) | **as is** | User space is AArch64 either way. FreeBSD/arm64 syscalls also use `svc #0` with the number in x8, and errors set PSTATE.C. `kw_regs.nzcv` lets the kernel set C, so kwemu needs no change. One possible follow-up: kwemu's MRS view of the ID registers is Linux's EL0 view (see §3.6). |
| Page-table format (Sv48) | **as is** | FreeBSD's **riscv pmap** writes exactly this format. See §3.2. |
| Patched wasm-ld 22, Binaryen lowering | **as is** | It may not be needed at all if stock wasm-ld's `__start_`/`__stop_` symbols cover FreeBSD's linker sets (§3.8). Keep it either way: it is a superset, and it carries the non-shared-memory fixes. |
| `js/core/kernel.ts`, `wasi.ts`, `jit.ts`, `cpu.ts`, `load.ts` | **as is, or nearly** | Keep the same import names and semantics. Two things change for snapshots (§3.12): the fingerprint that matches a snapshot to its kernel build comes from the module's `build_id` section, where Linux's is `linux_banner`, and a restore can take disks on the caller's word (`adoptDisks`). |
| Block, net (TCP/IP stack, Wisp, tailscale), console, fb, input, sound, virtio, 9p host backends | **as is** | The FreeBSD drivers speak the same import protocols (`wasm_driver_block_info/submit/reap`, …). |
| `instance.ts`, distro, data disk, CLI options | **adapt** | Add a FreeBSD profile: cmdline → kenv, disk names (`/dev/kwblk0` rather than `/dev/wda`), root selection, no initramfs. |
| kwtty, exec, host commands, `vm.connect`/`fetch` (all over **vsock**) | **adapt** | FreeBSD has no AF_VSOCK (only Hyper-V's `hvsock`): an AF_VSOCK family with a kwvsock transport (section 3.10), and kwtty ported to FreeBSD. The host side is used as it is. |
| Bundle format (`unkernel.initrd`, `unkernel.cmdline` custom sections) | **adapt** | `initrd` becomes a preloaded module (an md image or a tar), and `cmdline` becomes kenv. |
| Linux `arch/wasm` (entry.S, traps.c, fault.c, tlb.c, wasi.c, irq.c, time.c, process.c) | **copy and adapt** | It maps onto FreeBSD's MD interfaces almost one to one (§3). Copy code freely; `sys/wasm` is GPL (§6). |
| Linux drivers (kwblk, kwnet, kwsnd, …) | **copy the protocol code, rewrite the KPI glue** | Onto GEOM `disk(9)`, `ifnet`, `sound(4)`, a FreeBSD `virtio` transport. kwfb and kwinput are not ported: graphics is Wayland through the page (§3.13). |
| wland (the page's compositor, the `wlandr` relay) | **as is in the page; the relay ported to FreeBSD** | §3.13. |
| Parking and snapshots (park.c, kthread park points) | **port the design** | §3.12. A parked thread resumes through `fork_exit()` as a new one does. Each kernel thread loop gets a park point; FreeBSD's `kthread_suspend_check()` (ACPI suspend) sleeps in place, so it is none. |
| SMP build and kpatch | **later** | Same model (one instance per CPU on shared memory), with ULE in place of CFS. |
| Guest images (busybox initramfs, Alpine/Debian erofs) | **replace** | The kernel is 16-CURRENT, so user space is a FreeBSD/arm64 world built from the same tree (`scripts/mkworld.sh`). The busybox initramfs becomes kwbox, a crunchgen(1) multi-call binary (`rescue/kwbox`) on a tarfs initrd. The distro image is the pkgbase `FreeBSD-set-minimal` in UFS compressed by mkuzip (`scripts/mkdistro.sh`), the counterpart of the erofs images. Third-party packages come from the official arm64 `pkg` repos. |

**From FreeBSD itself:**

- riscv `pmap.c`: Sv48 support, the same PTE bits, and software A/D in
  `pmap_fault()`.
- arm64 user-ABI MD code: `exec_machdep.c`, `elf_machdep.c`, `trap.c`'s
  syscall argument fetch, `ptrace_machdep.c`, `sigtramp.S`.
- Frameworks: INTRNG, eventtimer/timecounter, `kern_clocksource.c`,
  sound(4), virtio (for the GPU, §3.13 part G). Not vt(4) or evdev: the
  guest has no display or input device (§3.13).
- POSIX shm, `memfd_create`, eventfd and unix sockets with `SCM_RIGHTS`,
  which Wayland clients and the relay use as they are.
- File systems: tarfs (with zstd), tmpfs, unionfs, nullfs, UFS.
- The linuxulator for arm64, which later runs Linux/aarch64 binaries too.

---

## 3. Design for `sys/wasm`

A new architecture, `MACHINE=wasm`, `MACHINE_ARCH=wasm64`, as an LP64
kernel. LP64 matters because it keeps every arm64 user-ABI structure at
the same size, so arm64 code can be copied. The kernel is linked with
kwemu's `libkwemu.a`, as the Linux kernel is. Build it as wasm64 and lower
it with Binaryen, as unkernel does.

### 3.1 MD interfaces and their unkernel counterparts

| FreeBSD MD hook | Implementation | unkernel counterpart |
| --- | --- | --- |
| `_start` → `initwasm()` → `mi_startup()` | The host calls `_start`. `initwasm` sizes physmem from `memory.size`, runs `pmap_bootstrap` (DMAP only), sets up proc0 and thread0, `init_param1/2`, `cninit()`, fake preload metadata (as riscv/arm64 do) and kenv from the WASI args. | `head.S`, `setup.c` |
| `cpu_switch(old, new, mtx)`, `cpu_throw` | wasm asm. Save `__stack_pointer` and `curthread`, call `wasm_switch_to(old, new, new_is_fresh, old_dead)`, then **store `mtx` into `old->td_lock` before suspending** (the ULE/4BSD handoff). `cpu_throw` passes `old_dead` so the host drops the stack. | `entry.S` `wasm_arch_switch` |
| `fork_trampoline` | The `ret_from_fork` export. It sets `curthread` and the stack pointer, then calls `fork_exit(callout, arg, frame)`. For a user thread it then enters `user_mode_loop(td->td_frame)`, which never returns. | `entry.S` `ret_from_fork` |
| `cpu_fork`, `cpu_copy_thread`, `cpu_set_upcall`, `cpu_set_user_tls`, `cpu_thread_alloc/exit/clean`, `cpu_set_syscall_retval`, `cpu_fetch_syscall_args` | Take arm64's `vm_machdep.c`/`trap.c`, with `struct trapframe` wrapping `struct kw_regs` (x0–x30, sp, pc, nzcv, fpcr, fpsr, tpidr_el0, v0–v31). `pcb` holds only the "fresh stack" flag and `callout`/`arg`. | `process.c` |
| User-mode loop (`userret`, `ast`) | `for (;;) { kw_clear_reservation(); ev = kw_run(cpu, &tf->regs); switch (ev) … }`. SYSCALL → `svc_handler` (arm64's, with the carry flag); FAULT → `pmap_fault()` fast A/D path, else `vm_fault_trap()`; ILLEGAL → SIGILL; BREAKPOINT → SIGTRAP; MISALIGNED → SIGBUS; BUDGET/INTERRUPT → poll IRQs, yield to the host every 20 ms. Then `userret()` and `ast()`. Keep `KW_SLICE` 200k, `KW_ENTRY_COST` 1000 and `KW_YIELD_NS` 20 ms; the reasons in traps.c apply to FreeBSD too. | `traps.c` |
| `copyin/copyout/copyinstr`, `fueword*/suword*/casueword*`, `fubyte`, `subyte` | C. Walk the Sv48 tables and call `vm_fault_trap()` on a miss, retrying as `kw_user_addr()` does. Use wasm atomics for the `casu*` calls. No `pcb_onfault`. | `fault.c`, `asm/uaccess.h`, `futex.h` |
| `spinlock_enter/exit`, `intr_disable/restore`, critical sections | A flag word (UP). Interrupts are only delivered at poll points, so "disabled" means "do not poll". | `irqflags.h` |
| `cpu_idle` | `wasm_idle(deadline)` → `poll_oneoff` on stdin and the deadline (a suspending import). | `arch_cpu_idle` |
| `curthread`, `PCPU_GET` | A wasm global for `curthread` and a static `pcpu` (UP); a per-instance global on SMP. | `current` global |
| `atomic.h`, `cpufunc.h`, `counter.h` | `__atomic` builtins (with wasm atomics only in SMP builds), as `KW_ATOMICS`. | `atomic.h`, `cmpxchg.h` |
| `bcopy/memcpy/memset/bzero` | libkern C or builtins (`memory.copy`/`fill`). | `string.h` |
| `bus_space`, `busdma` | No MMIO: every device is a host import. `bus_space` is plain memory accessors, and busdma is identity over the DMAP (the host reads and writes linear memory). | n/a |
| `DELAY()`, timecounter, eventtimer | The timecounter is `clock_time_get(MONOTONIC)`. The eventtimer is a one-shot driver over the polled deadline, registered with `kern_clocksource.c`. **Do not fill the vdso timehands**: CNTVCT counts instructions, so libc must fall back to the syscall, as Linux does without a vDSO. | `time.c` |
| Interrupt controller | A tiny INTRNG PIC (`kwpic`) whose sources are the bits of `wasm_host_irqs`. Filters run at the poll point; ithreads are scheduled normally, which is fine because any wasm stack can suspend. | `irq.c`, `asm/irq.h` (keep the same bit numbers) |
| Console | A `CONSOLE_DRIVER` plus a tty: `fd_write(1)`, `fd_read(0)`, `wasm_driver_console_size`. | `hvc_wasm.c` |
| `cpu_reset`, halt, panic | `proc_exit(0/1/2/253)`. | `reboot.c` |
| Kernel linker (`link_elf.c` needs ELF `_DYNAMIC`) | A small `link_wasm.c` linker class. It registers the kernel file and resolves linker sets through `__start_set_*`/`__stop_set_*`. No KLD loading; everything is compiled in. | n/a (Linux has no equivalent) |

### 3.2 pmap: port riscv's

Why a RISC-V page-table format when the binaries are aarch64: the format
of the page tables is a private contract between the kernel, which writes
them, and kwemu, which walks them to translate addresses. User programs
only ever see virtual addresses, so they cannot tell which format is
used. On hardware the CPU dictates the format; kwemu is software, and
`kw_emu.h` fixes it as "the RISC-V Sv48 layout, independent of the guest
ISA". unkernel started with a riscv64 user space and kept that layout
when it moved to aarch64, and Sv48 is simpler than arm64's descriptor
format. The instruction set and the user ABI come from arm64 (§3.6); only
the page tables are RISC-V-shaped. Porting FreeBSD's arm64 pmap instead
would mean changing kwemu's MMU and ABI, for a pmap about twice the size
(10.9k lines against 5.7k) with nothing gained.

`sys/riscv/riscv/pmap.c` (5.7k lines) already does nearly everything
kwemu needs:

- It writes Sv48 4-level tables in kwemu's PTE format: V R W X U G A D in
  bits 0–7, `PTE_SW_WIRED`/`PTE_SW_MANAGED` in bits 8–9 (kwemu's software
  bits), and the PPN from bit 10.
- It emulates A/D in software through `pmap_fault()`. That is exactly
  kwemu's contract: kwemu never writes a PTE and raises a FAULT when A is
  0, or when D is 0 on a store.

Changes to the port:

- Use Sv48 only (`pmap_mode`).
- Turn superpages off (`superpages_enabled = 0`), because kwemu honours
  leaves only at the last level.
- Never set the Svpbmt `PTE_MA_*` bits (61–62).
- `VM_MAXUSER_ADDRESS` is 2^47 in riscv Sv48. kwemu allows anything below
  2^48, so use arm64's 2^48.
- The **kernel half becomes DMAP-only**: `DMAP_MIN_ADDRESS` is 0 and
  `PHYS_TO_DMAP` is the identity. Drop the kernel L1/L2 tables, and make
  `pmap_kenter`/`pmap_kextract` identity or asserting.
- Replace `sfence.vma` with `kw_flush_tlb_range`/`kw_flush_tlb_all`, and
  `pmap_activate` with `kw_set_pgd`. `pmap_sync_icache` and code the
  kernel writes get a range flush (kw_emu.h, Decoded-code cache).

### 3.3 Kernel virtual memory: the main design risk

FreeBSD uses KVA mappings of scattered pages much more than Linux does,
and wasm has no MMU for the kernel. This is FreeBSD's equivalent of
unkernel's `VMALLOC_FLAT`, and it is the main design risk. The callers of
`pmap_qenter` and `pmap_kenter` in MI code are: `vfs_bio`, `vfs_cluster`,
`kern_physio`, `vfs_aio`, `kern_sharedpage`, `uma_core`, `vnode_pager`,
`swap_pager`, `vm_kern`, `vm_glue`, `geom_io`, `md`, `p9fs_vnops`, `nfs`,
`smbfs` and `kcov`.

Proposed approach, smallest change first:

1. **`kmem_*`/`kernel_arena` return physically contiguous memory at its
   DMAP address** (`vm_phys` contiguous allocations), like `VMALLOC_FLAT`.
   This also covers multi-page UMA slabs, kernel stacks
   (`vm_thread_stack_create`), mbuf jumbo clusters and malloc(9) above a
   page. Single-page UMA allocations already go through the DMAP
   (`UMA_USE_DMAP`). The risk is fragmentation, as on Linux: watch
   long-running `pkg` workloads.
2. **Unmapped I/O everywhere it exists.** Every wasm driver sets
   `DISKFLAG_UNMAPPED_BIO` / `D_UNMAPPED_IO`, so GEOM, physio and aio never
   need transient KVA. Keep `unmapped_buf_allowed` set, so UFS data
   buffers stay unmapped (`MNTK_UNMAPPED_BUFS`).
3. **Mapped buffers.** These are metadata and file systems without
   unmapped support. `bpmap_qenter()` sets `b_data` to the DMAP address
   when the pages are physically contiguous, which is always true for a
   single page. Otherwise it falls back to a bounce copy, or panics while
   we measure how often that happens. Disable clustering (`noclusterr`,
   `noclusterw`) and create UFS images with a 4 KiB block size, so a VMIO
   buffer never spans more than one page.
4. **Leave out** `swap_pager` (no swap at first), nfs, smbfs and kcov.
   p9fs's single `pmap_qenter` (`p9fs_vnops.c:2230`) needs the same
   contiguous-or-bounce treatment.

Phase 0 checked this design: see [docs/design-kva.md](docs/design-kva.md),
which supersedes the details above where they differ.

### 3.4 Tasks, scheduling, preemption

- Start without SMP and without `options PREEMPTION`, using 4BSD or ULE.
  Interrupts arrive only at poll points: the slice end, idle and
  `maybe_yield()`. Add a poll every N calls to `maybe_yield()`/
  `should_yield()`, as unkernel polls in `cond_resched()`.
- Keep task switching behind `wasm_switch_to`/`ret_from_fork`, as
  unkernel does, so that wasm stack switching can replace JSPI later.
- The JSPI rules apply unchanged: only `wasm_switch_to`, the idle
  `poll_oneoff`, `sched_yield`, `proc_exit` and, from the idle loop,
  `wasm_snapshot_point` (§3.12) may suspend. Every device
  import must return synchronously. GEOM's `d_strategy` runs in contexts
  that must not sleep, just like blk-mq.

### 3.5 Root file system and boot

FreeBSD has no initramfs, and no erofs or overlayfs. The candidates:

- **First boot.** The host's initrd is a tar of `/rescue`
  (`scripts/mkroot.sh`); `initwasm()` reads it to the top of memory and
  hands it to md(4) as md0 (`MD_ROOT_MEM`), and the root is
  `tarfs:/dev/md0`. tarfs (in base since 14.0, with zstd) is read-only
  and needs no buffer cache for reads. Upstream tarfs mounts only a
  regular file; the port adds a disk-device backing read through GEOM
  (sector-aligned bounce reads), which a kwblk disk uses later too.
  Compressed (zstd) archives are supported only on a regular file. `/rescue/rescue` is a static
  FreeBSD/aarch64 binary that provides `sh`, `ls`, `mount` and the rest.
- **Distro root.** A read-only base image on kwblk (UFS made with
  `makefs -b 4096`, in geom_uzip), plus a writable layer on a UFS data
  disk (`rc.d/kwdata`), as unkernel's overlay plus data disk
  (`data-disk.md`): `/etc`, `/usr/local` and `/var` are unionfs (FreeBSD
  has no overlayfs), the image the lower layer and a directory on the data
  disk the upper; `/root` and `/home` are nullfs from the data disk, and
  `/tmp` is tmpfs. Without a usable data disk the same layout is on a
  tmpfs. Each image keeps its own upper: `minimal`, the default, at
  `/data/{etc,var,usr/local,root,home}` (where every data disk made before
  there were other images has it), any other image at
  `/data/distros/NAME/`. kwdata reads the image's name, id and package
  list from `/usr/lib/kw-distro`, `kw-image` and `kw-packages` on the
  read-only root (`scripts/mkdistro.sh` writes them) and records them in
  `/data/distros/NAME/` (`lower`, `packages`, and a `history` line per id).
  Root's pkg opens the package database for writing, even to query it,
  and unionfs copies a file up on an open for writing or a lock, so the
  database is in the upper from the first boot (`rc.d/kwnotice` queries
  it as root) and would hide a new image's. When the id changes and the
  image's package list with it, kwdata removes the upper's database if it
  still lists exactly the old image's packages, so the new image's shows
  through; otherwise it says, on the console and in the motd, to run
  `pkg upgrade`. Files that were copied up (edited configuration,
  `pkg check -s` as root, which copies up every file it checks) keep
  their contents across image changes, as under unkernel's overlayfs.
  The data disk is UFS without soft updates, and the host stops without
  a shutdown whenever a visitor closes the tab, so the image's
  `sysctl.conf` cuts the syncer's delays (`kern.filedelay`, `dirdelay`,
  `metadelay`) from 30, 29, 28 s to 3, 2, 1 s: a file's data reaches the
  disk a few seconds after the write on an idle guest
  (`scripts/test-unclean.sh`; TODO.md has the longer cases), and
  `rc.d/kwdata` and kwfirstrun fsync what they seed.
- `vfs.root.mountfrom`, `boot_verbose`, `-s` and the rest come from kenv,
  which the cmdline in the bundle's `unkernel.cmdline` section fills.

### 3.6 FreeBSD/arm64 user ABI

Copy from `sys/arm64` and adapt to `kw_regs`:

- **Syscalls.** The number is in x8; `SYS_syscall`/`SYS___syscall` take it
  from x0. Arguments are in x0–x7. The return is x0 (and x1). On error
  PSTATE.C is set and x0 holds the errno; on success C is cleared.
  `ERESTART` backs pc up by 4, and `EJUSTRETURN` leaves the registers as
  they are.
- **Signals.** Use arm64's `sendsig`/`sys_sigreturn`,
  `get_mcontext`/`set_mcontext` and `struct sigframe`. The `sigcode` in
  the shared page is a few AArch64 instructions: embed them as a
  pre-assembled byte array, because the wasm build cannot assemble
  `sigtramp.S`.
- **ELF.** `EM_AARCH64` and arm64's `elf64_freebsd_sysvec`. `AT_HWCAP`
  comes from `kw_set_isa()`, which uses the same HWCAP bit values as
  Linux. `AT_TIMEKEEP` is present but carries no usable algorithm (see the
  eventtimer row in §3.1).
- **ID registers.** FreeBSD/arm64 traps MRS to the ID registers and
  answers with a sanitized view (`user_mrs`). kwemu answers MRS itself,
  with Linux's EL0 view. Compare the two, and add a kwemu option for the
  FreeBSD view only if some binary depends on a difference.
- **TLS** is `tpidr_el0` (`cpu_set_user_tls`).
- **ptrace.** Port arm64's `ptrace_machdep`, `fill_regs`, `set_regs` and
  `fill_fpregs`. Single-step works the unkernel way: `kw_run()` with a
  budget of 1.
- **No compat32** (AArch32): kwemu has no A32.
- **Later bonus: the linuxulator** (`compat/linux` + `sys/arm64/linux`).
  With it the same kernel runs Linux/aarch64 binaries, Alpine's included.

### 3.7 Function-pointer signatures

wasm `call_indirect` traps when the caller's type differs from the
callee's. FreeBSD has some known patterns that do this:

- `SYSINIT` casts through `sysinit_nfunc_t`, so a `void f(void)` handler
  traps.
- `kobj_error_method(void)` is called with arguments.
- Some EVENTHANDLER, callout and taskqueue callbacks are declared with
  mismatched prototypes.

Linux had the same class of bugs and linux-wasm fixed them. Plan:

- Build once with `-Wcast-function-type-strict` and fix what it finds
  (local patches; many are worth upstreaming).
- Give `kobj_error_method` per-signature stubs, or route its dispatch
  through a typed default.
- Catch whatever slips through at run time: a wasm trap names the
  function index, which `wasm_dump_stacktrace` and the name section map
  back to a symbol.

### 3.8 Build

FreeBSD's kernel build is `config(8)`, then `make` with `sys/conf/kern.*.mk`.

- Add `sys/conf/files.wasm`, `sys/conf/Makefile.wasm`, `sys/wasm/conf/UNKERNEL`
  (the kernel config: no KLD, DDB, KDTRACE, swap, PCI or ACPI) and the
  `wasm` stanzas in `kern.mk`/`kern.pre.mk`. Compile with
  `clang --target=wasm64-unknown-unknown -ffreestanding -mbulk-memory
  -msign-ext -mnontrapping-fptoint -mmutable-globals`. Link with wasm-ld
  (exports, `--import-memory`, no linker script if the linker sets work),
  then run `wasm-opt --memory64-lowering --table64-lowering -O2`.
- Drive it from a `build.sh`, as `kernel/build.sh` does, rather than
  teaching `Makefile.inc1` a new TARGET at first. Build `config(8)` as a
  host tool; `tools/build/make.py` bootstraps bmake on macOS and Linux.
- `genassym.sh` reads symbol sizes with `nm`. Check that `llvm-nm` reports
  wasm data-symbol sizes. If it does not, use unkernel's fake-llvm wrapper
  approach, or generate `assym.inc` from `-S` output.
- Things to check in Phase 0 (spike, step 1):
  - `wasm-ld` synthesizes `__start_set_X`/`__stop_set_X` for sections
    named `set_X`.
  - It keeps those sections under `--gc-sections`, given `__used`.

### 3.9 Repository layout

- `freebsd-src`: branch `wasm`, with one commit per piece, exported as a
  patch series. This mirrors unkernel's `kw-arm64-user` workflow:
  MI changes first (KVA, linker class, function-type fixes, poll hooks),
  then `sys/wasm`, then each driver, then the config.
- The top-level repo, `freebsd-unkernel`, with checkouts of unkernel
  (kwemu, `include/`, `js/`, `web/` used as they are) and `freebsd-src` in
  git-ignored directories, not submodules: nothing pins their commits
  except the deployed page's `build.json` (`scripts/deploy-pages.sh`). It
  holds the build scripts, guest image scripts and tests. Upstream
  changes to unkernel (generalising `linux_banner`, a FreeBSD profile in
  the SDK) are sent as separate commits.
- Build outputs go on `/Volumes/Optaine` (`KW_BUILD`-style override).

### 3.10 Host channel: AF_VSOCK and kwtty

unkernel's SDK reaches the guest over vsock: `vm.exec`, `vm.spawn` and
`vm.connect` open a stream to the guest agent kwtty on port 1022, and the
guest's tools connect to host services on CID 2 (9p 564, GL 1019, host
commands 1020, WASI 1021). Its host side (`js/core/vsock.ts`) is used as
it is; the guest side is new.

- **Socket family.** FreeBSD has no AF_VSOCK, so we add one: `AF_VSOCK`
  45 (`AF_VENDOR03`'s, which it replaces, as `AF_HYPERV` replaced
  `AF_VENDOR02`; Linux's 40 is FreeBSD's `AF_INET_SDP`) and
  `<sys/vm_sockets.h>` with a FreeBSD `struct sockaddr_vm` (`svm_len`,
  `svm_family`, then Linux's `svm_port`, `svm_cid` and `VMADDR_*`
  constants). These MI header changes are a commit of their own. Only
  `SOCK_STREAM`.
- **Protocol and transport, one driver.** With a single transport the
  socket layer and the transport stay in one driver, `sys/wasm/dev/kwvsock`,
  shaped like Hyper-V's `hv_sock.c` (a protosw and `DOMAIN_SET`, its
  sockets on one list under one lock) but on ordinary socket buffers:
  sent data is appended to `so_snd` and leaves as packets while the
  peer's credit allows; received data is appended to `so_rcv`, and
  `pr_rcvd` advances `fwd_cnt` and returns credit. This avoids hv_sock's
  own `soreceive`/`sosend`. A connection holds a reference on its
  socket until it ends, so `close(2)` keeps what was written: it leaves
  within credit, then SHUTDOWN, and the host's RST ends it (or 8 s
  without progress).
- **Wire.** virtio-vsock stream packets through the imports
  `wasm_driver_vsock_{init,send,rx_len,recv}` and IRQ 6, as unkernel's
  Linux driver uses them: a 44-byte little-endian header (CIDs, ports,
  `len`, `op`, `flags`, `buf_alloc`, `fwd_cnt`); guest CID 3, host CID 2;
  REQUEST, RESPONSE, RST, SHUTDOWN, RW, CREDIT_UPDATE, CREDIT_REQUEST. A
  packet the host refuses (`-EAGAIN`) stays at the head of the queue
  until the next IRQ, in order. The guest never exceeds the host's credit
  and answers CREDIT_REQUEST. After a restore the connected sockets are
  reset, but for those `wasm_driver_vsock_keep` keeps (§3.12).
- **kwtty.** unkernel's `guest/src/kwtty.c` (GPL-2.0-or-later) is
  portable C; its FreeBSD port is `guest/kwtty/kwtty.c`, the changes under
  `__FreeBSD__` so that upstream's can be merged: kqueue `EVFILT_PROC`
  for `pidfd_open`, `<sys/vm_sockets.h>` and `<libutil.h>` (forkpty),
  `getpeereid` for `SO_PEERCRED`, kenv for `/proc/cmdline`, root as the
  default user (the console's; the host's USER option picks another), no
  `/dev/vsock` CID check (without a transport `socket(AF_VSOCK)` fails),
  and, as FreeBSD has no abstract unix sockets, a detachable session's
  socket is a file in `/var/run/kwtty` (root's only; one nobody listens on
  is stale and replaced). `mkdistro.sh` builds it with the world's
  compiler against its libraries and installs `/usr/libexec/kwtty`;
  `rc.d/kwtty` (`kwtty_enable` in the image's rc.conf) runs `kwtty serve`
  under `daemon -r` after NETWORKING and before LOGIN.
- **Tests.** `scripts/test-vsock.sh` tests the family alone: a guest
  program (`tests/vsocktest.c`) and the SDK (`tests/vsock-host.ts`) echo
  1 MiB through a guest listener and through a host listener, the host
  refusing packets now and then, and connects are refused both ways.
  `scripts/test-kwtty.sh` drives kwtty from the SDK under Node
  (`tests/kwtty-host.ts`): `vm.exec` of a few commands (output, exit
  status, stdin, stderr, the default user), a pty session's size, and
  `vm.connect` to a guest TCP port (`nc -l`).

### 3.11 The page: terminals, System panel and kernel log

- **Terminals.** The top bar holds a tab strip, as unkernel.dev's
  Terminal window does, without its desktop: tab 0 is the kernel's
  console, and "+" (or Ctrl-A n; Cmd-J n on Apple devices, Ctrl-A Ctrl-A
  sending Ctrl-A) opens tabs 1 to 9, each root's login shell on its own
  pty through `vm.spawn()` and the guest's kwtty (`web/src/sessions.ts`,
  `terminals.ts`, `keys.ts`, adapted from unkernel's `wterms.ts` and
  `keys.ts`). A session opens once user space runs and waits up to 60 s
  for kwtty, keeping what is typed meanwhile; the terminals share one
  box, so all keep its size and each sends its own to its pty. The shell
  exiting closes its tab; closing a tab hangs up its session; the kernel
  stopping closes them all. Sessions are detachable, so that a saved
  machine's terminals attach again when it resumes (§3.12).
  `scripts/test-terminals.sh` runs `sessions.ts` against a booting image.
- **Pause.** A top bar button (and the prefix, then z) saves the
  machine and holds it: Continue goes on in place, and a closed tab's
  next load resumes it; a hidden tab suspends the same way, and closing a
  used machine asks first (§3.12, *Settled (part 6)*).
- **Theme.** The chrome (top bar, footer, dialogs) is light, or a slate
  dark one when the system prefers it, or as Settings chooses; the
  terminals and the kernel log stay black in every theme, as a console is.

- **Kernel log.** unkernel's page splits the one console stream itself:
  a line that starts with a `[ secs.usec]` timestamp, increasing, is the
  kernel's (`js/core/console.ts`). Our console (`console.c`) already
  separates the kernel's `cnputc` path from the tty's, so `cnputc`
  prefixes each line; the page shows those lines in a log view and the
  rest in the terminal.
- **Settings.** Memory, network on or off, and the data disk (reset,
  size) are page options kept in the browser and applied at the next
  boot. The CPU count waits for SMP (Phase 5).
- **System panel.** One `vm.exec` of a short sh script
  (`web/src/sysinfo.ts`) every 3 s while the panel is open, as `nobody`,
  stopped after 10 s or when the panel closes: `sysctl` (`vm.loadavg`,
  `kern.cp_time`, `vm.stats.vm`, `kern.boottime`) and the libxo JSON of
  `df`, `netstat -i` and `ps`, where unkernel's page reads Linux's
  `/proc`. The script's own processes are left out of the list; CPU and
  network rates come from two samples of one boot.

### 3.12 Machine snapshots

A snapshot is the guest's memory plus a few host values. unkernel's host
takes and restores it (`js/core/kernel.ts` `snapshot()`, `snapshotPoint()`,
`loadSnapshot()`; `docs/1.sdk/13.snapshots.md`). The page uses it twice.
**Instant boot:** the kernel's banner comes 0.4 s after the start and the
shell prompt at 11.7 s (Node, `scripts/bench-unkernel.sh`, 2026-12-01), so
nearly all of a boot is rc, and a snapshot of a booted system shipped with
the site skips it. **Save and resume:** the user's running machine, its
terminals included, is kept in the browser and resumed at the next visit.

The engine's stacks cannot be saved, and a restored machine is a new module
instance. At the snapshot every thread's whole continuation must therefore
be in memory. Linux gets there with park points (`park.c` in unkernel's
arch patch), and this port takes that design. Asyncify is not used: with
`PREEMPTION` nearly every function can reach `mi_switch()` and would need
instrumenting.

The kernel's side of the contract is `sys/wasm/wasm/snapshot.c`: IRQ 8
asks `kwparkd` for a snapshot cycle (IRQ 11 beside it for a sync first),
the idle thread takes the snapshot at the cycle's point, and the exported
`kw_resume` (`swtch.S`) enters a restored machine.

**What the host expects.**

- IRQ 8 asks for a cycle; IRQ 11, set with it, asks for a sync and a cache
  drop first.
- `wasm_snapshot_point(result, blocker, free_map, free_bits)` ends a cycle.
  With `result` 0 the kernel is at its consistent point: the host copies
  the memory during the call, leaving out the pages whose bit is set in
  `free_map` (they come back as zeros), and returns 0, or `-EBUSY` when its
  own I/O is in flight. Any other `result` reports a failed cycle and
  `blocker` names the thread. With `commit` or `hold` the call suspends,
  so it is on §3.4's list of imports that may.
- A restored machine enters at the export `kw_resume`, on a new stack.
  Memory is all that came back: wasm globals are the new instance's, and
  the host has a stack for no thread, so a switch to one without `isNew`
  is fatal.
- Disks are not copied. No request may be in flight at the point; the host
  seals each disk there and a restore needs the same number of disks, each
  with the identity and write generation it recorded
  (`snapshotDiskMismatch()`). There is no hot-plug.
- The monotonic clock goes on from the snapshot's value; realtime is the
  host's. vsock connections of the old host are gone
  (`wasm_driver_vsock_keep` says which few it took over).

**A parked thread is a thread that has not started.** To park
(`sys/wasm/wasm/park.c`, derived from Linux's), a thread stores its
continuation in its pcb, clears `PCB_STARTED` and waits the way an
interrupt thread does (`TD_SET_IWAIT`, `mi_switch()`), never to return.
Waking it is all an unpark does: `cpu_switch()` sees a thread that has not
started and passes `isNew`, the host drops the old stack, and
`ret_from_fork` → `wasm_thread_start()` → `fork_exit()` runs the
continuation, as for a new thread. `fork_exit()` exists to do what the
tail of `mi_switch()` would have, and a thread switched out under its
thread lock has the spin count 1 a new thread starts with. Three things
follow:

- A failed cycle, a snapshot the machine runs on from, and a restore all
  resume threads the same way.
- The point is consistent exactly when no thread but the idle thread has
  `PCB_STARTED`: parked threads cleared it, new ones never had it and
  `cpu_throw()` clears it on dead ones. That is also the host's condition,
  so the idle thread checks this one flag over all threads and names the
  first that has it.
- A restore marks nothing: the memory already says that every thread
  starts afresh.

`fork_exit()` is sound for a thread that has run before: part 2a's 1000
cycles pass on `UNKERNEL-DEBUG`, whose INVARIANTS check the spin count in
`sched_fork_exit()`, the critical section in `mi_switch()` and the locks in
`userret()`. WITNESS does not build without stack(9) and has not checked
it (TODO.md).

**User threads** park at the head of the loop in `wasm_user_mode()`, before
pending ASTs are drained: there the thread holds nothing and its state is
`td_frame`, `td_ast` and the proc. The continuation is an empty callout
followed by `wasm_user_mode()`. A daemon, `kwparkd`, sets a flag the loop
tests and then, once a tick until all are parked or 2 s pass, aborts every
interruptible sleep of a user thread with `sleepq_abort(td, ERESTART)`, as
`weed_inhib()` does for `SINGLE_ALLPROC`. On one CPU no user thread runs
while the daemon does, and each reaches the loop head within a slice of
running (one preempted inside `ast()` passes it after its next slice); a
sleep entered after one pass is cut by the next. A vfork child
(`P_PPWAIT`) does not park until it has released its parent, which waits
for it uninterruptibly in `ast_vfork()`. The daemon leaves asleep the
threads that cannot park: such a child, an exiting process and a stopped
one.

`thread_single(SINGLE_ALLPROC)` is not used: it suspends inside `ast()`, on
the engine stack and with the later ASTs of that call already taken off
`td_ast`; it suspends sleepers in place; and it has no deadline.

`sysctl machdep.park.request=1` asks for a cycle without a snapshot and
returns at once: the caller is a user thread and parks with the rest, so
a call that waited for its cycle would be aborted and run again for ever.
`machdep.park.done` counts the cycles ended; `result`, `blocker`, `users`
and `usecs` describe the last one, and `parked` and `resumed` count
threads over all cycles.

*Settled, spike "park-users" (part 2a):* the flag and the aborts park every
user thread. `scripts/test-park.sh` runs 1000 cycles on the multi-user
image with its idle daemons and `tests/parktest.c` (sleepers, one of them
with three threads, a spinner, a pipe reader and a vfork loop): each
parks all 23 user threads in about 0.9 ms of kernel time, and the kernel
resumes as many threads as it parked, on `UNKERNEL` and `UNKERNEL-DEBUG`.
1000 more cycles during `pkg install python3` from the network onto
the data disk park all users too (29 threads each, a one-off run), and
the install succeeds. A thread unparked by one cycle parks in the next as
soon as it runs, so cycles back to back starve user code; cycles are
rare. A sleep that swallows the abort (`kern_sigsuspend()`) gets the
restart hook below, and a process in `sigsuspend()` or `pause()` parks;
the blocker is readable with `PRIV_KMEM_READ` only,
since it names another user's process.

**Restarted calls keep their deadline.** An aborted sleep returns
`ERESTART` and the call runs again from its `svc`, unnoticed by most. Six
places differ: `kern_clock_nanosleep()`, `kern_select()`,
`kern_poll_kfds()`, `kqueue_scan()` and `kern_sigtimedwait()` turn
`ERESTART` into `EINTR` (a relative timeout would otherwise start over),
and `kern_sigsuspend()` sleeps again and would never park. Each of the
five computes one absolute uptime deadline and sleeps with `C_ABSOLUTE`,
so each gets two hooks (`<sys/kpark.h>`, empty on other architectures);
`kern_sigsuspend()` has no deadline and takes the second only:

```c
	KPARK_DEADLINE(td, &asbt);	/* a restarted call takes its deadline back */
	...
	if (error == ERESTART && !KPARK_RESTART(td))
		error = EINTR;
```

`KPARK_DEADLINE()` keeps the call's deadline in `struct mdthread`.
`KPARK_RESTART()` is true when `kwparkd` cut this call's sleep (it marks
the thread before `sleepq_abort()`), so a sleep a signal cut while no
cycle runs gives `EINTR` as before. The callers of these calls pass
`ERESTART` up; `sigwait()`, whose error goes in the return value, turns
it into `EINTR`, which its callers retry. The call then returns `ERESTART`:
`cpu_set_syscall_retval()` records the address of the `svc` and puts the
first argument register back from `td_sa` (`kern_sigsuspend()` has
written its result over it). The thread parks at the loop head, and when
that `svc` runs again the call is marked restarted and `KPARK_DEADLINE()`
gives it the stored deadline. Every syscall entry clears the marks, so a
call that never reaches its hook leaves nothing behind. Uptime does not
advance while a machine is saved, so a `sleep 60` saved at 20 s sleeps
40 s more after a restore, as with Linux's `restart_syscall`.

- A signal with a handler that arrives before the restart ends the call
  with `EINTR`, as Linux does for `ERESTART_RESTARTBLOCK`: `sendsig()`
  undoes a recorded restart (the `svc` is skipped, `x0` is `EINTR` and
  the carry set), unless a trap raised the signal. `nanosleep()` writes
  the time remaining when the cycle cut it, longer than the truth by the
  time the thread was parked; it writes it also when the restarted call
  then ends normally, as Linux's `restart_syscall` does. A signal that only the call's temporary
  mask blocks (`sigsuspend()`, `pselect()`, `ppoll()`) is delivered when
  the restart puts the old mask back, and ends the call; without the
  cycle it would have stayed pending (TODO.md).
- `kevent()` applies its changelist before it sleeps; a restarted call
  skips it (`KPARK_RESTARTED(td)`), or an `EV_DELETE` would fail and a
  timer start over.
- `TIMER_ABSTIME` sleeps take no stored deadline: their argument is
  absolute already, and the wall clock may have been stepped.
- `kern_sigsuspend()` returns `ERESTART` only when no signal came; the
  `TDA_SIGSUSPEND` AST puts the old mask back on the way out, and the
  restarted call sets the new one again.

*Settled (part 2b):* `scripts/test-park-sleep.sh` runs 20 cycles during
3 s waits in `nanosleep`, `select`, `pselect` and `ppoll` with a mask,
`poll`, two `kevent`s (a timeout, and a timer the call adds) and
`sigtimedwait`, and during waits that a signal ends after 3 s in
`sigsuspend` (also through `syscall(2)`) and `sigwait`: every cycle
parks them all and each call ends as it would have, between 3 s and
3.25 s, none with `EINTR`. A `SIGALRM` with a handler that comes while
the sleeper is parked still ends its `nanosleep` with `EINTR` and a time
remaining. It passes on `UNKERNEL` and `UNKERNEL-DEBUG`; on 2a's kernel
`nanosleep` ends with `EINTR` at the first cycle.

A deadline kept in the sleep itself (`sleepq_set_timeout()`) instead of
at each call was weighed and rejected. Which calls may restart is a
choice per call (a blocking `connect()` must not), so the six sites
change anyway. And the sleep layer cannot tell which sleep of the
restarted call stands for the cut one, while a call that keeps its own,
later deadline (umtx's `umtxq_sleep()` for a clock it cannot make
absolute) sleeps again until it. Other conversions still give `EINTR`,
as for a signal without `SA_RESTART`, and timeouts held in the sleep
(`SO_RCVTIMEO`, tty `VTIME`) start over (TODO.md); umtx's timed waits
would take `KPARK_DEADLINE()` in `umtx_abs_timeout_init()`, one place
for all of them.

**Kernel threads** park at a park point, one per loop, right before the
sleep the loop idles in, where the thread holds no lock but the sleep's
and nothing on its stack is linked anywhere: `KPARK_MSLEEP(chan, lock,
fn, arg)` before an `msleep()` (any lock with a `lock_object`),
`KPARK_TSLEEP()` before a sleep without a lock, `KPARK_CV_WAIT()` before
a condition-variable wait. While a cycle asks for it the thread parks
there instead of sleeping: it goes to sleep on `chan` itself, as a parked
thread, so whatever would have ended the sleep ends the park, and it
starts afresh in `fn(arg)`, which enters the loop again, serves the work
and parks again. No wakeup is lost to a park, by construction, and no
waker needs to know about parking. A thread that idles in `IWAIT`
(interrupt threads, softclock) parks with `KPARK_IWAIT()` under the
thread lock it would set `IWAIT` under, so whoever ends that wait also
wakes it from its park. thread0 restarts on its boot stack. The measured
multi-user system has 28 kernel threads (`machdep.park.kthreads`); with
md(4) and soft updates they run 20 loops:

| Group | Loops |
| --- | --- |
| queues | `taskqueue_thread_loop` (12 threads, kwblk, kwvsock and kwnet among them), `gtaskqueue_thread_loop`, `ithread_loop`, `softclock_thread`, thread0 at the end of `mi_startup()` |
| VM and buffers | `vm_pageout_worker`, `vm_pageout_laundry_worker`, `uma_reclaim_worker`, `vm_daemon`, `buf_daemon`, `bufspace_daemon`, `vnlru_proc`, `sched_sync`, `softdep_flush` |
| GEOM and drivers | `g_run_events`, `g_io_schedule_up`, `g_io_schedule_down`, `g_uzip_wrkthr`, `md_kthread`, `random_kthread` |

Each point is a line in MI code, in a commit per group. A loop with setup
before it (taskqueue's init callback, the event handlers of `buf_daemon`,
`bufspace_daemon`, `vnlru_proc`, `sched_sync` and the laundry worker,
`vm_pageout_worker`'s first scan time) is split so that `fn` is the loop
alone. Loop locals do not survive a park; at each point they are dead or
cheap to lose: the laundry worker forgets the clean pages freed since its
last background run, the page daemon its last scan's shortfall, `vnlru`
its `want_reread`. Where the work follows the sleep rather than a test
for work (`vm_daemon`), `fn` enters after the sleep. `sched_sync` parks
at the head of a round, not after it, and its restart waits out the
second of its last round, so a cycle does not turn the syncer's wheel;
it parks only while running, so a cycle during shutdown fails.
`softdep_flush` has no point: the port's kernels have no `SOFTUPDATES`,
and a kernel that adds it fails every cycle on that thread (TODO.md).
`kthread_suspend_check()` is no park point: it sleeps in place, its caller
still on the stack.

To bring a kernel thread to its point the daemon ends the sleep the
thread idles in without cause: the point marks its channel
(`md_parkchan`), and the daemon ends only a sleep on that channel
(`sleepq_remove()`), or for an interrupt thread and softclock their
`IWAIT`. The loop finds no work and comes round. A thread sleeping
anywhere else (a `pause()` used as a delay, a task waiting for I/O,
`kthread_suspend()`) is left alone to come round by itself, or is named
as the blocker when the cycle times out.

*Settled (part 3):* `scripts/test-park-kernel.sh` (`tests/parkkernel.sh`)
runs 200 cycles of all threads to the point while `dd` writes to the data
disk, on `UNKERNEL-DEBUG`; every cycle reaches the point with the 28
kernel threads parked. Before each group had its points the cycle named
the group's threads as not parked. `machdep.park.points` counts the
cycles that reached the point and `machdep.park.kthreads` the kernel
threads the last one parked; a failed cycle lists every kernel thread
that did not park on the console. `machdep.park.kernel` selects the
cycle: all threads to the point (1, the default: a snapshot needs it, and
the full cycle passes everywhere the users-only one does) or users only
(0, part 2a's, kept to tell a user blocker from a kernel one).

**The cycle.** IRQ 8's handler, or `sysctl machdep.park.request`, wakes
`kwparkd`:

1. Park the user threads. Kernel threads still run, so a user thread
   waiting for I/O without `PCATCH` finishes.
2. With IRQ 11, sync every writable mount (`VFS_SYNC(MNT_WAIT)`); nothing
   dirties files now. A saved session that is later given up then leaves
   a data disk that `fsck_ufs -p` passes.
3. Park the kernel threads. kwblk may still have requests in flight:
   their completions wake the parked threads that serve them, which park
   again.
4. `kwparkd` parks itself and the idle thread runs. First thing in
   `cpu_idle()`, in a spin section of its own, it waits for the point:
   no other thread has `PCB_STARTED`, kwblk has no request in flight or
   waiting, and no device bit is pending in `wasm_host_irqs`. Until then
   it idles as usual, but looks again every 10 ms; what runs meanwhile
   parks again. At the point it marks the free pages and, if the host
   asked for the cycle, calls `wasm_snapshot_point(0, ...)`.
5. Back from the point, the idle thread wakes `kwparkd` alone, which does
   what a snapshot or a restore needs (below) and unparks the rest.

The kernel quiesces kwblk rather than refusing a point with a request in
flight: the browser's backends (HTTP ranges, the IndexedDB overlay) end
requests later than the submit, and a refusing point would fail
snapshots during any disk traffic. Under Node, whose `FileDisk` ends each
request inside the submit, part 3's 200 cycles under `dd` never saw one
in flight, so part 4's test gives the disk a 5 ms delay.

A step that does not finish within 2 s, or a check that fails, ends the
cycle: `kwparkd` unparks everything and calls `wasm_snapshot_point(-EBUSY,
"comm[pid]:wmesg")`. The machine runs on, the host rejects `snapshot()`
with the name, and the caller may try again. What can block a cycle:

- A stopped or traced process: its threads are suspended on their stacks
  inside `ast()`. Not handled; the page says which process (TODO.md).
- A user thread in an uninterruptible sleep longer than 2 s, or a vfork
  child that never execs.
- A kernel thread whose loop has no park point (a subsystem added to the
  config, an aio daemon). The name in the error says where one is needed.
- Disk, network or vsock traffic that does not let up for 2 s: the point
  waits, up to `PARK_TIMEOUT`, until kwblk has nothing in flight and no
  device interrupt is pending, and the host raises kwnet's or kwvsock's
  interrupt as it queues a frame or a packet, so a queued one holds the
  point until its driver has taken it. TCP stops by itself (the parked
  readers let the window fill); a UDP flood may not. The host's own check
  of its queues stays behind this.
- A host request still in progress at the point: a 9p, shm or virtio
  request, which the host refuses with `-EBUSY`. This port has no 9p or
  shm driver; its virtio-gpu driver's commands are waited for at the
  point (§3.13, part G).

`TDF_SBDRY` sleeps are not special: the abort ends them as a signal would.
One CPU is assumed throughout; SMP adds a rendezvous as Linux's does.

**Free pages.** At the point the idle thread walks `vm_phys_segs[]` and
sets a bit for each page of every free block (`m->order < VM_NFREEORDER`
at its first page, the test `vm_page.c` uses), in a bitmap allocated at
boot (32 KiB per GiB). Nothing can be changing the queues: every other
thread is parked. `vm_phys.c` needs no helper, and the per-CPU page caches
are not drained: they hold at most 0.1 % of memory per pool
(`vm_page_init_cache_zones()`). A free page marked `PG_ZERO` is still zero
after a restore.

*Cache dropping is not needed:* FreeBSD has no `drop_caches`, IRQ 11
only syncs, and the snapshot is correct with the caches in it. Part 5
measured an idle multi-user machine at 1 GiB with the network: 69 MiB
encoded and 8.0 MiB gzip with the data disk, 65 MiB and 7.4 MiB without
it (Linux's idle base shell is 46 MiB encoded). The instant-boot artifact
is a quarter of the 32 MiB threshold, so no dropper is designed.

**Restore.** `kw_resume` (`swtch.S`) sets `__stack_pointer`, the module's
only mutable global, to the idle thread's C stack, which the point saved
in `wasm_resume_sp` (memory without a point has 0 there, and `kw_resume`
traps); `curthread` and all else are memory. Its C half,
`wasm_resume()`, calls `kw_host_reset()`, then leaves the point through
the function the other path uses (`wasm_park_point_leave()`) and the
spin section taken in `cpu_idle()` the same way. Nothing else of the idle
thread needs undoing but the count `sched_idletd()` took with
`THREAD_NO_SLEEPING()`; `wasm_resume()` drops it and calls the idle
thread's `pcb_kfunc`, `sched_idletd()` (static in `sched_ule.c`), which
takes it again. Part 4's test lists the module's mutable globals and
fails on one `kw_resume` does not set.

`kwparkd`, alone, then does what a restore needs before it unparks anyone:

- **Clock:** `tc_setclock()` from the host's realtime. It does this after
  every snapshot, taken or restored, since a held machine's 32-bit
  timecounter loses whole wraps; a cycle without a snapshot leaves it.
- **Randomness:** 64 bytes of the host's `random_get` go in as
  `RANDOM_PURE_VMGENID` events, which Fortuna puts in pool 0, and
  `arc4rand(NULL, 0, 1)` rekeys the kernel's generators. The source is
  registered as `vmgenc(4)`'s is, without a read method, so that
  `random_harvest_direct()` takes its events. Fortuna reseeds
  only 100 ms of uptime after its last reseed, and uptime did not move, so
  a VMGENID event also clears `fs_lasttime` (one line in `fortuna.c`, its
  own commit).
- **vsock:** a `wasm_restore` event; kwvsock resets every connected socket
  for which `wasm_driver_vsock_keep()` returns 0, with `ECONNRESET` and no
  packet (the new host never knew it); listeners stay. kwtty keeps
  a detachable session through the reset, 60 s of guest time, for
  `vm.attach()`.

*Settled (part 4):* `scripts/test-restore.sh` (`tests/restore-host.ts`,
`tests/restoretest.c`) boots the minimal image at 1 GiB under Node. Its
snapshots hold 130 MiB of non-zero pages, 331 MiB with 200 MiB of random
data in a tmpfs and 131 MiB once it is removed (the free map leaves its
pages out); each takes about 0.9 s. A snapshot that stops the machine
(with the sync of IRQ 11) is restored twice, 15 s later, into new
instances: the first command runs 0.57 s after the restore starts, a file
in `/tmp` and a process's 64 MiB pattern are intact, `date` is within
0.25 s of the host's, a kwtty session open at the snapshot is gone, and
`/dev/random`, `kern.arandom` and a new process's `arc4random` differ
between the two while a value drawn before the snapshot is the same.
Without the reseed all three are equal in both restores. With a data disk
whose requests end 5 ms late, 10 snapshots during `dd` are all taken;
without the point's wait for kwblk, 2 of 10 are refused by the host
("block requests in flight"). `kw_resume` sets `__stack_pointer`, the
module's only mutable global, which the test reads from the module.

The network keeps its MAC (the host restores it), its address (the
host's DHCP always hands out 10.0.2.15, for a day) and its gateway's ARP
entry (the new stack answers with the same MAC), so it works after a
restore with nothing redone: `dhclient` keeps its lease and asks nothing
then. Its timers run on the monotonic clock and its expiry test on the
wall clock, so a machine restored more than a day after its snapshot finds
the lease expired at its first renewal and asks for it again, which the
new stack answers with the same address.
A TCP connection stays established in the guest until its next segment
meets the new stack, which knows no such flow and answers with a RST.

*Settled (part 5):* `scripts/test-roundtrip.sh` (`tests/roundtrip-host.ts`)
takes the round trip through the SDK, as the page will: a machine at 1 GiB
with a writable data disk (`data.img.kwsnap` beside it), the network
(`NetStack`, the gateway on the host's loopback) and vsock. 20 snapshots
it runs on from, taken while a `fetch` loop completes fetches between them
and a 4 000 000-line vsock stream outlasts them, are all taken, and the
stream is intact. A snapshot that stops it
(74 MiB encoded, 8.5 MiB gzip) goes through `encodeSnapshot()` to a file,
and 15 s later `decodeSnapshot()` gives it back. A kernel with another
build id is refused ("saved by another kernel build"). A new instance
then restores it: the detachable shell attaches 0.6 s after the restore
begins with its variable set, and its `sleep 30`, 8 s in at the snapshot,
ends 22.5 s after the restore. *On time* is guest time: the monotonic
clock stands still from the snapshot to the restore, as for a paused VM,
so a sleep does not count a machine's time on the shelf (here 39 s of
host time from the snapshot to the end), and the test allows -1 s to
+3 s against the 30 s of guest time. An `nc` connection established at
the snapshot is still established in the guest and is reset by its next
segment; the host's server never sees that segment. `fetch` from the
host's HTTP server works at once, with no DHCP request to the new stack,
and the data disk holds what the guest wrote before. After the restored
guest writes the disk, a second restore is refused ("written after the
snapshot").

**Fingerprint.** A restore needs the build that took the snapshot, since
function pointers and data addresses differ between builds. Upstream
unkernel's host takes the string at the export `linux_banner` as the
fingerprint, and without the export accepts any build's snapshot (both
are empty). Two unkernel commits (§3.9) change that: the fingerprint is
the hex of the module's `build_id` custom section, which
`wasm-ld --build-id=sha1` writes as a hash of the link, with `linux_banner`
as the fallback, and `snapshot()` and `loadSnapshot()` refuse an empty one.
Binaryen's lowering (`wasm-opt --memory64-lowering -O2`, version 133) keeps
the section and `WebAssembly.Module.customSections()` returns it;
`scripts/test-snapshot.sh` checks both, so a Binaryen that dropped it
would fail there rather than in a restore.
The fingerprint catches mistakes, not forgeries: a build id is public, and
a snapshot made by hand with the right one runs as this kernel with any
memory it likes. A snapshot is therefore trusted as the kernel module is:
it comes from the user's own storage or from the site's origin, pinned by
its SHA-256 like the kernel (part 7), and the host's imports must
withstand any kernel state anyway.

**The page: save and resume.** unkernel's page has this already
(`web/src/session.ts`, `autosuspend.ts`); ours adapts it.

- *Save.* "Suspend" calls `vm.snapshot({ commit })`: the kernel parks, the
  host seals the data disk, and the page writes one record to IndexedDB in
  one strict transaction: the encoded snapshot and what a resume must
  match (build id, memory, network on or off, each disk's state, the
  terminals' session ids, the console's last screen). The machine stops
  only when the transaction has committed; a failed save leaves it
  running. Terminal sessions are spawned detachable.
- *Resume.* At the next load, if the record matches the deployed build, the
  settings and the data disk's generation (`readOpfsHeader()`), the page
  restores it, attaches each terminal (kwtty replays its last 64 KiB) and
  deletes the record, which the guest's first write makes stale anyway.
- *No match* (a new kernel was deployed, a setting changed, the disk was
  written): the record is deleted with a line saying why, and the machine
  boots cold. The data disk has everything up to the save.
- Only the tab that holds the data disk's lock saves or resumes. "Reset
  data disk" deletes the record too.
- The record is in IndexedDB, as unkernel's, and not in OPFS, so that the
  snapshot and its description commit together. Linux sessions are 30 to
  90 MiB; an idle one of ours is 69 MiB encoded (8 MiB gzip, part 5).

*Settled (part 6):* the page saves and resumes (`web/src/session.ts`,
adapted from unkernel's, and `main.ts`). Pause, a top bar button or the
prefix and z, calls `vm.snapshot({ commit, hold })` on the worker handle;
the commit encodes the snapshot and writes the record (`meta` and
`bytes`) in one strict transaction of the IndexedDB database
`fbsd-unkernel:session`, and only after it is the kernel held at its
snapshot point, using nothing; the terminals dim under a notice with
Continue. The meta holds the fingerprint, memory size, network on or
off, the disks' states, the terminal tabs' numbers and detachable session
ids (those the snapshot's `ttys` lists) with the shown tab, and the
console's last 64 KiB from a line start. A refusal (a stopped process,
named by the kernel) or a failed save leaves the machine running and
says why in a notice, and a record the save wrote before it was given up
is deleted. Continue, or a key typed into a terminal, lets the machine go
on in place and deletes the record, which is stale from then on; the tab
can be closed meanwhile without a question. After 10 min paused the hold
becomes a stop, and the page shows a Suspended card with Resume. A load,
or Resume, of the tab that holds the data disk's lock reads the record:
another memory size or network setting deletes it with a line on the
console and in the kernel log; otherwise `createKernelOn({ restore,
transferRestore: true })` restores it quietly (no card, no boot lines),
and a refusal there (another kernel build, a data disk written since: the
SDK's `snapshot:` errors) deletes the record, says why and boots cold;
any other failure (the kernel's download) keeps it and shows Resume. A
restore redraws the console's screen, reopens each tab on
`vm.attach(id)` (kwtty replays its output), deletes the record and
reports "Resumed in X s". The record belongs to the lock: a tab without
the data disk never reads or deletes it (it may be the session of the
tab that has the disk, paused in place), and only the owner saves, so
every cold boot of the owner deletes the record by construction (Reboot,
Reset, a settings change); a tab that gets the lock only later (the
owner closed) treats its next boot as a load. Terminal sessions are
spawned detachable. `web/src/autosuspend.ts`, adapted from unkernel's,
decides the rest as unkernel.dev does. "Suspend when the tab is hidden"
(Settings) saves and holds a machine typed into or clicked since it
booted (or resumed), lets it go on and deletes the record when the tab is
shown, and stops it after 10 min held; a stopped one resumes when shown.
It is on by default on phones and tablets (a coarse pointer or a mobile
user agent), where it starts at once, since they discard background tabs
and iOS stops a hidden page's scripts within seconds; on desktops it is
off by default and, turned on, starts after 30 s. A switch the user never
set follows the device (a stored `auto: false`, written whether or not
it was set, counts as unset). A
refusal is tried again three times while hidden; after two failed saves
it is off for the page load. "Ask before closing a running session"
(Settings, on) asks on `beforeunload` while such a machine runs or is
being saved, in any tab, but not while it is held (its record is
stored); the page's own Reboot, Resume, settings and reset act in place
and never unload it. A user who stays gets a notice offering Pause for
9 s. `scripts/test-session.sh` runs the decisions in Node
(`tests/session-logic.ts`, the relevant cases of unkernel's
`web/test/autosuspend.test.ts`) and the page in headless Chromium
(`tests/session-browser.mjs`, playwright-core): closing a used machine
asks, and staying offers Pause; with a tab whose shell set a variable and
a file in `/tmp` written from the console, a 64 MiB save, paused, reloads
without a question and resumes quietly in 0.8 s with the file, the tab's
replayed output and variable and the console's screen; a counter stops
while paused and goes on after Continue, with the record deleted; a key
typed continues too; a second tab boots without the data disk and leaves
the record; a record whose snapshot names another build, and one saved
before a data disk write, boot cold and delete the record, and a resume
whose kernel download fails keeps it for Resume. Not covered by a browser
test: the hidden-tab path (Node only).

**The page: instant boot.** A booted system has the data disk mounted
(`rc.d/kwdata` runs first and `/etc` and `/var` live on it), so its
snapshot belongs to that disk's content, and a snapshot taken before
kwdata would skip the kernel's start and little of rc. Instant boot is
therefore a resume of a session the deploy made, on the disk the deploy
made:

- `deploy-pages.sh` boots the default machine under Node (1 GiB, network,
  a blank 8 GiB data disk), waits for the prompt, checks that the disk
  holds no ssh host keys or entropy files, and saves it. It ships the
  snapshot (gzip; a Pages file is at most 100 MB), the data disk as a
  kwsparse template and the console's screen. `build.json` names them, the
  kernel and the root image by content hash. Each deploy also keeps the
  previous deploy's files (`scripts/pages-carry.ts`), so a tab still
  running it reads its root on; a tab whose files are gone (two deploys
  later) finds its root image answering 404, and the page asks for a
  reload instead of leaving the guest with EIO.
- The page takes this path on a load when the settings are the defaults,
  it owns the data disk, no saved session is resumed and the disk does not
  exist yet. It checks the snapshot's SHA-256, writes the template to the
  disk and restores. Otherwise it resumes a saved session or boots cold. A
  returning user's disk fits no shipped snapshot. A restore the host
  refuses erases the disk made from the template (its `/etc` is the
  deploy's) and boots cold, which makes the disk: the next load does not
  try again.
- The shipped snapshot's disk records are another host's (Node's file
  paths; the browser's root is `url size etag`). The page asks the host to
  take the disks on its word (`adoptDisks`, one more unkernel commit:
  count, sizes and read-only flags are still checked, and a writable disk
  must be unwritten since it was made). Its word is good by construction:
  both come from the names in `build.json`.
- Every visitor would share what the first boot generated. After this
  restore, and before it passes input on, the page runs
  `/usr/libexec/kwfirstrun` in the guest, which makes a new hostuuid,
  hostid and `/etc/hostid`. A copy of the template whose kwfirstrun did
  not finish (the tab closed, a restore that failed after the page made
  the disk) must not keep the deploy's identity on a later cold boot: the
  template carries a marker that kwfirstrun removes last, and rc runs
  kwfirstrun on any boot that finds it.

*Settled (part 7):* `scripts/mkinstant.ts` makes the artifact under Node
and `deploy-pages.sh` ships it after the page's build, from the stripped
kernel in `dist/`: `instant-<hash>.snap.gz` (the snapshot after
`snapshot({ stop, dropCaches })`, gzip -9) and
`instant-<hash>.kwsparse.gz` (the data disk's 796 non-zero blocks), with
`kernel-<hash>.wasm` and `minimal-<hash>.uzip` beside them (`<hash>`: the
first 16 hex digits of the SHA-256); `build.json` has `files` and an
`instant` entry with each file's SHA-256, the kernel's and the root's
SHA-256, the machine's settings and the console's screen, and the deploy
fails if they are not the files it ships. mkinstant fails, writing
nothing, if the machine holds `/etc/ssh/ssh_host_*` or an entropy file,
and leaves the marker `/var/db/kwfirstrun.pending` on the template.
kwfirstrun removes it after `/etc/hostid` and `/etc/machine-id` hold the
new identity and are written (`fsync`; kwblk sends the host no flush for
it, so their write reaching the host before the marker's removal holds
by kwblk's 1 s flush timer, not by an ordering); `rc.d/kwfirstrun` (after
kwdata, before hostid) runs kwfirstrun on a boot that finds it, and
removes `/etc/hostid` if it fails. The page runs kwfirstrun after every
instant restore, and after resuming a saved session if the marker is
there (a session saved after kwfirstrun failed). Running kwfirstrun again
makes another new identity.
The page (`web/src/instant.ts`, `main.ts`) fetches both files, checks
their sizes and SHA-256 (`crypto.subtle`) and on any mismatch says why
and boots cold; it restores with `adoptDisks`, shows the shipped screen,
holds console input until `kwfirstrun` is done, and reports "Started from
the shipped snapshot in X s". unkernel's `adoptDisks` (commit `b1f375d`,
for the fork's `freebsd` branch) checks the count, sizes and read-only
flags that `snapshot()` now records, and that each writable disk has
write generation 0. Measured 2026-12-01: the artifact is 9.4 MiB to
download (snapshot 73 MiB encoded, 9.3 MiB gzip; template 0.1 MiB gzip;
11.0 MiB with the test's extra programs); headless Chromium starts from it
in 2.6 s from navigation (2.4 s by the page's own count, kwfirstrun
included), against 14.0 s for a cold boot; under Node a restore with
kwfirstrun takes 1.2 s, against 13.1 s to the prompt.
`scripts/test-instant.sh` restores the artifact twice under Node on new
copies of the template (`tests/instant-host.ts`): a plain restore is
refused, and the two adopted ones differ in hostuuid, hostid,
`kern.arandom`, the TCP ISNs of two 4-tuples and the next `arc4random(3)`
draw of a server process that was running in the snapshot, and the marker
is gone (before the kernel's rekeying: the same draw, ISNs 69168 apart;
without kwfirstrun: the same hostuuid); a third copy restored without
kwfirstrun has the marker, and its cold boot has a new hostuuid and
hostid and no marker (without `rc.d/kwfirstrun` it kept the restored
machine's hostuuid); mkinstant refuses a machine with an ssh host key; in
headless Chromium (`tests/instant-browser.mjs`) a fresh profile starts
from it on a disk made from the template with GPU acceleration on (the
GL renderer is fetched only at the first GL use, and a context then runs
on the snapshot made under Node), a saved session resumes instead, 2 GiB
of memory, GPU acceleration off and a snapshot whose SHA-256 does not
match boot cold.

**Security.**

- A snapshot is kernel memory: who supplies one has the kernel's rights
  over the host's imports. The page restores its own record, the
  deploy's artifact (checked against the hash in `build.json`) and, on
  the share host, an opened share (section 3.18), which is untrusted: the
  host withstands any snapshot. It never loads one from a file.
- The shipped snapshot is public, and so is the random state in it. Every
  restore, before any thread is unparked, reseeds random(4) and the
  kernel's arc4random from the host, steps the seed generation word in
  the shared page (AT_FXRNG, exported also with Fortuna), so that libc's
  arc4random(3) in each process of the snapshot rekeys before its next
  draw, and raises the MI event `vm_generation`, on which TCP draws its
  ISN and timestamp secrets again. What stays shared, anyone can read
  from the artifact (TODO.md): the processes alive in the snapshot (init,
  the console's getty and shell, kwtty, dhclient, syslogd, devd) keep
  their stack canaries, address layout, allocator state and anything they
  derived once from arc4random; the kernel keeps its own stack guard
  (live frames hold it), the syncache, syncookie and fastopen secrets and
  the pcb, hostcache, reassembly and other hash seeds. All of these
  matter only against input from an attacker, and the guest's only
  inputs are its user's: no inbound network path (outbound TCP ends in
  the page's user-space stack), no daemon listening outside, no ssh host
  keys in the template (the deploy fails if there are).
- A saved session holds whatever was in the guest's memory, unencrypted,
  in the user's own browser storage, as the data disk is.

**Parts.** Each is one reviewed commit (kernel parts: one per MI group
plus the `sys/wasm` one) with its test, run under Node through
`unkernel/js/node.ts`. The last column is the case that must fail, or
differ, to show that the test reaches the code.

| Part | Content | Exit test | Must fail or differ |
| --- | --- | --- | --- |
| 1 | `--build-id`; the host's fingerprint commits; `kw_resume` exported; IRQ 8 answers `-EOPNOTSUPP` | `test-snapshot.sh`: the fingerprint is not empty and differs between two builds; `snapshot()` rejects at once | a kernel linked without a build id is refused |
| 2a | `park.c`, `kwparkd`, user park, `machdep.park` | `tests/parktest.c` with sleepers, a spinner, a pipe reader and a vfork loop: 1000 cycles park and resume all, and the kernel's count of resumed threads matches (the spike) | a `SIGSTOP`ped process fails the cycle by name |
| 2b | `<sys/kpark.h>`, the six restart sites, `sendsig()` | 20 cycles during 3 s timeouts of `nanosleep`, `select`, `poll`, `kevent`, `sigtimedwait` and a `sigsuspend`: each ends on time, none with `EINTR` | on 2a's tree the test fails with `EINTR`; `SIGALRM` with a handler mid-cycle still gives `EINTR` |
| 3 | park points, a commit per group of the table | the full cycle to the idle point, 200 times under `dd` to the data disk, on `UNKERNEL-DEBUG` | before each group's commit the cycle names a thread of that group |
| 4 | the point, the free map, `kw_resume`, clock, randomness, vsock | snapshot, stop, restore: a file in `/tmp` and a 64 MiB pattern held by a process are intact; `date` is the host's; 200 MiB of random data written to tmpfs and removed does not grow the snapshot; two restores read different `/dev/random`; every mutable global is set | the same 200 MiB left in tmpfs grows it by 200 MiB; a value the guest saved before the snapshot is equal in both restores; a snapshot during `dd` is refused as busy |
| 5 | SDK round trip | `test-roundtrip.sh`: encode and decode; a detachable shell attaches; `sleep 30` ends on time; a TCP connection is reset; `fetch` works; sizes recorded | restores under another build, and after a write to the data disk, are refused |
| 6 | page: Suspend, resume | `test-session.sh`: save, new instance, resume, terminals attached with replay | a record of another build, or a disk written since, boots cold and deletes the record |
| 7 | `adoptDisks`; the deploy artifact; `kwfirstrun`; hashed names | `test-instant.sh`: the artifact restores on a new copy of the template; two restores have different hostuuids | a template with ssh host keys fails the deploy; a wrong SHA-256 boots cold |

**Owner decisions.**

1. *Host changes in unkernel:* the fingerprint from `build_id` with an
   empty one refused, and `adoptDisks`, as local commits on unkernel that
   can go upstream (section 3.9). Without `adoptDisks` there is no instant
   boot, since no deploy can know the browser's disk identities.
2. *When to save:* the Suspend button, and auto-suspend of a hidden tab as
   a Settings switch, off by default (it stops a build the user left
   running), adapted from unkernel's `autosuspend.ts`.
3. *Instant boot's reach:* first visits, and visits after a disk reset,
   with default settings; reaching returning users would need the layer
   on the data disk swapped under a running system.
4. *Stopped and traced processes fail a save*, and the page names them.
   Parking them would need a hook in `thread_suspend_check()`.
5. *Reseed:* one MI line in `fortuna.c` lets the VM-generation event
   reseed at once, not a 100 ms wait in `kwparkd` on every restore.

### 3.13 Graphics: Wayland through the page's compositor

**The construction.** The compositor runs in the page, not in the guest.
[wland](https://github.com/pithings/wland) is a Wayland compositor compiled
to wasm (about 65 kB gzipped); its relay `wlandr` runs in the guest, apps
speak plain Wayland to the relay's unix socket, the relay keeps the file
descriptors (buffers, keymaps, clipboard pipes) and sends everything else
over one byte stream to the page, which draws each surface into a canvas
and sends input back. The guest therefore has no display device, no KMS,
no input driver, no vt(4), no seat and no compositor, and showing windows
adds no driver to the kernel: the link is AF_VSOCK (§3.10), guest to host
port 1023. (GPU acceleration, part G, adds a render node, which is not a
display.) This is
the path unkernel.dev uses for its real apps (`unkernel/web/src/wayland.ts`).

wland was built to show the Wayland apps of a Linux host, VM guest or
container in a browser tab, over a WebSocket (`npx wland`, the relay
serving the page itself), a unix socket, an inherited fd or vsock. In its
`--profile session` the compositor runs in the relay and the tab is only a
viewer, so apps outlive a reload; we use the plain relay (see *Snapshots*).

Pixels cross in one of two ways. **Copy** (first): the relay maps each
`wl_shm` pool read-only and sends the damaged rectangles, converted,
trimmed against a shadow copy and LZ4-compressed, in the stream. **kwshm**
(part W4, only if measurements ask for it): the page reads the buffers in
guest memory in place and no pixel is sent. A GL client's buffers take
neither path once part G is built: they are GPU resources that already
live in the page, and the relay sends their names.

**What exists today.** The kernel has kwvsock and no graphics, input or
shm driver; `UNKERNEL` has no vt, evdev or fbd. POSIX shm, `memfd_create`,
eventfd and unix sockets with `SCM_RIGHTS` are MI and built, but no test
maps a shm object shared between two processes under kwemu. The page
creates the kernel with disks, net and console, and listens on no vsock
port of its own. `wlandr` runs on Linux only: it calls `std.os.linux`
directly and is a static binary without libc.

#### The relay on FreeBSD

*Owner's decision:* the port is a generic FreeBSD port of the relay, for
any FreeBSD host, jail or VM, shaped so that pithings/wland can take it.
Our machine is one user of it.

- **Where.** A fork of pithings/wland, checked out in the git-ignored
  `wland/` beside `unkernel/` (§3.9), its commits offered upstream. The
  Zig sources stay MPL-2.0.
- **One OS layer.** Every system call and constant the relay uses goes
  through `server/src/os.zig`, which is `os/linux.zig` (`std.os.linux` as
  it is used now: raw system calls, no libc) or `os/freebsd.zig` (libc,
  which FreeBSD requires, presented with the same names and the same
  return convention, so `os.errno(rc)` reads the same at every call site).
  The relay's files change one import, and the Linux binary stays what it
  is. Measured on wland `main` (2026-11-25): 363 `linux.*` uses in the 11
  program files outside DRM (relay 54, main 48, socket 33, shm 27, kwshm
  21, pipe_writer 67, xwayland 73, stream_link 9, handle_backend 4, server
  18, ws_link 9), 77 in `dmabuf.zig` and `virtgpu.zig`, about 170 in the
  tests. Nearly all are POSIX that FreeBSD has under the same name
  (`socket`, `sendmsg` with `SCM_RIGHTS`, `MSG_CMSG_CLOEXEC`, `poll`,
  `pipe2`, `fcntl`, `flock`, `memfd_create` with seals, `eventfd`).
  *Provisional:* whether upstream prefers this layer or `std.posix` error
  unions is asked in an issue before the mechanical pass; either way the
  differences stay in one place and no `builtin.os` test appears in
  `relay.zig`.
- **What differs**, each answered inside the layer:

  | Linux | FreeBSD |
  | --- | --- |
  | `pwritev2(RWF_NOWAIT)` to an app's clipboard pipe, so a reader that stalls cannot block the relay (`pipe_writer.zig`) | `poll` for `POLLOUT`, then a write of at most `PIPE_BUF`, which a pipe then takes whole; the app's `O_NONBLOCK` is left alone, as now |
  | `F_GETPIPE_SZ` to tell a pipe; `statx` for a size | `fstat` |
  | `prctl(PR_SET_PDEATHSIG)`; raw `fork`, `execve`, `exit_group` | `procctl(PROC_PDEATHSIG_CTL)`; libc's `fork`, `execve`, `_exit` |
  | `/proc/<pid>` to see whether a lock's owner lives | `kill(pid, 0)` |
  | the abstract twin of the X11 socket | none (`claim()` already takes it as a flag) |
  | `sockaddr_un`, `sockaddr_vm` | with `sun_len`, a 104-byte path; `svm_len`, and `AF_VSOCK` 45, ours (§3.10): on a stock FreeBSD `--link vsock:` fails cleanly, as it does on Linux without a transport |
  | ioctl numbers (`kwshm.zig`, DRM) | the layer's `_IOW`/`_IOWR` encoder, so each device names its direction, group, number and size once |

- **Modes on FreeBSD.** `--link fd|unix|vsock`, the HTTP and WebSocket
  server, `--buffers copy`, `--xwayland`, `--lodpi` and `--profile
  session` (which has no system call of its own). `--buffers kwshm` where
  `/dev/kwshm` exists (W4). **No `procfd`:** on Linux the engine opens
  `/proc/<relay pid>/fd/<n>`, another process's descriptor by path, and
  FreeBSD has no such path (fdescfs shows only one's own) and no
  `pidfd_getfd`; a replacement would be a new handle kind that passes the
  descriptor over a unix socket, which a debugging mode does not justify.
  **No `--dmabuf`** on FreeBSD in W1: the two DRM files are compiled out
  by a layer flag and their ioctls already go through the encoder; part
  G3 turns `--dmabuf virtgpu` on. `wlandr --version` lists only what the
  build has, as today.
- **Build.** Zig 0.16 cross-compiles to `x86_64-freebsd` and
  `aarch64-freebsd` against the libc stubs it carries; upstream's CI gets
  that job. `scripts/mkdistro.sh` builds our binary in the unkernel build
  container (the FreeBSD package is Zig 0.17, which wland does not build
  with) with `-Dtarget=aarch64-freebsd -Dhttp=false -Dsession=false
  -Doptimize=ReleaseSmall` and installs `/usr/libexec/wlandr`, dynamically
  linked to the image's libc and libthr. `-Daf-vsock=N` names the kernel's
  vsock family (default 45, ours).
  *Settled (W1b):* the stubs fit, no `--libc` sysroot is needed: the
  relay and its unit tests, built in the container, run on the build host
  (16-CURRENT/amd64), and `std.Io`'s threads, sleeps and files work there
  (`scripts/test-wland-freebsd.sh`). *Settled (W1d):* the aarch64
  build runs in the guest under kwemu: `scripts/test-wlandr.sh` boots
  the image, whose `rc.d/wlandr` starts the relay (350 kB, the image
  161 KiB larger compressed), and finds `wlandr --version` answering,
  XDG_RUNTIME_DIR, WAYLAND_DISPLAY and DISPLAY in the console's and
  kwtty's sessions, the socket open to group video alone, refusing
  `nobody` (`EACCES`), a user made with adduser(8) in video, an app
  turned away with `no engine on link vsock:2:1023 (ConnectionRefused)`
  in the log while nothing listens, and, with wland's headless engine
  listening on 1023, that user's window of `tests/wlfixture.c` (a client
  that speaks the wire protocol itself: the image has no libwayland)
  arriving with its pixels and closing from the engine's side. The relay's
  `dial()` clears `O_NONBLOCK` after its connect, not `SOCK_NONBLOCK`
  (the same value on Linux only); otherwise the link stays non-blocking
  on FreeBSD and its first read fails with `EAGAIN`.
  *Settled (W1c):* wland's headless end-to-end test passes on the build
  host (140 checks) once the relay names its CLOCK_MONOTONIC (4 on
  FreeBSD, where 1 is CLOCK_VIRTUAL) to the compositor in a FEATURE
  `clock_id` frame, which a Linux relay never sends. Its
  weston-simple-shm phase checks the fixture's pixels exactly: a fixture
  with red and blue swapped fails it, while the colour count it had
  alone still passed.
- **Estimate.** About 5 working days until `foot` draws from our guest
  (the layer and its Linux half 1, the FreeBSD half with the pipe writer
  and the X launcher 2, tests on the build host and the first runs under
  kwemu 2), and 7 to 10 for the whole generic port with its unit tests,
  the HTTP server and the CI job. The research's "180 call sites in 7
  files" left out `pipe_writer.zig` and `xwayland.zig`, the two files with
  the most uses and the only real Linux-only behaviour.

#### In the guest

- **Who runs what.** One relay per machine (the page takes one link), run
  by root for root and the members of group video. `rc.d/wlandr`
  (`wlandr_enable`, after kwtty and cleartmp, before LOGIN) creates
  `/var/run/wayland` (root:video 0750) and runs `wlandr --link
  vsock:2:1023 --link-on-demand --buffers copy --display wayland-0
  --lodpi` under `daemon -r` with `XDG_RUNTIME_DIR` set to it and umask
  007. The socket, `/var/run/wayland/wayland-0`, is root:video 0770 (a
  new file takes its directory's group), and the directory is not
  group-writable, so a member can connect but not replace it. Its name
  is fixed (`--display`), since every session's `WAYLAND_DISPLAY` names
  it: a relay that cannot claim it exits rather than serve another. The script also creates
  pam_xdg(8)'s `/var/run/xdg` (0711) and `/var/run/xdg/root` (0700) for
  root's sessions from kwtty, which has no PAM; the image's
  `pam.d/system` gives pam_xdg `linger`, so the console's logout, its
  last session, leaves root's directory while root has processes (the
  relay always). With `--link-on-demand` the relay dials the page only
  when an app connects, so it starts at boot before any page listens.
  The script adds `--xwayland /usr/libexec/wlandr-x11` and
  `--xwayland-display 0` when `/tmp/.X11-unix` (cleartmp makes it, 1777)
  is root's own directory, which it gives to group video; the relay
  claims `:0` at start, so `X0` is root:video 0770 too and stays the
  relay's across xwayland-satellite's restarts (satellite serves the
  relay's listening sockets). Otherwise the relay runs without X. The
  relay runs `wlandr-x11` with the first X client, which execs
  `/usr/local/bin/xwayland-satellite` with `/usr/local/bin` on PATH
  (where satellite looks for Xwayland; rc(8)'s PATH lacks it). Before `pkg install xwayland-satellite` it exits 127 and
  the relay refuses the waiting clients, so installing it needs no relay
  restart and closes no app. `wlandr-x11` puts
  `/usr/libexec/wlandr-xwayland` first on PATH, whose `Xwayland` runs the
  package's with `-terminate 5` (satellite passes Xwayland no arguments
  of ours): it exits, and satellite with it, 5 s after its last X
  client leaves, and the next client starts both again. Satellite's own
  window-manager connection would keep it running: our package of
  xwayland-satellite (`distro/patches/xwayland-satellite`, built by
  `scripts/mksatellite.sh` into our package repository, part G) sets
  XFixes' client disconnect mode to terminate on it, as mutter does, so
  that it does not count, and exits (status 0) as soon as Xwayland
  closes its X connection, without waiting for Xwayland's own exit
  (unpatched, the selection handler that reacquires the XSETTINGS owner
  panics on the closed connection). FreeBSD's package lacks the patches; with it
  Xwayland stays until the session ends. An idle Xwayland would hold
  glamor's virgl context, whose objects in the host's renderer refuse a
  snapshot; while any X app runs, GL or not, and for those 5 s after
  the last, Suspend is refused for it.
  X server state (xrdb resources, xset and setxkbmap settings) lasts
  only as long as one server. The delay is at least the relay's 3 s
  window in which a satellite that exits counts as a failed start (its
  waiting X clients refused).
- **Environment.** kwtty adds `XDG_RUNTIME_DIR=/var/run/xdg/<user>` to the
  environment it builds for every session and `vm.exec` (`account_env()`),
  `WAYLAND_DISPLAY=/var/run/wayland/wayland-0` and `DISPLAY=:0`; the
  console's login and `su -l` get the same from `login.conf`'s `setenv`
  (`$` is the user's name). `WAYLAND_DISPLAY` is the socket's path
  (libwayland takes one that starts with `/`), so every user names the
  one relay while `XDG_RUNTIME_DIR` stays the user's own, as unkernel's
  Linux guest gives root the user's relay by path. Neither names an SDL
  audio driver: `/dev/dsp` (kwsnd, §3.16) is there on every boot.
- **Who can reach the page.** Root and the members of group video: the
  relay's socket and X's are root:video 0770, and the image's
  `/etc/adduser.conf` (`defaultgroups=video`) puts each user made with
  adduser(8) in video, which also opens the render node `/dev/drm/128`
  (root:video 0660; `/dev/dri/renderD128` links to it). Other users
  (`nobody`, the guest's daemons) are refused at
  `connect(2)`. The members share the one display: the page shows all
  their windows, and the selection passes between their apps. X keeps
  no client from another: the X clients of root and of every member
  share one X server (Xwayland under the relay), so a member's X client
  can read the others' X windows and input and, with XTEST, type into
  them, root's X terminal among them. Wayland clients are kept apart
  (the page gives input to the focused window). X's socket is in the
  shared `/tmp`; while the relay is down a user can
  claim display `:0` (its lock and socket) and serve the members' X
  clients (`TODO.md`). The relay reaches the page by `connect(2)` to
  host port 1023, which any guest user can do today
  (`kwvsock_connect()` checks nothing; `TODO.md`, vsock).
  *Owner decision:* members of video reach the relay, a root process, so
  a member's messages meet a protocol parser running as root, and share
  root's X server; accepted for now (root's X apps are as open to a
  member as on one X display of a multi-user machine; `TODO.md`). Running the relay as a user of its own (`daemon -u`) removes
  that, if vsock and xwayland-satellite allow (`TODO.md`). Another user
  that takes the link while the relay is down gets the members' windows
  and what the visitor types into them; the fix is that `connect(2)` to
  a host port below 1024 needs `PRIV_NETINET_RESERVEDPORT`, as `bind(2)`
  to one does (`TODO.md`).
- **Packages.** The image carries only the relay (about 300 kB); apps
  come from `pkg install`, onto the data disk. Checked in the
  FreeBSD:16:aarch64 catalog: foot 1.28, gtk3 3.24 (with `gtk3-demo`),
  xwayland 24.1 and xwayland-satellite 0.8.3, xeyes, wl-clipboard,
  libdecor, sdl2 2.32 and sdl3 3.4 **with their `WAYLAND` option on**,
  chocolate-doom 3.1 and doom-freedoom, mesa-dri 26.2. Not needed: seatd,
  libinput, wlroots, any compositor. GL is software until part G;
  *provisional (W3):* that mesa-dri's aarch64 package has llvmpipe, else
  GL apps do not start and SDL games run with the software renderer over
  `wl_shm`, which chocolate-doom can do.

#### Kernel prerequisites (part W0)

Copy mode needs no new kernel code, if these hold under kwemu; W0 is the
spike that says so, `tests/wltest.c` run by `scripts/test-wlprereq.sh`:

| The relay needs | Passing case | Must fail or differ |
| --- | --- | --- |
| a `memfd_create` (and `SHM_ANON`) object passed by `SCM_RIGHTS` over a unix socket and mapped `MAP_SHARED` in both processes | a pattern written by either is read by the other, also after the sender grows the object with `ftruncate` and the receiver maps it again | a page the receiver wrote through `MAP_PRIVATE` keeps its copy: the sender's later write does not reach it, nor its write the sender |
| seals (the keymap's memfd) | `F_SEAL_WRITE` set, a read-only map works | `write` and `ftruncate` fail with `EPERM`, a writable shared map with `EACCES` (Linux: `EPERM`) |
| `eventfd` beside sockets in one `poll` | a write from another thread wakes the poll | without the write the poll times out |
| `poll` on a vsock socket: a non-blocking `connect` to a host listener, `POLLOUT`, `SO_ERROR` 0, then `POLLIN` when the host writes | 1 MiB echoed while an eventfd and a unix socket share the poll | with no host listener `SO_ERROR` is `ECONNREFUSED` |
| `MSG_CMSG_CLOEXEC`, `MSG_NOSIGNAL`, `pipe2`, `flock` | each behaves as documented | a write to a closed peer without `MSG_NOSIGNAL` raises `SIGPIPE` |

If the shared mapping fails, the fault is in the riscv-derived pmap's
handling of one object in two address spaces and is fixed there before
anything else; nothing in this section works around it.

*Settled (W0):* copy mode needs no kernel change. `scripts/test-wlprereq.sh`
(`tests/wltest.c`, host side `tests/wlprereq-host.ts`) passes every row
above on `UNKERNEL`: pools from `memfd_create` and `SHM_ANON`, made after
the fork and sent by `SCM_RIGHTS`, are shared both ways, also after the
sender grows one and the receiver maps it again read-only, while a page
the receiver wrote through `MAP_PRIVATE` stays its own; a sealed keymap
maps read-only, and FreeBSD refuses the writable shared map with
`EACCES` (the seal takes write out of `maxprot`), which the relay does
not depend on; 1 MiB echoes through a non-blocking vsock socket polled
beside an eventfd and a unix socket that wake the same poll, the host's
end is `POLLHUP` then EOF, and a connect with no listener ends in
`ECONNREFUSED`. It also holds what the *What differs* table relies on:
the relay's unix listener (`accept4` with `SOCK_CLOEXEC |
SOCK_NONBLOCK`, `POLLHUP` when a client exits), a page that writes and
closes (`POLLHUP`, EOF, then `EPIPE` on a write), pipe hangups, the
clipboard writer (on a blocking pipe a write of `PIPE_BUF` after
`POLLOUT` is taken whole, and with the reader stalled no `POLLOUT` comes;
a FreeBSD pipe grows its buffer on a write, so `POLLOUT` is the test,
not a failed write), `fstat` telling a pipe, `FD_CLOEXEC` across `exec`,
`flock`, and `PROC_PDEATHSIG_CTL` (the grandchild gets its signal when
its parent exits and lives on without it, seen by `EVFILT_PROC` and
`kill(pid, 0)`).

#### The page

- **Listener.** `web/src/wayland.ts`, reduced from unkernel's:
  `vm.vsock.listen(1023)` once the kernel runs. The first connection
  loads `wland/client` and `wland.wasm` (a chunk of their own: a visit
  that opens no app fetches neither) and calls `createWland({ container,
  link: createStreamLink(connections) })` with no `buffers`, which is copy
  mode. One link at a time: a second connection is reset. The page's
  wland is the relay's: `web/vite.config.ts` takes `lib/` (TypeScript and
  the committed `wland.wasm`) from the wland checkout at the commit
  `mkdistro.sh` built the image's relay from (`distro/wlandr.rev`), so the
  page and the relay speak one wire version by construction; rebuilding
  the image with another relay moves the page at its next start or build.
- **Where windows appear.** A **Display** tab in the tab strip, shown
  while the relay's link is up (`open` to `close`: from the first app to
  the link's end) and marked (a dot) when a window maps while it is not
  shown; showing it clears the mark. Its panel is
  the box the terminals share and is wland's container, so apps see the
  panel as their screen and wland's own window handling (move, resize,
  maximize, popups, Alt+drag) is used as it is; the page draws no frames
  and has no window manager. The tab's label is the focused window's
  title, set as text.
- **Keyboard.** The selected tab has the keyboard: the Display tab gives
  it to wland, a terminal tab to its xterm. The page's shortcuts listen on
  `window` in the capture phase (`web/src/keys.ts`), so the prefix (Ctrl-A,
  Cmd-J on Apple devices) works over an app as over a terminal; prefix
  then `w` selects the Display tab, and Ctrl-A twice passes one Ctrl-A to
  the app. The page decides which window has it (wland's `autoFocus:
  false`): a window the guest maps takes nothing, so keys typed into a
  terminal (a password at `su`) never go to an app that maps meanwhile;
  selecting the Display tab gives it to the window that last had it, else
  the topmost; a press on a window gives it to that window; when the
  window holding it closes, the topmost one left takes it.
- **Clipboard.** wland's bridge, plain text both ways: a paste gesture in
  the Display tab gives the page's clipboard to the focused app, and an
  app's copy is written to the page's clipboard only while the display
  has the page's focus, within 5 s of a key or click there (else at the
  next one); a copy made while a terminal tab is shown leaves the page's
  clipboard alone.
- **Drags from the host.** wland's drag and drop bridge, over an app's
  surface only: the app sees a Wayland drag, and dropped files as
  `text/uri-list` once they are in the guest's `~/Downloads` (section
  3.17); dragged text, HTML or a link as it is.
- **HiDPI.** The output's scale follows `devicePixelRatio`; X windows are
  shown at scale 1 and upscaled (`--lodpi`). *Provisional (W3):* at scale
  2 a copy-mode frame has four times the pixels; if `foot` is sluggish
  there, the page pins `scale: 1` until W4.
- **Phone width.** At 600 px and below each new toplevel is maximized to
  the panel. The on-screen keyboard's gaps (no Alt, no function keys) are
  the terminals' too and are not solved here.

*Settled (W2a):* `scripts/test-display.sh` (`tests/display-browser.mjs`,
Playwright) copies `tests/wlfixture` into the guest through the
development server's test hook (`globalThis.fbsd.kernel().exec`; a build
has none), runs it from a terminal tab, and sees the Display tab appear,
labelled with its title, and its window with the fixture's exact colours
(sampled from a screenshot of the window's element); the prefix and `1`
give the keyboard to the terminal, the prefix and `w` back; closing the
window from the page ends the fixture with status 0. With `?wayland=0` no
tab appears and the fixture is refused (status 3); before the page side
existed the same run failed the same way. The Display tab exists while
the relay's link is up, not always: a page with no app shows no empty
tab, and the link's `open` and `close` are exact. Its panel's background
is the page's. The Pause button's title and the offer made after staying
on a closing page say the windows are not saved; W2c owns the resume
notice.

*Settled (W2b):* the same test runs at device scale 2 with the page's
clipboard open to it, and the fixture prints the keys it gets, copies on
a key (`c` at once, `d` two seconds later), reads every selection it does
not own, follows `wl_output`'s scale (`set_buffer_scale`) and redraws at
the size a configure asks for. Typed on while the window maps, the keys
stay in the terminal (the fixture gets none) and the Display tab is
marked, not selected; on W2a's page (wland's `autoFocus`, the tab
selected on the first window) the same run lost the typed text to the
app. A click on the tab gives the window the keyboard, and a click on a
second window (mapped from another terminal, which marked the tab again
and took nothing) moves it there. The window shows its 64x48 CSS size
with a 128x96 canvas and the exact colours. The app's copy after a key in
the display is on the page's clipboard; a paste chord there reaches the
app; a copy the app makes once a terminal tab is shown is read by the
compositor but leaves the page's clipboard alone. At 390 px a new window
is maximized: it fills the panel (382x795 CSS px, a 764x1590 canvas) and
the fixture drew that size at scale 2. Screenshots: `shots/display-*.png`
(1280 px and 390 px, light and dark). `wl-copy` and `foot` are not on the
image (TODO.md): the fixture stands in for them.

*Settled (W3):* `scripts/test-wlapps.sh` (`tests/wlapps-browser.mjs`,
Playwright at device scale 2, no network) installs real apps from a local
package repository (`scripts/mkpkgcache.sh`: the catalog's packages for
FreeBSD:16:aarch64 with their dependencies, one tar copied into the
guest) from a terminal tab, as a user would, and times each step on the
Mac: copying the 410 MB repository 38 s, pkg itself 5 s; `foot dejavu`
(53 packages, python312 among them through glib) 137 s, its window 1.0 s
after the command, and a command typed into it ran 1.9 s after the first
key (1.8 s of that is the test's typing), so `foot` at scale 2 is not
sluggish and the page keeps the device's scale; `gtk3` 71 s, `gtk3-demo`'s
window 5.1 s; `xeyes` 3 s; `xwayland-satellite` 225 to 252 s (115 packages:
Xwayland pulls `mesa-libs`, and through `spirv-llvm-translator` llvm19,
1.75 GiB installed; foot and gtk3 do not; TODO.md), then xeyes's window
2.5 s, and its eyes follow the pointer. Before satellite is installed the
relay's X program (`wlandr-x11`) fails and xeyes on `:0` fails at once
("Can't open display"); with `DISPLAY` unset it fails too; after the
install the next X client works with the relay as booted. Must fail: on
the image before `wlandr-x11` (the relay started without X, as satellite
was missing at boot) xeyes still fails after the install. Keys reach a
window by `KeyboardEvent.code`, modifiers by their own key events: a
test that types `>` without Shift gets `.`, a real keyboard does not.
The owner ran `foot` and Emacs by hand on the deployed site. weston has
no FreeBSD:16:aarch64 package. Not done here: chocolate-doom with
freedoom, the frame, link-byte and relay CPU numbers that decide W4, and
whether mesa-dri has llvmpipe (TODO.md).

#### Snapshots (§3.12)

- **Saving** is not blocked: the relay's threads sleep in `poll` and
  `read`, and a relay with no app has no connection at all, so the instant
  boot artifact is taken with the relay running.
- **Restoring.** The page does not name the link in `keep`, so the kernel
  resets it (§3.10); the relay closes its apps, as wland does whenever a
  link ends, stays up and dials again for the next app. The page's side
  belongs to the kernel handle: stopping a kernel disposes wland and
  removes the Display tab, so a resumed machine starts with none and no
  window has to be closed by hand. **What the user sees:** terminals come
  back attached, graphical apps are gone. The Pause dialog and the
  closing question say so when windows are open, and the resume notice
  counts them. Keeping the link would not help: a new page's compositor
  has none of the old one's state and the stream has no resync.
- **Deferred:** `--profile session` keeps the compositor's state in the
  guest, so apps would survive a restore, at the price of compositing on
  the emulated CPU. Assess it after W3 if losing apps proves to matter.
- **kwshm (W4)** adds host state: unkernel's `ShmSnapshot`. Since every
  app is closed by a restore, the driver forgets all exports at the
  restore event and the host starts with none.
- **The GPU (part G)** is the one thing here that blocks saving: a
  snapshot is refused while a GL app is open (see part G, *Snapshots*).

#### Performance

Nothing is measured yet; all of this is *provisional* until W3. In copy
mode each frame costs the guest a read of the damage, a pixel conversion,
a compare against the shadow and LZ4, all on the emulated CPU, then kwvsock
(64 KiB packets, a 256 KiB socket buffer, one import call per packet).
Expected: `foot` and GTK widgets, whose damage is small, feel like the
terminals; a game that repaints its window (640x400 is 1 MB a frame, 35
MB/s at Doom's rate) is limited by the relay, not by the game. Buffers
live in guest memory either way and count against it and in a saved
session. W3 records frames per second, link bytes per second and the
relay's CPU share. **W4 removes** the conversion, compare, compression
and the transfer; it is built only if W3 shows the relay as the limit
(chocolate-doom under 20 frames per second with the relay above half of
the CPU).

#### GPU acceleration (part G)

*Owner's decisions:* a native render-node driver, not drm-kmod; snapshots
as unkernel.dev has them (refused while the GPU holds resources); no
Vulkan through virtio-gpu.

**What is matched.** unkernel's host offers one virtio device, a
virtio-gpu (`js/core/virtio-gpu.ts`), whose 3D side
(`gl-gpu.ts`, `VirglGpuBackend`) is virglrenderer compiled to wasm on one
WebGL2 context of the page. It offers `VIRTIO_GPU_F_VIRGL` and two capsets
(VIRGL, 308 bytes; VIRGL2, 1408 bytes) and nothing else: no blob
resources, no `CONTEXT_INIT`, no host-visible memory. Mesa's virgl driver,
which FreeBSD's `mesa-dri` 26.2 package builds with both of its window
systems (DRM and vtest), needs from a kernel only what its DRM winsys
calls. `virgl_drm_winsys.c` issues eleven virtgpu ioctls; with blob and
`CONTEXT_INIT` reported absent nine remain (`GETPARAM`, `GET_CAPS`,
`RESOURCE_CREATE`, `MAP`, `EXECBUFFER` without fence descriptors,
`RESOURCE_INFO`, `TRANSFER_TO_HOST`, `TRANSFER_FROM_HOST`, `WAIT`), beside
the generic `VERSION`, `GET_CAP`, `SET_CLIENT_CAP`, `GEM_CLOSE`,
`PRIME_HANDLE_TO_FD` and `PRIME_FD_TO_HANDLE`. The relay's `--dmabuf
virtgpu` needs three of these (below).

**The construction.** Two drivers, no DRM core, no KMS, no LinuxKPI:

- **`kwvirtio`** (`sys/wasm/dev/kwvirtio`, about 400 lines): a transport
  under FreeBSD's virtio(4), implementing `virtio_bus_if` as
  `virtio_mmio.c` does, with each register access replaced by one of
  unkernel's nine `wasm_driver_virtio_*` imports (`init`, `features`,
  `set_features`, `config`, `status`, `queue_max`, `queue_set`, `notify`,
  `interrupt`), none of which suspends. One nexus child per host device
  index; all share IRQ 10, whose handler reads and clears the device's
  interrupt status and runs the config-change and queue handlers. Rings
  are `virtqueue.c`'s split rings with `VERSION_1` and nothing optional
  (no indirect descriptors, no `EVENT_IDX`); their addresses and every
  buffer's are `vtophys()`, which on the direct map is the linear-memory
  offset the host reads.
- **`kwgpu`** (`sys/wasm/dev/kwgpu`, 1500 to 2000 lines; the two drivers
  about 40 to 80 kB of wasm, *provisional* until built): a virtio child
  for device type 16 that attaches only when `VIRGL` is negotiated and
  creates the render node `/dev/drm/128` with the link
  `/dev/dri/renderD128`, as drm-kmod names it. Everything it holds hangs
  from an open
  file or from a buffer:
  - **A buffer** is a `vm_object` (`OBJT_PHYS`) with all its pages
    allocated zeroed and wired at `RESOURCE_CREATE`, a kernel-allocated
    resource id, and the last fence sequence that touched it. The host
    gets the pages' addresses (`ATTACH_BACKING`) and reads and writes them
    in place; the kernel never maps them. `MAP` returns an offset that
    names the handle, and `d_mmap_single` returns the buffer's object, so
    a user mapping is ordinary pages of an ordinary object. The pages are
    freed only when the host has answered `RESOURCE_UNREF`, since until
    then a transfer may still write them.
  - **An open file** has a handle table (handle to buffer reference) and
    at most one host context, created at its first command that needs one
    (`RESOURCE_CREATE`, `EXECBUFFER`, a transfer) and destroyed at close,
    with every buffer the file created attached to it. Closing the file
    drops its handles and its context.
  - **A dmabuf** is a file of its own type (its own `fileops`, as eventfd
    and ntsync's objects have; `DTYPE_DEV`, so no MI change) holding one
    buffer reference and nothing more. FreeBSD has no dma-buf core outside
    LinuxKPI, and Mesa and the relay ask three things of a dmabuf: it
    passes over unix sockets (Mesa's Wayland EGL sends it in
    `zwp_linux_buffer_params.add`); `fstat` gives its buffer's identity
    (`st_dev` the node's, `st_ino` the resource id, unique among live
    buffers, `st_size` the size), what a dedupe by file identity compares;
    and it imports back. `PRIME_HANDLE_TO_FD` makes one (flags
    `DRM_CLOEXEC` and `DRM_RDWR`, others `EINVAL`). `PRIME_FD_TO_HANDLE`
    accepts only this type (a memfd, the node or any other file is
    `EINVAL`) and returns the file's existing handle for a buffer it
    already has, as DRM does, else a new handle attached to the file's
    context, which the import creates if the file has none, as Linux's
    driver does at a GEM open (`virtio_gpu_gem_object_open`). Read, write,
    `lseek` and `mmap` fail: Mesa's virgl maps through the node, and the
    relay names buffers instead of reading them (so `--dmabuf readback`
    does not work here). `poll` is always ready rather than the buffer's
    fence: the host runs a submitted command before anything the guest
    sends after it, so a commit naming a buffer reaches the page after the
    frame's commands (why unkernel runs the relay with `--no-fence-wait`).
    There is no import from another device, since there is none.
  - **Fences** are one 64-bit sequence for the device. Each `EXECBUFFER`
    and transfer is sent fenced with the next number and stamps the
    buffers it names; the host answers fenced commands in order, and the
    interrupt advances the completed number and wakes sleepers. `WAIT`
    and a dmabuf's `poll` compare a buffer's stamp with it. No sync
    files: `VERSION` reports `virtio_gpu` 0.0.0, below the version at
    which Mesa uses fence descriptors.
  - **Capsets** are read from the host at the first `GET_CAPS`, which is
    what makes the host load its renderer, and cached. That wait is
    interruptible and ends with `ETIMEDOUT` after 30 s, the time unkernel's
    Linux patch allows.

  With the device absent, or offered without `gl`, no node exists and
  Mesa picks what it picks today.

*Settled (G1):* `scripts/test-kwvirtio.sh` (`tests/kwvirtio-host.ts`,
under Node) passes: `kwgpu0` attaches on `kwvirtio0` with `Version1,VIRGL`
negotiated, reads `num_capsets` 2 and both capsets' information, a
snapshot of the machine is accepted and the restored kernel reads
`num_capsets` again; without the 3D side the host offers `EDID` alone and
`kwgpu` refuses to attach; without `gpu` there is no `kwvirtio0`. Node has
no WebGL2, so the test gives the device unkernel's `VirglGpuBackend` with
a renderer whose loader only counts its calls ("not fetched" is a count of
0). What G1 found: virtio(4)'s `virtqueue.c` allocates its rings through
busdma, so the kernel gained busdma as the identity over the direct map
(`sys/wasm/wasm/busdma_machdep.c`, as §3.1 states); the transport's IRQ
filter only schedules a task on a fast taskqueue of its own (a filter may
take only spin locks), which reads each device's interrupt status; the snapshot point waits for an empty queue
through a `wasm_virtio_busy` hook beside kwblk's. `kwgpu_submit()` builds
a command's two descriptors by hand, because `sglist_append()` merges a
response that follows its command in one block into the command's
segment (the first version did, and the host wrote the answer through an
uninitialized descriptor). The capset information is asked after
`DRIVER_OK` (`VIRTIO_ATTACH_COMPLETED`); the host answers during the
notification, so the attach never sleeps, and a command that is not
answered so while the kernel is cold fails at once (interrupts and
timeouts are off until `configure_final()`) instead of hanging the boot.
The same snapshot restored on a host whose device lacks `VIRGL`, or that
has no device (the test drops the snapshot's `gpu` entry, which the host
would refuse), finds the device gone: kwvirtio's `wasm_restore` handler,
run before the drivers', compares the host's device ID and features with
the attach's, and on a mismatch resets the host's device, stops
notifying it and leaves it out of the busy rule (`kwvirtio_gone()`);
kwgpu tests it before it posts a command and fails the command with
`ENXIO` (G2's open must too). Each says so once, the machine runs on,
and a later snapshot is taken. No request can be in flight then (the
busy rule), so there is nothing to fail or wake. A gone device stays
gone, and unreported, until the reboot, even restored again on a host
that has it.

*Settled (G2a):* `scripts/test-kwgpu.sh` (`tests/kwgputest.c` in the
guest, `tests/kwgpu-host.ts` under Node) passes without Mesa. The node is
`root:video` 0660 and uid 65534 gets `EACCES`; `VERSION` is `virtio_gpu`
0.0.0; `GETPARAM` answers as above, with `SUPPORTED_CAPSET_IDs` 1 and 2;
`GET_CAP` answers `PRIME`, `SYNCOBJ` and `DUMB_BUFFER` 0 and
`TIMESTAMP_MONOTONIC` 1; `GET_CAPS` copies at most the capset's size. A
64 by 64 texture is created, mapped, written, sent to the host, cleared,
read back and waited for, and the readback is what was written, so an
`OBJT_PHYS` object from `d_mmap_single` maps under kwemu and the spike is
closed. The stated errnos: a handle that names nothing is `ENOENT`
(`GEM_CLOSE`: `EINVAL`, as DRM's); a `MAP` offset or `mmap` range outside
a buffer is `EINVAL`; a transfer box past the level-0 width, height or
layers, a level past `last_level` or an offset at or past the size is
`EINVAL`; `EXECBUFFER` with flags (fence descriptors, `RING_IDX`) or
syncobjs is `EINVAL`; over 1 MiB of commands, over 16384 buffers, a buffer
over 64 MiB or one past `hw.kwgpu.wired_max` is `ENOMEM`; a bad user
address is `EFAULT`; a capset id or version the host lacks and an unknown
`GETPARAM`, `GET_CAP` or any `SET_CLIENT_CAP` are `EINVAL`; an unknown
ioctl is `ENOTTY`. Node has no WebGL2, so the host's `VirglGpuBackend`
runs on a renderer core that keeps texels in memory and counts the
contexts and resources it holds. While `kwgputest hold` has a resource
and a context that submitted, a snapshot is refused ("virtio-gpu resources,
virtio-gpu contexts"); after it exits the host holds nothing,
`dev.kwgpu.0.wired`, `buffers` and `files` are 0, and a snapshot is
accepted. A file held open (no context) across a restore on a host
without the 3D side gets `ENXIO` for its commands, a new open gets
`ENXIO`, and a later snapshot is taken. What G2a decided: fenced
commands (`EXECBUFFER`, both transfers) are not waited for, as in Linux;
each answer advances the completed fence, and a buffer is released
(`RESOURCE_UNREF`) only after the fences naming it completed, because the
host may answer an unfenced command before an earlier fenced one. Commands
that make or drop host state (context and resource creation, backing,
attach, detach, unref) are waited for without signals, so the driver
always knows what the host holds; only `GET_CAPS` (the renderer's load)
and `WAIT` are interruptible. A create the host refused is unreffed
anyway (the host keeps the record of a create its renderer failed). A
full ring waits for room. Each command, with its payload, is one block
and so one descriptor (`kwgpu_submit()` asserts it is one physical range).
The capsets' information is read again at the first `GETPARAM` or
`GET_CAPS` after a restore. A mapping keeps the object, not the buffer:
after `GEM_CLOSE` the pages stay mapped and the host no longer has them.
*Settled (G2b):* `scripts/test-kwgpu-mesa.sh` passes with Mesa 26.2.2
and FreeBSD's libdrm, unpatched, from the local repository of
`scripts/mkpkgcache.sh` (FreeBSD's packages; the install takes about
320 s on the page). With no `GALLIUM_DRIVER`, `eglinfo -B -p
surfaceless` names virgl on
SwiftShader's WebGL2 (`eglinfo -B` without `-p` also walks platforms the
image has no server for and ends with no status; it is logged, not
checked); `tests/gl/glread.c` draws and reads back its colours on virgl and
fails when told to expect another; with the node removed `eglinfo` names
llvmpipe. On a kernel without the node's PCI identity (below) the
identity and virgl checks fail and `eglinfo` names llvmpipe (the
must-fail run). The ioctls glread makes, from truss: `PCIOCGETCONF` 4 on
`/dev/pci`, and on the node `VERSION` 6, `GETPARAM` 7, `GET_CAP` 1,
`GET_CAPS` 2, `RESOURCE_CREATE` 2, `MAP` 2, `EXECBUFFER` 3, `TRANSFER_TO_HOST` 1, `TRANSFER_FROM_HOST` 1,
`WAIT` 2, `GEM_CLOSE` 2. One fails, as it must: the Gallium loader's
native-context probe asks `GET_CAPS` for capset 6
(`VIRTGPU_DRM_CAPSET_DRM`) and gets `EINVAL`; virgl's own `GET_CAPS` of
capset 2 succeeds, so Mesa runs on the version-2 caps. While glread holds
its context the driver has 1064960 bytes (1040 KiB) wired in 2 buffers;
Mesa's command buffer is at most 266240 bytes. Both are far inside the
limits above, which stay as they are. A snapshot while glread holds its
context is refused naming virtio-gpu; after it exits one is taken with
nothing wired.

What follows from it:

- **Nothing is held when no file is open.** The driver has no
  framebuffer, no scanout, no console and no context of its own, and it
  sends no 2D command, so the host's device is empty whenever no guest
  program has the node or a dmabuf open. The snapshot rule below rests on
  this.
- **Mesa is the stock package.** The loader takes the driver name from
  `VERSION`; `GETPARAM` answers 3D yes, capset fix yes, blob, host-visible
  memory, cross-device and `CONTEXT_INIT` no, so Mesa stays on the nine
  ioctls. Ioctl numbers come from libdrm's own `drm.h` and
  `virtgpu_drm.h` (MIT; copied into the driver), encoded by FreeBSD's
  `_IOW`/`_IOWR`, which is what a Mesa built on FreeBSD issues.
- **libdrm finds the node as it finds a virtio-gpu on a VM.** On FreeBSD
  `xf86drm.c` takes every DRM node for a PCI device, as drm-kmod's are:
  from the node's devfs name (`drm/N`; drm-kmod links `dri/renderD128` and
  the like to it) it reads drm-kmod's `hw.dri.M.busid` (`M` is `N` less
  128 for a render node; `pci:%04x:%02x:%02x.%u`), then asks `/dev/pci`
  (`PCIOCGETCONF`, one pattern naming that domain, bus, slot and function)
  for the vendor, device, subsystem and revision ids. `drmGetDevice2`,
  `drmGetDevices2` and `drmGetDeviceFromDevId` drop a node where any of
  that fails; EGL's device list and its Wayland platform (which finds the
  node from the compositor's `dev_t`) go through them, and Mesa's loader
  picks `virtio_gpu` from 0x1af4:0x1050 (`pci_id_driver_map.h`; without
  ids it takes the `VERSION` name, the same driver). No sysctl alone can
  stand in, since libdrm asks `/dev/pci` too, so the driver gives the node
  the identity QEMU's virtio-gpu-pci has (`sys/wasm/dev/kwgpu/kwgpu_pci.c`):
  the node is `/dev/drm/128` with the link `/dev/dri/renderD128`,
  `hw.dri.0.busid` is `pci:0000:00:01.0`, and a `/dev/pci` (root:wheel
  0644, as pci(4)'s) answers `PCIOCGETCONF` with pci(4)'s semantics for
  that one device: vendor 0x1af4, device 0x1050, subsystem 0x1af4:0x1100,
  revision 1, class display/other (0x0380); `pciconf -l` lists it as
  `kwgpu0@pci0:0:1:0`. Every other ioctl is `ENOTTY`: there is no
  configuration space, BAR or VPD to read, and libdrm asks for none.
  (pci(4) refuses a pattern list as long as its device list, so on one
  device it would refuse libdrm's one pattern; ours takes up to 16.)
  Venus takes a PCI virtio-gpu with these ids as it took the platform
  device, and declines the node (no `CONTEXT_INIT`). FreeBSD's libdrm
  package works unpatched; Mesa's surfaceless EGL needs nothing else
  (G2b).
- **Our package repository.** *Decision (owner):* a package we patch
  comes from a small pkg repository of ours served beside the page, which
  the image configures with a higher priority than FreeBSD's; a guest
  takes it from there and everything else from FreeBSD's mirrors. It
  holds xwayland-satellite with `distro/patches/xwayland-satellite` (the
  X client path above). pkg resolves a dependency by version, not by
  repository priority (the priority decides only a named `pkg install`),
  so ours is one port epoch above FreeBSD's and outranks every later
  FreeBSD release at FreeBSD's epoch; its port revision is FreeBSD's
  plus `REV` in `mksatellite.sh`, raised when our patches change so that
  `pkg upgrade` takes the new build (`0.8.3_1` becomes `0.8.3_2,1`);
  `scripts/test-pkgrepo-pref.sh`, run by `mkpkgrepo.sh`, checks that a
  dependent package takes ours over a stand-in for FreeBSD's next
  release. Either way the repository wins for every name its catalog
  lists, so its catalog lists only our builds and is signed with a key of
  ours whose public half is in the image (pkg checks it as it checks
  FreeBSD's); the guest trusts it no further than the page that served
  its kernel. `scripts/mksatellite.sh` builds xwayland-satellite on the
  build host with the host's Rust (std for aarch64 built by
  `-Z build-std`, crates as the port's `Cargo.lock` pins them), links it
  against the world's sysroot and FreeBSD's aarch64 X libraries, and
  repacks the official package with it, one port epoch up and annotated
  `kw-xwayland-satellite`; its needed libraries are the official one's
  plus `libxcb-xfixes` (the patch's request). *Built:*
  `scripts/mkpkgrepo.sh` fetches FreeBSD's xwayland-satellite on the
  build host, `mksatellite.sh` rebuilds it, and `pkg repo --hash` signs
  the catalog with our RSA key (the private half on the owner's machine
  at `PKG_SIGNING_KEY`, default `~/.config/freebsd-unkernel/pkg-signing.key`,
  mode 0600, outside git; it reaches the build host only as `pkg repo`'s
  stdin). The public half is `/usr/share/keys/unkernel/pkg.pub` and the
  entry `/etc/pkg/unkernel.conf` (priority 10, `signature_type: pubkey`,
  url `https://freebsd.deglitch.com/pkg/${ABI}`), both on the read-only
  root, so each deploy's image carries the current ones; the guest
  reaches the site through the relay (port 443 to public addresses). A
  user turns it off with `unkernel: { enabled: no }` in
  `/usr/local/etc/pkg/repos/unkernel.conf`. The build host's pkg reads
  the result through that entry before it is taken, and
  `scripts/pkgrepo-verify.ts` checks it again before `deploy-pages.sh`
  publishes it at `pkg/FreeBSD:16:aarch64/` (both archives' signatures,
  xwayland-satellite alone, ours, the one package file and nothing else);
  the package's file name carries its hash, so the previous deploy's
  package stays beside it for one deploy as the other files do. pkg
  itself refuses a catalog altered after signing (`pkg update` drops the
  repository and still exits 0) and a package altered at the same size
  (its checksum).
- **Guests with our former libdrm.** Some guests have libdrm from our
  repository: FreeBSD's rebuilt with a patch that took a node without a
  `pci:` bus id for a platform device, `2.4.134,2`, one port epoch above
  FreeBSD's and annotated `kwgpu-libdrm`. Such a guest keeps it, since
  `pkg upgrade` never takes a lower version.
  It still works (its patch takes the node's `pci:` bus id for PCI, and
  then asks what FreeBSD's does), but it never takes FreeBSD's updates,
  and a later Mesa may need symbols it lacks. `rc.d/kwnotice` says so on
  the console and in the motd at each cold boot while the installed
  libdrm carries that annotation, with the way back, `pkg install -f -r
  FreeBSD-ports libdrm` (the local package database only: no network, no
  reinstall; a resumed session runs no rc; `kwnotice_enable=NO` silences
  it). The boot does not reinstall it itself: that needs the network,
  which an offline boot lacks, FreeBSD's catalog, which takes minutes to
  read on the page, and pkg's lock, which the user's own pkg may hold. A
  desktop-image guest whose package list is still the old image's gets
  the new image's database (FreeBSD's libdrm) through `rc.d/kwdata`; one
  with packages of its own keeps the old database and gets the notice.
  All of this is in `scripts/test-kwgpu-mesa.sh`.
- **Kernel memory is flat (§3.3)**, so a command, its reply and a
  buffer's page list are each one contiguous `malloc(9)` block and one
  descriptor; the 256-entry control queue never needs a long chain.
  An `OBJT_PHYS` object returned from `d_mmap_single` maps under kwemu
  (G2a).
- **The snapshot point (§3.12)** waits for the control queue to be empty
  as it waits for kwblk, so a command in flight delays a snapshot instead
  of failing it; the host's refusal of a request in progress stays behind
  that. At the restore event the driver drops its capset cache; the host
  restores the transport's state, and there is nothing else to restore
  because nothing was held. A device the restoring host lacks, or has
  without a negotiated feature, is gone: commands (and G2's opens) fail
  with `ENXIO` and the busy rule skips it.
- **One CPU.** The driver's state is under one mutex, dropped while an
  ioctl sleeps for a reply. Under SMP (Phase 5) the imports are called as
  the other drivers' are; nothing here adds a rule.

**Failure and refusals.** A handle, offset or descriptor that names
nothing is `ENOENT` or `EINVAL` (`EBADF` for a descriptor); a blob,
`CONTEXT_INIT`, flink or fence-descriptor request is `EINVAL` or
`ENODEV`, so Mesa takes its other path; a limit reached is `ENOMEM`;
`WAIT` with `NOWAIT` on a busy buffer is `EBUSY`. Sleeps for a reply are
interruptible where nothing is lost by leaving (`WAIT`, `GET_CAPS`): the
command belongs to the driver and is freed when the answer comes, so a
killed process leaves nothing behind. Commands that make or drop host
state are waited for without signals (the host answers them during the
notification), so the driver always knows what the host holds. A device
the host has stopped (it stops one on a malformed ring) answers nothing
more: the first such command fails with `ETIMEDOUT` after 30 s and marks
the device stopped; later commands fail with `EIO` at once, new opens are
refused, and buffers whose release was not answered stay wired until
reboot, which is the price of never freeing a page the host may still
write; an id the host may hold is never reused.

**Security.** The node is a new ioctl surface between guest users and the
kernel, and a new command path from the guest to the page.

- *Kernel.* Every guest-supplied number is checked before use: handles
  against the file's table, `MAP` offsets against it too, transfer boxes,
  levels and offsets against the buffer's dimensions and size with
  overflow-checked arithmetic (strides are left to the host, which bounds
  each row it copies against the backing), `EXECBUFFER`'s size and
  buffer-list length against fixed bounds before anything is allocated or copied in, `GET_CAPS` sizes
  against the cached capset. Resource and context ids are allocated by
  the kernel and never taken from user space. Buffer pages are zeroed
  when allocated and are not reused until the host has released them, so
  no user reads another's old pixels or kernel memory through one.
- *Between guest users.* A file sees only its own handles; another
  user's buffer is reachable only through a dmabuf descriptor that was
  passed to it. The command stream is opaque to the kernel, as it is to
  Linux's driver: that a context reaches only resources attached to it is
  virglrenderer's check, not ours. The node is `root:video` 0660, so the
  guest's daemons (`nobody`, `www`) cannot reach it; the image's desktop
  user is root.
- *The host.* The guest is untrusted, root and kernel included, so the
  kernel's checks protect the guest and nothing else: **the host must
  withstand any ring contents and any command stream**. It is unkernel's
  code and bears that today for Linux guests: `virtio.ts` bounds every
  ring and buffer address against guest memory, virglrenderer parses the
  stream inside its own wasm memory, and what reaches the browser is
  WebGL2 calls, the same surface any web page has. What a guest can do
  with it is use the tab's GPU memory and time and lose the tab its WebGL
  context; that hurts this tab only.

**Memory.** A buffer's pages are wired guest memory for the buffer's
life; the host keeps the texture, not a second copy in the guest. The
driver counts them in one total with a ceiling (`hw.kwgpu.wired_max`,
default a quarter of the machine's memory, *provisional* until G3's
numbers) and refuses a buffer larger than 64 MiB (4096 by 4096 at four
bytes) or one that would pass the ceiling. A size of zero is one page, as
in Linux, so the ceiling bounds the number of buffers and of host
resources as well, and no separate count is kept. The limits bind root
too. A mapping keeps a released buffer's pages (as ordinary unmanaged
memory, outside the total) until it is unmapped, bounded by the process's
address-space limit as anonymous memory is. `dev.kwgpu.0` shows the
total, the buffers and the open files, and
the System panel's memory line counts the pages as wired.

**The relay.** With the node present `rc.d/wlandr` adds `--dmabuf
virtgpu:/dev/dri/renderD128` beside `--buffers copy`: `wl_shm` clients
are copied as before, and a GL client's `wl_buffer` is a dmabuf that the
relay names instead of reading. Per buffer it calls `PRIME_FD_TO_HANDLE`,
`VIRTGPU_RESOURCE_INFO` for the resource id it sends in the commit, and
`GEM_CLOSE` when nothing names the handle; with `--no-fence-wait`, as
unkernel's guest starts it, it does not poll the dmabuf before a commit.
It opens the node at the first import and closes it with the last handle.
On FreeBSD the two DRM files that W1b compiled out are turned on, their
numbers built by the OS layer's encoder: the two `_IOWR` ioctls are the
same numbers as on Linux, `GEM_CLOSE` is `_IOW` and is 0x80086409 where
Linux has 0x40086409, the relay's check of `VERSION`'s driver name holds
as it is, and the device number it gives clients is FreeBSD's `makedev()`
of the node's `st_rdev`. As on Linux an import creates the relay's file's
host context, which never submits; the relay closes the node with its
last handle, ending the context, so a snapshot is refused only while a GL
window's buffer is held, as unkernel's rule for any context has it.

*Settled (G3):* the GL case of `scripts/test-display.sh`
(`tests/display-gl-browser.mjs`) passes: `glmark2-es2-wayland -s
320x240 -b build:duration=10` (glmark2 2023.01, Mesa 26.2.2 on
SwiftShader's WebGL2) shows in a wland window with its picture, all 2836
of its commits name a resource and the link carries 182 bytes per
commit; it scores **284 fps on virgl**. With the relay restarted without
`--dmabuf` the same run falls back to llvmpipe in `wl_shm` buffers:
**6 fps**, no commit names a resource, and each commit carries about
19 KiB (the copy backend's changed rows of a 300 KiB frame, LZ4
compressed). virpipe was not measured. glmark2 dlopens `libEGL.so.1`,
and neither its package nor mesa-libs depends on libglvnd, which has
it: the test and the motd name libglvnd beside mesa-dri.

**The page.** `createKernelOn(platform, { gpu: true, gl: true })`: `gpu`
offers the device, `gl` gives it the renderer and also serves the vtest
port (below). The renderer (`virgl.mjs` and `virgl.wasm`, about 480 kB,
built by unkernel's `gl/wasm/build.sh` and deployed beside the page) is
fetched and started on the guest's first `GET_CAPS` and not before, so a
visit that runs no GL program fetches nothing and pays nothing. wland
gets `vm.gl.gpu.image(id)` as its resolver for commits that name a
resource, so a GL frame goes from the renderer's texture to the Display
canvas without passing through the guest. Settings gains one switch,
"GPU acceleration", read at boot and on by default, as unkernel.dev's
guest GL (owner's decision): `?gpu=0` or `?gpu=1` sets it for one load
(a saved session of the other setting is then deleted, as with
`?net=0`). Until the user sets the switch it follows the saved session,
so a session saved under another default resumes (and keeps that
setting while it is saved again); Apply in Settings stores the box as
shown unless it shows the default unchanged. Off means neither option is passed and the guest has no node. As on
unkernel.dev (`glBlocker()`), a page whose thread has no
`OffscreenCanvas` or `WebGL2RenderingContext` cannot have it: the box is
unticked and disabled with the reason as its tooltip, as the Vulkan box
is without `navigator.gpu`, and the saved choice is kept
(`session.ts` `gpuBlocker()`, `gpuOn()`). The renderer is built by `scripts/mkvirgl.sh`
and ships in a directory named by its hash (`gl-<hash>/`, named in
build.json with the unkernel commit it was built from). A lost WebGL
context ends the GL programs that used it; the next one loads a new
renderer, as on unkernel.dev.

**Snapshots.** As unkernel.dev: the host refuses a snapshot while the
device holds any resource or any context that has submitted commands,
and the page does not work around it (no `GSK_RENDERER=cairo`). So:

- a machine that never used GL, or whose GL programs have all exited,
  saves as before; a snapshot resumes only on a machine with the same GPU
  setting (a saved session records it; one of the other setting is
  deleted, as for memory and the network). The instant boot artifact is
  made with the default machine, GPU acceleration on (`mkinstant.ts`
  boots it under Node with kwgpu's 3D side and a renderer that cannot
  load; it fails if the boot asks for one), so a default first load
  starts from it and fetches the renderer only at its first GL use; a
  first load with the setting off boots cold (`instant.ts`
  `instantFits()`), as does one whose browser gives no WebGL2 context
  (the page probes as the SDK does at a cold boot, whose device then has
  no 3D side). One artifact is shipped: a second, for the setting
  off, would double the deploy's instant download for a minority choice;
- **any open GL client blocks saving**, and GTK 4 draws with GL by
  default, so every GTK 4 window does. Pause and the closing question say
  "close the GL apps first" in place of offering the save; the hidden-tab
  auto-suspend retries within its limits (§3.12) and then leaves the
  machine running, which on a phone means a discarded tab loses the
  session, as it does for any machine that cannot be saved;
- after a restore the first GL use loads the renderer again.

**The fallback, and the first proof.** Mesa's `virpipe` reaches the same
renderer with no kernel driver: `GALLIUM_DRIVER=virpipe
LIBGL_ALWAYS_SOFTWARE=1`, a unix socket `/tmp/.virgl_test`, and a
forwarder to host port 1019 (`unkernel/gl/bridge/vtest-bridge.c`, built
for FreeBSD with our `AF_VSOCK`; the host is told not to start Linux's,
`gl: { forwarder: false }`, and `rc.d/kwgl` runs ours when the page
passed `kw.gl=1`). Frames come
back by readback into `wl_shm`, so it is slower and copies, but it works
with `kwgpu` absent. *Decision:* it is built first, as G0, because it
proves the unknown that the driver cannot fix (FreeBSD's Mesa 26.2
against unkernel's virglrenderer, which was tested with Mesa 25.0) before
any kernel code is written; afterwards it stays as the path for a kernel
without the driver and for comparing the two. If G0 fails, the fault is
in the renderer's capsets or patches and is fixed in unkernel before G1.

**Vulkan** is not offered through this device: Venus needs blob
resources, `CONTEXT_INIT` and host-visible memory, and the host's virtio
contract has no shared region at all. unkernel's own answer is `kwvk`, a
user-space Vulkan driver that speaks to WebGPU over vsock port 1018; it
needs no kernel work and is §3.14.

#### Security

The guest is untrusted, root and the relay included, so **every byte on
port 1023 is hostile input to the page**, whoever sent it; the rule above
on who may dial protects guest users from each other, not the page.

- wland's own security section is about its HTTP server (loopback only, an
  `Origin` check, no authentication, "whoever holds the session holds the
  desktop"). None of that server runs here; its warning carries over as:
  whoever holds the link sees what is typed and pasted into the Display
  tab.
- **Parsing.** The stream and the Wayland messages are decoded by the
  compositor in wasm: a memory error there stays in its linear memory.
  The page's own code around it treats titles and app ids as text.
- **What an app can do to the page:** draw anything inside the Display
  panel and nowhere else (so page dialogs never appear inside it); get
  keys and the pointer while its window has focus in the selected Display
  tab; replace the page's clipboard text within 5 s of the visitor's key
  or click there; read the clipboard at a paste gesture; ask for pointer
  lock or fullscreen, which the browser grants only on a gesture and Esc
  ends; use the page's memory and CPU with many or large windows, which
  hurts only this tab, on its own origin. wland reads the clipboard on
  focus if the origin holds `clipboard-read`; the page never asks for that
  permission.
- **kwshm (W4)** gives the host page lists of guest memory: the driver
  exports only shm objects the caller holds open, pins them, and
  `/dev/kwshm` is root's.
- **The GPU (part G)** adds an ioctl surface in the kernel and a command
  stream to the page's renderer; its rules are in part G, *Security*.

#### Alternatives

- **kwfb and kwinput (fbdev, Xorg with scfb): deferred, part F.** About
  700 kernel lines (a lazy fbd-style cdev, three evdev devices) plus a
  canvas and key map in the page, for less than Wayland gives: Xorg's
  FreeBSD console code probably needs vt(4), which would take the console
  from `kwcons` and keep the framebuffer attached from boot, and SDL2 on
  FreeBSD has no fbdev backend. Built only for a named program that needs
  `/dev/fb0`, after a spike of Xorg without vt.
- **drm-kmod's virtio-gpu over LinuxKPI: rejected** for part G. drm-kmod
  master (DRM 6.14) has no virtio-gpu driver; the only port is the open
  pull request freebsd/drm-kmod#517 (Linux's driver on a new LinuxKPI
  virtio layer, about 9800 lines, bound to `virtio_pci` only). Using it
  means linking a module tree and LinuxKPI statically, teaching LinuxKPI's
  arch lists about wasm, clearing both trees of function-pointer casts
  that trap as indirect calls (§3.7), and avoiding each `vmap()` of
  scattered pages, which our pmap cannot do (§3.3): about 1 MB of wasm
  against under 100 kB, for KMS, `card0` and sync files, none of which a
  guest whose compositor is in the page uses. FreeBSD's in-tree `vtgpu` is a
  vt(4) scanout with no 3D and no user interface, and a scanout held for
  the system's life would block every snapshot.
- **Rejected:** the Linux `wlandr` under the linuxulator (not ported, and
  no AF_VSOCK there); a compositor in the guest (sway, cage), which needs
  DRM and libinput and repeats what wland does.

#### Implementation order

Each part is one reviewed commit (in the fork for W1a to W1c) with its
exit test.

| Part | Content | Exit test | Must fail or differ |
| --- | --- | --- | --- |
| W0 | `tests/wltest.c`, `tests/wlprereq-host.ts` | `test-wlprereq.sh`: the table above | its right column |
| W1a | fork: `os.zig` and `os/linux.zig`, every file through it | upstream's `zig build test` on Linux; a check that `std.os.linux` appears only under `os/` | the check fails on upstream's tree |
| W1b | `os/freebsd.zig`, the pipe writer, the X launcher, DRM compiled out; the cross-build job | cross builds for both FreeBSD targets; `zig build test` on the build host (FreeBSD/amd64); the aarch64 binary prints `--version` in the guest | the vsock address test fails without `svm_len`; the stalled-reader test fails with a plain `write` |
| W1c | the HTTP server and the fixture app on FreeBSD; release targets | wland's headless end-to-end test on the build host | a fixture that draws another colour fails the pixel check |
| W1d | `mkdistro.sh` builds and installs the relay; `rc.d/wlandr`; kwtty's environment | `test-wlandr.sh` (Node, `wland/headless` on a vsock listener): the fixture app's window arrives with its pixels; with no listener the app is refused and the relay logs `no engine on link vsock:2:1023 (ConnectionRefused)` | `nobody` cannot reach the relay's socket |
| W2a | `web/src/wayland.ts`, the Display tab, keyboard | `test-display.sh` (Playwright, `/Volumes/Optaine/fbsd-unkernel/pw`): `foot` shows in the tab; typed text reaches it (a file it writes, read by `vm.exec`); after the prefix and `1` typing reaches the terminal | with the listener off (`?wayland=0`) there is no tab and `foot` exits refused |
| W2b | clipboard, scale, phone width | `wl-copy` text is on the page's clipboard after a key; a paste reaches `wl-paste`; at device scale 2 the canvas has twice the pixels; at 390 px the window fills the panel | a copy while a terminal tab is selected leaves the page's clipboard alone |
| W2c | snapshots: dialog texts, the notice | `test-session.sh` grows a case: save with `foot` open, resume: its process is gone, the relay runs, a new `foot` shows; `test-instant.sh` with the relay in the artifact | with the link named in `keep` the old process stays and no window comes back |
| W3 | `gtk3-demo`, xeyes through satellite, chocolate-doom with freedoom; the numbers | `test-wlapps.sh`: each window's title appears and Doom's title screen matches; frames, bytes and CPU recorded here | xeyes with `DISPLAY` unset fails to start |
| W4a | `sys/wasm/dev/kwshm` (wired pages of the shm object, the five imports, IRQ 7), if W3 asks | `test-kwshm.sh`: the host reads a guest pattern in place; restore forgets exports | a descriptor that is not shm is refused; `nobody` cannot open the device |
| W4b | the relay's `--buffers kwshm` on FreeBSD; the page's `handleSource` | `test-display.sh` in both modes | link bytes per frame fall from the frame's size to its messages' |
| G0 | virpipe, no kernel code: `vtest-bridge` for FreeBSD and its `rc.d` script, `tests/gl/glread.c` (draws known colours offscreen, reads them back), the page built with the renderer | `test-virpipe.sh` (headless Chromium, software WebGL2): with `GALLIUM_DRIVER=virpipe`, `EGL_PLATFORM=surfaceless eglinfo -B` names virgl and `glread` passes; the renderer is requested at that first use | before it no `virgl.wasm` request was made; with the forwarder stopped `eglinfo` does not name virgl; `glread` told to expect another colour fails |
| G1 | `kwvirtio`; `kwgpu` attach only (features, config, capset info) | `test-kwvirtio.sh`: the boot log has `kwgpu0` on `kwvirtio0` with `VERSION_1` and `VIRGL` negotiated, `num_capsets` 2, capset 1 (version 1, 308 bytes) and 2 (version 2, 1408 bytes); the renderer was not fetched; a save and restore with the device attached passes and the restored kernel reads the config again | with `gpu` and no `gl` `VIRGL` is not offered and `kwgpu` does not attach; without `gpu` there is no `kwvirtio0` |
| G2 | the render node: buffers, contexts, `mmap`, fences, limits; `tests/kwgputest.c`; the node's PCI identity (`kwgpu_pci.c`, checked by `test-kwgpu-mesa.sh`) | `test-kwgpu.sh`: surfaceless `eglinfo -B` names virgl with no `GALLIUM_DRIVER`; `glread` passes; `kwgputest` gets the stated errno for each bad handle, offset, box, size and over-limit request; after the last close the host's device has no resource and no context, the wired total is back at its start and a snapshot is accepted | `nobody` cannot open the node; a snapshot taken while `glread` holds its context is refused and names virtio-gpu; with the node removed `eglinfo` names llvmpipe and the name check fails |
| G3 | dmabuf files and the two PRIME ioctls; the fork's `--dmabuf virtgpu` on FreeBSD; `rc.d/wlandr`; the page's resolver | `test-display.sh`, GL case: a short `glmark2-es2-wayland` scene shows in a wland window with the expected picture; the page counts commits that name a resource, and link bytes per frame are the messages'; frames per second recorded here beside llvmpipe's and virpipe's | without `--dmabuf` the same run sends each frame's bytes over the link; `PRIME_FD_TO_HANDLE` of a memfd is refused; importing one dmabuf twice returns one handle |
| G4 | the Settings switch, the Pause and closing texts, GTK 4 | `test-session.sh` cases: with `gtk4-demo` open a save is refused and the page says to close the GL apps; after it exits the save is accepted; after the resume a new `gtk4-demo` draws through virgl; a hidden tab with it open retries, gives up and the machine runs on; a machine that ran no GL program saves and never requested the renderer | the same `gtk4-demo` run with `GSK_RENDERER=cairo` (in the test only) is saved while open, so the refusal is the GPU's; with the switch off there is no node |

Part G comes after W3 and does not wait for W4. G0 to G2 need only vsock
and the page; G3 needs the relay in the guest (W1d) and the Display tab
(W2a); G4 needs W2c's dialogs and W3's apps. kwshm (W4) stays a question
about `wl_shm` clients only.

### 3.14 Vulkan: unkernel's kwvk over vsock

**The construction is unkernel's** (`unkernel/.agents/vk.md`,
`unkernel/vk/PROTOCOL.md`), with nothing in the kernel:

```
app -> vulkan-loader (FreeBSD's package) -> /usr/lib/kw/libvulkan_kw.so
    -> AF_VSOCK, host CID 2, port 1018, one stream per VkInstance
    -> VkHost (unkernel js/core/vk.ts) -> VkRenderer on the page's WebGPU
    -> SPIR-V to WGSL: kwvk-naga.wasm
```

It does not use virtio-gpu or part G's render node (the owner's "no
Vulkan through virtio-gpu"), and works with GPU acceleration off.

**Reused as it is:** the ICD's source (`unkernel/vk/icd`, GPL), the host
side, the translator and the protocol. The ICD needs one change for
FreeBSD, in unkernel under `__FreeBSD__` (the Linux build is unchanged):
the vsock address is `<sys/vm_sockets.h>`'s, with `svm_len`.
`memfd_create`, `MSG_NOSIGNAL`, `SOCK_CLOEXEC`, `dlopen` (in libc) and
the Wayland, xcb and Xlib sonames it `dlopen`s are FreeBSD's too.

**In the guest, as in unkernel's base:** the image carries the ICD,
built by `scripts/mkdistro.sh` with the world's compiler and unkernel's
flags against the Vulkan headers unkernel pins (`vk/pins.sh`), and its
manifest at the loader's default path, `/usr/share/vulkan/icd.d/kw_icd.json`
(FreeBSD's vulkan-loader falls back to `/usr/local/share:/usr/share`;
`/usr/local` is the writable layer, so the image's copy stays outside
it). Programs need the loader, `pkg install vulkan-loader` (unkernel's
Debian guests need `libvulkan1`). A `kwvk` package in our signed
repository (§3.13, part G, as xwayland-satellite is) was the alternative: it costs a
package build per ICD change and an install step, and buys nothing while
the image is rebuilt with each deploy. The owner may still choose it.

**The page.** A "Vulkan" setting beside GPU acceleration, on by default
as unkernel's Guest Vulkan option is (`?vk=0` or `?vk=1` for one load),
boots with `createKernel({ vk: true })`; a browser without
`navigator.gpu` gets the box disabled with the reason. Nothing loads
before the guest's first VkInstance: the renderer's modules are chunks of
the page's build, and `kwvk-naga.wasm` is built by `scripts/mkvirgl.sh`
with the GL renderer, served by the development server and deployed in
the same `gl-<hash>/` directory (one unkernel commit, checked by
`deploy-pages.sh`, carried over like the rest). Unlike unkernel's page
there is no adapter probe at boot: a browser with `navigator.gpu` and no
adapter fails at the first VkInstance (`vm.vk` failed, the program gets
an error).

**Snapshots, as unkernel's:** they hold no renderer state and are not
refused (nothing of Vulkan lives in the kernel, unlike part G's
resources). The page does not keep port 1018's sockets, so a restore
resets them (§3.10): a program that was using Vulkan gets errors and
ends, and the next one connects to a new renderer. Sessions record
nothing of it.

**Security.** The ICD is guest code; the renderer (unkernel's
`vk-host.ts`, `vk-exec.ts`) takes every message as untrusted and is the
trust boundary, as on unkernel.dev. The kernel adds nothing: kwvsock
connects only to CID 2. A hostile guest can do what any page using
WebGPU can: lose its device, or with long-running shaders or large
allocations reset the browser's GPU process, which loses other tabs'
GPU contexts too. Guest code reads the visitor's adapter description
(the ICD's `deviceName`), as any page reads `adapter.info`, and can send
it out through the network relay.

**Test:** `scripts/test-kwvk.sh` (vulkaninfo names kwvk, unkernel's
vk-compute passes, a Pause during a Vulkan program; `VK=0`: no kwvk
device).

**Windows, as unkernel's** (`unkernel/.agents/vk.md`, Presentation): the
ICD's WSI is VK_KHR_wayland_surface, VK_KHR_xcb_surface and
VK_KHR_xlib_surface, with libwayland-client, libxcb and libX11-xcb
`dlopen`ed from the packages. On Wayland a swapchain image reaches the
Display tab by external buffer: rc.d/wlandr starts the relay with
`--external-buffers` where `wlandr --version` lists it, the page gives
wland unkernel's `gpuSource()` with `vm.vk` (wayland.ts), so wland
offers `wland_external_buffer_manager_v1`, the ICD names each image by
(its connection's random token << 32) | its random export id (another
client has to guess all 64 bits to show it), and the page resolves
a commit with `vm.vk.externalImage()`, a GPU-to-GPU copy on the Vulkan
device; no pixel crosses the link. Where any part is missing (the
Vulkan setting off, the renderer's canvas probe failed, another
compositor, `KWVK_EXTERNAL=0`) the ICD reads each frame back into a
wl_shm buffer, copied over the link as any client's. X11 clients
(through xwayland-satellite) always present by readback (XPutImage).

**Test:** `scripts/test-vkcube.sh`: `vkcube --wsi wayland` on the Display
tab by external buffers and with `KWVK_EXTERNAL=0` by readback, each a
turning cube, frames per second logged; `vkcube --wsi xcb` runs its
frames.

**Open:** GTK4 on Vulkan (`GSK_RENDERER=vulkan gtk4-demo`; gtk4 is not
in the package cache, so not yet run) and the adapter probe. Until GTK4
is tested, an app on its Vulkan renderer (GTK 4.16's default) may draw
nothing; `GSK_RENDERER=gl` or the setting off are the workarounds
(TODO.md). The external ids' only secret is the connection's 32-bit
token (TODO.md).

---

### 3.15 Desktop image

An optional second root image, `desktop`, boots with the Wayland and X
stack and Mesa installed, so `foot`, `xeyes` and GL/Vulkan programs run
without the minutes-long `pkg install` the motd gives and without its
~2.6 GB on the data disk. `minimal` stays the default and keeps the
instant boot. The model is unkernel's Linux page, which offers two images
(Alpine, Debian) under one overlay root; the design deviates only where
FreeBSD forces it.

- **Choice on the page.** As unkernel: `?distro=minimal|desktop` for one
  load and a Distro pair of radios in Settings (`#opt-distro-<name>`),
  saved with the other settings and applied at the next boot; an unknown
  name, or an image the site does not have, boots `minimal` with a warning
  line. Until the visitor chooses an image (no `?distro=`, no choice in
  Settings) the image follows the saved session, as GPU acceleration does
  (section 3.13): a session paused on `?distro=desktop` resumes on a plain
  load, and with no session the image is Minimal. The images come from
  `build.json`'s `distros` (`web/src/distro.ts`): a URL is accepted only
  as a file beside the page or a file at the top of this deploy's Blob
  store, whose origin the build fixes in the page (`FBSD_IMAGE_STORE`,
  from `BLOB_BASE_URL` in `scripts/local.env`; the store's token never
  reaches the page; `scripts/test-desktop-browser.sh` names its second
  local origin the same way), so a `build.json` naming any other store
  boots Minimal; and its size goes to the disk (unkernel's
  `HttpBaseOptions.size`), since Blob does not let the page read
  Content-Range. A site without the list offers Minimal only. Trust:
  `build.json` is the site's own; the image is read lazily and no block is
  checked against its SHA-256 (a per-chunk hash list would do it,
  TODO.md); its content-hashed name, which the deploy never overwrites or
  deletes, on Blob's TLS endpoint (and whoever holds the store's token) is
  what holds it to the deploy's bytes, and the image runs as root over the
  whole data disk. The note under each radio gives its size and says that
  Desktop is fetched only as programs read it, boots cold and keeps its
  changes apart (`/data/distros/desktop`) on the same data disk. A saved
  session records its image (`web/src/session.ts`), so a session saved on
  the other image than the one a choice or `?distro=` boots is not resumed
  and the boot is cold, as for the memory, network and GPU. It also
  records the image's URLs and size (`rootRecord()` in `distro.ts`), so a
  deploy that rebuilt the image does not lose it: the page resumes on the
  image the session ran on, pinned on read as `build.json`'s entries are,
  unless the server answers 404 or 410 for it (an image beside the page is
  carried one deploy; one on Blob stays until it is deleted). Only then
  is the session deleted, with a note naming both images by hash. The next
  cold boot takes the deploy's image. A deploy with another kernel still
  loses the session (the snapshot is the kernel's memory); keeping builds
  by hash (section 3.18) would lift that too. Instant boot
  stays minimal-only (`instantFits()`): it applies only to a data disk
  that does not exist yet, and a visitor who picks Desktop nearly always
  has one from the default boot.
- **Layout.** The writable layer of section 3.5: `/etc`, `/usr/local` and
  `/var` are unions over the image, so the packages baked into
  `/usr/local` and their database in `/var/db/pkg` show through, and the
  desktop image's upper is `/data/distros/desktop/`. An image change is
  handled as section 3.5 says (the database dropped when the user's
  package list still equals the old image's, else a `pkg upgrade` note).
  The build installs from repositories named as the guest's are
  (`FreeBSD-ports`, and `unkernel` for our xwayland-satellite), so
  `pkg upgrade` under CONSERVATIVE_UPGRADE keeps it from ours. The image's
  `/usr/local/etc/pkg.conf` sets AUTOCLEAN, so kwdata leaves it in the lower.
- **Packages.** `pkg dejavu foot xwayland-satellite mesa-dri libglvnd
  vulkan-loader mesa-demos vulkan-tools xeyes` (FreeBSD's libdrm comes
  with Mesa): 136 packages, 2651 MiB installed, of which llvm19 is 1790
  MiB (888 MiB
  static libraries; Mesa needs only `libLLVM.so.19.1`, 111 MiB). FreeBSD's
  port does not split llvm19 as Debian does; the image ships it whole,
  since reads are lazy, the database stays truthful and `pkg check -s`
  clean.
- **Build.** `scripts/mkpkgcache.sh` pins the package set (the list in
  `distro/desktop/packages`). `scripts/mkdistro.sh desktop` builds
  minimal, then `scripts/mkdesktop.sh` boots it under Node (as unkernel's
  `vm-run.ts`) with a blank data disk, the pinned repository and ours as
  tarfs disks and a blank stream disk, and runs `pkg install` offline (our
  catalog's signature checked against the image's key). The guest checks
  that nothing changed in its `/etc` and `/var` but what is baked and the
  boot's own state, checkpoints the database's write-ahead log, and writes
  the baked set as one tar stream to the stream disk: `/usr/local`,
  `/var/db/pkg` without the build's repository catalogs, the packages'
  directories in `/var`, fontconfig's cache, the account files
  (`master.passwd`, `passwd`, `group`, their databases and `shells`; no
  other `/etc` file, so no identity) and `kw-packages` (sorted `pkg query
  '%n-%v'`). Installing in the guest is forced by FreeBSD: `pkg -r` on the
  amd64 host cannot run the aarch64 post-install scripts and triggers
  (fc-cache, glib schemas, ldconfig hints).
- **Build host boundary.** Everything the guest produces is untrusted
  input to root on the build host. Nothing from its console reaches a host
  command: the build's success is the emulator's exit status (power-off),
  and the host identifies the minimal image by comparing its own
  `minimal.uzip` with the one the guest ran. The host never mounts a
  guest-written file system; it only extracts the stream with bsdtar
  (`scripts/desktop-unpack.sh`): a tar only (the ustar magic), without
  `-P`, so libarchive refuses absolute names, `..` and writes through
  symlinks, with numeric owners and no file flags, ACLs or extended
  attributes, first into an empty directory that must then hold only the
  baked set (by path and type: no device nodes, no symlink for an account
  file or `kw-packages`, no file over 4 GiB, no entry for the directory
  itself or the ones above the set), and only then over a copy of the
  minimal tree, after which it writes `kw-distro` and `kw-image`
  (`desktop-` and a hash of the tree). Both trees live in a directory only
  root can enter, since the stream sets owners and modes (the packages'
  setuid programs among them).
  `scripts/test-desktop-unpack.sh` feeds that extraction crafted streams;
  `scripts/test-desktop.sh` checks the image.
- **Size and build time** (spike S2: 136 packages, mesa 26.2.2, llvm19
  19.1.7): 3548 MB of UFS (`makefs -b 10%`) and 778 MB as uzip (zstd -9,
  64 KiB clusters), under the 1 GB at which the build would prune llvm19's
  static libraries, headers and programs or Mesa be built without llvm
  (TODO.md). `mkdesktop.sh` takes 412 s after the minimal build: 223 s for
  the guest's boot, install and stream, 189 s on the build host (the stream's
  transfer, the extraction, the tree's hash, makefs, mkuzip and the
  image's transfer back).
  Larger clusters make a smaller image but buy Desktop no time, so it
  keeps 64 KiB (Minimal's instant boot restores a snapshot and reads
  little of its image). Measured 2026-12-03 as the warm set below (local server,
  `test-desktop-browser.sh FOOT_ONLY=1`, each image with its own warm
  set, mean of two runs), with `AFTER_FOOT='eglinfo -B'` for reads
  beyond the warm set (Mesa and LLVM): 64, 128 and 256 KiB clusters make
  a 742, 710 and 676 MiB image and a 49.8, 49.5 and 49.2 MiB warm set;
  boot to a foot window took 16.9, 17.5 and 17.5 s at 100 ms per request
  and 17.3, 17.5 and 17.8 s at 150 ms; eglinfo then took 17.7, 18.0 and
  20.0 s at 100 ms and 23.2, 23.4 and 25.8 s at 150 ms (127, 124 and 138
  requests, 77, 72 and 76 MiB). A lazy read costs a request per 256 KiB
  chunk whatever the cluster, so the requests, not the bytes saved, set
  the time.
- **Hosting.** The image is over the 100 MB per-file limit of GitHub
  Pages, so it is published elsewhere, in 64 MiB parts named by the whole
  image's hash, the part size and their index
  (`desktop-<sha16>-<size>-<i>.part`: a part's name names its bytes), each
  uploaded only when its name is new and never deleted by a deploy (a
  running tab keeps its image), and `build.json` gets a `distros` list
  (`{ name, url, size, sha256, image }`; minimal's entry is the Pages
  file; desktop's has `parts`, each `{ url, size }`, for `url`, their
  sizes summing to `size`). The page reads the parts as one disk
  (unkernel's `HttpBaseOptions.parts`: no request spans two parts or
  reaches past one's size), and pins every part's URL as it does an
  image's. Why parts: Blob's CDN caches no object over 512 MB. Measured
  2026-12-03, the 742 MiB image as one object answered every Range read
  with `x-vercel-cache: MISS`, 200-300 ms to the first byte (Minimal on
  Pages: about 45 ms), and a 100 MB object of the same bytes `HIT` on
  every read, about 100 ms. A cold Desktop boot to a foot window makes
  about 141 requests, one after another, so against a local server that
  adds 250 ms per request (one object) it took 46.8 s, and 26.5 s at
  100 ms (the parts). The rest is the warm set: `scripts/mkwarm.sh` (run
  by `mkdesktop.sh`) boots the image under Node on a blank data disk,
  runs the browser test's first visit (`pkg info foot`, then what foot
  reads with a display: `foot --version` for its binary and libraries,
  its font through fontconfig, the keymap through `xkbcli
  compile-keymap`; there is no display or GPU under Node), and records
  the 256 KiB chunks read until then, as `[offset, length]` ranges in
  the order first read, at most 64 MiB (`distro/desktop.warm`, bound to
  the image by its SHA-256);
  `deploy-pages.sh` puts them in desktop's entry as `prefetch`, and the
  page passes them to the disk on a cold boot (a restore has its caches
  back; unkernel's list `HttpBaseOptions.prefetch`:
  every chunk claimed at once, fetched in pieces of up to 4 MiB, 4 in
  flight, a piece a read waits for moved first). The page drops a list
  with a range outside the image or over 64 MiB counted in whole chunks
  (`web/src/distro.ts` `warm()`), so build.json cannot make it fetch more.
  Measured 2026-12-03 (local server, `test-desktop-browser.sh
  FOOT_ONLY=1`): the warm set is 50 ranges, 49.8 MiB; boot to a foot
  window went from 26.0 s, 141 requests, 61.0 MB at 100 ms per request
  and 31.3 s, 141, 61.0 MB at 150 ms to 17.3 s, 56 requests, 50.0 MB at
  either, with one lazy chunk outside the set: what is left is the
  boot's own time. Minimal needs none: its instant boot restores a
  snapshot.
  64 MiB is under the 100 MB measured to cache and a multiple of the
  disk's 256 KiB chunk. A page that knows no `parts` finds no `url` in
  desktop's entry and offers Minimal only, and a session paused on the
  single object boots cold (the disk's identity is its URLs). The store is Vercel Blob (public store
  `freebsd-unkernel`; its base URL is in the git-ignored
  `scripts/local.env`, and the upload token alone in
  `~/.config/freebsd-unkernel/blob-token`, mode 0600, outside the tree
  like the package signing key; `deploy/blob/env.ts` reads both and
  refuses a token file that group or others can read, or another user
  owns, and a token left in `local.env`, which about ten scripts source,
  so the token is in no argument list, environment, `sh -x` trace, log or
  page). `deploy-pages.sh` publishes each part with it: present when a
  one-byte Range read through the public URL gives the part's size
  (Blob's HEAD carries no Content-Length) and then checked with Range
  reads of a few slices and of the end (`bytes=N-`) against its bytes of
  the local file, else uploaded and read back whole, its SHA-256
  compared (also when the upload is refused as already there, which a
  probe at an edge that has not learned of a new object yet causes).
  The deploy refuses a desktop image
  built on another minimal image than the one it publishes:
  `mkdistro.sh` writes `minimal.id` (the image id and the uzip's SHA-256)
  and `mkdesktop.sh` `desktop.id` (the same and its base, the minimal
  image's id), and the deploy compares the base with the minimal image's
  id (its `kw-image`, a hash of the tree, so a rebuild of the same tree
  keeps it). `DESKTOP=0` deploys without the desktop image, for speed;
  `scripts/test-blob.sh` runs the upload path against the store with a
  small object under `test/`. The image carries FreeBSD's official
  packages, GPL ones among them, whose corresponding source is the public
  ports tree and its distfiles, and our xwayland-satellite, whose source
  is the port's distfile and the crates its `Cargo.lock` pins, with
  `distro/patches/xwayland-satellite` (`scripts/mksatellite.sh`).
  Blob answers `Range: bytes=N-M` and
  `bytes=N-` with 206 and the right bytes, cross-origin and without a
  preflight (Range is CORS-safelisted; its OPTIONS answers 405, so the
  page sends no other header), with `Access-Control-Allow-Origin: *` and
  a CDN cache (`max-age=31536000`). It exposes no response headers, so
  the page reads neither Content-Range nor ETag: `HttpBase.open()` takes
  the image's size from `build.json` instead of the first response's
  Content-Range, and the content-hashed URL stands in for the ETag as the
  image's identity (an unkernel change: an optional `size` that skips
  the Content-Range check). If Blob ever stops answering this way, a
  caching proxy that adds the headers (as unkernel's mirror does) serves
  the same file.

### 3.16 Sound: kwsnd

`sys/wasm/dev/kwsnd` is a sound(4) hardware-channel driver (pcm0,
`/dev/dsp`, `/dev/sndstat`) on the host interface of unkernel's Linux
kwsnd (`sound/drivers/kwsnd.c`; the host is `js/core/sound.ts`, Web Audio
on the page through `js/web/audio.ts`). sound(4)'s feeders and virtual
channels do the format, rate and mixing work, so the driver offers what
the host takes: U8 and S16_LE, mono or stereo, 8000-48000 Hz, in one ring
of up to 64 KiB.

- `wasm_driver_sound_init()` answers once, at attach: < 0 for no host
  audio, else the host's preferred rate (shown in `/dev/sndstat` with
  `hw.snd.verbose=1`) and `KWSND_INIT_CAPTURE` when the host has a capture
  source, which adds a record channel.
- A start sends open, prepare (rate, channels, ALSA format 1 = U8, 2 =
  S16_LE) and start; a stop or abort sends stop and close. sound(4) has no
  driver hook for a program's open or close, so the host sees a stream
  per run of the hardware channel (with virtual channels, from the first
  program that plays to the last that stops).
- A callout every 2 to 10 ms (the block time, clamped) on the host's
  monotonic clock moves the frames the elapsed time is worth to
  `wasm_driver_sound_write()` (the host copies them during the call) or
  from `wasm_driver_sound_read()` (silence for what the host did not
  have), as Linux's hrtimer does. A late tick moves three ticks' worth at
  most (15 ms when ticks are shorter than 5 ms) and never a whole ring.
  sound(4) keeps the ring full ahead of the pointer, with silence when a
  program is late, so the host always gets the stream's real frames in
  order. `chn_intr()` runs only when the pointer crosses a block: sound(4)
  counts a wakeup with no block moved as a stall, and a drain gives up
  after a few.
- Unlike Linux's, the device attaches without host audio too and plays
  into nowhere on the same clock (as snd_dummy(4) does), so `/dev/dsp`
  is always there: SDL, OpenAL and the rest find a device on every boot
  and the image names no audio driver for them.
- The page always offers the sound card (no setting; unkernel's page has
  it on by default), and its output starts at the first click or key
  while the guest plays (the browser's autoplay rule, handled by
  `js/web/audio.ts`), and closes with the kernel. A restore needs the
  snapshot's devices, so the page gives it the sound card exactly when the
  snapshot has one (`devices.sound`): a session saved before the sound
  card resumes without one until a cold boot.

Test: `scripts/test-kwsnd.sh` (`tests/kwsnd-host.ts`): `cat` to `/dev/dsp`
reaches the host byte for byte at 48000 Hz S16_LE stereo with virtual
channels off, and through them at 8000 Hz U8 mono (sound, then silence),
at the guest's pace;
without host audio `/dev/dsp` still drains on the clock.

### 3.17 Files to and from the host: Transfers

The page puts host files into the guest as unkernel's page does
(`web/src/drop.ts`, `upload.ts`, `transfers.ts` there): files dropped
anywhere on the page, pasted, or picked with Send files... in the
Transfers panel land in `~/Downloads` of kwtty's default user (root on
FreeBSD, the user the terminals run as: `/root/Downloads`, on the data
disk). `web/src/upload.ts` is unkernel's `upload.ts` with FreeBSD's
`stat(1)` and `link(1)`: each file is streamed to `/bin/sh` on kwtty's
pipes (never whole in page memory), written to a hidden temporary file,
checked for its size, and hard-linked to its name, or "name (2).ext" up to
999 where that is taken, so nothing is replaced and a reader never sees a
partial file. `link(1)` is `link(2)`: a name the guest took with a symbolic
link or a directory is neither followed nor entered. Names lose `/` and
control characters ("../../etc/passwd" becomes ".._.._etc_passwd") and are
cut to 200 bytes. A file larger than the free space is refused before its
bytes are sent; a failed or cancelled upload removes its temporary file
(on SIGHUP, which Cancel sends), and the files of uploads cut short by the
machine stopping are removed before a kernel's first upload (no upload
outlives its kernel: pipe sessions are not detachable). A file system
without hard links fails the upload. Folders are not copied. Names also
lose the bidirectional controls (U+061C, U+200E, U+200F, U+202A to U+202E,
U+2066 to U+2069), so a shown name reads as it is. A paste is
files only when its text is just their names (macOS adds them); text that
comes with a picture of itself (a spreadsheet's copy) stays text.

`web/src/transfers.ts` keeps the record (in memory, the last 20 finished)
and shows it in the Transfers panel (top bar; Now with a bar, the rate and
Cancel, Recent with where each went and errors in red, Clear, Send
files...); its button shows the share done while one runs, then a tick or
`!` until the panel is opened, and a notice says where files went. A drop
on a Wayland app's surface is wland's (section 3.13: the page makes the
bridge with `createDndBridge()`, its container answering for the apps'
surfaces only, the same test `transfers.ts` makes). Every other drop is
cancelled, so the browser never opens a dropped file over the running
machine. What the guest prints (the path, an error) is shown as text only.
Unlike unkernel's page, a drop on a terminal does not go to its shell's
directory (that needs the shell's cwd, which unkernel reads from `/proc`),
and the panel has no clipboard section (TODO.md).

The other way, the guest's `download FILE...` saves each file on the
computer the page runs on, through a host command, as unkernel's page has
its `open` and `xdg-open`:

- **Host commands.** unkernel's (`js/core/commands.ts`, `vm.addCommand()`)
  are used as they are: a guest process that runs NAME is kwcmd, which
  connects to host port 1020 and relays its arguments, stdio and exit
  status in kwtty's frames. kwcmd is unkernel's `guest/src/kwcmd.c` ported
  as kwtty is (`guest/kwcmd/kwcmd.c`, the changes under `__FreeBSD__`);
  `mkdistro.sh` builds it the same way and installs it as
  `/usr/bin/kwbox`, the path where the SDK runs `kwbox cmd sync NAME...`
  as root through kwtty, and the port's kwbox has only that `cmd` tool.
  Its links are in `/var/run/kw/bin` (FreeBSD has no `/run`, and the root
  is read-only; sync uses them only as root's own directories), first on
  the PATH of kwtty's sessions (`kwtty.c`), of
  logins (the image's `login.conf` default class) and of root's
  `.profile`, which sets its own. The page adds its commands once user
  space runs (`web/src/main.ts`): `kw-download`, `open` and `xdg-open`.
  Port 1020 takes any local user (TODO.md, vsock), so no command does
  anything without the user's click.
- **Questions.** What a guest's command asks for waits in one question
  over the terminals (`web/src/ask.ts`, `#ask`): one at a time in the
  order asked, the guest's words as text only, gone when its guest process
  is (Ctrl-C, the kernel stopping), answered by a click only; its buttons
  wait 600 ms, so a double click does not answer the next one too.
- **download.** `distro/usr/bin/download` runs `kwbox cmd run kw-download
  NAME SIZE < FILE` for each readable regular file (NAME its last
  component; no PATH needed), and exits 1 if any was not saved. The page's
  `kw-download` (`web/src/download.ts`) takes one file at a time (the
  others wait with their stdin unread), refuses a SIZE over 256 MiB at
  once, reads stdin into a Blob a MiB at a time (without SIZE, from a
  pipe, up to 256 MiB), checks that it got SIZE bytes, then asks "Save
  this file from the guest (SIZE)?" with NAME on its own line. Save hands the Blob (`application/octet-stream`) to the
  browser as a download named NAME in that click, and the command exits
  0; Discard, Cancel in the panel or the guest process ending drop it, and
  it exits 1 with a line on stderr. NAME is made a plain name as an
  upload's is (no `/`, control or bidirectional characters, at most 200
  bytes); the browser sanitizes it further and picks where it goes. The
  Transfers panel lists it in Now (its bytes, then waiting for Save) and in
  Recent (saved, discarded, or the error in red).
- **open.** unkernel's `web/src/open.ts`, without its preview: an http or
  https URL opens in a new tab (noopener, noreferrer) once the user clicks
  Open tab; the guest's own address is refused, as this page has no
  preview of the guest's servers.

The test is `scripts/test-transfers.sh`.

### 3.18 Sharing a machine by link

A signed-in user turns the running machine into a link. Whoever opens the
link gets that machine: its data disk, its processes and its terminal
tabs, continuing from where it was saved, in a place of its own that never
touches the opener's own machine. Graphical windows are not carried
(*Out of scope*).

The numbers and service facts cited as "research N" are item N of
`/Volumes/Optaine/fbsd-unkernel/design/share-research.md` (vendor
documentation read 2026-12-03). What that file does not cover, and
everything about Cloudflare R2, is marked provisional and listed under
*Provisional values* with the test that settles it.

The design is four constructions; the rest follows from them.

1. **A share is a Pause whose record travels.** Pause already produces
   everything a resume needs: the encoded snapshot and its description
   (section 3.12, *save and resume*), on a data disk the host sealed. A
   share uploads that record and the data disk's blocks. Opening one is
   instant boot's restore (section 3.12): a disk made from shipped blocks,
   `adoptDisks`, `kwfirstrun`, the reseed. No second save or restore path
   exists.
2. **A build is a directory named by its hash, and a share runs in it.** A
   snapshot resumes only on the kernel that took it, and the page's
   JavaScript, the renderer and the root image belong to that kernel as
   much. Every deploy publishes its whole tree to the public store as
   `builds/<build>/`; the site serves any kept tree at `/b/<build>/`. A
   share names its build and opens there, on the bytes that saved it. No
   rule about compatibility between a page and an older kernel is needed,
   and no old Vercel deployment is.
3. **Opened shares live on another origin.** A share is kernel memory
   chosen by a stranger, run by a page that may be years old. It opens on
   a second host name of the same Vercel project, the *share host*. The
   browser keeps that origin's storage and cookies apart from the site's,
   so "an opened share cannot touch my machine or my account" is the
   same-origin policy and not a naming rule that every build must have
   got right.
4. **The server is a registry.** It knows who shared, how many bytes,
   which build and until when, and it signs short-lived URLs. The bundle
   is encrypted in the sharer's browser with a key that exists only in the
   link's fragment; the server, the bucket and the database never hold
   it.

**What exists today.** The page saves and resumes a machine in the
browser's own storage (`web/src/session.ts`, IndexedDB
`fbsd-unkernel:session`; the data disk in OPFS, `fbsd-kwdata`) and starts
first visits from the deploy's snapshot (`web/src/instant.ts`). It
restores a snapshot from those two sources only (section 3.12,
*Security*). The site is static, on GitHub Pages, without response
headers of its own; there is no server, no account and no way to move a
machine to another browser. unkernel's page has no sharing either, so
there is nothing to mirror beyond the snapshot machinery.

#### The bundle

A share is three encrypted objects, or object series, under `s/<id>/` in
a private R2 bucket. `<id>` is 128 random bits in base64url.

| Object | Plain content | Size |
| --- | --- | --- |
| `m` | the manifest, JSON | under 1 MiB |
| `k0`, `k1`, ... | gzip of the encoded snapshot (`encodeSnapshot()`) | 8 MiB for an idle machine (section 3.12: 69 MiB encoded) |
| `d0`, `d1`, ... | gzip of the data disk as kwsparse | the disk's non-zero blocks, compressed |

The data disk's base is a blank disk, so its kwsparse image
(`OpfsDisk.exportParts()`, `unkernel/js/core/opfs-disk.ts`: the blocks
that are not all zeros) is already the difference from the base. The root
image and the Desktop image are not in the bundle: the build names them.
The snapshot and the disk are separate streams so that a fresh boot
(below) fetches the manifest and the disk alone.

The manifest holds, all of it encrypted:

- `v` (the format, 1), the share's id, the time, the sharer's optional
  title;
- the pins: the build id, the kernel's fingerprint and SHA-256, the root
  image's name, SHA-256 and image id, the Desktop image's when the machine
  ran on it, the unkernel commit. The page that opens the share compares
  them with its own `build.json` and refuses a difference; the SDK's
  fingerprint check stays the last guard;
- the session's `SessionMeta` as Pause writes it: memory size, image,
  network, GPU, the terminal tabs' numbers and session ids, the tab shown,
  the console's last 64 KiB;
- for each of the two streams: plain length, compressed length, chunk
  count, and for the disk its size and block count.

**Terminals.** A tab comes back as it does after Pause: the page attaches
to its kwtty session and kwtty replays that session's last 64 KiB; the
console shows its saved screen. The page's own scroll buffer beyond that
is not in a saved record and is not in a share.

**Encryption.** The key `K` is 32 random bytes. HKDF-SHA-256 with the
share's id as salt derives one AES-256-GCM key per stream (`m`, `k`,
`d`). A stream is cut into chunks of 1 MiB of plain bytes; chunk `i` is
sealed with the nonce `i` (96 bits, big-endian) and one byte of
associated data that is 1 on the stream's last chunk and 0 otherwise. A
part is 64 sealed chunks, 64 MiB and 1 KiB, the last part shorter. A key
seals one export only, so a nonce never meets two plaintexts: a part's
sealed bytes are kept until its upload succeeds and a retry sends the
same bytes; an export that starts over makes a new id and key.

The reader takes the chunk counts from the manifest and so knows each
chunk's index and which is last. A chunk moved, dropped, repeated, cut
off or taken from another share fails its tag; bytes after the last chunk
are refused. Nothing is usable before its stream's last chunk has
verified: the disk's header is marked complete and the session record
written only then. No whole-file hash is added: the tags already bind
every byte to the key.

Chunks are far smaller than parts because WebCrypto seals a buffer whole:
the reader decrypts a part as its bytes arrive and holds one chunk. Parts
are 64 MiB, as the Desktop image's are, so a failed transfer repeats
little and uploads run three at a time. Both sizes are in the manifest.
Range is not needed: a part is read whole. A part whose download breaks
is asked for again from the chunk reached (`Range: bytes=N-`); an answer
without the range is read from its start and skipped to there.

**The link** is `https://<share host>/s/<id>#<K in base64url>`. Browsers
do not send the fragment and carry it across the redirect below. Both
hosts send `Referrer-Policy: no-referrer` and load no third-party
script.

#### Builds: a share runs on the build that saved it

**The build id** is the first 16 hex digits of a SHA-256 over the sorted
`sha256 path` lines of the build's tree. The tree is `index.html` and
the files `build.json` lists as `shipped` (`scripts/pages-carry.ts`),
without the package repository under `pkg/`, which belongs to the site
and not to a build. `build.json` is part of the tree but not of the
hash: the deploy writes the id into it as `build`, with `previous`, the
id of the build it replaces. The tree can be served from any path: the
page resolves every file against its own URL (`web/src/main.ts`
`images()`; vite's `base: "./"`).

**The store.** The deploy uploads the tree as `builds/<build>/...` to the
public Vercel Blob store that holds the Desktop image, with a variant of
`deploy/blob/publish.ts` and the token handling of `deploy/blob/env.ts`.
A tree is 70 MB (kernel 5, root image 53, shipped snapshot 8, page and
renderer 4), so a hundred kept builds cost under 0.20 USD a month
(research 4) and no file is shared between trees: removing a build is
removing a prefix. Blob and not R2 for three reasons: the publisher, the
token rules and the page's pin on this store (`FBSD_IMAGE_STORE`) exist;
the Desktop parts that a build names are there, so one cleanup walks one
store; and a public R2 bucket needs a domain in a Cloudflare zone
(believed; not in the research) and a second write credential on the
Mac. What R2 would save is transfer, and
a kept build's transfer is small beside a bundle's. Names are content
hashes, so a later move of this store to R2, with the Desktop image, is a
change of one base URL.

**The path.** On the share host `/b/<build>/<path>` is a rewrite to
`<store>/builds/<build>/<path>`, and `/b/<build>/` to its `index.html`.
The browser sees one origin, so the page, its module workers
(`new Worker(new URL(...), import.meta.url)` in `unkernel/js/web/`) and
the renderer that loads `virgl.wasm` from beside itself work unchanged.
That is why old bundles are served under a path and not from `blob:`
URLs: a module worker's relative imports and a file found "beside
itself" do not resolve from a `blob:` URL, and a `blob:` page would run
the old code in the origin of whatever page made it. *Provisional:* that
Vercel's headers, Range and cache hold through a rewrite to Blob (part
S0); if not, each deploy carries the kept trees as static files under
`b/<build>/`, as `pages-carry.ts` carries the previous deploy today.

**Which builds are kept.** A share is created only on the site's current
or previous build (the function reads both from its own `build.json`);
any other tab is told to reload. `deploy/blob/prune.ts` deletes a
`builds/<id>/` prefix only when `<id>` is neither of those two, is not in
`GET /api/builds/live` (the builds with a share that has not expired) and
was published more than a day ago; it deletes a Desktop part only when no
kept tree's `build.json` names it; and it deletes nothing when it cannot
fetch the list. Creation and pruning cannot race: the builds that accept
new shares are always kept. This is the cleanup TODO.md asks for under
*Blob store*, with the live shares added to its roots.

**When the build is gone.** `GET /s/<id>` on the share host looks the
share up and redirects to `/b/<build>/?share=<id>`. When the build is
retired (below) or its `build.json` no longer answers from the store, it
redirects to the current build with `&fresh=1`, and the share opens as a
**fresh boot of the current build on the shared data disk**: the files,
`/etc`, the installed packages, no running programs, no terminals, under
a notice that stays ("Opened without its running programs: the build that
saved this machine is no longer served"). A data disk meeting a newer
image is what every returning visitor's does after a deploy (section
3.5). The current page reads an older bundle's manifest and disk stream
for this; that is the one place a newer page reads an older format, and
`v` is there for it.

**Retiring a build.** Setting `build.retired_at` (in the database
console) sends every share on that build down the fresh path and lets
prune remove it. It is the answer to a security bug found in an old page
or kernel, and the reason a share that never expires does not oblige the
site to serve a known-bad build for ever.

**Failure mode.** A never-expiring share keeps 70 MB in the store for as
long as it lives. A tree deleted by mistake, or a store lost, costs its
shares their running programs, not their files.

**Source.** A kept build keeps distributing its kernel, so its source
commits must stay public for as long: the deploy's check (below) also
requires a tag `site-<build>` on the kernel, unkernel and wland commits
in their public repositories, so a later rebase of a branch cannot
orphan them.

#### The share host

The Vercel project has two domains: the site (`freebsd.deglitch.com`,
unchanged, so every visitor's data disk and saved session stay where they
are) and the share host. They serve the same deployment and differ by
routing: the share host answers `/` (the list of opened shares), `/s/`,
`/b/`, `/api/share/v1/` and the privacy page, and nothing else; the site
answers everything but `/s/` and `/b/`, which it redirects. Sign-in, its
cookie and the sharer's API exist on the site only.

The page learns which machine it runs from one value: `?share=<id>`
gives the *profile* `<id>`, and every stored name derives from it (data
disk `fbsd-kwdata-s-<id>`, its Web Lock, the session database
`fbsd-unkernel:session:<id>`, a record in `fbsd-unkernel:profiles`). No
profile is the visitor's own machine, with the names it has today. A
page on the share host without a profile goes to the list instead of
booting, so the site's default names are never created there.

What the split costs: a second host name, which the relay must accept
(below); a machine on the share host cannot be shared onward, since there
is no sign-in there; and *Keep as my machine* downloads the link again
instead of renaming a directory. What it buys is under *Security*.
Shares opened in one browser still share the share host's origin with
each other; one host name per build would separate those too, at the
price of wildcard DNS and certificates, and is not done.

The share host is `freebsd-vms.deglitch.com`. It has its own origin, so
storage (OPFS, IndexedDB) and host-only cookies stay apart from the
site's, but it is same-site with `freebsd.deglitch.com`: `SameSite=Lax`
does not keep the session cookie off its requests, and a page on it can
set cookies for all of `deglitch.com`. Three rules close that, and each
is a test in S3: the session cookie is host-only with the `__Host-`
prefix (a cookie set for the parent domain cannot shadow it); every
state-changing route checks `Origin`; and nothing on `deglitch.com`
relies on a domain-wide cookie. A domain outside `deglitch.com` would
not depend on these rules; the owner chose the shorter name.

#### Sharing

The top bar's Share button exists on the site, on a deployed build, in
the tab that holds the data disk.

1. **The dialog** shows the account (or "Sign in with GitHub / Google"),
   the usage ("2 of 5 shares, 1.2 of 5 GiB"), an estimate of the size, a
   title field, the expiry (1 day, 7 days, 30 days, Never; 30 days
   chosen) and the warning, which is not collapsible: the link carries
   the whole machine: its memory, with anything typed into it (passwords,
   tokens, keys an agent holds), the whole data disk with its ssh keys,
   histories and the remains of deleted files not yet overwritten;
   anyone with the link can read and run it; deleting the share stops new
   opens and does not recall copies; open windows are not carried.
2. **Sign-in** runs in a popup, since a redirect would unload the
   machine. The opener cannot be reached under COOP, so the popup's last
   page says "done" on a `BroadcastChannel` and closes. Where the popup
   is blocked the dialog offers Pause and a redirect; the machine resumes
   on return.
3. **Create.** `POST /api/shares` reserves a slot and returns the id, or
   refuses (five shares, the store's cap, a stale build) before anything
   is paused.
4. **Pause.** The page calls `vm.snapshot({ commit, hold })` as Pause
   does, with Pause's refusals (a stopped process, an open GL
   application) and its commit: the session record is written first, so
   a tab that dies during a share resumes as a paused machine. The
   ten-minute limit of a hold does not run during a share.
5. **Export and upload.** With the kernel held and the disk sealed, the
   page streams the snapshot, then `exportParts()` of the disk, through
   gzip (`CompressionStream`) and the sealing above into parts. For each
   part it asks `POST /api/shares/<id>/parts` with the part's exact size
   and PUTs it to the URL returned, three in flight, each tried three
   times. The manifest goes last. `POST .../complete` makes the share
   ready.
6. **The link** is shown with Copy, and the machine continues by itself.
   The key is kept in the browser's `localStorage` beside the id, so My
   shares can show the link again in this browser; elsewhere it shows the
   share without its link.

Cancel, an upload that fails or a refused Pause deletes the share and
lets the machine go on, as a failed Pause does. A tab closed mid-upload
leaves a pending share, which counts against the quota until My shares
or the daily job removes it; nobody can open it.

**My shares** (in the dialog) lists each share with its title as this
browser knows it, size, date, expiry and state, with Copy link and
Delete. There is no delete secret: the account that made a share is the
one authority over it, and a second secret would be one more thing to
leak.

#### Opening

1. `https://<share host>/s/<id>#K` redirects to the share's build, or to
   the current one for a fresh boot. The fragment follows.
2. That page finds no profile `<id>` and asks `GET /api/share/v1/<id>`
   for the signed URLs. It fetches and decrypts the manifest, checks the
   pins, and shows the **preview card**: title, when it was saved, image
   and memory, number of terminals, bytes to download and bytes of
   storage needed, the expiry; that it was saved by someone else, runs
   apart from the visitor's own machine, starts running its programs at
   once, and has its network off until connected. Every string from the
   manifest is shown as text. A link without its key, or with a wrong
   one, fails here with "The link is incomplete". The buttons are Open,
   Keep as my machine and Cancel.
3. **Open** checks `navigator.storage.estimate()` against the bytes
   needed and refuses with both numbers when they do not fit. Then it
   reads the disk parts, one ahead, through decryption and
   `DecompressionStream` into a kwsparse stream that formats the
   profile's OPFS disk in the data worker; then the snapshot parts into
   a Blob. The declared lengths bound what is written: a stream that
   inflates past its manifest's length is dropped. The profile's record
   is written last. A profile cut off before that is erased at the next
   visit and the download starts again.
4. **Restore**, as instant boot: `createKernelOn({ restore, adoptDisks:
   true, ... })` with the memory, image and devices the manifest names,
   on the root image of this build and the disk just made (a new disk has
   write generation 0, which `adoptDisks` requires). The kernel reseeds
   as on every restore. The page shows the saved console screen, holds
   input and runs `/usr/libexec/kwfirstrun`, then attaches the tabs and
   removes the fragment from the address bar.
5. **kwfirstrun** gains two steps, harmless where there is nothing to
   do: it removes saved entropy files, and when `/etc/ssh/ssh_host_*`
   exist it replaces them (`ssh-keygen -A`) and restarts a running sshd.
   The sharer and every other opener hold the old host keys; after this
   step nobody else holds this machine's. The disk carries no marker as
   the instant template does: the profile's record has `firstrun:
   pending` until kwfirstrun exits 0, and while it is pending the page
   runs kwfirstrun after any start of that profile, with input and the
   network held.
6. **The network** device is there when the snapshot had one, as a
   restore requires, but the page gives it a relay that is held: every
   connection fails as it does when the relay is unreachable. The top bar
   says "Network off" with Connect; Connect releases it for this
   profile from then on. An opened link therefore cannot report that it
   was opened, or use the relay, before a click.
7. From the guest's first write the profile is an ordinary machine on
   the share host: Pause and resume on its own record, on its build
   while that is served, cold on the current build afterwards. The top
   bar carries a "Shared machine" mark that guest output cannot cover.
   The share host's front page lists the profiles in this browser with
   their sizes, Open and Delete. Opening the same link again offers
   Continue or Start again from the link.

A restore the SDK refuses (not enough memory in this browser, a device
it lacks) offers the fresh boot on the disk already downloaded.

**Keep as my machine** makes the share the visitor's own machine on the
site. The share host cannot write the site's storage, so the button
navigates to `https://freebsd.deglitch.com/#keep=<id>.<K>`, and the
site's page, the current build, asks on its own card: what is replaced
(the visitor's data disk, its size, and a saved session), a box to tick,
and a button that waits 600 ms as `ask.ts` does. It needs the data
disk's lock. It then erases the disk, installs the bundle as the default
profile and restores it when the share's build is the current one, or
boots fresh on its disk otherwise, with kwfirstrun and the held network
as above. It starts from the link's state: changes made in a profile on
the share host are not carried, and both cards say so. Nothing happens
on the site without that confirmation, whoever made the link.

#### The server

Vercel Functions in `web/api/`, thin entries over handlers in
`web/server/` that take their database, bucket and clock as arguments so
the tests run them without Vercel. Requests are small JSON; no bundle
byte passes through a function (research 8).

| Route | Host | Who | Does |
| --- | --- | --- | --- |
| `/api/auth/*` | site | anyone | Better Auth's handler: GitHub and Google sign-in, session, sign-out, delete account |
| `GET /api/shares` | site | user | the user's shares and usage |
| `POST /api/shares` | site | user | `{ build, expiry, format }`: a pending share; returns its id |
| `POST /api/shares/<id>/parts` | site | owner | `{ stream, index, size }`: reserves `size`, returns a presigned PUT |
| `POST /api/shares/<id>/complete` | site | owner | checks the bucket against the reservations; ready |
| `DELETE /api/shares/<id>` | site | owner | deletes the objects, then the row |
| `GET /api/builds/live` | site | anyone | ids of builds with a live share, for prune |
| `GET /s/<id>` | share | anyone | redirect to the build, or to the current one with `fresh=1` |
| `GET /api/share/v1/<id>` | both | anyone | state, build, expiry, size, and presigned GETs for every object, valid 1 h |
| `GET /api/cron/expire` | site | Vercel Cron (`CRON_SECRET`) | the daily cleanup |

The open route is the one interface an old page uses against a newer
server, hence the version in its path; its answer only grows.

**Sign-in.** Better Auth (pinned; 1.7.29 at research 9) with the GitHub
and Google providers, `baseURL` the site, no other trusted origin, its
rate limiter on, on a `pg` Pool over Neon's pooled `DATABASE_URL`
(research 10, 13). Accounts link only when the provider vouches for the
e-mail address (research 11: the default; `trustedProviders` stays
empty). A sign-in that yields no verified address is refused and none is
made up, since a made-up address could collide with a real one. The
Google provider is configured only when its credentials are set, so the
site can run with GitHub alone while Google's verification is pending.

**Storage.** One private R2 bucket. The functions sign S3 requests
(SigV4) with a key scoped to that bucket and held only in Vercel's
environment: presigned PUT for `s/<id>/<stream><index>` with
`Content-Length` among the signed headers, so the object can only be the
size reserved; presigned GET valid one hour; list and delete from the
server. Signing is arithmetic, so the open route costs one database read.
The bucket's CORS rule allows GET and PUT from the two origins.

**Schema** (Neon Postgres, beside Better Auth's `user`, `session`,
`account` and `verification`; applied with `psql` from a committed
`schema.sql`, the connection string in a mode-0600 file outside the
tree, as the Blob token is kept):

```sql
create table build (
    id          text primary key,       -- 16 hex digits
    first_share timestamptz not null default now(),
    retired_at  timestamptz             -- set: its shares open fresh
);
create table share (
    id          text primary key,       -- 128 random bits, base64url
    user_id     text not null references "user"(id),
    build_id    text not null references build(id),
    format      int  not null,
    status      text not null check
                (status in ('pending', 'ready', 'deleting', 'removed')),
    snap_parts  int  not null default 0,
    disk_parts  int  not null default 0,
    bytes       bigint not null default 0,  -- reserved; stored once ready
    expiry      text not null check
                (expiry in ('1d', '7d', '30d', 'never')),
    created_at  timestamptz not null default now(),
    expires_at  timestamptz,            -- null: never, or still pending
    removed_why text
);
create index share_user on share (user_id);
create table share_block (user_id text primary key, why text not null);
create table setting (key text primary key, value text not null);
```

**Quota.** Each check runs in one transaction under
`pg_advisory_xact_lock` on the user. A user's live shares are the rows
that are pending, deleting, or ready and not expired. Create refuses a
sixth, a blocked user, a build that is not the site's current or
previous one, and a total over the store's cap. A part is accepted only
as the next index of its stream, at most 64 MiB and 1 KiB, and only
while the user's `bytes` over all live shares, plus this part, stay
within 5 GiB; it adds its size to `bytes`. Complete lists `s/<id>/` in
the bucket and requires exactly the objects reserved, their sizes
summing to `bytes`; anything else leaves the share pending and says
what differs. It sets `expires_at` from the expiry chosen. So the quota
counts bytes the bucket holds, and the signature keeps an upload from
exceeding its reservation in the first place. The store's cap (`setting`
`store_cap_bytes`, 1 TB to start) is checked at create only: it can be
overshot by what the shares being uploaded at that moment may still add,
5 GiB each.

**Cleanup.** The daily job marks ready shares past `expires_at` and
pending ones older than 24 h as deleting; deletes the objects and then
the row of every deleting share; deletes the objects of removed shares
and keeps their rows, so the link answers "removed"; and deletes any
object under `s/` older than a day whose id has no row. Each step can be
repeated, and a run that hits the function's time limit (research 8)
goes on the next day. The open route checks `expires_at` itself, so a
share closes on time whenever the job runs.

R2 lifecycle rules do not take this over. A rule deletes by prefix and
age, so expiry classes would go into object names and be kept in step
with `expires_at`; a rule cannot cover a Never share's abandoned upload,
a delete that failed half way or a takedown; and a wrong rule deletes
live data silently. The job is needed for those anyway and deletes cost
nothing, so the registry stays the only place that says when a share
ends.

**Takedown, blocking and switches** are rows changed in Neon's console,
with no admin route to defend: `status = 'removed'` closes a share at
its next open and the job (run by hand from Vercel's dashboard) deletes
its objects; a `share_block` row stops a user from creating; `setting`
rows `create` and `open` turn each off for everyone with a plain
message; `build.retired_at` retires a build.

#### The site on Vercel

The site is a Vercel project under the host name it had on GitHub Pages,
so the origin, and with it every visitor's stored machine, is the same.

- **Deploy.** `scripts/deploy-site.sh` is `deploy-pages.sh` with another
  last step. It keeps every check: the kernel, unkernel and wland
  commits public and their trees clean, with the `site-<build>` tags,
  the package repository verified, the instant artifact matched
  to the kernel and root, the Desktop image's base. It then computes the
  build id, publishes the tree to `builds/<build>/`, carries the previous
  build's files (`pages-carry.ts`, taking them from the store's
  `builds/<previous>/`), and runs `vercel build` and `vercel deploy
  --prebuilt --prod` on the Mac. The kernel is never built by Vercel.
- **Headers.** The generated `vercel.json` sets, on every path of both
  hosts, `Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Embedder-Policy: require-corp`, `Referrer-Policy:
  no-referrer`, `X-Content-Type-Options: nosniff` and `X-Frame-Options:
  DENY`; `build.json` and `index.html` are `no-cache` and hashed names
  immutable. It also holds the host-conditional routes, the `/b/`
  rewrite and the cron entry.
- **Cross-origin isolation** is what SharedArrayBuffer, and so SMP,
  needs; a static host that sets no response headers cannot give it. The
  development server sends both headers (`web/vite.config.ts`
  `isolation`), so the page is known to run isolated. What each
  cross-origin load needs:

  | Load | Under `require-corp` |
  | --- | --- |
  | Desktop parts from Blob | `fetch` in CORS mode; Blob answers `Access-Control-Allow-Origin: *` (section 3.15). No change |
  | bundle parts from R2 | CORS mode; the bucket's CORS rule names both origins, and answers the PUT's preflight |
  | the Wisp WebSocket | not subject to COEP; the relay checks `Origin` |
  | kernel, root, snapshot, `gl-<hash>/`, workers | same origin, beside the page or through `/b/`. A worker's script needs the COEP header on its own response, which "every path" gives |
  | sign-in popup | COOP cuts `window.opener`; the flow uses a `BroadcastChannel` |
  | account pictures | not loaded |

- **Relay.** `deploy/wisp` accepts the site's origin; it must accept the
  share host's too. The relay already takes a list (`WISP_ORIGINS`);
  `nginx.conf` compares with one string and becomes a `map` (the TODO.md
  item under *Wisp relay*).
- **Secrets.** `BETTER_AUTH_SECRET`, the two OAuth client secrets,
  `DATABASE_URL`, the R2 key and `CRON_SECRET` are Sensitive variables
  of the Production environment and exist nowhere else: not in the
  repository, `scripts/local.env`, an argument list or a log. The static
  tree is built on the Mac, which has none of them, so no page file can
  contain one. Preview deployments get no production credential.
  Deployment Protection keeps generated deployment URLs from being a
  second public origin of the API.
- **Privacy page.** `/privacy.html`, linked from the page's footer,
  which Google's verification requires of the home page (research 14).
  It says what is kept: the provider's account id, name and verified
  e-mail address; sessions with the address and browser they came from;
  for each share its owner, size, build and dates; bundles that the site
  cannot read; the hosts' request logs. It says how long, how to delete
  a share or the account (which deletes its shares), and where to report
  a share.

#### Abuse and budget

Only signed-in accounts create shares, so every bundle has an owner who
can be blocked, and the quota bounds what an account can store. The site
cannot inspect a bundle; a report must come with the link or its id, and
takedown is by id.

Downloads cost nothing on R2, which is why bundles are there: 10 TB of
opens a month would be over 500 USD on Blob (research 4: 0.05 USD per
GB). Storage is bounded by the store's cap. What an open costs on Vercel
is one function call, plus the kept build's files through the rewrite,
which the CDN caches. Vercel's WAF limits requests per address (research
7): sign-in routes, share creation and part requests, and the open
routes, each with a rule of its own. Spend Management on the project is
the last stop; the `create` and `open` switches are there to be used
before it pauses the whole site.

#### Failures

| Case | What happens |
| --- | --- |
| build retired or missing | fresh boot of the current build on the shared disk, with the notice |
| store at its cap; sharing switched off | Create is refused before Pause; the machine is untouched |
| Pause refused | as Pause: the reason is shown, the share deleted |
| a part's upload fails three times; Cancel | the share is deleted, the machine continues |
| tab closed during an upload | the machine is a paused session; the pending share goes after 24 h or by Delete |
| server, database or bucket down | sharer: as a failed upload. Opener: an error and Retry; a partial profile is erased |
| link expired, deleted or removed | a page that says which; a profile already in this browser still opens from the list |
| key missing or wrong | "The link is incomplete", before any download |
| not enough storage | refused before the download with both numbers; a quota error part way erases the partial profile. The visitor's own machine is on another origin |
| tab closed during a download | the next visit starts the download again |
| restore refused | fresh boot on the downloaded disk is offered |
| kwfirstrun fails | input and network stay held; the page says so and runs it again at the next start |

#### Security

**What is protected:** the opener's own machine (data disk, saved
session) and account; the opener's browser and address; the sharer's
bundle from everyone without the link; the site's budget.

**A hostile share.** The sharer chooses every byte of kernel memory and
disk, and holds the key, so encryption protects nothing here.

- Section 3.12 lets the page restore a snapshot from its own storage or
  the deploy only. A share is a third, untrusted source, and that
  section's rule becomes: the host withstands any snapshot.
  `decodeSnapshot()`, each device's restore, the kwsparse reader and the
  manifest parser take hostile input; part S2 reviews them as such and
  adds a test that feeds them damaged input. Lengths are bounded by the
  manifest and the manifest by fixed limits (memory at most the largest
  setting, the disk at most the data disk's size).
- After the restore the guest is hostile, which the host's imports
  already assume of any guest. What each reaches: *open a URL* and
  *download a file* act only on a click in a question that shows the
  guest's words as text (section 3.17); the *relay* is held until
  Connect, and then has the limits it has for everyone; the *GPU* and
  *audio* paths are the ones any web page reaches through WebGL and
  WebAudio, plus the renderer's wasm, which is confined to the page;
  the clipboard reaches the guest only when the user pastes.
- What a hostile guest has that a hostile web page lacks is our
  origin's name and storage. So it gets an origin with nothing in it:
  on the share host there is no cookie, no account route and none of
  the visitor's own machine. A bug in a page years old, in a build an
  attacker picked for it, reaches the other shares opened in that
  browser and stops there. Retiring the build removes even that.
- It can draw anything inside a terminal or a window. The "Shared
  machine" mark and the page's own dialogs are outside what the guest
  draws.
- *Keep as my machine* brings a share into the site's origin: only
  after the site's own confirmation, only on the current build, as
  hostile a guest as a script the user downloads and runs.

**A leaked link** gives everything, and read access only: nobody but
the owner's account can write `s/<id>/`, and a ready share's objects are
never rewritten. The answers are the expiry, Delete, and keeping the key
out of every request, log and referrer. A leaked presigned URL, or the
id alone, gives ciphertext for an hour. Deleting a share does not stop
URLs already signed; they end within the hour, with the objects gone
sooner.

**The operator and the hosts.** Vercel, Neon and Cloudflare hold
ciphertext and the registry. The site serves the code that handles the
key, so encryption does not protect a share from the site itself.

**Tokens.** As under *Secrets*. The R2 key can read and write one bucket
of ciphertext; the Blob token stays on the Mac under the rules of
section 3.15; no token reaches a page.

**Accounts.** Linking follows the provider's verified address only.
Whoever controls that address at either provider controls the account,
which can list, create and delete shares and cannot read one: the
server has no keys.

**Cross-site requests.** The cookie is `HttpOnly`, `Secure`,
`SameSite=Lax`, host-only. Every route that changes state takes JSON by
POST or DELETE and requires `Origin` to be the site exactly, as Better
Auth does for its own (research 12). The API sends no CORS headers. No
page can be framed.

**Left open, on purpose:** a recipient who is given a link is given the
sharer's secrets, which only the warning addresses; the processes of a
restored share keep the address layout and stack canaries the sharer
knows (the list in section 3.12, with no inbound network path to use
them through); a share cannot be recalled from someone who opened it.

#### Host changes in unkernel

Local commits on the fork, as `adoptDisks` was (section 3.9):

1. `OpfsDisk` formats from a kwsparse *stream*. `format()` is already
   `beginFormat()`, `putBlocks()` in batches of 256 and
   `completeFormat()`; today the image must be decoded whole in memory
   (`importDataDisk()`), which a disk of several GiB cannot be.
2. A held network: the Wisp backend (`js/core/net-wisp.ts`), which dials
   at the first connection, takes `held` and refuses until a release
   message crosses to the worker.
3. The review and the damaged-input test of the restore path, above.

#### Provisional values

| Value | Settled by | If it fails |
| --- | --- | --- |
| headers from `vercel.json` reach static files, functions and rewritten responses; `crossOriginIsolated` is true on both hosts | S0, a test deploy | kept trees as static files under `b/` in each deployment |
| a rewrite to Blob answers Range with 206, is cached, and keeps `application/wasm` and `text/javascript` | S0 | the same |
| Vercel serves the 53 MB root image as a static file | S0 | `build.json` names it in the store, which `distro.ts` already accepts |
| R2 refuses a presigned PUT whose length differs from the signed one; its CORS rule covers presigned GET, PUT and the preflight; Range works | `scripts/test-r2.sh` on a test bucket | sizes are enforced at Complete alone (an oversize object lives until then or the daily job); Range is only an optimisation |
| `exportParts()` of a multi-GiB disk stays out of the JS heap in Chromium, Firefox and Safari | S5, a 3 GiB disk | a two-pass streaming export in unkernel |
| 64 MiB parts, 1 MiB chunks, three uploads at once; an idle share near 8 MiB | S5, timed at 100 MiB and 3 GiB | other constants; they are in the manifest |
| Better Auth takes a `__Host-` cookie name and yields GitHub's verified address | S3 | another provider setting, or refuse such sign-ins |
| `vercel build` on the Mac needs no Sensitive variable; Deployment Protection covers generated URLs | S1 | build on Vercel from a prepared tree; an `Origin`/`Host` check in every route (present anyway) |
| WAF limits, the 24 h for pending shares, the 1 TB cap | the first weeks' logs | changed in place |

#### Parts

Each is one reviewed commit with its test; the last column is the case
that must fail, or differ, to show the test reaches the code. Node tests
run the handlers against a local PostgreSQL and a local S3 server
(MinIO), so the signing is exercised without a cloud secret.

| Part | Content | Exit test | Must fail or differ |
| --- | --- | --- | --- |
| S0 | the experiments above, on a throwaway Vercel project and R2 bucket | `test-site-spike.sh`, `test-r2.sh`: each row of the table answered and recorded here | a response without the two headers is not isolated; a PUT one byte longer than signed is refused |
| S1 | `deploy-site.sh`, the build id, `builds/<build>/`, `vercel.json`, relay origins, privacy page; DNS | `test-site.sh`: a dry run's tree hashes to its `build`; the live site is isolated, starts instantly and boots Desktop; `/b/<build>/` on the share host boots the same build | an unpushed kernel commit, a missing tag and a tree whose hash differs from `build` each stop the deploy; the relay refuses a third origin |
| S2 | unkernel: streamed format, held network, restore-path review | unkernel's tests: a 1 GiB kwsparse stream formats a disk in bounded memory; a held relay refuses until released; damaged snapshots and images are refused with a reason | the whole-image import of the same stream exceeds the memory bound; an unheld relay connects |
| S3 | schema, sign-in, the share routes, the daily job | `test-share-api.sh`: ten concurrent creates leave five; parts past 5 GiB are refused; Complete refuses a missing and an extra object; an expired share answers 410 and the job removes its objects and an orphan | without the advisory lock more than five are created; a request with another `Origin`, or to the share host, is refused; an unverified address does not link |
| S4 | `web/src/bundle.ts`: streams, sealing, manifest | `tests/bundle-logic.ts` (Node): a round trip of 200 MiB in bounded memory | swapped chunks, a dropped last chunk, a chunk of another share, a wrong key, extra bytes and a stream inflating past its length each fail |
| S5 | profiles; the Share dialog, sign-in popup, upload, My shares | `test-share.sh` (Chromium, two local origins): a machine with a file, a shell variable in a tab and a `sleep` is shared and the link shown; Cancel mid-upload leaves no row or object after the job | a share over the quota is refused before Pause; the session record exists while the upload runs |
| S6 | opening: preview, download, restore, kwfirstrun, held network, the list | the same test goes on at the share origin: the file, the variable, the tab's replay and the `sleep` ending on guest time; two openers differ in hostuuid, ssh host key and `kern.arandom`; `fetch` fails until Connect | without kwfirstrun the host key is the sharer's; the site origin's data disk and session are byte-identical after; too little storage is refused before the download |
| S7 | the fresh path, retiring, Keep as my machine, `prune.ts` | a retired build's share opens with the notice, its file there and no process; Keep replaces the site's disk only after the confirmation; prune's dry run keeps a build with a live share and the Desktop parts it names | with the share expired prune lists the build; prune with the list unreachable deletes nothing |

#### Out of scope

- **Windows.** Wayland and X applications are not carried, as after any
  Pause (section 3.13, *Snapshots*), and a machine with an open GL
  application cannot be shared at all. Restoring windows is a separate
  project.
- Sharing onward from the share host, resuming a download across a page
  load, changing a share's expiry, a share protected by a password
  beyond its link, and showing who shared.

#### Owner decisions

*Decided:*

1. Opened shares run on a second host name, `freebsd-vms.deglitch.com`
   (same-site with the site; the three rules under *The share host*
   hold for it).
2. Builds are kept on the public Blob store, moving to R2 together with
   the Desktop image if that move is made.
3. Keep as my machine replaces the visitor's machine on the site from
   the link's state, after the site's own confirmation.
4. A never-expiring share keeps its build; the owner may retire any
   build, and its shares then open fresh. Shares nobody opens have no
   automatic end.
5. Takedown, blocking, switches and retiring are done in the database
   console; there is no admin route in the first version.
6. The deploy requires a public `site-<build>` tag on each source
   commit; pushing them is the owner's step.
7. Sign-in launches with GitHub alone; Google follows once its
   verification is through.
8. The store's cap is 1 TB; Vercel's spend limit and the WAF rates are
   set at S0.

## 4. Phases

Each phase has an exit criterion that a test can check. Expect the same
iteration style as unkernel: the CLI's exit codes, `rdinit`-style test
binaries, and quick checks for each area.

### Phase 0: spikes (about 1–2 weeks)

1. Build unkernel as it is and boot Alpine under Node. This gives the
   reference numbers and confirms the toolchain on the build host (it
   needs Zig 0.16, clang 21+ and Node 24; try this Mac first, and fall back
   to the FreeBSD build host).
2. Toolchain: compile a dozen FreeBSD `sys/kern` files for wasm64, link
   them with linker sets, run `genassym`, and lower the result.
3. Read `vfs_bio`, `vm_kern`, `vm_glue` and `uma` in detail, and prototype
   the flat-KVA patch (§3.3) to see whether it stays small.
4. Count `-Wcast-function-type-strict` hits on a minimal kernel config.

**Exit:** a go/no-go on the KVA approach, and a working wasm64 compile and
link of the FreeBSD MI kernel with stubbed MD code.

### Phase 1: the kernel boots to `mountroot>` (no user space)

- Add the `sys/wasm` skeleton: machine headers, `initwasm`, physmem from
  `memory.size`, DMAP-only pmap bootstrap, UMA and malloc, flat kmem, and
  the console over WASI.
- Implement JSPI `cpu_switch`/`fork_trampoline` and `cpu_idle`.
- Add the timecounter, the one-shot eventtimer, `kwpic` and the `link_wasm`
  linker class.
- Run it on unkernel's `js/core/kernel.ts` unchanged, except for the
  banner export.

**Exit:** every SYSINIT completes, kthreads (`bufdaemon`, `pagedaemon`,
`syncer`) run and sleep, callouts fire, and the kernel reaches `mountroot>`
under `node`.

### Phase 2: user space on kwemu

- Link `libkwemu.a`, check the ABI version, and allocate `kw_cpu_storage`.
- Port the riscv pmap user side, the user-mode loop, software uaccess, the
  arm64 syscall ABI, ELF exec with the aarch64 sysvec, the shared page with
  sigcode, signals and TLS.
- Use a tarfs root on a preloaded md image holding `/rescue`.

**Exit:** `/rescue/sh` is interactive on the console, and
fork/exec/pipe/wait/signals/mmap/COW/threads (`libthr`) work. A port of
unkernel's abitest/kwtest ideas covers them as a FreeBSD test binary, plus
`kyua` tests from `base.txz` where they apply.

### Phase 3: disks, network, a real system

- kwblk as a GEOM `disk(9)` driver with unmapped bios.
- kwnet as an `ifnet` Ethernet driver.
- UFS data disk under the mapped-buffer rules of §3.3.
- kwbox, the base shell: one static crunched binary with about 90 tools
  (`rescue/kwbox`), the default initrd.
- The minimal pkgbase set of a 16-CURRENT arm64 world built from our tree,
  as UFS in geom_uzip on a read-only kwblk disk, booted multi-user with
  `/sbin/init` and rc; tmpfs `/tmp` and `/var`.
- `pkg install` over the JS TCP/IP stack and Wisp; a UFS data disk for
  changes.

**Exit:** multi-user FreeBSD boots under Node from the minimal image,
`pkg install python3` works, and changes persist across reboots.

### Phase 4: SDK, browser, devices

- A FreeBSD profile in `js/core/instance.ts` and the CLI, and the page
  booting FreeBSD.
- A sound(4) channel on kwsnd (§3.16).
- Graphics (§3.13), in its parts W0 to W3, each with its exit test:
  Wayland apps as windows of the page through wland, with no display or
  input driver. kwfb and kwinput are deferred there.
- Host directory mounts. *Open:* unkernel's 9p host is not a virtio
  device (it speaks 9P over a vsock stream, port 564, to Linux's fd
  transport), FreeBSD's p9fs has only a virtio transport, and the host's
  one virtio device is the GPU, so a `kwvirtio` transport does not give
  mounts. They need a p9fs transport over a vsock socket (`TODO.md`).
- AF_VSOCK with the kwvsock transport, and kwtty (section 3.10): exec,
  more terminals, `vm.connect`, host commands.
- The page: settings (memory, network, data disk), the kernel log, and a
  System panel (load, CPU, memory, disks, processes) sampled through
  kwtty (section 3.11).

**Exit:** the SDK's terminal sessions, mounts and disks work against
FreeBSD, and the page boots in Chrome and Firefox.

### Phase 5: performance and advanced features

- SMP: per-CPU instances, ULE, IPIs as polled bits, threads that stay on
  their CPU except where a stack can be dropped (see `smp.md`).
- Machine snapshots (§3.12), in its parts 1 to 7, each with its exit
  test: parking, the snapshot point and restore, then the page's save and
  resume and instant boot.
- Measure syscall, fork and page-fault costs against unkernel/Linux.
- The linuxulator for Linux/aarch64 binaries.
- kwshm, zero-copy Wayland buffers (§3.13, W4), if W3's numbers ask for
  it.
- GPU acceleration (§3.13, parts G0 to G4): the `kwvirtio` transport
  under FreeBSD's virtio framework and the `kwgpu` render node, GL apps
  through unkernel's virgl renderer.

---

## 5. Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| The KVA design (§3.3) grows into broad VM and buffer-cache surgery | High | Settle it in Phase 0. Limit Phase 2–3 to tmpfs, tarfs and 4 KiB-block UFS. |
| Function-pointer signature mismatches | Medium: run-time traps late in boot | Strict-cast warnings and the name section in trap reports (§3.7). |
| Linker sets or `genassym` do not work with stock wasm tools | Low–medium | unkernel already patches wasm-ld; add a rule for `set_*` sections or a fake-llvm wrapper. |
| FreeBSD assumes preemption and IPIs (sched, `smp_rendezvous`, epoch) | Medium | UP first without PREEMPTION. Epoch (`epoch_wait`) and `taskqueue_drain` already work on UP builds. |
| ID-register or ABI drift between kwemu's Linux view and FreeBSD/arm64 | Low | A test binary comparing `elf_aux_info` and `mrs` output with real FreeBSD/arm64 under qemu. |
| Kernel built from main (16) with a 15.x userland | Low | `COMPAT_FREEBSD14/15`; or cross-build world from the same tree (`make.py TARGET=arm64`). |
| No AF_VSOCK in FreeBSD | Medium for SDK features | A vsock family of our own (section 3.10). |
| The relay is a fork of a Linux-only Zig program until upstream takes the FreeBSD port | Medium: we carry the fork | One OS layer and no change to the Linux build, so the patch is small to take and to rebase (§3.13). |
| Copy-mode graphics is too slow on the emulated CPU | Medium: games and large repaints | Measured in W3; kwshm (W4) removes the per-frame work (§3.13). |
| FreeBSD's Mesa 26.2 does not work against unkernel's virglrenderer, or user space assumes more of DRM than the render node gives | Medium: no accelerated GL | G0 tests Mesa against the renderer before any kernel code; G2 tests the node headless before the relay depends on it; software GL stays (§3.13). |
| Park points are about 30 lines in 20 MI loops, and a kernel thread without one fails every snapshot | Medium | One macro, empty on other architectures; a commit per group; a failed cycle names the thread (§3.12). |

---

## 6. Decisions (2026-11-30)

1. **License: GPL.** `sys/wasm`, the drivers and the distributed kernel are
   GPL. Copy code from unkernel's Linux patches and from kwemu freely.
   Nothing here will be upstreamed to FreeBSD as is.
2. **Kernel base: main** (16-CURRENT, this checkout), with
   `COMPAT_FREEBSD15`. Boot the 15.x release userland until a cross-built
   world is part of the build.
3. **Build hosts:** the Mac, or a FreeBSD amd64 build host.
   unkernel documents Linux build hosts only; Phase 0 step 1 finds out
   whether the Mac works.
4. **Root file system:** tarfs plus plain mounts first (§3.5); unionfs
   only if plain mounts prove too limiting.

---

## 7. First concrete steps

1. Build and boot unkernel as it is (Phase 0.1), with outputs under
   `/Volumes/Optaine`.
2. Create the `wasm` branch in `freebsd-src`, add `sys/wasm/conf/UNKERNEL`,
   `files.wasm` and a stub `machine/` header set, and get `config` plus
   `make` to compile `sys/kern` for wasm64 (Phase 0.2).
3. Write a short design note on the flat KVA from reading `vfs_bio.c`,
   `vm_kern.c` and `vm_glue.c` (Phase 0.3) before any MD code.

## 8. Phase 0 results (2026-11-30)

- **Build hosts.** The build host runs FreeBSD 16-CURRENT/amd64, not Linux; it
  builds the FreeBSD kernel (`scripts/kbuild.sh`: rsync `sys/` and
  `share/mk`, `config`, bmake, LLVM 23, `make -j64`, about a minute).
  unkernel's `setup.sh` needs Linux (it also rejects Mach-O tools); it
  builds in the colima container `unkernel-build` (Ubuntu 24.04, LLVM 22,
  Zig 0.16, Node 26).
- **Reference boot.** `npx unkernel` (0.3.0) boots Alpine under Node on the
  Mac: prompt at about 0.12 s of kernel time, about 28 s wall time for the
  whole scripted run including the npm download; a 100000-iteration busybox
  `sh` loop takes 5.5 s.
- **Toolchain.** LLVM 22/23 target wasm64; `llvm-nm -S` reports wasm data
  symbol sizes. Stock wasm-ld 23 synthesizes `__start_set_X` and
  `__stop_set_X` and keeps `used` entries under `--gc-sections`: no linker
  script. wasm-ld has no `--defsym`, but a wasm data location may carry
  several labels (`subr_ticks.S` overlays `ticks`, `ticksl`, `jiffies`).
- **genassym.** wasm has no common symbols. `kern.post.mk` takes
  `GENASSYM_COMMON` and `GENASSYM_NM`; wasm compiles genassym with
  `-fno-common` and reads sizes through `sys/wasm/wasm/genassym-nm.sh`.
- **MI compile.** With `cpu WASM` and the UNKERNEL config, every MI file
  compiles for wasm64 (392 compiler invocations). MI changes needed so far:
  `__FreeBSD__` defined by `kern.mk` (no wasm64-freebsd triple),
  `-Wno-format` (clang's wasm `intmax_t` is `long long`), wasm64 in
  `share/mk`, `subr_physmem.c`'s `MAX_PHYS_ADDR`, and a no-ifunc scheduler
  dispatch in `sched_shim.c`. `NETLINK` is required (its stubs do not
  build without it).
- **Link.** The link stops at 124 undefined symbols, all expected MD
  ones: pmap (49), `cpu_*` (22), copyin/fu/su family, register access for
  ptrace and signals, minidump, ELF relocation, `DELAY`, `spinlock_*`,
  plus `__multi3` (compiler-rt) and `_DYNAMIC`/`__build_id_*` from
  `link_elf.c`. List: `/Volumes/Optaine/fbsd-unkernel/logs/undef.txt`.
- **Function-type casts.** 1877 distinct casts warn under
  `-Wcast-function-type-strict`; `scripts/castfn-classify.py` lowers both
  sides to wasm value types, which leaves 505. Of those, 252 are kobj
  method tables (harmless: cast back before the call). The ones that trap:
  146 kobj interface slots defaulting to `kobj_error_method(void)` (fix by
  generating a typed error method per interface method in
  `makeobjops.awk`), three devsw default tables in `kern_conf.c`, two
  kthread start casts and four SYSINITs on `void (void)` functions.
  `kern_sig.c`'s are user handlers the kernel never calls.
- **Go/no-go on KVA: go.** [docs/design-kva.md](docs/design-kva.md) has
  the analysis and the patch plan (about 430 lines in 15 MI files under
  `VM_KVA_FLAT`). It corrects section 3.3 on three points: exec argument
  and pipe buffers are pageable kmem submaps and must become wired kmem;
  tarfs pages in executables through the vnode pager's pbuf mapping, so it
  must take unmapped buffers; and clustering must refuse mapped buffers
  (the mount flags do not stop `vfs_bio_awrite`). Multi-page mapped buffers
  get contiguous pages when created instead of a bounce copy.
