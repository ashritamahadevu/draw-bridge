/** Text shown on the quiz's result screens. */

const NOT_AN_END = /(^|[\s(])(e\.g|i\.e|vs|etc|cf)\.$/i;

/** Splits an explanation into sentences. A full stop inside `code` or an abbreviation does not end one. */
export function sentencesOf(text: string): string[] {
  const found: string[] = [];
  let start = 0;
  let inCode = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "`") {
      inCode = !inCode;
    }
    const ends = char === "\n" || (/[.!?]/.test(char) && /^\s+["'(`]*[A-Z`]/.test(text.slice(index + 1)));
    if (!inCode && ends && !NOT_AN_END.test(text.slice(start, index + 1))) {
      found.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  return [...found, text.slice(start)].map((sentence) => sentence.trim()).filter(Boolean);
}

/** "question 2", "questions 1 and 3", "questions 1, 2 and 4" */
export function questionList(numbers: readonly number[]): string {
  const last = numbers.at(-1);
  return numbers.length < 2 ? "question " + last : "questions " + numbers.slice(0, -1).join(", ") + " and " + last;
}

/** When a function comes up again, in the student's own days: a review at 4pm due at 9am tomorrow is "tomorrow". */
export function dueWords(dueAt: number, now: number): string {
  const midnight = (time: number) => new Date(time).setHours(0, 0, 0, 0);
  // Rounded, because a day is 23 or 25 hours long when the clocks change.
  const days = Math.round((midnight(dueAt) - midnight(now)) / 86_400_000);
  return days <= 0 ? "today" : days === 1 ? "tomorrow" : "in " + days + " days";
}
