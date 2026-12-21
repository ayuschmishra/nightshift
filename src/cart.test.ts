import { test } from "node:test";
import assert from "node:assert/strict";
import { cartTotal } from "./cart.js";

test("cartTotal of an empty cart is 0", () => {
  assert.equal(cartTotal([]), 0);
});

test("cartTotal sums price * quantity over every item", () => {
  const items = [
    { name: "pen", price: 2, quantity: 3 },
    { name: "notebook", price: 5, quantity: 1 },
    { name: "bag", price: 20, quantity: 1 },
  ];
  assert.equal(cartTotal(items), 31);
});
