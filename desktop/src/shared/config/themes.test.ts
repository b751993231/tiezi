import { afterEach, expect, test, vi } from "vitest";
import {
  applyThemeClasses, clearThemeClasses, getDefaultTheme, migrateThemeSettings, normalizeThemeId
} from "./themes";

afterEach(() => vi.unstubAllGlobals());

for (const [platform, nativeTheme] of [["MacIntel", "macos"], ["Win32", "mica"]]) {
  test(`${platform}: default theme is the platform native one`, () => {
    vi.stubGlobal("navigator", { platform, userAgent: platform });
    expect(getDefaultTheme()).toBe(nativeTheme);
  });

  test(`${platform}: every stored theme id normalizes to the default`, () => {
    vi.stubGlobal("navigator", { platform, userAgent: platform });
    for (const id of ["mica", "macos", "acrylic", "retro", "paper", "sakura", "store-custom", ""]) {
      expect(normalizeThemeId(id)).toBe(nativeTheme);
    }
  });

  test(`${platform}: migration rewrites a retired theme and keeps everything else`, () => {
    vi.stubGlobal("navigator", { platform, userAgent: platform });
    const before = { "app.theme": "sakura", "app.color_mode": "dark", "app.custom_background": "/image.png" };
    const migrated = migrateThemeSettings(before);
    expect(migrated).toEqual({ ...before, "app.theme": nativeTheme });
    expect(before["app.theme"]).toBe("sakura");
    // Already on the default: returned untouched (same reference, no save triggered).
    const settled = { "app.theme": nativeTheme, "app.color_mode": "dark" };
    expect(migrateThemeSettings(settled)).toBe(settled);
    expect(migrateThemeSettings({ "app.color_mode": "dark" })).toEqual({ "app.color_mode": "dark" });
  });
}

test("applying the theme clears retired and installed classes, keeps dark mode", () => {
  vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Mac" });
  const classes = new Set(["theme-sakura", "theme-store-custom", "dark-mode"]);
  const target = { classList: {
    add: (...names: string[]) => names.forEach(n => classes.add(n)),
    remove: (...names: string[]) => names.forEach(n => classes.delete(n)),
    [Symbol.iterator]: () => classes.values()
  } } as unknown as Element;
  applyThemeClasses("paper", target);
  expect([...classes].sort()).toEqual(["dark-mode", "theme-macos"]);
  clearThemeClasses(target);
  expect([...classes]).toEqual(["dark-mode"]);
});
