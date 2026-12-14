/**
 * A guard holds one rule of the repository. It states its name, the sentence that tells how to fix a violation, how to
 * read the real input and how to plant a violation in a copy of it. Each `scripts/guards/*.guard.ts` exports its
 * guards; scripts/guards/guards.test.ts finds every such file and asserts that the real input gives no problem and the
 * planted one gives at least one, every problem carrying `Fix: ` and the fix sentence.
 */
export type Guard<T> = {
  name: string;
  /** One sentence saying what to change; every problem `check` reports contains `Fix: ${fix}`. */
  fix: string;
  /** The rule's verdict on an input: one line per violation, empty when the input keeps the rule. */
  check: (input: T) => string[];
  /** The input as the repository holds it now. */
  real: () => T;
  /** A copy of the real input with one violation planted; the real input itself stays as it was. */
  plant: (real: T) => T;
};
