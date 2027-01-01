import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import i18n from "../i18n";
import en from "../i18n/locales/en";
import ja from "../i18n/locales/ja";
import zh from "../i18n/locales/zh";
import {
  errorMessage,
  errorText,
  photoProfileText,
  processingMessage,
} from "./model";
import { clipErrorText } from "./snapshot";
import type { PhotoInfo } from "./types";

function flattenKeys(
  value: Record<string, unknown>,
  prefix = "",
  out: string[] = []
): string[] {
  for (const [key, entry] of Object.entries(value)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      flattenKeys(entry as Record<string, unknown>, full, out);
    } else {
      out.push(full);
    }
  }
  return out.sort();
}

function collectRustUiErrorCodes(directory: string): string[] {
  const codes = new Set<string>();
  const pattern = /\bui_err(?:_p)?\(\s*"([a-zA-Z0-9_.]+)"/g;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.name.endsWith(".rs") &&
        !entry.name.endsWith("_tests.rs") &&
        entry.name !== "tests.rs"
      ) {
        const source = readFileSync(full, "utf8");
        const prod = source.split("#[cfg(test)]")[0];
        for (const match of prod.matchAll(pattern)) {
          codes.add(match[1]);
        }
      }
    }
  };
  walk(directory);
  return [...codes].sort();
}

afterEach(async () => {
  await i18n.changeLanguage("zh");
});
const info: PhotoInfo = {
  path: "/photo.png",
  filename: "photo.png",
  size: 100,
  format: "png",
  width: 10,
  height: 10,
  stored_width: 10,
  stored_height: 10,
  bit_depth: 16,
  has_alpha: false,
  orientation: 1,
  color_profile: "Camera vendor ICC",
  color_status: "embedded",
  source_version: "v1",
};

it.each([
  [
    "en",
    [
      "Reading photo information",
      "Decoding and converting to sRGB",
      "Applying LUT",
      "Writing and verifying photo",
    ],
    "Untagged color space",
    "Invalid ICC or channel mismatch",
  ],
  [
    "ja",
    [
      "写真情報を読み込み中",
      "デコードして sRGB に変換中",
      "LUT を適用中",
      "写真を書き込み、検証中",
    ],
    "色空間が未指定",
    "ICC が無効、またはチャンネルが一致しません",
  ],
] as const)(
  "translates native photo stages and built-in profiles in %s while preserving vendor names",
  async (language, stages, unknown, invalid) => {
    await i18n.changeLanguage(language);
    expect(
      ["photo.read", "photo.normalize", "photo.lut", "photo.write"].map(
        processingMessage
      )
    ).toEqual(stages);
    expect(processingMessage("解码并转换到 sRGB")).toBe(stages[1]);
    expect(
      photoProfileText({
        ...info,
        color_status: "unknown",
        color_profile: "未标记色彩空间",
      })
    ).toBe(unknown);
    expect(
      photoProfileText({
        ...info,
        color_status: "invalid",
        color_profile: "无效或通道不匹配的 ICC",
      })
    ).toBe(invalid);
    expect(photoProfileText(info)).toBe("Camera vendor ICC");
  }
);

it("decodes nested persistence errors without leaking the wire protocol", async () => {
  await i18n.changeLanguage("en");
  const reason = "\u001fws.too_large\u001f\u001f工作区超过 8 MB";
  const encoded = `\u001fws.autosave_blocked\u001f${JSON.stringify({
    reason,
  })}\u001f已停止保存`;
  const message = errorMessage(new Error(encoded));
  expect(message).toContain("The workspace file exceeds 8 MB");
  expect(message).not.toContain("\u001f");
  expect(errorText(new Error(encoded))).toBe(encoded);
});

it("translates persisted structured failures at display time", async () => {
  const encoded =
    "\u001fphoto.input_profile_unknown\u001f\u001f照片未标记色彩空间";
  await i18n.changeLanguage("en");
  expect(clipErrorText(encoded)).toBe(
    "The photo has no color profile; explicitly assign its input color space."
  );
  await i18n.changeLanguage("ja");
  expect(clipErrorText(encoded)).toBe(
    "写真にカラープロファイルがありません。入力色空間を明示的に指定してください。"
  );
});

it("keeps zh, en, and ja locale keys in exact parity and covers every backend ui_err code", () => {
  const zhKeys = flattenKeys(zh);
  const enKeys = flattenKeys(en);
  const jaKeys = flattenKeys(ja);
  expect(enKeys).toEqual(zhKeys);
  expect(jaKeys).toEqual(zhKeys);

  const errorKeys = new Set(flattenKeys(en.errors));
  const rustCodes = collectRustUiErrorCodes(
    path.resolve(process.cwd(), "src-tauri/src")
  );
  expect(rustCodes.length).toBeGreaterThan(100);
  const missing = rustCodes.filter((code) => !errorKeys.has(code));
  expect(missing).toEqual([]);
});

it("translates nested config save failures, playback errors, and export progress in en and ja", async () => {
  const inner = `\u001fconfig.read_failed\u001f${JSON.stringify({
    path: "/etc/config.json",
    error: "permission denied",
  })}\u001f无法读取配置文件`;
  const blocked = `\u001fconfig.save_blocked\u001f${JSON.stringify({
    reason: inner,
  })}\u001f已阻止保存`;
  const progress = `\u001fprogress.hw_fallback\u001f${JSON.stringify({
    codec: "libx264",
  })}\u001f硬件编码回退，使用 libx264 重试`;
  const playback =
    "\u001fplayback.unsupported_space\u001f\u001f实时回放仅支持自动识别或 Rec.709 输入";

  await i18n.changeLanguage("en");
  const blockedEn = errorMessage(blocked);
  expect(blockedEn).toContain("Could not read the settings file");
  expect(blockedEn).toContain("/etc/config.json");
  expect(blockedEn).not.toContain("\u001f");
  expect(processingMessage(progress)).toBe(
    "Hardware encoding fell back; retrying with libx264"
  );
  expect(errorMessage(playback)).toContain("Real-time playback supports only");

  await i18n.changeLanguage("ja");
  const blockedJa = errorMessage(blocked);
  expect(blockedJa).toContain("設定ファイルを読み取れません");
  expect(blockedJa).not.toContain("\u001f");
  expect(processingMessage(progress)).toContain("libx264");
  expect(errorMessage(playback)).toContain("リアルタイム再生");
});
