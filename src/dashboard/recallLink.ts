/** Desktop opens this URI. The extension starts the existing recall quiz. */

const topicPattern = /^[^\u0000-\u001f]{1,200}$/;

export function parseRecallTopic(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const topic = value.trim();
  return topicPattern.test(topic) ? topic : null;
}

export function parseRecallCardId(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value) ? value : null;
}

/** Editors a review can open. Each one keeps its own cards, so the card says which one it needs. */
const editorSchemes = ["vscode", "vscode-insiders", "cursor", "windsurf", "vscodium"] as const;
export type EditorScheme = (typeof editorSchemes)[number];

export function parseEditorScheme(value: unknown): EditorScheme | null {
  return editorSchemes.find((scheme) => scheme === value) ?? null;
}

export function recallUri(cardId: string, scheme: EditorScheme): string {
  const safe = parseRecallCardId(cardId);
  if (!safe) throw new Error("Invalid recall card");
  return scheme + "://comprehension-guard.comprehension-guard/recall?card=" + safe;
}
