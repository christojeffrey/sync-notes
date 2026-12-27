import { expect, test } from "bun:test";
import { mergeTextChange } from "../src/text-merge";

test("two changes in different places both stay, whichever comes first", () => {
  expect(mergeTextChange("one two three", "one two THREE!", "1 two three")).toBe("1 two THREE!");
  expect(mergeTextChange("one two three", "1 two three", "one two THREE!")).toBe("1 two THREE!");
});

test("two changes in one place have no merged text", () => {
  expect(mergeTextChange("one two three", "one 2 three", "one TWO three")).toBeNull();
});

test("two devices that made the same change need no merge", () => {
  expect(mergeTextChange("one two", "one 2", "one 2")).toBe("one 2");
});
