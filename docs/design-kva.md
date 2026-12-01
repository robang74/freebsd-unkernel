# Flat kernel virtual memory (design note)

The wasm kernel has no MMU of its own: kernel code can only touch linear
memory, and the only kernel "mapping" is the direct map (DMAP). This note
checks PLAN.md section 3.3 against the FreeBSD main tree on branch `wasm`
and turns it into a patch plan. **Verdict: go.** Every kernel allocator
that our config uses can return physically contiguous memory at its DMAP
address with about 15 MI hunks (roughly 400 to 450 changed lines). Most of
them are in `vm_kern.c`, `vm_glue.c`, `vfs_bio.c`, `md.c` and `tarfs`. The
plan needs three corrections. First, the pageable kernel submaps (`exec_map`
for exec arguments, `pipe_map` for pipe buffers) also need an MMU, because
they fault pages in on first touch. Second, tarfs page-ins go through the
vnode pager's mapped pbuf, so tarfs must handle unmapped buffers. Third,
turning clustering off with mount flags is not enough for mapped buffers.
The key rule holds by construction: on wasm, `pmap_qenter()` accepts only an
identity mapping of physically contiguous pages and panics on any other
call. `kva_alloc()` keeps working as an allocator of *phantom* addresses
that are never backed, so any caller missed here fails loudly at its first
use instead of corrupting memory.

All line numbers refer to `freebsd-src/sys` at commit `b7e02b2d1f59`.

## 1. The model

| Address kind | What it is on wasm | Who uses it |
|---|---|---|
| DMAP address | linear-memory address of a physical page (VA == PA, `DMAP_MIN_ADDRESS` 0) | all memory the kernel touches |
| Phantom KVA | range handed out by `kernel_arena` / `kernel_map`: 1 GiB at 2^40 + 3 GiB, above the largest linear memory (3 GiB, checked at boot); any access traps (out of bounds), also in the kernel lowered to 32-bit memory, whose loads drop the high 32 bits: the low 32 bits still lie above memory | bookkeeping only: `unmapped_buf`, buffer and transient arenas, pbuf `b_kvabase`, `md` vnode window |

The machine-dependent rules (`sys/wasm`, not part of the MI hunks):

* `pmap_qenter(va, ma, n)`: if `va == PHYS_TO_DMAP(VM_PAGE_TO_PHYS(ma[0]))`
  and `ma[i+1]` follows `ma[i]` physically, it does nothing. Otherwise it
  panics.
* `pmap_qremove(va, n)` on a DMAP address does nothing. On a phantom
  address it panics.
* `pmap_kenter`, `pmap_enter(kernel_pmap, ...)` and `pmap_map` with a
  non-identity target panic. `pmap_map()` returns `PHYS_TO_DMAP(start)`,
  as on riscv.
* `pmap_kextract()` and `vtophys()` handle DMAP addresses. `vtoslab()`
  (`vm/uma_int.h:620`) and `malloc_large` depend on this.
* `sf_buf` is the DMAP variant (`wasm/include/sf_buf.h:41`).
  `uiomove_fromphys`, `pmap_copy_pages`, `pmap_zero_page*` use the DMAP.
  `kern/subr_sfbuf.c` is not built: it appears only in `conf/files.arm`,
  `files.i386` and `files.powerpc`.
* `sys/wasm/include/vmparam.h` defines `VM_KVA_FLAT`. The MI hunks below
  are conditional on it. Today that header is still riscv's
  (`vmparam.h:161-189`, DMAP at `0xffffffd000000000`). Moving the DMAP to 0
  and the phantom range above the largest memory is MD work, done first.

## 2. Kernel memory: `vm_kern.c`, `vm_init.c`, `subr_vmem.c`

### How it works today

* `kmem_init()` (`vm/vm_kern.c:888`) sets up `kernel_map` over
  `[VM_MIN_KERNEL_ADDRESS, end)`. It creates `kernel_arena` with import
  function `kva_import()` (`:840`, `vm_map_find(kernel_map, ...)` in
  `KVA_QUANTUM` steps, `:932`). It then creates per-domain arenas that
  import from `kernel_arena` (`kva_import_domain`, `:868`, `:941-966`).
* `kva_alloc()` / `kva_alloc_aligned()` / `kva_free()` (`:155`, `:176`,
  `:200`) carve unbacked KVA out of `kernel_arena`.
* `kmem_malloc_domain()` (`:493`) takes KVA from `vmd_kernel_arena`, then
  calls `kmem_back_domain()` (`:556`). That function allocates single pages
  into `kernel_object` at pindex `atop(addr - VM_MIN_KERNEL_ADDRESS)` and
  maps each one with `pmap_enter(kernel_pmap, ...)` (`:604`). The pages are
  not contiguous.
