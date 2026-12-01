// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Feed a boot log through unkernel's ConsoleRouter (as the page does) and
// check the split: the kernel's banner and messages are kernel lines, the
// shell's output is user output. With --prompt, LOG is a boot stopped at
// the kernel's mountroot> prompt, which must be shown (user output), as
// must what is typed at it.
//   node tests/klog-split.ts [--prompt] LOG
import { readFileSync } from "node:fs";
import { ConsoleRouter } from "../unkernel/js/core/console.ts";

const kernel: string[] = [];
let user = "";
const router = new ConsoleRouter({
	onKernelLine: (line) => kernel.push(line),
	onUserOutput: (text) => { user += text; },
	holdMs: 0,
});
const prompt = process.argv[2] === "--prompt";
router.write(readFileSync(process.argv[prompt ? 3 : 2]));
router.flush();

const fails: string[] = [];
const want = (ok: boolean, what: string) => { if (!ok) fails.push(what); };
want(kernel.some((l) => /Copyright \(c\) 1992-/.test(l)), "the kernel banner is a kernel line");
want(!/Copyright \(c\) 1992-/.test(user), "the banner is not user output");
if (prompt) {
	want(/mountroot> /.test(user), "the mountroot> prompt is user output");
	want(/klog-typed/.test(user), "what is typed at the prompt is shown");
} else {
	want(kernel.some((l) => /kwblk0/.test(l)), "a driver message is a kernel line");
	want(/klog-marker-42-ok/.test(user), "shell output is user output");
	want(!kernel.some((l) => /klog-marker/.test(l)), "shell output is not a kernel line");
}
console.log(`kernel lines: ${kernel.length}`);
for (const f of fails) console.log(`FAIL: ${f}`);
process.exit(fails.length ? 1 : 0);
