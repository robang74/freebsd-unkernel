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