* `kmem_alloc_attr_domain()` (`:263`) does the same page by page (`:289-305`).
  `kmem_alloc_contig_domain()` (`:361`) gets contiguous pages from
  `kmem_alloc_contig_pages()` (`:225`, `vm_page_alloc_contig_domain` with a
  reclaim-and-retry loop). It still maps them at fresh KVA with `pmap_enter`
  (`:399-406`).
* `kmem_free()` (`:716`) calls `_kmem_unback()` (`:667`), which finds the
  pages by `kernel_object` pindex, frees them and returns the KVA.
* `vm_init.c` allocates the buf headers with `kmem_malloc()`
  (`vm/vm_init.c:225`), the "clean map" with `kva_alloc()` (`:241`), and
  the pageable submaps `exec_map` and `pipe_map` with `kmem_subinit()`
  (`:290-293`, `vm_kern.c:468`).
* `subr_vmem.c`'s `vmem_bt_alloc()` (`kern/subr_vmem.c:747`, uses
  `kmem_back_domain`) and `vm_map.c`'s `kmapent_alloc()`
  (`vm/vm_map.c:187`) are compiled only `#ifndef UMA_USE_DMAP`
  (`subr_vmem.c:716`, `vm_map.c:176`), so they are out of the picture.
  `memguard.c` (also `kmem_back`) is `optional DEBUG_MEMGUARD`.

### Smallest change

Leave `kernel_arena` and `kva_import()` alone: they keep serving phantom
KVA. Do not try to make the arena import return DMAP memory. A vmem
import has no per-allocation release (`kernel_arena` has a NULL release
function, `:932`), so physical memory would never go back to `vm_phys`,
and a `kva_alloc()` caller would wrongly receive real memory.

Instead, under `VM_KVA_FLAT`, add one static allocator in `vm_kern.c`:

```
static void *kmem_flat_alloc(int domain, vm_size_t size, int flags,
    vm_paddr_t low, vm_paddr_t high, u_long align, vm_paddr_t boundary,
    vm_memattr_t memattr);
```

It works like `kmem_alloc_contig_pages()`'s retry loop (`:233-249`), but it
uses `vm_page_alloc_noobj_contig_domain()` (`vm/vm_page.h:575`, no object)
and `VM_ALLOC_WIRED`. It zeroes pages without `PG_ZERO` when `M_ZERO` is
set and returns `PHYS_TO_DMAP(VM_PAGE_TO_PHYS(m))`. `kmem_malloc_domain`,
`kmem_alloc_attr_domain` and `kmem_alloc_contig_domain` call it instead of
taking a vmem range and calling `kmem_back_domain` or `pmap_enter`.
`kmem_free()` finds the first page with
`PHYS_TO_VM_PAGE(DMAP_TO_PHYS(addr))` and unwires and frees `atop(size)`
pages, the way `uma_small_free()` does for one page. `kmem_back_domain`
and `kmem_unback` panic under `VM_KVA_FLAT`, because nothing in the config
calls them (see above).

This one change also makes the following allocations contiguous at their
DMAP address:

* `malloc(9)` large allocations: `malloc_large()` calls
  `kmem_malloc_domainset()` (`kern/kern_malloc.c:613`).
* `contigmalloc`: `kmem_alloc_contig()` (`kern_malloc.c:485`).
* UMA `page_alloc` and `contig_alloc` (`vm/uma_core.c:1951`, `:2079`).
* busdma bounce pages: `subr_busdma_bufalloc.c` uses
  `kmem_alloc_attr` / `kmem_free`.
* The buf header array (`vm_init.c:225`).

`kern_malloc.c` has no separate `kmem_map` any more. `vm_kmem_size` is
only a limit (`kmeminit`, `kern_malloc.c:1144`), so nothing changes there.

### `kva_alloc` / `kva_free` callers in what the config builds

