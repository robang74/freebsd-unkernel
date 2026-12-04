# TODO

## Kernel memory

- [Medium] `web/src/distro.ts` the Desktop image's blocks are not checked
  against anything: a per-chunk SHA-256 list (about 100 KB for 780 MB in
  256 KiB chunks, same-origin, named in build.json) checked by HttpBase as
  chunks arrive would make integrity hold by construction.
- [Medium] `unkernel/js/core/block.ts` HttpBase `size`: a caller's size at
  or over the chunk size is not proved at open (only "at least a chunk");
  a too-small size truncates the disk silently. A one-byte read of
  `size-1..size` at open (1 byte back: right; 2: larger; 416: smaller)
  would prove it without Content-Range. The page's sizes come from the
  deploy's stat of the uploaded file.
- [Low] `unkernel/test/block.test.ts` "read-ahead: chunks arrive streamed"
  fails under the Mac's Node 26.13 with and without the `size` change;
  passes in the unkernel-build container.
- [Low] `sys/wasm/include/vmparam.h` the kernel map is 1 GiB (it must
  fit in the 4 GiB window above memory, for the 32-bit kernel), so
  `vm_ksubmap_init()` sizes the buffer cache as for at most 1 GiB of memory
  (about 7200 buffers). Measure whether larger memories want more, and size
  it from memory directly if so; pbufs (`nswbuf`) also come from the map
  and grow with CPUs once SMP lands.
- [Medium] `sys/wasm` the first 64 KiB of memory stay unused so NULL
  dereferences read zeros; nothing checks yet that they stay zero. Check
  at a periodic point (the poll) and panic if not.

## Function types

- [Medium] `sys/sys/kernel.h` SYSINIT: nothing stops a new SYSINIT naming
  a `void (void)` function, which traps on wasm when called (six netinet
  handlers did). Add a compile-time type check of the function to the
  SYSINIT macro, or make the castfn scan below a build gate.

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

## Boot and trap code (`sys/wasm/wasm/machdep.c`, `trap.c`, `console.c`)

- [Medium] kernel stack overflow is undetected: guard pages do not fault
  for kernel accesses. Put a canary at `td_kstack` and check it in
  `cpu_switch` and after `kw_run`; measure kwemu's shadow-stack use.
- [Medium] `sys/wasm/include/cpufunc.h` CPU_POLL_HINT: a kernel loop
  sees the clock and interrupts only if it releases a sleep mutex or
  leaves a critical section; loops on sx/rw locks only, lockless loops
  and pure computation still freeze time. A poll at loop back-edges
  (compiler-inserted safepoints) would cover them all.
- [Medium] `sys/wasm/include/cpufunc.h` the hint polls but never yields
  to the host (`wasm_yield()`, as `user_poll()` does): during a long
  kernel loop nothing driven by the JS event loop happens (block and net
  completions, the page's UI). Needs a check that a JSPI suspend is legal
  at every mutex release and critical section end.
- [Medium] system time is never charged: statclock only sees user frames
  or the idle thread, since polls happen only at user slices, idle and
  spin waits.
- [Low] host IRQ bits are discarded; the console polls at 50 Hz, so an
  idle VM wakes every 20 ms. Dispatch WASM_IRQ_CONSOLE instead.

## Function types (wasm `call_indirect`)

- [Medium] no build gate catches a handler or method whose wasm signature
  differs from its call type: `-Wcast-function-type-strict` plus
  `scripts/castfn-classify.py` runs by hand. Make it a `kbuild.sh` check
  (with an allowlist for the harmless kobj method-table casts).
- [Low] `VNET_GLOBAL_EVENTHANDLER_REGISTER` (`sys/net/vnet.h`) calls
  `eventhandler_register()` without the typed cast; unused today.

## Devices (`sys/wasm/wasm/nexus.c`)

- [Low] the ram pseudo-device is disabled only by a static hint; a host
  command line with `static_hints.disabled=1` panics in `ram_attach`.
  Give nexus0 a memory rman, or keep `ram` out of the build.

## Tests

- [Medium] `scripts/kbuild.sh` two runs for one `KB_NAME` at once (two
  tests that build first, started side by side: test-display,
  test-kwgpu-mesa, test-kwgpu, test-instant, test-kwvirtio, test-restore,
  test-roundtrip) rsync, `config` and `make` in the same build-host tree,
  so one can fail or fetch a torn `kernel.full`. Hold a lock (lockf(1)
  on the build host around the rsyncs and the build) for the run.
- [Low] `scripts/` test-kwvk, test-kwtty, test-session, test-vsock,
  test-terminals, test-wlandr, test-wlapps, test-sysinfo, test-wlprereq,
  test-site-update, test-klog, test-memory, test-winsize and the
  test-park* scripts test the last kernel the build host built (kboot.sh
  fetches it) without building the tree first, and the page tests among
  them (test-session, test-wlapps, test-site-update) serve
  `kernel-main.wasm` whatever `KB_NAME` is. A stale kernel fails them in
  ways that look like regressions. Build first (KB_NOBUILD=1 to skip) and
  pass `FBSD_KERNEL`, as test-display does.
- [Low] `scripts/kbuild.sh` truncates its log only after the ssh and rsync
  steps, so a failure there leaves the previous build's log, which a
  test's "FAIL: build (log in ...)" then points at; the tests also name
  `$W/logs` where kbuild.sh honours `LOGDIR`.
- [Medium] run the applicable kyua tests from FreeBSD's `tests.txz` (the
  Phase 2 exit's second half); needs the full base root on kwblk.

## kwblk (`sys/wasm/dev/kwblk/kwblk.c`)

- [Low] the host's write-zeroes op has no GEOM bio; unused.
- [Low] uniprocessor only: with SMP, route requests to CPU 0 as the Linux
  driver does, and make `wasm_intr_establish` atomic.

## kwsnd (`sys/wasm/dev/kwsnd/kwsnd.c`, PLAN.md section 3.16)

- [Medium] `web/src/main.ts` the page offers no capture: the driver adds
  a record channel when the host has a source, but the page passes no
  `soundIn`. unkernel's page asks for the microphone at the first
  recording (`js/web/audio-in.ts`, `?mic=0` to opt out); a restore takes
  it from the snapshot's devices, as `sound`.
- [Medium] `tests/` no browser check that the page's AudioContext gets
  the guest's PCM (unkernel's `test/glimmer-check.mjs` does it for its
  page); `scripts/test-kwsnd.sh` covers the kernel and the SDK host only.
- [Low] `web/src/main.ts` no mute control (unkernel's page keeps one,
  remembered in `sound-muted`).
- [Medium] `tests/kwsnd-host.ts` plays only at sound(4)'s default block
  size with a host that keeps up: no case for tiny or large fragments
  (`SNDCTL_DSP_SETFRAGMENT`, needs a small C program in `tests/`) under a
  host stall, which would cover the ring sizing in
  kwsnd_chan_setfragments() and the burst bound in kwsnd_start().
- [Low] no mixer: `/dev/mixer0` is missing (Linux's kwsnd has none
  either); OSS programs that insist on a mixer fail to open it.
- [Low] the host's answer to `wasm_driver_sound_write()` (frames it still
  has queued) is dropped, so `SNDCTL_DSP_GETODELAY` leaves out the host's
  queue; Linux reports it as `runtime->delay`.

## GEOM

- [Medium] `sys/geom/geom_io.c` `g_io_transient_map_bio`: without an MMU
  an unmapped bio reaches a GEOM class that lacks `G_PF_ACCEPT_UNMAPPED`
  only if its pages are physically contiguous; otherwise it fails with
  EDEADLK, intermittently (fragmentation). geom_uzip accepts unmapped
  bios; nop, eli, label, mirror and others do not. Bounce through a
  contiguous buffer there instead of failing, so every class works.

