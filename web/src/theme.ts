// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The page's light and dark themes. The page's colours are CSS custom
// properties (style.css): light by default, dark when the system prefers
// it, and either one when <html data-theme> names it (the Settings
// choice; index.html sets it before the page draws). The terminals take
// the matching xterm.js theme, and follow a change at once. Both palettes
// keep ANSI colours readable on their background, and the terminals
// lighten or darken any colour pair below MIN_CONTRAST (xterm's
// minimumContrastRatio), as white or bright yellow text on the light
// background would be.
import type { ITheme } from "@xterm/xterm";

export type ThemeChoice = "system" | "light" | "dark";
export const THEME_CHOICES: readonly ThemeChoice[] = ["system", "light", "dark"];

/** WCAG's ratio for body text. */
export const MIN_CONTRAST = 4.5;

const LIGHT: ITheme = {
	background: "#ffffff",
	foreground: "#1f2328",
	cursor: "#c8282e",
	cursorAccent: "#ffffff",
	selectionBackground: "#c9dcf5",
	black: "#24292f",
	red: "#cf222e",
	green: "#116329",
	yellow: "#7d4e00",
	blue: "#0969da",
	magenta: "#8250df",
	cyan: "#1b7c83",
	white: "#6e7781",
	brightBlack: "#57606a",
	brightRed: "#a40e26",
	brightGreen: "#1a7f37",
	brightYellow: "#633c01",
	brightBlue: "#218bff",
	brightMagenta: "#a475f9",
	brightCyan: "#3192aa",
	brightWhite: "#8c959f",
};

const DARK: ITheme = {
	background: "#1e2228",
	foreground: "#dde1e6",
	cursor: "#ef4a50",
	cursorAccent: "#1e2228",
	selectionBackground: "#3e4655",
	black: "#3f4451",
	red: "#e06c75",
	green: "#98c379",
	yellow: "#e5c07b",
	blue: "#61afef",
	magenta: "#c678dd",
	cyan: "#56b6c2",
	white: "#d7dae0",
	brightBlack: "#7f8794",
	brightRed: "#ef7b84",
	brightGreen: "#a9d78c",
	brightYellow: "#f0cf8c",
	brightBlue: "#7cc0f7",
	brightMagenta: "#d690ea",
	brightCyan: "#6cc9d4",
	brightWhite: "#ffffff",
};

let choice: ThemeChoice = "system";
const prefersDark = matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();
prefersDark.addEventListener("change", () => {
	if (choice === "system")
		for (const f of listeners) f();
});

/** The terminals' theme now. */
export function termTheme(): ITheme {
	return choice === "dark" || (choice === "system" && prefersDark.matches) ? DARK : LIGHT;
}

/** Apply a choice: the page's colours and the terminals' (onThemeChange). */
export function setTheme(c: ThemeChoice): void {
	choice = c;
	if (c === "system")
		delete document.documentElement.dataset.theme;
	else
		document.documentElement.dataset.theme = c;
	for (const f of listeners)
		f();
}

/** Call `f` whenever the theme in effect may have changed. */
export function onThemeChange(f: () => void): void {
	listeners.add(f);
}
