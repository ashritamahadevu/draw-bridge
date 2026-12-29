/**
 * Tells someone who is working in another window that a quiz is waiting.
 * Editor and system calls are passed in, so the timing can be tested on its own.
 */

export const REMINDER_MS = 60_000;

export type QuizAlertHost = {
  /** True when the editor window with the quiz is the active one. */
  isFocused(): boolean;
  onFocusChange(listener: (focused: boolean) => void): { dispose(): void };
  show(reminder: boolean): void;
  /** Takes down a notification that is still on screen or in the notification list. */
  clear(): void;
};

/**
 * Notifies once now and once more after a minute. Coming back to the editor ends it.
 * Dispose it when the check finishes.
 */
export function startQuizAlert(host: QuizAlertHost, reminderMs = REMINDER_MS): { dispose(): void } {
  if (host.isFocused()) {
    return { dispose: () => undefined };
  }
  let done = false;
  const finish = (): void => {
    if (done) {
      return;
    }
    done = true;
    clearTimeout(timer);
    focus.dispose();
    host.clear();
  };
  const timer = setTimeout(() => host.show(true), reminderMs);
  const focus = host.onFocusChange((focused) => {
    if (focused) {
      finish();
    }
  });
  host.show(false);
  return { dispose: finish };
}

/** File names only. The notification can stay on a lock screen, so it never holds code or full paths. */
export function quizAlertText(
  filePaths: string[],
  editorName: string,
  reminder: boolean,
): { title: string; body: string } {
  const names = [...new Set(filePaths.map((file) => file.split(/[\\/]/).pop() ?? file))];
  const files = names.length === 1 ? names[0] : `${names[0]} and ${names.length - 1} more`;
  return {
    title: reminder ? "DrawBridge: quiz still waiting" : "DrawBridge: quiz waiting",
    body: `Your coding agent changed ${files}. Answer in ${editorName} to keep the code.`,
  };
}