| Caller | Purpose | On wasm |
|---|---|---|
| `vm/vm_kern.c:825` `kmem_init_zero_region` | 64 KiB of KVA aliasing one zero page 16 times (`:828-829`) | **change**: `kmem_malloc(ZERO_REGION_SIZE, M_ZERO)`. It costs 60 KiB more and is no longer read-only. |
| `vm/vm_init.c:241` | clean map for `buffer_arena` and `transient_arena` | phantom, works as is |
| `kern/vfs_bio.c:1229` | `unmapped_buf` sentinel | phantom, works as is (it must not be a real address) |
| `vm/vm_pager.c:504` `pbuf_init` | `b_kvabase` of every pbuf | phantom, works as is. The users that map into it are covered in sections 4 and 5. |
| `dev/md/md.c:1515` `mdcreate_vnode` | window for unmapped bios | phantom. The user at `md.c:984` **changes** (section 4). |
| `kern/kern_sharedpage.c:128` `shared_page_init` | maps the shared page | **change**: `shared_page_mapping = PHYS_TO_DMAP(VM_PAGE_TO_PHYS(m))`. Drop `kva_alloc` and `pmap_qenter`. |
| `vm/uma_core.c:1995` `pcpu_page_alloc` | per-CPU slab of `mp_maxid+1` scattered pages | **change** (section 3) |
| `vm/uma_core.c:5262` `uma_zone_reserve_kva` | only for `uk_ppera > 1` under `UMA_USE_DMAP` (`:5257-5258`) | the callers are `swap_pager.c:749`, `:771` (single-page items) and `vm_radix.c:102` (`#ifndef UMA_USE_DMAP`). Not reached; **provisional**, see section 7. |
| `vm/vm_glue.c:333` | `__ILP32__` path only (`:330-334`) | not compiled on wasm64 |
| `kern/kern_kcov.c:376` | kcov | not built (`optional kcov`) |
| `kern/subr_devmap.c:290-295` | device mappings | not in `conf/files`; MD only (`pmap_mapdev` returns DMAP or is unused) |
| `kern/subr_sfbuf.c:96` | sf_buf KVA | not built on wasm |

No `kva_alloc` caller needs real backing after these changes. Every
remaining caller either uses the address as a token or maps into it with
`pmap_qenter`, and the second case is handled per caller below.

### Pageable kernel submaps (not in PLAN.md 3.3)

`exec_map` and `pipe_map` are pageable: memory in them is anonymous and is
faulted in when the kernel first touches it. A wasm kernel cannot take a
fault on its own access, so both must become wired kmem.

* **Exec arguments.** `exec_prealloc_args_kva()` (`kern/kern_exec.c:1555`)
  takes `exec_map_entries` (`8 * mp_ncpus`, `vm_init.c:278`) entries of
  `exec_map_entry_size = round_page(PATH_MAX + ARG_MAX)` (516 KiB,
  `sys/syslimits.h:45`) with `kmap_alloc_wait(exec_map, ...)` (`:1564`).
  `exec_release_args_kva()` returns pages with
  `vm_map_madvise(MADV_FREE)` (`:1600`). **Change**: use
  `kmem_malloc(exec_map_entry_size, M_WAITOK)` and skip the madvise. 8 ×
  ncpu × 516 KiB is too much wired memory (16.5 MiB at 4 CPUs), so also
  cap the preallocated count at `mp_ncpus + 1` under `VM_KVA_FLAT`. The
  free list still allocates on demand and sleeps when it is empty
  (`:1581`).
* **Pipe buffers.** `pipespace_new()` (`kern/sys_pipe.c:572`) calls
  `vm_map_find_locked(pipe_map, NULL, ...)` (`:613`). `pipe_free_kmem()`
  (`:1688`) calls `vm_map_remove(pipe_map, ...)` (`:1697`). **Change**:
  use `kmem_malloc(size, M_NOWAIT)` and `kmem_free`. Keep the existing
  `amountpipekva` / `maxpipekva` accounting. The existing fallback to
  `SMALL_PIPE_SIZE` on failure (`:591-595`, `:616-621`) already handles
  fragmentation.
* `vm_init.c:290-293`: `kmem_subinit` of both maps is skipped under
  `VM_KVA_FLAT`.

Other `vm_map_find(kernel_map, obj, ...)` users are `link_elf.c:1270`
(kldload from a file; no modules) and `uipc_shm.c:1893` (`shm_map`, which
has no caller in `kern`, `fs`, `vm` or `dev`). Both are left out. Their
`vm_map_wire` reaches the MD `pmap_enter(kernel_pmap)`, which panics.

## 3. Kernel stacks and other KVA in `vm_glue.c`; UMA

### Kernel stacks

`vm_thread_stack_create()` (`vm/vm_glue.c:446`) takes
`kstack_pages + KSTACK_GUARD_PAGES` of KVA from a per-domain kstack arena
(`vm_thread_alloc_kstack_kva`, `:307`). It allocates pages into
`kstack_object` at a pindex derived from the KVA
(`vm_thread_stack_back`, `:605`), removes the guard page (`:475`) and maps
the stack with `pmap_qenter` (`:480`). `vm_thread_stack_dispose()` (`:488`)
reverses this and looks pages up by pindex (`:499-510`). The kstack cache
(`kstack_cache_init`, `:676`) is a UMA cache zone whose import calls
`vm_thread_stack_create`. Outside `vm_glue.c`, only `kern_thread.c`
(`:794-838`) and the sanitizers use `td_kstack`, and they treat it as an
opaque address and a page count.

On wasm, a thread's kernel C stack is a host JSPI stack (return addresses,
wasm locals) plus a **shadow stack** in linear memory (`__stack_pointer`)
for address-taken locals and spilled aggregates. The kstack must provide:

