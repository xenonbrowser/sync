import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// web/scripts/deploy-vercel.sh needs this option to deploy staging, and Convex leaves it out of its help. An
// unacceptable value makes the CLI name the acceptable ones before it reads a key or reaches the network.
test("convex deploy still accepts the hidden option that Vercel's staging build needs", () => {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const args = ["deploy", "--check-build-environment", "?"];
  const { status, stderr } = spawnSync("node_modules/.bin/convex", args, { cwd, encoding: "utf8" });
  expect(status).not.toBe(0);
  expect(stderr).toContain("Allowed choices are enable, disable");
});
