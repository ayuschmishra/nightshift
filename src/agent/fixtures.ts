import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** The cart module as it was with the off-by-one bug, kept so agent tests do not depend on the live bug. */
export const BUGGY_CART_SOURCE = `export interface CartItem {
  name: string;
  price: number;
  quantity: number;
}

export function cartTotal(items: CartItem[]): number {
  let total = 0;
  for (let i = 0; i < items.length - 1; i++) {
    total += items[i].price * items[i].quantity;
  }
  return total;
}
`;

export const CART_TEST_SOURCE = `import { test } from "node:test";
import assert from "node:assert/strict";
import { cartTotal } from "./cart.js";

test("cartTotal sums price * quantity over every item", () => {
  const items = [
    { name: "pen", price: 2, quantity: 3 },
    { name: "notebook", price: 5, quantity: 1 },
    { name: "bag", price: 20, quantity: 1 },
  ];
  assert.equal(cartTotal(items), 31);
});
`;

/** Abridged output of the real failing run against BUGGY_CART_SOURCE. */
export const RECORDED_FAILURE = {
  exitCode: 1,
  passed: false,
  files: ["dist/cart.test.js", "dist/index.test.js"],
  output: [
    "✖ cartTotal sums price * quantity over every item",
    "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    "  11 !== 31",
    "ℹ tests 3",
    "ℹ pass 2",
    "ℹ fail 1",
  ].join("\n"),
};

/** Writes the given files (paths relative to the root) into a fresh temporary project root. */
export function makeFixtureRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "nightshift-agent-"));
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}