* the shadow stack, which must be linear memory and contiguous, since it
  grows down through ordinary loads and stores;
* the MD `pcb` and `trapframe` that `cpu_thread_alloc` places at the top,
  as on riscv.

A contiguous `kmem_malloc` of `ptoa(pages)` is enough. **Change**: under
`VM_KVA_FLAT`, `vm_thread_stack_create` returns
`kmem_malloc_domainset(ds, ptoa(pages), flags)`, and
`vm_thread_stack_dispose` calls `kmem_free`. The kstack arenas,
`kstack_object` and `vm_thread_stack_back` go unused. There is no guard
page, because there is nothing to unmap. Replace it with an MD canary word
at the stack bottom, checked on context switch under `INVARIANTS`.
`KSTACK_PAGES` is 4, or 6 with KASAN (`wasm/include/param.h:99-107`).
**Provisional**: whether 16 KiB of shadow stack is enough. Clang may spill
more to the shadow stack than riscv does to its real stack. Spike: run the
Phase-1 boot and fork tests with `KSTACK_USAGE_PROF` plus a high-water scan
of the canary region. If usage exceeds 12 KiB, raise `KSTACK_PAGES` to 8
(order-3 contiguous allocations).

### Other `vm_glue.c` KVA users

* `vslock` / `vsunlock` (`:182`, `:211`) wire user pages through the user
  map. The software user pmap handles this, and no kernel mapping is
  involved, so they work as is.
* `vm_imgact_map_page` / `vm_imgact_unmap_page` (`:244`, `:259`) use
  `sf_buf_alloc` (DMAP), so they work as is.
* `kernacc` (`:128`) checks `kernel_map` entries, so it returns false for
  DMAP memory. It has no MI caller (only the prototype,
  `vm/vm_extern.h:86`). Leave it.

### UMA

| Path | Selection (`vm/uma_core.c:2538-2558`, `:2612-2619`) | On wasm |
|---|---|---|
| `uma_small_alloc` (`:2085`) | `uk_ppera == 1` | already DMAP (`VM_PAGE_TO_DMAP`), works as is |
| `startup_alloc` (`:1879`) | before `BOOT_KVA` | `vm_page_alloc_noobj_contig_domain` plus `pmap_map(&bootmem, ...)` (`:1905`). Works as is once MD `pmap_map` returns the DMAP address. |
| `page_alloc` (`:1945`) | multi-page slabs | `kmem_malloc_domainset`, contiguous after the kmem change |
| `contig_alloc` (`:2074`) | `UMA_ZONE_CONTIG`, multi-page | `kmem_alloc_contig_domainset`, contiguous after the kmem change |
| `pcpu_page_alloc` (`:1957`) | `UMA_ZONE_PCPU` | `bytes == (mp_maxid+1) * PAGE_SIZE` (`:1971`). On UP, `uk_ppera == 1` and `uma_small_alloc` serves it. On SMP it collects scattered pages and maps them into `kva_alloc` KVA (`:1995-2000`). **Change**: under `VM_KVA_FLAT`, PCPU kegs use `page_alloc` / `page_free`, because per-CPU access needs only a contiguous VA (`zpcpu_get`). The per-CPU NUMA placement it gives up is irrelevant here. |
| `noobj_alloc` (`:2023`) | after `uma_zone_reserve_kva` | maps into `uk_kva` with `pmap_qenter` (`:2063`). Under `UMA_USE_DMAP` it is used only for `uk_ppera > 1` (`:5272-5273`), and no reserving zone in the config has multi-page slabs. **Provisional.** |
| `malloc_large` (`kern/kern_malloc.c:606`) | `malloc(9)` above `kmem_zmax` | `kmem_malloc_domainset`, contiguous after the kmem change. `vsetzoneslab` uses `pmap_kextract` of the DMAP address. |

So `UMA_USE_DMAP` is enough for single-page slabs, and the kmem change
covers multi-page slabs and `malloc_large`. Only `pcpu_page_alloc` needs
its own hunk.

## 4. Buffer cache, clustering, tarfs and md

### Where `b_data` gets a mapping

`buf_mapped(bp)` means `b_data != unmapped_buf`. A mapped buffer's
`b_kvabase` comes from `buffer_arena` (`bufkva_alloc`,
`kern/vfs_bio.c:2114`, called by `getnewbuf_kva`, `:3325`, and
`bp_unmapped_get_kva`, `:3872`). Its pages are entered by
`bpmap_qenter()` (`:1531`), which does
`pmap_qenter(trunc_page(b_data), b_pages, b_npages)` (`:1541`). The other
`pmap_qenter`/`qremove` calls on `trunc_page(b_data)` are:

