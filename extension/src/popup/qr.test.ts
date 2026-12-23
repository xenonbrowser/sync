import { expect, it } from "vitest";
import { verifierOf } from "../hosted/crypto";
import { qrModules } from "./qr";

// The whole symbol as python-qrcode 8 draws it for the same text at version 8,
// level L and mask 0, which OpenCV reads back.
it("draws the standard symbol for a pairing request", async () => {
  const point = "BAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0A";
  const text = `xenon-pair:1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8:0198f1f2-7b9c-4d2d-ae45-2a7b2b4c8d10:${point}`;
  const rows = qrModules(text).map((row) => row.map(Number).join(""));

  expect(rows).toHaveLength(49);
  // Its SHA-256.
  expect(await verifierOf(rows.join("\n"))).toBe("58a4f6e174782949825749e47195ccb6c922bfb1fa81d64f85138f5b2becfadc");
});
