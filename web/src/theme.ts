// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The page's light and dark themes. The page's colours are CSS custom
// properties (style.css): light by default, dark when the system prefers
// it, and either one when <html data-theme> names it (the Settings
// choice; index.html sets it before the page draws). The terminals are
// black in both (TERM_THEME), as a console is; only the chrome around
// them follows the theme.
import type { ITheme } from "@xterm/xterm";

export type ThemeChoice = "system" | "light" | "dark";
export const THEME_CHOICES: readonly ThemeChoice[] = ["system", "light", "dark"];

/** The terminals' colours; style.css's --term-bg and --term-fg match. */
export const TERM_THEME: ITheme = {
	background: "#0b0d10",
	foreground: "#e6e8eb",
	cursor: "#e5343a",
	cursorAccent: "#0b0d10",
	selectionBackground: "#2a3140",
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

/** Apply a choice: the page's colours. */
export function setTheme(c: ThemeChoice): void {
	if (c === "system")
		delete document.documentElement.dataset.theme;
	else
		document.documentElement.dataset.theme = c;
}