* `vfs_vmio_iodone` (`:3025`): restores the mapping after bogus pages.
* `vfs_vmio_invalidate` (`:3042`) and `vfs_vmio_truncate` (`:3098`).
* `vfs_vmio_extend` (`:3204`, through `bpmap_qenter`).
* `vfs_unbusy_pages` (`:4693`) and `vfs_busy_pages` (`:4856`): bogus-page
  remaps.
* `vm_hold_load_pages` / `vm_hold_free_pages` (`:5056`, `:5075`): non-VMIO
  buffers.
* `vmapbuf` / `vunmapbuf` (`:5117`, `:5137`).

`biodone` (`:4472`) removes geom transient mappings (`:4496`). `bdata2bio`
(`:5261`) passes unmapped buffers down as `bio_ma`.

Under the MD rule in section 1, the calls that use `trunc_page(b_data)`
need no change once `b_data` is the DMAP address of `b_pages[0]`. They
become no-ops when the pages are contiguous and panic when they are not.

**Changes:**

* `bpmap_qenter()`: set
  `b_data = PHYS_TO_DMAP(VM_PAGE_TO_PHYS(b_pages[0])) + (b_offset & PAGE_MASK)`,
  then call `pmap_qenter` (which checks contiguity). `b_kvabase` stays a
  phantom token, so the `buffer_arena` accounting and space limits are
  unchanged. `bp_unmapped_get_kva` (`:3919-3922`) needs nothing more,
  because it ends in `bpmap_qenter`.
* `vfs_vmio_extend()` (`:3132`): when the buffer will be mapped,
  `desiredpages > 1`, and none of the pages is resident, allocate the run
  contiguously in the object (`vm_page_alloc_contig` at the pindexes)
  instead of page by page. This makes the multi-page mapped case
  contiguous by construction when the buffer is first created.
* `vfs_nonvmio_extend()` (`:4355`): under `VM_KVA_FLAT`, always use the
  `B_MALLOC` path (drop the `newbsize <= PAGE_SIZE/2` test, `:4360`), and
  grow by reallocating. `malloc` above a page is now contiguous kmem.
  `vm_hold_load_pages` is then unreachable. Few buffers in this config are
  non-VMIO: devfs and g_vfs device vnodes have VM objects.
* `vmapbuf()` (`:5100`): `mapbuf` callers (`kern_physio` pbuf path, CAM)
  are unreachable here (section 5). Leave it with the MD panic.

**Bounce versus contiguous.** PLAN.md proposes a bounce copy for
non-contiguous mapped buffers. A bounce breaks the aliasing between
`b_data` and the VM object's pages (mmap, `vfs_bio_getpages`, bogus-page
handling). Each read and write would need copy-in and copy-out hooks in
`bufdone`, `bwrite` and `brelse`. That is more mechanism than the rare case
justifies. This note replaces it with contiguous allocation in
`vfs_vmio_extend` plus the MD panic for the residual case: pages already
resident and scattered. A counter on that panic path, run as a
warning-and-refuse in a spike build, measures whether a bounce is ever
needed.

**How often a VMIO buffer spans pages with a 4 KiB block size.** With
`PAGE_SIZE` 4096 (`wasm/include/param.h:93`) and `newfs -b 4096`, every
data, directory, indirect, inode and cylinder-group block is one
block-aligned page. UFS places the cylinder group at a block boundary
(`fs_cblkno` rounds up to `fs_frag`). Fragments are smaller than a page and
stay inside it. The one multi-page metadata buffer is the superblock:
`SBLOCKSIZE` 8192 (`ufs/ffs/fs.h:74`), read by `ffs_use_bread()` →
`bread(devvp, ..., 8192)` (`ufs/ffs/ffs_vfsops.c:1241`) at mount time,
when its pages are not yet resident, so the `vfs_vmio_extend` change makes
it contiguous. A buffer can also span pages if the partition does not start
on a 4 KiB boundary. The image builder must align partitions. Bogus pages
cannot occur in a one-page buffer: a fully valid page makes the buffer
`B_CACHE`, so no read is issued. With a block size above 4 KiB, directory
and indirect buffers span pages routinely. **The 4 KiB block size is
therefore load-bearing**: `ffs_mountfs` should refuse `fs_bsize >
PAGE_SIZE` under `VM_KVA_FLAT` (UFS is a later phase; one small hunk).

