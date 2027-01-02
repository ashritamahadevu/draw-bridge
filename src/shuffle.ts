import type { GeneratedQuestion } from "./types";

/** Fisher-Yates. `answer[sourceIndex]` is where that item landed. */
export function shuffle<T>(items: readonly T[], random: () => number = Math.random): { items: T[]; answer: number[] } {
  const order = items.map((_, index) => index);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return {
    items: order.map((index) => items[index]),
    answer: items.map((_, sourceIndex) => order.indexOf(sourceIndex)),
  };
}

/**
 * Steps given in the right order, shuffled so they never start out solved.
 * Two steps stay a coin flip: always showing them reversed would give the answer away.
 */
export function shuffleSteps<T>(steps: readonly T[], random: () => number = Math.random): { items: T[]; answer: number[] } {
  let shuffled = shuffle(steps, random);
  while (steps.length > 2 && shuffled.answer.every((slot, index) => slot === index)) {
    shuffled = shuffle(steps, random);
  }
  return shuffled;
}

/** A model favors some answer slots, so the app picks where the options and steps go. */
export function shuffleAnswers(question: GeneratedQuestion, random: () => number = Math.random): GeneratedQuestion {
  if (question.kind === "multiple-choice" && question.options && question.correctIndex !== undefined) {
    const { items, answer } = shuffle(question.options, random);
    return { ...question, options: items, correctIndex: answer[question.correctIndex] };
  }
  if (question.kind === "ordering" && question.items && question.correctOrder) {
    const given = question.items;
    const { items, answer } = shuffleSteps(question.correctOrder.map((index) => given[index]), random);
    return { ...question, items, correctOrder: answer };
  }
  return question;
}