- [Medium] `sys/kern/vfs_bio.c` a mapped buffer of several pages gets
  contiguous pages only when none is resident yet; otherwise
  `bpmap_qenter()` panics. UFS refuses blocks larger than a page under
  `VM_KVA_FLAT`; other file systems with larger buffers (msdosfs, ext2fs,
  cd9660 with large logical blocks) do not, and can panic the kernel.

## Distro image (`scripts/mkdistro.sh`)

- [Low] the minimal set includes `/rescue` (18 MB uncompressed, of a
  339 MB root); kwbox covers it.
- [Medium] `sys/fs/unionfs/union_vnops.c` (unionfs_rename()) a rename
  over a directory is allowed when the target's union node has no lower
  vnode and the upper directory is not opaque. A node made by a lookup
  that skipped the lower layer (undelete(2)'s `DOWHITEOUT` lookup in
  unionfs_lookup()) and kept alive by another reference has no lower
  vnode although a lower directory exists, so a racing rename can merge
  the lower directory's entries under the new one. Decide from the lower
  layer at rename time (look the name up in the target directory's lower
  vnode), or do not cache nodes made with the lower lookup skipped.
- [Low] `sys/fs/unionfs/union_vnops.c` (unionfs_rename()) pkg(8)'s
  rename of the directory it extracted into over the one it created still
  fails (EINVAL) when the name has a lower directory: `pkg delete` then
  `pkg add` of a package whose directory is also in the image. Carrying
  `UF_OPAQUE` to the renamed directory would allow it.

## Desktop image (`scripts/mkdesktop.sh`)

- [Medium] `scripts/mkdistro.sh` the build host keeps the base system's
  setuid and setgid aarch64 programs in `world/distro-root`, which any
  local user can reach (`world` is 0755). They cannot run there (no
  imgact_binmisc on the build host), but a build host that registers an
  aarch64 emulator with binmiscctl(8) would make them root programs
  another local user could start. Keep the tree in a root-only directory,
  as mkdesktop.sh keeps `world/desktop` (whose stream sets setuid root on
  `usr/local/bin/pkexec`, `usr/local/lib/polkit-1/polkit-agent-helper-1`
  and `usr/local/libexec/dbus-daemon-launch-helper`).
- [Medium] `scripts/test-desktop-unpack.sh` covers the first extraction
  into an empty directory only. Add the second one (`desktop_extract`
  over a non-empty tree with directories and symlinks, as mkdesktop.sh
  runs it) and a pax sparse entry claiming a huge size; Python's tarfile
  writes neither, so the stream needs crafting by hand.