**Clustering.** `noclusterr`/`noclusterw` stop `ffs_read`/`ffs_write` from
calling `cluster_read`/`cluster_write` (`ufs/ffs/ffs_vnops.c:767`,
`:1034`). They do **not** stop `vfs_bio_awrite()` (`kern/vfs_bio.c:3257`),
which clusters any `VREG` buffer with `B_CLUSTEROK` (`:3277-3301`), and
`ffs_balloc` sets that flag on indirect blocks as well
(`ufs/ffs/ffs_balloc.c:283`, `:362`, and others). A cluster of unmapped
data buffers stays unmapped (`kern/vfs_cluster.c:888-896`), which is fine.
A cluster of mapped buffers is a pbuf whose `b_data` is built from its
phantom `b_kvabase`, and it reaches `pmap_qenter` at `vfs_cluster.c:542`
and `:1021`, where the MD rule panics. **Change**: under `VM_KVA_FLAT`,
`cluster_rbuild` (`:340`) and `cluster_wbuild` (`:806`) do not add a
mapped buffer to a cluster; they fall back to single-buffer I/O. Disabling
clustering is therefore not enough without this hunk. With it, the mount
flags are not needed.

### tarfs

tarfs (`fs/tarfs`) does not use the buffer cache for `read(2)`.
`tarfs_read` copies from the backing vnode through `VOP_READ`
(`fs/tarfs/tarfs_io.c:128`, `:428`), and the zstd path uses `malloc`
buffers (`:375`, `:395`). Its page-in path, however, is the **generic
vnode pager**. tarfs has a `vop_bmap` and a `vop_strategy` but no
`vop_getpages` (`fs/tarfs/tarfs_vnops.c:687-703`), so a page fault on an
mmapped or executed tarfs file goes through
`vnode_pager_generic_getpages()` (`vm/vnode_pager.c:891`). Since tarfs does
not set `MNTK_UNMAPPED_BUFS`, that function maps up to `maxphys` of
scattered pages into a pbuf with `pmap_qenter` (`:1092-1099`), and
`tarfs_strategy` reads into `b_data` (`tarfs_vnops.c:637`). This is the
first exec from the root file system. **Changes**:

* `tarfs_mount` sets `MNTK_UNMAPPED_BUFS`. `tarfs_strategy` builds a
  `UIO_SYSSPACE` uio with one iovec per page at `PHYS_TO_DMAP` when the
  buffer is unmapped (offset `b_offset` in the first page).
* `vnode_pager_generic_getpages_done()` (`:1163`): the partial-page tail
  is zeroed by mapping the buffer (`:1176-1181`). Under `VM_KVA_FLAT`,
  zero it per page with `pmap_zero_page_area` instead.

When tarfs reads the md device, `VOP_READ` on devfs goes to `physread` →
`physio` (section 5). With a user uio it takes the unmapped path. With
tarfs's own `UIO_SYSSPACE` uio it passes `bio_data` through unchanged
(`kern/kern_physio.c:91`, `:167`).

### md(4)

* **MD_PRELOAD** (the root): `mdstart_preload()` (`dev/md/md.c:865`) uses
  `bcopy` to and from `bio_data`, but it does not set
  `G_PF_ACCEPT_UNMAPPED` (`md.c:1336-1346`). Unmapped bios from physio or
  UFS are therefore sent through `g_io_transient_map_bio()`
  (`geom/geom_io.c:481-485`, `:749`), which calls `pmap_qenter` on
  `transient_arena` KVA (`:785`) and panics. **Change**: accept unmapped
  bios for `MD_PRELOAD` and, in `mdstart_preload`, copy per page through
  `PHYS_TO_DMAP` of `bio_ma[]` for `BIO_UNMAPPED`. The preloaded image
  itself is linear memory, reached through `pmap_mapdev_attr` (`:2139`) or
  the loader's metadata pointer, both identity on wasm.
* **MD_MALLOC** already accepts unmapped bios and copies through
  `md_malloc_move_ma` (`:512`, `:674-678`) with MD page-copy primitives.
  Works as is.
* **MD_VNODE**: the unmapped branch maps `bio_ma` into the
  `kva_alloc(maxphys + PAGE_SIZE)` window with `pmap_qenter` (`:984`,
  `:1020`). **Change**: build one iovec per page at `PHYS_TO_DMAP`, as the
  `BIO_VLIST` branch above it already does (`:960-974`). The `kva_alloc`
  at `:1515` then stays as an unused phantom token, or can go.
* **MD_SWAP**: copies with `pmap_copy_pages` / `pmap_zero_page*`
  (`:1097-1154`). Works as is.

With md fixed, every provider in the config accepts unmapped bios, so
`g_io_transient_map_bio` is unreachable. **Change** (defensive): under
`VM_KVA_FLAT` it uses the DMAP address when `bio_ma` is contiguous and
otherwise fails the bio with `EDEADLK` and a counter. `biodone`'s
transient unmap (`kern/vfs_bio.c:4489-4498`) is then not reached.

## 5. Other MI KVA users

