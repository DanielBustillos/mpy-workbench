// When to ask for a Marketplace review. No vscode import, so it is unit-tested.
//
// Asked once, to someone it is working for: after several successful uploads, at
// least a few days after the first one. "Later" asks once more two weeks on; "Leave a
// review" and "Don't ask again" end it for good.

export interface ReviewState {
  /** Successful board operations, with bursts (Upload all, Save All) counted once. */
  successes: number;
  /** When the first success was counted (ms). */
  firstSuccessAt?: number;
  /** When the last success was counted (ms), to fold bursts into one. */
  lastSuccessAt?: number;
  /** When "Later" (or closing the message) was last answered (ms). */
  laterAt?: number;
  /** How many times the answer was "Later". */
  laterCount: number;
  /** Reviewed or "Don't ask again": never ask. */
  done: boolean;
}

const DAY = 24 * 60 * 60 * 1000;
export const REVIEW_RULES = {
  minSuccesses: 10,
  minDaysSinceFirst: 3,
  daysAfterLater: 14,
  /** "Later" this many times ends it, like "Don't ask again". */
  maxLater: 2,
  /** Successes closer together than this are one (Upload all puts many files up). */
  burstMs: 5000,
};

export function initialReviewState(): ReviewState {
  return { successes: 0, laterCount: 0, done: false };
}

/** Reads a stored state, tolerating anything missing or malformed. */
export function readReviewState(v: unknown): ReviewState {
  const s = initialReviewState();
  if (!v || typeof v !== "object") return s;
  const o = v as Record<string, unknown>;
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
  s.successes = num(o.successes) ?? 0;
  s.firstSuccessAt = num(o.firstSuccessAt);
  s.lastSuccessAt = num(o.lastSuccessAt);
  s.laterAt = num(o.laterAt);
  s.laterCount = num(o.laterCount) ?? 0;
  s.done = o.done === true;
  return s;
}

/** Counts one success at `now`, folding it into the previous one when it is part of a burst. */
export function countSuccess(s: ReviewState, now: number): ReviewState {
  if (s.done) return s;
  if (s.lastSuccessAt !== undefined && now - s.lastSuccessAt >= 0 && now - s.lastSuccessAt < REVIEW_RULES.burstMs) {
    return { ...s, lastSuccessAt: now };
  }
  return { ...s, successes: s.successes + 1, firstSuccessAt: s.firstSuccessAt ?? now, lastSuccessAt: now };
}

/** True when it is time to ask. */
export function shouldAskForReview(s: ReviewState, now: number): boolean {
  if (s.done || s.firstSuccessAt === undefined) return false;
  if (s.successes < REVIEW_RULES.minSuccesses) return false;
  if (now - s.firstSuccessAt < REVIEW_RULES.minDaysSinceFirst * DAY) return false;
  if (s.laterAt !== undefined && now - s.laterAt < REVIEW_RULES.daysAfterLater * DAY) return false;
  return true;
}

/** "dismissed": the message was closed without picking a button (counts as "later"). */
export type ReviewAnswer = "review" | "later" | "never" | "dismissed";

export function afterReviewAnswer(s: ReviewState, answer: ReviewAnswer, now: number): ReviewState {
  if (answer === "review" || answer === "never") return { ...s, done: true };
  const laterCount = s.laterCount + 1;
  return { ...s, laterAt: now, laterCount, done: laterCount >= REVIEW_RULES.maxLater };
}

export const REVIEW_URL = "https://marketplace.visualstudio.com/items?itemName=DanielBucam.mpy-workbench&ssr=false#review-details";