- [Low] `scripts/desktop-unpack.sh` bsdtar on the build host still
  bids every format libarchive reads; the ustar check at offset 257
  narrows that, but a crafted first name can still match a filter's
  magic (p620's libarchive runs the external lz4 for one).

## Blob store (`deploy/blob`)

- [Low] `deploy/blob`, `scripts/deploy-pages.sh`: deploys never delete
  desktop images, so each desktop rebuild leaves another ~742 MiB in the
  store, as 64 MiB parts (`desktop-<sha16>-<size>-<i>.part`), and the single
  objects of earlier deploys (`desktop-<sha16>.uzip`) stay too. A cleanup
  step (deploy/blob/prune.ts) should delete `desktop-*.uzip` and
  `desktop-*.part` objects named by neither the current nor the
  previous deploy's build.json (the one pages-carry keeps; a part is named
  by its entry's `parts`), run after a successful publish, never in a dry
  run, and list what it deletes.
- [Low] `scripts/mkdistro.sh`, `mkdesktop.sh` take the image id with a
  second ssh after the rsync of the uzip; a concurrent build on the host
  could pair one build's id with another's uzip. Have the host write the
  id with the uzip's SHA-256 and compare it with the local hash.
- [Low] `npm audit` flags cross-spawn 7.0.6 and zod 4.1.11 under
  `@vercel/oidc`: reached only when no token is given (the OIDC path),
  which deploy/blob never takes. Move when fixed versions are two weeks
  old.

## Page (`web/`, `scripts/deploy-pages.sh`)

- [Low] `scripts/mkwarm.sh`: the desktop warm set is recorded under
  Node, without a display or GPU, so foot is stood in for by `foot
  --version`, `fc-match` plus a read of its font, and `xkbcli
  compile-keymap`; the set also holds those stand-ins' own binaries and
  the whole font file, and misses whatever the page's boot reads that
  this does not (one chunk in the browser test). Recording in the
  browser test itself (its served ranges, `RANGES_OUT`, without
  read-ahead) would match the page exactly.

- [Low] `web/src/transfers.ts` a drop on a terminal goes to
  `~/Downloads`; unkernel's page puts it in the shell's directory when the
  shell is at its prompt and pastes the quoted paths when a program runs
  (`unkernel/web/src/upload.ts` `promptDir()`, from `/proc`). FreeBSD
  would need the terminal's foreground process and cwd from
  `kern.proc` (procstat). Dragged text or links on a terminal are not
  pasted either.
- [Low] `web/src/transfers.ts` the Transfers panel has no Clipboard
  section, and a Wayland app's copied files are not saved to the host
  (unkernel's `wayland/copyout.ts`, `readPaths()`).
- [Low] `distro/` (host commands' PATH) a data disk seeded before the image
  put `/var/run/kw/bin` in root's `.profile` keeps the old one, so root's
  shells there find `open` and `xdg-open` only by path until `.profile` is
  edited or the disk reset (`download` runs kwbox by path and works);
  csh's `.cshrc` (root's sets `path`) is not changed either.
- [Low] `web/src/ask.ts` the question is under any open modal dialog (the
  Transfers panel says to answer it over the terminals); the Transfers
  button's share shows 0% while a download from a pipe (no size) runs.
- [Medium] unkernel `js/core/commands.ts` `serve()` gathers ARG and ENV
  frames without a limit and waits for START without a deadline: any local
  user can connect to port 1020 (served from boot, since the page adds its
  commands) and grow the page's memory until the tab dies. Cap their count
  and bytes and reset the connection over it (an unkernel change).
- [Medium] `web/src/download.ts` a question has no deadline: a download
  waiting for Save holds up to 256 MiB in the page (one at a time) until it
  is answered or its guest process ends.
- [Low] `web/src/main.ts` the host commands are added once per boot (120 s
  for kwtty); a failure is only a kernel log line, and `download` then
  exits 127 until the next boot.
- [Low] `web/src/download.ts` revokes the saved Blob's URL after 60 s; a
  browser that asks where to save may need longer.
- [Low] `tests/transfers-browser.mjs` drops on a Wayland app's surface
  (wland's bridge, `web/src/wayland.ts`) and on the Display tab around
  the apps are not tested; a drop on foot in `tests/wlapps-browser.mjs`
  would cover both.
- [Low] `web/src/upload.ts` the free-space check uses df's Avail, which
  leaves out UFS's reserve that root may use: near a full disk it refuses
  a file that would fit.
- [Low] `web/src/main.ts` a session paused before a deploy that changed
  the kernel or the root image boots cold after it (the next load boots
  the new deploy's files, and the SDK refuses the snapshot), though
  `scripts/deploy-pages.sh` keeps the previous deploy's files for one
  more deploy. Recording the kernel's and the root's names in the
  session's record and resuming on them while the site has them would
  keep such a session across one deploy.

- [Medium] `web/src/main.ts` the data disk is 8 GiB, but the page never
  asks for persistent storage (`navigator.storage.persist()`); a browser
  whose quota is smaller (Firefox's best-effort share of free space) fails
  writes under a mounted UFS instead of the guest seeing a full disk, and
  Safari evicts unused origins' storage. Size the disk to the quota, or
  ask for persistence where it does not prompt.

- [Low] `web/src/session.ts` the saved session holds the guest's RAM
  (typed passwords, keys, TLS state) unencrypted in IndexedDB, as the
  OPFS data disk holds its files: readable by anything running on the
  page's origin (freebsd.deglitch.com, its own) or on the machine. On
  phones and tablets a used machine is saved on every hide by default
  (Suspend when the tab is hidden), so the image is written without the
  user asking; a stored `auto: false` cannot tell a deliberate off from
  the default, so such a phone user gets the switch on.

- [Low] `web/src/main.ts` `boot()` (record choice, notes, router, creation,
  resume wiring, exit) and `suspend()` (three local flags, two raced
  promises, `saving` meaning saving or held) are long; split out
  `takeSession()` / `onResumed()` and give `suspend()` an outcome type
  ("held" | "stopped" | "continued") and a `held` flag of its own.
  `SuspendFacts.running` means "can be saved" (it needs the data disk);
  the beforeunload handler overrides it inline to mean "alive": two
  named fields would make that asymmetry explicit.

- [Low] `scripts/test-session.sh` does not drive Suspend when the tab is
  hidden in the browser (Playwright cannot hide a page); its decisions
  are tested in Node only (`tests/session-logic.ts`).

- [Low] `web/src/main.ts` `suspend()` a worker that dies during the
  commit aborts its signal, and the commit then deletes the record it
  wrote, though the kernel never ran past it (upstream does the same); so
  does `continueHeld()` if the worker dies while it deletes the record.
  Only a crashing worker gets there; the next load boots cold.

- [Low] `web/src/main.ts` a resumed record is deleted only after
  `createKernelOn({ restore })` resolved: a page closed in that window
  keeps a record the next load resumes again from the same point, unless
  the guest wrote the data disk meanwhile (it usually has).

## Wisp relay (`deploy/wisp`)

- [Medium] the per-client limits key on the IPv4 address or the IPv6 /48
  that nginx sees; a client with many addresses can hold all 32 WebSocket
  slots (idle ones are closed after 5 minutes, so it must keep them
  busy). Keying in the relay (ipaddr.js on X-Real-IP) would be exact.
- [Low] the budget allows 32 WebSockets at 2 MB/s, which spends the
  monthly 15 TB in under three days of sustained abuse; there is no
  per-client volume quota.
- [Low] the port 22 meter is per destination and shared by all clients:
  one client can use up `github.com:22`'s 3 connections a minute for
  everyone.
- [Low] `IPAddressAllow=127.0.0.1/32` lets the relay reach every loopback
  port if both the nftables table and wisp-js's filter failed; a Unix
  socket between nginx and the relay would remove that.
- [Low] `setup.sh` passes the origin and host name unescaped into sed and
  nginx's configuration, and supports one origin in nginx (the relay takes
  several).

## vsock (`sys/wasm/dev/kwvsock/kwvsock.c`)

- [Medium] Any local user can connect(2) to the host's vsock services
  (9p 564, GL 1019, host commands 1020, WASI 1021, the Wayland
  compositor 1023), as on Linux. If a
  service trusts the guest as its root, a user bypasses the guest's
  permissions. Decide: document it, or have the host accept only
  privileged source ports (< 1024, which bind(2) already guards) for its
  ports below 1024, or a policy sysctl.
  The page's host commands (`download`, `open`) serve any user, and
  each acts only on the user's click.
  Left open by the owner while root is the image's only user; the fix
  then is that connect(2) to a host port below 1024 needs
  `PRIV_NETINET_RESERVEDPORT` (PLAN.md section 3.13).
- [Low] Control packets (RESPONSE, RST, CREDIT_UPDATE) are dropped when
  the queue of packets the host refused is full (256) or `malloc` fails;
  a lost RESPONSE leaves the host's connect pending. Only a host that
  refuses packets (a test hook today) fills the queue.
- [Low] The ephemeral port search walks the pcb list per candidate under
  `kwvsock_mtx`: a user who binds many consecutive ports ahead of the
  cursor makes the next one quadratic. A port hash or a random start.
- [Low] `kwvsock_accept_req()` reads `sol_accept_filter` without the
  listen lock; with accept filters (not configured) a connection could
  stay incomplete, or `soabort()` would recurse on `kwvsock_mtx`.
- [Low] For SMP: `kwvsock_detach()` frees the pcb after `callout_stop()`
  under the callout's mutex only; `callout_drain()` would make it hold
  by construction.

## kwtty (`guest/kwtty/kwtty.c`)

- [Low] `session_bind` takes a socket file that refuses connect(2) as
  stale, but a session between its bind and listen, or one whose backlog
  overflowed, refuses too: two sessions with one id at once could share it,
  and the first one's end then removes the second's file. Needs the host to
  reuse a live id; an flock on `/var/run/kwtty` around bind+listen and the
  unlinks would close it.
- [Low] `main` accepts an existing `/var/run/kwtty` without checking that
  it is a root-owned 0700 directory (only root can create it in
  `/var/run`, and the handover checks the peer is root).
- [Low] `become` sets the groups, uid and login name but not the login
  class (`setusercontext`: login.conf limits, umask, priority).

## Build (`scripts/kbuild.sh`, `bench/UNKERNEL-ARM64`)

- [Low] `scripts/kbuild.sh` exits 1 whenever make reaches the `kernel`
  target: `llvm-objcopy --strip-debug --add-gnu-debuglink` refuses a wasm
  file ("only flags for section dumping, removal, and addition are
  supported"). `kernel.full`, the file kboot.sh boots, is built; build
  only that target, or strip with wasm tools, so a real failure shows.
- [Low] `sys/arm/arm/pmu.c` `pmu_intr()` sets `r` and reads it only under
  HWPMC_HOOKS, so an arm64 kernel without HWPMC_HOOKS fails -Werror
  (`bench/UNKERNEL-ARM64` relaxes that one warning). Upstream bug.
- [Low] `sys/kern/subr_syscall.c` includes `sys/uio.h` (which declares
  `exterr_copyout()`) only under KTRACE, so arm64's trap.c without KTRACE
  does not compile (`bench/UNKERNEL-ARM64` force-includes it). Include it
  unconditionally. Upstream bug.

## Benchmark (`scripts/bench*.sh`)

- [Medium] `sys/wasm/conf/UNKERNEL` has no INCLUDE_CONFIG_FILE, so
  bench.sh's debugging check on unkernel sees only `kern.features` and
  `debug.kdb`: DIAGNOSTIC or DEBUG_VFS_LOCKS would pass. Add it (it costs
  a few KB) so both sides are checked the same way.
- [Medium] `disk-write` times `dd conv=fsync`, but whether the guest's
  flush reaches the Mac's disk differs: qemu turns a virtio flush into
  fsync (not F_FULLFSYNC), and kwblk's flush under Node is unchecked.
  Find out what each does and say so in the results.
- [Low] the qemu side boots a copy of the distro image with fstab, rc.conf,
  ttys and gettytab edited (sudo mdconfig and mount on the build host).
  The same image could boot unchanged on both sides: root from
  `/dev/ufs/kwroot`, both consoles `onifconsole` in ttys, and kwdata
  probing kwblk1 and vtbd2.
- [Low] a run checks only that each test exited 0, not the work done
  (dd's byte counts are dropped), and a run with every test FAIL still
  completes.

## Snapshots (PLAN.md section 3.12)

- [Medium] `distro/patches/xwayland-satellite` satellite marks its X
  connection for XFixes' terminate mode only after Xwayland is up and
  its setup (atoms, windows, RandR) is done, while the relay's waiting
  first X client is already being served. Xwayland decides to terminate
  only when a client disconnects, so a first client that ends before
  the mark (`xprop`, `xset q`, `xrdb -merge`) leaves Xwayland, and
  glamor's virgl context, until another X client comes and goes; Suspend
  is refused meanwhile. Fix: after setting the mode, have satellite open
  and close a throwaway connection to its display (Xwayland checks
  again), and add an instant first client to the Xwayland step of
  `tests/desktop-browser.mjs`.
- [Medium] `sys/sys/kpark.h` each park point repeats its loop's sleep
  channel and lock by hand (`KPARK_MSLEEP(chan, lock, ...)` followed by
  `msleep(chan, lock, ...)`), and nothing checks that the two match: a
  point whose channel drifts from its sleep parks on a channel no waker
  uses, and the thread is woken only by the cycle's kick. A macro that
  also performs the sleep (taking the sleep's arguments once) would make
  the match hold by construction. It could also mark the channel only for
  that sleep's duration: the mark is per channel, so a cycle's kick ends
  any sleep of the thread on it (vnlru's back-off needed its own point
  for that; the syncer's shutdown pacing on `sync_wakeup` is still cut
  short by a cycle that overlaps shutdown).
- [Low] `sys/ufs/ffs/ffs_softdep.c` `softdep_flush()` has no park point:
  the port's kernels have no `SOFTUPDATES`. A kernel that adds it fails
  every cycle on the flusher; its point is a `KPARK_MSLEEP()` on
  `&ump->softdep_flushtd` under `LOCK_PTR(ump)`, with the setup before
  the loop split off. The same holds for the pageout helper threads
  (`vm_pageout_helper()`, more than one CPU per domain) and aio daemons.
- [Low] `sys/wasm/wasm/park.c` the point waits for kwblk and for pending
  device interrupts, which covers network frames and vsock packets the
  host queued (`scripts/test-roundtrip.sh`: 20 of 20 snapshots during
  network and vsock traffic). The host still refuses outright a point with
  a 9p, shm or virtio request in progress (`kernel.ts` `snapshotPoint()`);
  this port has none of those drivers. One that adds them needs its
  in-flight test at the point, or a host answer "busy, try again" that the
  point treats as it treats kwblk (an unkernel change). `kwgpu` (PLAN.md
  section 3.13, part G) is the first: the point waits for its control
  queue to be empty.
- [Low] `sys/wasm/wasm/park.c` `wasm_park_idle()` sees a thread woken from
  its park only once it runs (`PCB_STARTED`); that a queued frame holds the
  point rests on ULE's idle loop checking the load before `cpu_idle()`.
  `|| sched_runnable()` in the busy test would make it hold by
  construction.
- [Low] `sys/sys/eventhandler.h` `vm_generation` redraws only TCP's ISN
  and timestamp secrets. Every restore of one snapshot still shares the
  syncache and syncookie secrets (the latter rotate within 16 s), the
  fastopen keys, the pcb, hostcache, reassembly, mbuf and mount hash
  seeds, the ip6 ID seeds, the kernel's `random()` state and the kernel's
  `__stack_chk_guard` (which cannot change under live frames). Abusing
  any of them needs packets the guest receives from an attacker, and the
  guest has no inbound path (PLAN.md section 3.12, Security); add a
  handler where that changes.
- [Low] `sys/wasm/wasm/snapshot.c` `snapshot_seed_gen` mirrors the shared
  page's seed generation and pushes an absolute value: with
  `RANDOM_FENESTRASX` a restore could push the value FenestrasX already
  pushed, and libc would not rekey. A step function in
  `kern_sharedpage.c` that adds one to the word would hold with any
  other pusher. `debug.fxrng_vdso_enable=0` silently turns the rekey off.
- [Low] `sys/wasm/wasm/snapshot.c` after a restore, interrupt threads
  that run before kwparkd (they outrank it) may draw from the snapshot's
  random state before `snapshot_reseed()`.
- [Low] `sys/wasm/wasm/park.c` `park_sync()` skips a mount it cannot busy
  or start a write on without a word, and has no time bound.
- [Low] `sys/wasm/wasm/park.c` a failed cycle prints "%s did not park"
  also when the blocker is not a thread ("kwblk:in flight", "irq N",
  "host:busy").
- [Low] `sys/wasm/dev/kwvsock/kwvsock.c` after a restore, packets of reset
  connections still queued go to the new host, which answers with a RST;
  they could be dropped.
- [Low] `scripts/test-restore.sh` nothing tests a snapshot cycle that
  times out at the point (the host must get one refusal).
- [Low] `sys/wasm/wasm/park.c` once kwparkd has parked itself only the
  idle thread wakes it; a runnable thread that never lets the idle thread
  run (a spinning new kernel thread) wedges the machine with everything
  parked. A callout could end such a cycle.
- [Low] `sys/wasm/wasm/park.c` a failed cycle prints the user blocker
  `comm[pid]:wmesg` to the message buffer, which unprivileged users read
  with dmesg, while `machdep.park.blocker` needs `PRIV_KMEM_READ`.
- [Medium] `sys/wasm/wasm/park.c` a stopped or traced process (a job
  stopped with ^Z, a ptrace stop) fails every park cycle: its threads are
  suspended on their stacks inside `ast()`. Parking them needs a hook in
  `thread_suspend_check()` that leaves the stop pending and lets the
  thread park at the head of the user-mode loop.
- [Low] `scripts/deploy-pages.sh` the processes alive in the shipped
  snapshot (init, the console's getty and shell, kwtty, dhclient,
  syslogd, devd) keep stack canaries, an address layout, jemalloc state
  and anything they derived once from arc4random, which anyone can read
  from the artifact; a thread parked inside an arc4random(3) call
  finishes that call from the snapshot's keystream. Their input is the
  visitor's own. Restart the daemons in `kwfirstrun` if one that takes
  outside input (sshd) runs in the snapshot.
- [Medium] `unkernel/js/core/snapshot.ts` `adoptDisks` skips the
  identity of every disk, also of a distro disk whose identity is its
  content and the same on every host. The page pins the root image by
  its hashed name in `build.json`; a caller that does not would restore
  over another image of the same size. A per-disk choice (adopt only the
  disks whose identities cannot be known) would keep that check.
- [Low] `scripts/mkinstant.ts` the check for what must not be shared is a
  list of paths (ssh host keys, entropy files), which holds because
  rc.conf turns off sshd, cron and the entropy files; an allowlist of
  the data disk's files would hold whatever is enabled. mkinstant also
  repeats the page's defaults (1 GiB, 8 GiB disk, network) without a
  check that they match `main.ts`; its console screen keeps the kernel
  lines' stamps, which the page's console strips.
- [Low] `web/src/main.ts` `boot()` mixes the cold, resume and instant
  paths in some 220 lines; an `instantPlan()` beside `resumePlan()` would
  make the instant gate testable in Node. Not covered by
  `tests/instant-browser.mjs`: a returning user with a disk and no saved
  session (must boot cold), a refused restore (erase and cold boot), the
  network after an instant start on the Wisp backend. While kwfirstrun
  runs only the console's input is held: a tab opened then gets a shell
  before the new hostuuid.
- [Low] `web/vite.config.ts` with `FBSD_INSTANT` set the dev server reads
  instant.json on every request it does not serve itself, and a missing
  or malformed one fails them all.
- [Low] `unkernel/test/block.test.ts` "HttpBase read-ahead: chunks arrive
  streamed" fails on the Mac (Node 26), with or without the adoptDisks
  commit; not looked into.
- [Low] `unkernel/js/core/wasi.ts` `fd_write` to stderr decodes the whole
  iovec before keeping its last 4 KiB: a kernel that writes a length near
  its memory size (a garbage `wasm_panic()` message) makes the host copy
  that much, or throw `RangeError`. Decode only the tail.
- [Low] `unkernel/js/core/kernel.ts` `boot()` a restore whose fingerprint
  does not match allocates the snapshot's memory and instantiates the
  module before `loadSnapshot()` refuses it; with a build id the check
  needs only the module and could come first.
- [Medium] `sys/kern/kern_umtx.c`, `vfs_aio.c`, `uipc_syscalls.c`, the
  socket and tty layers: besides the six calls of PLAN.md section 3.12
  that restart with their deadline, a park makes untimed umtx waits
  (`do_wait`, `do_cv_wait`) and timed ones (`do_lock_umutex`,
  `do_sem_wait`, `do_sem2_wait`), `thr_suspend()`, `aio_suspend()`,
  `aio_waitcomplete()` and a blocking `connect()` return EINTR though no
  signal came, and restarts `SO_RCVTIMEO`/`SO_SNDTIMEO`, tty `VTIME` and
  bpf read timeouts from the start, so with frequent cycles they never
  fire. umtx can take `KPARK_DEADLINE()` once, in
  `umtx_abs_timeout_init()`, and `KPARK_RESTART()` at its conversions,
  unless libthr's callers are shown to retry. A blocking `connect()`
  cannot restart (it would fail with EALREADY) and keeps EINTR.
- [Low] `sys/kern/kern_sig.c`, `sys_generic.c` a restart after a park
  cycle puts the caller's mask back (`TDA_SIGSUSPEND`, `TDA_PSELECT`), so
  a pending signal that only the temporary mask of `sigsuspend()`,
  `pselect()` or `ppoll()` blocks is delivered and ends the call with
  EINTR, where without the cycle it stays pending. Keep the temporary
  mask across the restart if a program is found to care.
- [Low] `sys/wasm/wasm/park.c` a debugger that changes x8 or pc of a
  thread between a park restart and its svc hands the restart mark and
  deadline to another call of that thread.
- [Low] `sys/wasm/wasm/park.c` a multithreaded process that starts
  `thread_single()` (exit, exec) during a cycle waits for a sibling that
  has parked (`weed_inhib()` does not see `IWAIT`), so the cycle fails
  after 2 s; the next one passes.
- [Low] `sys/wasm/wasm/park.c` the fork_exit() resume has been checked
  under INVARIANTS only: WITNESS needs stack(9), which the wasm kernel does
  not have. Give it one (a no-op `stack_save()`) and run
  `scripts/test-park.sh` with WITNESS.
- [Low] `sys/wasm/wasm/park.c` a real-time user thread (rtprio) outranks
  `kwparkd` (`PRI_MIN_KERN`): one that spins starves cycles.
- [Low] `sys/wasm/wasm/park.c` `machdep.park.result`, `users` and `usecs`
  are read one by one and without the lock; with two requesters a reader
  can pair one cycle's `done` with the next one's result.
- [Low] `sys/wasm/wasm/park.c` a parked user thread resumes through
  `fork_exit()`, which calls `sv_schedtail` again. The native sysvec has
  none; the linuxulator's stores the child's tid a second time.

## Host mounts

- [Medium] `sys/fs/p9fs` PLAN.md Phase 4's exit names SDK mounts, and
  nothing provides them: unkernel's 9p host speaks to an fd transport
  over vsock port 564, and FreeBSD's p9fs has only a virtio transport.
  Needed: a p9fs transport over a vsock socket (mounted by a `kw9p`-like
  tool), or a virtio-9p device model in unkernel's host on `kwvirtio`.

## File systems

- [Low] `sys/kern` getdirentries / `sys/ufs` the guest does not list UFS
  whiteouts: after a unionfs delete, `ls -aFW` on the upper directory
  (the plain UFS mount under `/data`) shows no `name%` entries, while the
  same disk read on stock FreeBSD/amd64 shows them (`icons%`,
  `gnome.subr%`; spike S1, `desktop-image-design.md` "S1 results").
  unionfs still honours the whiteouts (deletes stay deleted over
  reboots), so only listing and tools that copy whiteouts (`tar`, `dump`)
  are affected. Find where `DT_WHT` entries are dropped (the kernel's
  `ufs_readdir` path or kwemu's `getdirentries`).
- [Low] `distro/etc/rc.d/kwdata` `pkg check -s` as root copies every file
  it checks into the upper of `/usr/local` (spike S1: 290 files for `-a`
  on a small image; `cat` and `sha256` of the same files copy nothing),
  so on the desktop image it fills the data disk with copies of the
  image's packages and freezes them across image changes. Not identified
  what pkg does to the files (ktrace is not in the kernel). Say it in the
  desktop motd, or find the open and ask pkg to make it read-only.
- [Low] `distro/etc/rc.d/kwdata` the `pkg upgrade` note after an image
  change reaches the motd only through `/var/db/kwdata.notice`, which
  rc.d/kwnotice appends (so `kwnotice_enable=NO` drops it), and is lost if
  the host stops between kwdata's record and kwnotice. Keep the note in
  `/data/distros/NAME/` until it is in the motd, if users miss it.

## Graphics (PLAN.md section 3.13)

- [Medium] `distro/etc/rc.d/wlandr` the relay runs as root, and the
  members of group video reach it (PLAN.md section 3.13, "Who can reach
  the page"), so a member's Wayland or X messages meet a protocol parser
  running as root. Run it as a user of its own (`daemon -u`, a `wlandr`
  user in video owning `/var/run/wayland`) once checked that it needs no
  root: AF_VSOCK's `connect(2)` to the host, `/dev/dri/renderD128`
  (video), the X lock and socket in `/tmp`, and xwayland-satellite as
  its child.
- [Medium] `distro/etc/rc.d/wlandr` X's `:0` is one X server
  (xwayland-satellite's Xwayland, as root) for root and every member of
  video, and X keeps no client from another: a member's X client can
  read root's X windows and keystrokes and, with XTEST, type into root's
  X terminal. Accepted with the video-group design (PLAN.md section
  3.13, "Who can reach the page"); remove by giving each user an X
  server of its own, or by keeping root's X clients off `:0`, or check
  whether satellite can start Xwayland without XTEST.
- [Medium] `wland/server/src/socket.zig` the relay's lock files
  (`/var/run/wayland/wayland-0.lock`, `-lodpi.lock`) are created 0660,
  root:video under the relay's umask 007: a member can open one and
  wait in `flock(2)`, and if the relay dies without its cleanup (a
  crash, SIGKILL) take the lock before `daemon -r` restarts it; the
  relay then cannot claim `wayland-0` (rc.d/wlandr fixes the name) and
  the display stays down until root removes the lock. Create the lock
  files 0600 (flock needs only a read descriptor, so 0640 is not
  enough).
- [Low] `guest/kwtty/kwtty.c` a session of a user other than root gets
  `XDG_RUNTIME_DIR=/var/run/xdg/<user>`, which nothing creates (kwtty
  has no PAM; rc.d/wlandr makes root's alone): Wayland apps reach the
  relay by `WAYLAND_DISPLAY`'s path, but GTK, dconf and apps that keep
  sockets there warn or fail. Create it in become() as pam_xdg would
  (0700, the user's), or document that such sessions lack it.
- [Medium] GTK4 on virgl: gtk4-demo's Shadertoy says "unable to create
  GL context". virgl over WebGL2 likely offers desktop GL below GTK4's
  3.2 core minimum; untried: `GDK_GL_API=gles` (GTK 4.14+) or
  `GDK_DEBUG=gl-gles`, with `eglinfo -B` for what virgl offers. If GLES
  works, set it in kwtty's account_env() and login.conf's setenv
  (`scripts/mkdistro.sh`).
- [Medium] `sys/wasm/dev/kwgpu/kwgpu.c` (`kwgpu_gem_close`,
  `kwgpu_prime_import`): GEM_CLOSE holds the file's `ctx_sx` across its
  DETACH so a concurrent import of the same buffer attaches after it; no
  test runs the two concurrently. `tests/kwgpu-host.ts` could count
  attach and detach per context and resource and fail on an inversion,
  with a two-thread GEM_CLOSE / FD_TO_HANDLE loop in `kwgputest`.
- [Low] `sys/wasm/dev/kwgpu/kwgpu.c` (`kwgpu_dmabuf_close`): a client can
  hand the root relay a buffer's last reference, so the relay's GEM_CLOSE
  or close runs `kwgpu_bo_free`, which waits for the buffer's fence (up to
  30 s, no signal) while the relay's importer lock is held. Free the last
  reference on a taskqueue if the host's fences turn out slow.
- [Low] `sys/wasm/dev/kwgpu/kwgpu.c` (`kwgpu_prime_import`): the search for
  a file's existing handle walks its handle table under `sc->mtx`; a
  file with very many handles slows every other caller. A per-file index
  by buffer would make it O(log n). Handle numbers are never reused
  (`next_handle`), so a file that imports fresh buffers for days runs
  out (ENOMEM). A dmabuf's kqueue filter is EINVAL while poll is ready.
- [Medium] `sys/wasm/dev/kwvirtio/kwvirtio.c` a device the host stopped
  (`#broken` in unkernel's `js/core/virtio.ts`, a malformed chain) drops
  its queues without telling the guest: a later command times out, its
  abandoned descriptor keeps `kwvirtio_busy()` true and every snapshot
  fails with `kwvirtio:in flight`. The host should set DEVICE_NEEDS_RESET
  and raise a config change (as virtio 1.x says), with an import to read
  the status; kwvirtio then marks the device gone as a restore does
  (`kwvirtio_gone()`), and kwgpu fails its waiters with ENXIO and frees
  the abandoned requests (`virtqueue_drain()`). An unkernel change.
- [Medium] `sys/wasm/dev/kwvirtio/kwvirtio.c` `kwvirtio_busy()` calls a
  device busy while any of its queues has a buffer posted, which suits
  request/answer queues only; a driver that keeps buffers posted (an
  event or receive queue) would block every snapshot. Make "answers are
  owed" a per-queue property set at `alloc_virtqueues` before such a
  driver is added.
- [Medium] `wland/server/src/os/freebsd.zig` (the fork) `AF_VSOCK` is a
  build option (`-Daf-vsock`, default 45, this kernel's number, not
  FreeBSD's), so a generic FreeBSD `wlandr` carries ours. Ask upstream
  whether the default should be none until FreeBSD has a vsock family.
- [Low] `wland/server/src/os/linux.zig` W1b moved five Linux calls
  (`writeNoWait`, `isPipe`, `setParentDeathSignal`, `pidAlive`,
  `faultAddr`) into the layer: the full Linux release binaries stay byte
  for byte, the ReleaseSmall `wlandr-link-linux-*` ones differ in code
  placement (x64 24 bytes longer). Tell upstream in the layer's PR,
  and offer FEATURE clock_id (STREAM.md) with it: against 4b80081 it
  changes the full binaries (their session compositor learns the kind)
  and leaves the link ones byte for byte.
- [Low] `wland/server/src/os/freebsd.zig` `isPipe` takes anonymous pipes
  only, but it fstats every fd first: a client's fd on a FUSE file or
  FIFO whose server never answers stalls the thread that checks it (and
  the fd's close). An `lseek` ESPIPE test before the fstat would keep
  vnodes out; the layers should state `isPipe`'s contract as "write and
  close never wait on a filesystem" (Linux accepts FIFOs, rightly).
- [Medium] `wland/server/src/os/freebsd.zig` `writeNoWait` (POLLOUT, then
  at most PIPE_BUF) can still sleep when the receiver keeps a blocking dup
  of the write end and fills the pipe between the poll and the write; the
  writer thread then hangs and its deadlines with it. FreeBSD has no
  per-call RWF_NOWAIT; look for a kernel-side answer (a non-blocking
  write flag, or the pipe writer moving to a descriptor of its own).
- [Medium] `wland/tools/relay-e2e-test.ts` does not run on FreeBSD: it
  reads buffers through `--buffers procfd` (/proc/<pid>/fd). A
  `--buffers copy` variant would cover the stream link there; it is not
  small: phases 1, 2 and 5 check procfd reads, handle lifetimes and
  composites against the client's buffer, each needing a copy branch.
- [Low] `wland/.github/workflows/release.yml` packs only the Linux
  binaries; `zig build release` also makes `wlandr{,-link}-freebsd-*`.
  Ask upstream whether the GitHub release should carry them.
- [Low] `wland/server/src/os/freebsd.zig` `writeNoWait` writes at most
  `PIPE_BUF` (512) bytes per poll, so a large clipboard payload costs two
  system calls per 512 bytes; a FIONSPACE-style query of the pipe's room
  would batch it, if FreeBSD pipes answer one.
- [Medium] `web/src/wayland.ts` wland's keyboard layout is fixed to US,
  and wland has not run in Safari (its README, Known limits). Check the
  Display tab on a Mac and an iPad once W2a lands; say so on the page if
  it does not work there.
- [Medium] `distro/etc/rc.d/wlandr` X display `:0` (claimed by the relay
  at every start) lives in the shared `/tmp`: while the relay is down (a
  `service wlandr restart`, daemon's restart delay) a user can take
  `/tmp/.X0-lock` and `X0`, the relay then starts without X, and the
  X clients of root and video (`DISPLAY=:0`) connect to that user's
  server. Move the
  display into root's runtime directory, or have the relay refuse to run
  X on a lock it does not own.
- [Low] `distro/etc/rc.d/wlandr` the relay logs through `daemon -S`,
  which hands syslog lines that arrived in one read as one message
  (`info: ... dialing info: wayland client refused: ...` in
  `/var/log/messages`). Readable, but a log scraper must not anchor on
  the start of a line.
- [Low] Packages: whether mesa-dri's aarch64 package has llvmpipe is
  unverified; W3 checks it.
- [Medium] Packages: X apps need `xwayland-satellite`, whose `xwayland`
  depends on `mesa-libs`, and that on `spirv-llvm-translator-llvm19` and
  `llvm19`: 115 packages, 259 MiB of llvm19 to download and 1.75 GiB
  installed on the data disk (225 to 252 s to install in `test-wlapps.sh`),
  for X apps that draw with `wl_shm`. foot and gtk3 do not pull
  mesa-libs; SDL apps are not checked. Owner decision pending between:
  accept it; build our own mesa without the SPIR-V/OpenCL parts into a
  package repository of ours; or find a lighter flavor of mesa-libs in
  the catalog (none checked yet).
- [Low] Packages: weston has no FreeBSD:16:aarch64 package, so there is
  no reference compositor to compare the relay against in the guest.
- [Medium] `scripts/test-wlapps.sh` (part W3) does not yet run
  chocolate-doom with doom-freedoom (an SDL app, its title screen) nor
  record frames per second, link bytes per second and the relay's CPU
  share (PLAN.md section 3.13, Performance), which decide whether W4
  (kwshm) is built. Add both to the package cache and the test.
- [Low] wland's relay refuses the X clients waiting on `:0` only when its
  X program exits within 3 s. `/usr/libexec/wlandr-x11` is a sh script:
  if xwayland-satellite were present but slow to fail (after 3 s), each
  waiting client would start it again, a respawn loop. Measure the
  failure time, or have the relay refuse on any early exit.
- [Low] wland's relay, when its X program exits 127, logs "is Xwayland
  installed?", which is wrong for `wlandr-x11` (its own message names
  xwayland-satellite). Make the relay's message name the program it ran.
- [Medium] Part G0: FreeBSD's Mesa 26.2 has not run against unkernel's
  virglrenderer (tested there with Mesa 25.0), and that the package's
  vtest winsys works is read from Mesa's `meson.build`, not from a run.
  G0 settles both; G1 does not start before it.
- [Medium] `scripts/mkpkgrepo.sh` the signing key is in the build host's
  memory while `pkg repo` signs (its stdin; no file, no core dump), so
  root there could take it, and with it sign catalogs every guest trusts
  above FreeBSD's (and a package signed with it at a higher port epoch
  stays installed after the key is replaced). Sign on the owner's machine instead: an unsigned
  `pkg repo` on the build host, then here RSA over the SHA-256 hex of
  `data` and `packagesite.yaml` and the two tzst archives repacked with
  `signature` (the inverse of `scripts/pkgrepo-verify.ts`'s `catalog()`).
- [Medium] Packages: retire our patched xwayland-satellite so the guest
  runs FreeBSD's own, and the repository, its signing key and the epoch
  games above go with it. Offer `distro/patches/xwayland-satellite` (the
  XFixes disconnect mode TERMINATE) upstream. Separately, the root cause
  is that Suspend refuses while any GPU context exists, even an idle one:
  a Suspend that saves an idle context and rebuilds it on resume would
  let Xwayland stay up, cover other long-lived GL programs too, and make
  the patch unnecessary. Drop `scripts/mksatellite.sh` when either lands.
- [Low] `distro/etc/rc.d/kwnotice` the notice for our former libdrm
  (`2.4.134,2`, annotated `kwgpu-libdrm`) stays while guests may have it;
  nothing tells us when none does. Such a guest misses FreeBSD's libdrm
  updates, and a later Mesa may need symbols it lacks, until its user
  switches. Its package, which `scripts/test-kwgpu-mesa.sh` installs to
  check the switch back, is kept only at
  `/Volumes/Optaine/fbsd-unkernel/old-libdrm/` (no longer in our
  repository); move it to the data repository, or drop the clause, the
  test's former-libdrm part and `test-distro.sh`'s `libdrm-former` check
  together.
- [Medium] `scripts/mksatellite.sh` cargo runs the build scripts and
  proc-macros of every crate in xwayland-satellite's `Cargo.lock` (from
  its registry cache, `--frozen`; a satellite whose crates, or a Rust
  toolchain whose std's crates for `-Z build-std`, are not there yet
  fails until they are fetched by hand) as the build host's user,
  who has sudo and later hands `pkg repo` the signing key: a malicious
  crate at a pinned version could stay on the host and take the key at
  the next signing.
  Poudriere runs the same code in a jail with no network or root. Build
  in a jail (or as a user without sudo), offline from the port's own
  vendored crates (`make extract patch` with `WRKDIRPREFIX`, then `cargo
  build --offline`), which would also follow the port's `post-patch` and
  any `CARGO_FEATURES` / `CARGO_ENV` instead of only its `files/patch-*`.
- [Low] `scripts/mksatellite.sh` the repacked package keeps the official
  package's provenance (`built_by`, `port_git_hash`, `ports_top_*`
  annotations), which describe FreeBSD's build, not ours: drop them or
  record our commit.
- [Medium] `scripts/mksatellite.sh` the package's version changes only
  when someone raises `REV` with the patches: a rebuild with changed
  patches, flags, toolchain or dependencies at the same `REV` keeps the
  version, and guests that have the package never get it (`pkg upgrade`
  compares versions, not contents). Fix: record a digest of
  `distro/patches/xwayland-satellite` and `mksatellite.sh` in the
  `kw-xwayland-satellite` annotation and have `mkpkgrepo.sh` fail when it
  differs from the published catalog's at the same version.
- [Low] `distro/patches/xwayland-satellite` satellite exits cleanly when
  Xwayland closes its X connection only on the `-terminate` path (no X
  client left: the XSETTINGS reacquire, then `handle_events`). Should
  Xwayland go while X clients still have windows, the events for them
  reach handlers whose replies still panic on the closed connection
  (`UnmapNotify`'s `wait_for_reply().unwrap()`, `unwrap_or_skip_bad_window!`
  on any error but BadWindow, `RealConnection`'s requests). Fix: have
  the macro skip on `xcb::Error::Connection` too and drop the plain
  unwraps on replies in the event path.
- [Low] `scripts/pkgrepo-verify.ts` does not check the package against the
  catalog's `sum` (pkg's own encoding; the build host's pkg and the guest's
  do), ignores pax long names, and does not require `groups` to be empty.
- [Low] `freebsd-src/usr.sbin/pkg` the pkg(7) bootstrap tries the
  repositories in directory order, not by priority: a guest bootstrapping
  pkg may ask our site for `Latest/pkg.pkg` (404) before FreeBSD's.
- [Medium] `web/` a profile that stored its settings while GPU
  acceleration was off by default (any Settings apply, theme, auto-suspend
  or leave-question change wrote the whole object) has `gpu: false`
  stored and keeps the GPU off; it cannot be told from a user's choice.
  Settings stores `gpu` only once the user changes the box. If such
  profiles matter, clear a stored `gpu: false` once behind a settings
  version.
- [Low] `unkernel/js/core/virtio.ts` `restoreState` copies the saved
  negotiated features (VIRGL included) without checking them against the
  device's `features()`, and `snapshotDeviceMismatch` checks only that a
  gpu device is there: a VIRGL snapshot restored onto a device without a
  backend fails every 3D command instead of being refused. The page
  always gives one with the GPU on (`main.ts`); a refusal upstream would
  make it hold by construction.
- [Low] `scripts/deploy-pages.sh` the site's file names now carry `$`, `,`,
  `~` and `:` (pkg's hashed package names under `pkg/FreeBSD:16:aarch64/`);
  that GitHub Pages serves them is unverified until the first deploy with
  them: fetch `meta.conf` and the package over https after it.
- [Medium] `scripts/test-kwgpu-mesa.sh`, `test-wlapps.sh` and the other
  browser tests serve the page with the vite dev server on the working
  tree, which reloads the page (and boots the guest again) on an edit
  under `web/`: an edit during a run loses the run (an install cut off
  that way leaves the data disk to fsck's SALVAGE). The Mesa test fails
  at once naming the reload; serving a built page (`vite build`, then a
  static server) would make it impossible.
- [Medium] `sys/wasm/dev/kwgpu` the limits (64 MiB a buffer, a quarter of
  memory wired, the `EXECBUFFER` size and list bounds) are guesses; set
  them from what Mesa and glmark2 ask for in G2 and G3.
- [Medium] `web/` (part G4) on a phone a hidden tab with a GL app open
  cannot be saved, so a discarded tab loses the session. Say so in
  Settings beside "GPU acceleration"; consider that switch off by default
  on phones once G4's numbers exist.
- [Medium] `sys/wasm/dev/kwgpu/kwgpu.c` `kwgpu_execbuffer()` allocates
  and copies in the command stream (up to 1 MiB) before it waits for room
  on the ring, so many threads of a `video` user can each hold a block
  while the ring is full (the renderer loading, or slow fenced answers):
  kernel memory outside `hw.kwgpu.wired_max`. Wait for room, or bound the
  payload bytes in flight (say 8 MiB), before the copy.
- [Low] `tests/kwgputest.c` no test covers an answer that comes through
  IRQ 10 rather than during the notify, a command the host never answers
  (timeout, abandoned request), the ENOSPC wait on a full ring, or `WAIT`
  with `NOWAIT` on a busy buffer (`EBUSY`): the Node host's fake renderer
  answers everything at once. A renderer core whose fences complete on a
  timer would cover the last three.
- [Low] `sys/wasm/dev/kwgpu` a device the host stopped leaves the pages
  of unreleased buffers wired until reboot.
- [Low] `sys/wasm/dev/kwvirtio` SMP (Phase 5): Linux's kwvirtio sends a
  notify made on another CPU through a pending bit and IRQ 10 on CPU 0;
  decide the same when per-CPU instances land.
- [Medium] Vulkan (PLAN.md section 3.14): GTK4's Vulkan renderer
  (`GSK_RENDERER=vulkan gtk4-demo`, GTK 4.16's default) is not tested:
  gtk4 is in neither scripts/mkpkgcache.sh's cache nor the desktop image.
  Until it is, an app on it may draw nothing; `GSK_RENDERER=gl` or the
  Vulkan setting off are the workarounds. Add gtk4 to the cache and a
  gtk4-demo window to scripts/test-vkcube.sh.
- [Low] Vulkan `web/src/wayland.ts`: no page switch to force readback
  (unkernel's `?wlgpu=0`); only the guest's `KWVK_EXTERNAL=0` or the
  Vulkan setting off.
- [Low] Vulkan `web/src/main.ts`: no adapter probe at boot (unkernel's
  `vkAdapterBlocker()`): a browser with `navigator.gpu` and no adapter
  offers a device that fails at the first VkInstance.
- [Low] Vulkan `scripts/mkdistro.sh`: the ICD's source list and
  `distro/usr/share/vulkan/icd.d/kw_icd.json` copy unkernel's
  `vk/icd/build.sh`; a FreeBSD mode there (compiler and sysroot from the
  caller) would keep them in one place.
- [Medium] `unkernel/js/core/vk-host.ts` (texture view swizzles, the
  `texture-component-swizzle` feature gate): on Playwright's
  headless shell build 1194 (this Mac's), a sampled depth texture loses
  the device: `createView` rejects the `swizzle` member ("not of type
  GPUTextureComponentSwizzle"), and unkernel's `test/vk/host/check.mjs`
  stops there. Browsers of that generation may hit it on the page; check
  which Chrome versions expose the feature with the older shape and gate
  the swizzle on it.
- [Low] unkernel `js/core/instance.ts` documents the `vk` option's vsock
  port as 1021; `VK_PORT` and the ICD use 1018.
- [Low] `rc.d/wlandr` one relay, root's. A desktop user other than root
  needs its own relay and a rule for who may dial host port 1023.
- [Low] `web/src/wayland.ts` files dropped on or pasted into an app, and
  HTML or images on the clipboard, are not bridged (unkernel's `drop.ts`,
  `wayland/paste.ts` and `copyout.ts` are the code to adapt).

- [Medium] `distro/etc/sysctl.conf` (data disk durability) a host that
  stops without a shutdown (every browser tab closed without Pause) loses
  what the guest wrote in the syncer's last few seconds: the image sets
  `kern.filedelay` 3, `dirdelay` 2, `metadelay` 1 (`scripts/test-unclean.sh`
  checks a file written 10 s before the stop on an idle guest). Longer
  waits remain: a vnode still dirty after the syncer's flush (a buffer
  locked or dirtied again, likeliest for the device vnode with every
  inode and cg block under a busy writer) goes back at `syncdelay`, 30 s,
  not a sysctl; so do the times of a file kept open (the mount's own lazy
  sync). Untested under load. With `metadelay` below `filedelay` the
  inode (size, block pointers, written at close) can reach the disk 1-2 s
  before its data: the reverse order (1, 2, 3) would write the data
  first, at the cost of a longer window for the cg write below; measure
  before choosing. The kernel has no `SOFTUPDATES`, so a file written
  inside the window can come back with its size but zeros or a freed
  block's old contents, which fsck does not see; a file past its
  cylinder group's on-disk `cg_initediblk` (raised by a delayed cg
  write) is UNALLOCATED to fsck, which removes it even if it was
  fsynced. kwdata and kwfirstrun fsync what they seed. `SOFTUPDATES`
  would close the zero-filled case (needs `softdep_flush()`'s park point,
  the [Low] item on it).
- [Low] `distro/etc/rc.d/kwdata` `newfs -U` marks the data disk for soft
  updates, which the kernel cannot do: after every unclean stop
  `fsck_ufs -p` fails ("UNEXPECTED SOFT UPDATE INCONSISTENCY") and
  `fsck_ufs -y` repairs the disk. Harmless, but the console shows a
  spurious inconsistency; drop `-U` (and `tunefs -n disable` existing
  disks) unless the kernel gains `SOFTUPDATES` (`scripts/test-unclean.sh`
  then sees preen's output, not `-y`'s).
- [Medium] `tests/display-browser.mjs` copies `tests/wlfixture` into the
  guest through the page's development-only hook (`fbsd.kernel().exec`):
  the image has no test clients. Real apps (foot, gtk3-demo, xeyes) run
  in `scripts/test-wlapps.sh`, from a local package repository.
- [Low] `web/src/wayland.ts` showing the Display tab raises the window
  that has or last had the keyboard (`focus()`), so an app started from a
  terminal after that window opens under it: in `test-wlapps.sh` foot
  covered gtk3-demo and xeyes. Raise the newest window instead when the
  tab was marked by a new window, if that is the wanted behaviour.
- [Low] `scripts/test-wlapps.sh` and `scripts/test-display.sh` wait for
  the page server by fetching its port, which does not confirm that the
  server answering is the one the script started (another one on the
  port would pass, `--strictPort` makes ours exit). Check that the
  started process is alive, or that the page served is this tree's.
- [Low] `web/tsconfig.json` cannot resolve `wland/client` (a Vite alias to
  the relay commit's `lib/` on the scratch volume), so wayland.ts's wland
  types are not checked in an editor. A stable path (a symlink to the
  current commit's `lib/`) in `paths` would fix it.
- [Low] `web/src/wayland.ts` not covered by `test-display.sh`: the relay's
  link closing and reopening (the tab going and coming back), a kernel
  stopped while wland loads, a resume while the Display tab was shown
  (main.ts saves `currentTerminal()`), and the keyboard passing to the
  topmost window (by z-index) when the focused one closes or is minimized
  (three windows, the middle one raised).
- [Medium] `web/src/wayland.ts` clipboard bridge: wland's `clipboard.ts`
  takes a `selection` from any app, not only the one with the keyboard,
  and the fixture's copy two seconds after its key (focus gone) was
  accepted. So while the user types in one app, another guest client
  (any guest user can reach the relay) can set the selection and have it
  written to the host's clipboard. Copies made while away also land at
  the next key in the display (by design). Check whether wland's core
  ties `set_selection`'s serial to the focused client's latest input; if
  not, ask upstream to bridge only the focused client's selection.
- [Low] `scripts/deploy-pages.sh` `public` (unauthenticated GitHub API)
  proves a commit is visible, but GitHub answers for any commit of the
  fork network and for commits on no branch. Checking that the published
  branch contains it (`repos/R/compare/BRANCH...SHA`, status `behind` or
  `identical`) would prove it stays published.
