import { GOAL_LABELS } from "../goalLabels";
import type { ReviewEvent } from "./protocol";

type Named = Pick<ReviewEvent, "topic" | "filePath" | "concepts" | "goal">;

const baseName = (file: string) => file.split(/[\\/]/).pop() ?? file;
const sentence = (tag: string) => {
  const words = tag.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Topics are saved as "<file>:<signature>", "<file>", or only the signature. This is the signature. */
function signatureOf(topic: string, filePath: string | null): string {
  const text = topic.trim();
  if (filePath) {
    const at = text.replace(/\\/g, "/").indexOf(filePath.replace(/\\/g, "/"));
    if (at >= 0) return text.slice(at + filePath.length).replace(/^:/, "").trim();
  }
  const absolute = /^(?:[a-z]:)?[\\/][^:]*(?::(.*))?$/is.exec(text);
  return absolute ? (absolute[1] ?? "").trim() : text;
}

/** "def read_key(delay_ms=1):" becomes "read_key()", and "class Hand:" becomes "Hand". */
function symbolOf(signature: string): string {
  const method = /^func\s*\([^)]*\)\s*(\w+)/.exec(signature);
  if (method) return method[1] + "()";
  const type = /^(?:[\w@]+\s+)*?(?:class|interface|struct|enum|trait|type)\s+([\w$]+)/.exec(signature);
  if (type) return type[1];
  const named = /^(?:[\w@()]+\s+)*?(?:def|function\s*\*?|func|fn|fun)\s+([\w$.]+)/.exec(signature);
  if (named) return named[1] + "()";
  const variable = /^(?:export\s+)?(?:const|let|var|val)\s+([\w$]+)/.exec(signature);
  if (variable) return variable[1] + (/=>|\bfunction\b/.test(signature) ? "()" : "");
  const called = /([\w$.]+)\s*(?:<[^()]*>)?\s*\(/.exec(signature);
  if (called) return called[1] + "()";
  return signature.replace(/\s*[{:]\s*$/, "");
}

/**
 * A readable name for a saved check, worked out from what the check already stores.
 * Nothing extra is saved, so checks from before this existed are named too.
 */
export function checkName(check: Named): { name: string; detail: string } {
  const file = check.filePath ? baseName(check.filePath) : "";
  const concept = check.concepts.find((tag) => tag.trim());
  const kind = check.goal ? GOAL_LABELS[check.goal] ?? sentence(check.goal) : concept ? sentence(concept) : "";
  const symbol = symbolOf(signatureOf(check.topic, check.filePath));
  const name = symbol || file || baseName(check.topic.trim()) || (kind ? kind + " check" : "Untitled check");
  return { name, detail: [symbol || file ? kind : "", symbol ? file : ""].filter(Boolean).join(" · ") };
}