| File | KVA use | Verdict |
|---|---|---|
| `sys/sf_buf.h`, `kern/subr_sfbuf.c` | wasm uses the DMAP `sf_buf` (`wasm/include/sf_buf.h:41-44`), like riscv and arm64. `subr_sfbuf.c` is not built. | works as is |
| `kern/kern_sharedpage.c:128-129` | `kva_alloc` + `pmap_qenter` of one page | small change: DMAP address |
| `kern/kern_physio.c` | `geom_dev` always sets `SI_UNMAPPED` (`geom/geom_dev.c:396`), so user I/O takes the unmapped path (`:94-97`, `:163-167`). The pbuf `pmap_qenter` (`:161`) is only for non-GEOM character devices that use `physread`; there are none in the config. | works as is (the MD panic catches the pbuf path) |
| `kern/vfs_aio.c` | same `SI_UNMAPPED` test (`:1282`). The pbuf `pmap_qenter` (`:1346`) is not reached for GEOM devices. | works as is |
| `vm/uiomove_fromphys` (MD) | riscv implements it with the DMAP | MD, works |
| `kern/sys_pipe.c` | Direct writes use `vm_fault_quick_hold_pages` + `uiomove_fromphys` (`:852`, `:1054`). The current tree has no `pmap_qenter` there, so PLAN.md's note is out of date. Buffered pipes use the pageable `pipe_map`. | small change: kmem for the buffer (section 2) |
| `kern/kern_exec.c` | `exec_map_first_page` uses `sf_buf_alloc` (`:1204`) and works. `imgact_elf.c` uses `sf_buf` (`:548`, `:604`, `:716`) and works. The argument buffers live in the pageable `exec_map` (`:1564`). | small change: kmem for the args (section 2) |
| `vm/vm_pager.c:504` | pbuf `b_kvabase` | phantom, works as is |
| `vm/vnode_pager.c` | `input_smlfs` / `input_old` use `sf_buf` (`:688`, `:788`) and work. `generic_getpages` maps into the pbuf (`:1098`, `:1179`). | change: tarfs unmapped plus per-page tail zeroing (section 4) |
| `vm/swap_pager.c` | `standard` in `conf/files:5460`. Swap I/O maps at `:999`, `:1732`. With no swap device configured it is not reached. `uma_zone_reserve_kva` at boot (`:749`, `:771`) uses single-page slabs. | leave out (no `swapon`). Optional: refuse `swapon` under `VM_KVA_FLAT`. |
| `geom/geom_io.c` | `g_io_transient_map_bio` (`:749-790`) | unreachable after the md change; defensive change (section 4) |
| `kern/kern_malloc.c` | No `kmem_map`. `malloc_large` and `contigmalloc` go through kmem. `vtoslab` uses `pmap_kextract`. | works after the kmem change |
| `vm/vm_page.c:555`, `:622`, `:650`, `vm/vm_reserv.c:1474` | `pmap_map` at startup | MD `pmap_map` returns the DMAP address; works |
| `kern/link_elf.c:1270`, `kern/uipc_shm.c:1893` | wired kernel mappings of objects | leave out (no kldload from a file, no `shm_map` caller) |
| `kern/kern_kcov.c`, nfs, smbfs, `p9fs` | `pmap_qenter` | not in the config; leave out |

## 6. Verdict and patch plan

**Go.** Nothing in the config needs a mapping other than the DMAP once
the hunks below are applied. Every remaining `pmap_qenter`,
`pmap_qremove` or `pmap_enter(kernel_pmap)` either becomes a checked no-op
or panics on its first use.

All hunks are conditional on `VM_KVA_FLAT` from
`sys/wasm/include/vmparam.h`.

