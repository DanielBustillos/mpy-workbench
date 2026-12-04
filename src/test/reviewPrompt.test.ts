import { test } from "node:test";
import * as assert from "node:assert/strict";
import { initialReviewState, countSuccess, shouldAskForReview, afterReviewAnswer, readReviewState, ReviewState } from "../reviewPrompt";

const DAY = 24 * 60 * 60 * 1000;
const T0 = 1_800_000_000_000;

/** `n` successes one minute apart starting at `start`. */
function used(n: number, start = T0, s: ReviewState = initialReviewState()): ReviewState {
  for (let i = 0; i < n; i++) s = countSuccess(s, start + i * 60_000);
  return s;
}

test("not asked before 10 successes and 3 days", () => {
  assert.equal(shouldAskForReview(used(9), T0 + 10 * DAY), false);
  assert.equal(shouldAskForReview(used(10), T0 + 2 * DAY), false);
  assert.equal(shouldAskForReview(used(10), T0 + 3 * DAY), true);
});

test("a burst (Upload all, Save All) counts once", () => {
  let s = initialReviewState();
  for (let i = 0; i < 30; i++) s = countSuccess(s, T0 + i * 100);
  assert.equal(s.successes, 1);
  s = countSuccess(s, T0 + 30 * 100 + 6000);
  assert.equal(s.successes, 2);
});

test("leave a review or don't ask again: never asked again", () => {
  for (const a of ["review", "never"] as const) {
    const s = afterReviewAnswer(used(10), a, T0 + 3 * DAY);
    assert.equal(shouldAskForReview(used(50, T0 + 4 * DAY, s), T0 + 400 * DAY), false);
  }
});

test("later asks once more after two weeks, then never", () => {
  const asked = T0 + 3 * DAY;
  let s = afterReviewAnswer(used(10), "later", asked);
  assert.equal(shouldAskForReview(s, asked + 13 * DAY), false);
  assert.equal(shouldAskForReview(s, asked + 14 * DAY), true);
  s = afterReviewAnswer(s, "dismissed", asked + 14 * DAY);
  assert.equal(s.done, true);
  assert.equal(shouldAskForReview(s, asked + 400 * DAY), false);
});

test("a stored state that is missing or malformed starts over safely", () => {
  assert.deepEqual(readReviewState(undefined), initialReviewState());
  assert.deepEqual(readReviewState("x"), initialReviewState());
  const s = readReviewState({ successes: 12, firstSuccessAt: T0, done: "yes", laterCount: NaN });
  assert.equal(s.successes, 12);
  assert.equal(s.done, false);
  assert.equal(s.laterCount, 0);
  assert.equal(shouldAskForReview(s, T0 + 3 * DAY), true);
});