| # | File | Function | Change | ~Lines |
|---|---|---|---|---|
| 1 | `vm/vm_kern.c` | new `kmem_flat_alloc`; `kmem_malloc_domain`, `kmem_alloc_attr_domain`, `kmem_alloc_contig_domain`, `kmem_free`; `kmem_back_domain` / `kmem_unback` | contiguous noobj pages returned at the DMAP address; free by `PHYS_TO_VM_PAGE`; panic in back/unback | 110 |
| 2 | `vm/vm_kern.c` | `kmem_init_zero_region` | zero region from `kmem_malloc(M_ZERO)` | 8 |
| 3 | `vm/vm_init.c` | `vm_ksubmap_init` | skip the `exec_map` / `pipe_map` submaps | 6 |
| 4 | `kern/kern_exec.c` | `exec_prealloc_args_kva`, `exec_release_args_kva` | args from `kmem_malloc`; no madvise; cap prealloc at `ncpu + 1` | 25 |
| 5 | `kern/sys_pipe.c` | `pipespace_new`, `pipe_free_kmem` | buffer from `kmem_malloc` / `kmem_free` | 25 |
| 6 | `vm/vm_glue.c` | `vm_thread_stack_create`, `vm_thread_stack_dispose` | kstack is contiguous kmem; no guard page | 25 |
| 7 | `vm/uma_core.c` | `keg_ctor` allocf/freef selection, `zone_kva_available` | PCPU kegs use `page_alloc` / `page_free` | 10 |
| 8 | `kern/kern_sharedpage.c` | `shared_page_init` | DMAP address instead of `kva_alloc` + `qenter` | 6 |
| 9 | `kern/vfs_bio.c` | `bpmap_qenter` | `b_data` from the DMAP address of `b_pages[0]` | 10 |
| 10 | `kern/vfs_bio.c` | `vfs_vmio_extend`, `vfs_nonvmio_extend` | contiguous page run for fresh multi-page mapped buffers; non-VMIO always `B_MALLOC` | 45 |
| 11 | `kern/vfs_cluster.c` | `cluster_rbuild`, `cluster_wbuild` | never cluster mapped buffers | 15 |
| 12 | `vm/vnode_pager.c` | `vnode_pager_generic_getpages_done` | zero the tail per page instead of mapping | 15 |
| 13 | `fs/tarfs/tarfs_vfsops.c`, `tarfs_vnops.c` | `tarfs_mount`, `tarfs_strategy` | set `MNTK_UNMAPPED_BUFS`; per-page iovec for unmapped buffers | 40 |
| 14 | `dev/md/md.c` | `mdinit`, `mdstart_preload`, `mdstart_vnode` | MD_PRELOAD accepts unmapped bios (per-page copy); MD_VNODE uses a per-page iovec instead of `pmap_qenter` | 60 |
| 15 | `geom/geom_io.c` | `g_io_transient_map_bio` | DMAP if contiguous, else fail with a counter | 15 |
| 16 | `ufs/ffs/ffs_vfsops.c` (UFS phase) | `ffs_mountfs` | refuse `fs_bsize > PAGE_SIZE` | 6 |

The total is about 430 lines over 15 files. Hunks 1 to 8 are needed for
boot to init. Hunks 9 to 15 are needed for the tarfs and md root and for
exec. Hunk 16 waits for UFS. Following CLAUDE.md, each group lands as a
separate MI commit that says why wasm needs it.

## 7. Open risks and provisional points

| Risk or point | Status | How to settle it | If it fails |
|---|---|---|---|
| Fragmentation of contiguous kernel allocations. Churning sizes: kstacks (4 pages, order 2), pipes (16 or 64 KiB), exec args (516 KiB, preallocated at boot), `malloc_large`, multi-page UMA slabs. `VM_NFREEORDER` is 12 (`wasm/include/vmparam.h:96`). | risk, as with Linux `VMALLOC_FLAT` | Long-running `pkg` / build workload. Record `vm.phys_free`, kmem allocation failures and `vm_page_reclaim_contig` calls. | `kmem_flat_alloc` already reclaims and relocates movable user pages, as `kmem_alloc_contig_pages` does. Next steps: a per-size kstack cache, smaller pipe buffers, and keeping exec args resident. |
| Shadow stack fits in `KSTACK_PAGES` 4 | provisional | Canary high-water check under the Phase-1 boot and fork tests | raise to 8 pages |
| No `uma_zone_reserve_kva` zone has `uk_ppera > 1` (`noobj_alloc` unreached) | provisional | boot with an INVARIANTS assert in `noobj_alloc` under `VM_KVA_FLAT`; check `vm.uma.*.keg.ppera` for swblk / swpctrie | route `noobj_alloc` through `kmem_flat_alloc` |
| Resident scattered pages in a multi-page mapped buffer (residual of hunk 10) | provisional: expected never with 4 KiB UFS | counter on the MD `pmap_qenter` failure path in a spike build running a UFS stress test | add a bounce for that case only |
| `vm_page_alloc_noobj_contig_domain` returns exactly `npages` (no power-of-two rounding) | believed true (`vm_phys_alloc_contig` trims the tail); not re-read here | read `vm/vm_phys.c` `vm_phys_alloc_contig` | round kmem sizes up to the order and track the size |
| tarfs's read path accepts a multi-iovec `UIO_SYSSPACE` uio (`tarfs_read_file`, zstd path) | provisional | exec a binary from a zstd-compressed tarfs root | bounce in `tarfs_strategy` through a contiguous `malloc` buffer |
| The phantom KVA range traps on access in the host engine | expected (any out-of-bounds wasm access traps) | MD unit test: touch `unmapped_buf` and expect a trap | place the phantom range at the top of the 64-bit space |
| Anything else needing more than the DMAP | none found in the config | the MD panics in `pmap_qenter`, `pmap_kenter`, `pmap_enter(kernel_pmap)` and kernel faults name any caller missed here at first use | handle per caller |
