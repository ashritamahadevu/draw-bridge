# Comprehension Guard

A VS Code extension that makes sure you actually understand code before it lands in your file. When you paste a large chunk of code, when a large AI-generated snippet is inserted inline (Copilot/Cursor/"apply"), or when an AI coding agent such as Claude Code writes a file, the extension asks you a comprehension question. The code stays only after you demonstrate understanding.

## What it does today

- Intercepts `Ctrl+V` / `Cmd+V` and, if the clipboard content is large enough, pastes it and locks the file. You cannot edit or switch files until you answer, press Bypass, or close the quiz. A pass or Bypass keeps the paste. Closing or failing deletes it.
- Detects large inline insertions (AI completions, apply-from-chat, snippet expansion) via document change events. The insertion is taken back out immediately and written again only if you pass or press Bypass.
- Detects file edits from AI coding agents (Claude Code, Codex, Cursor, Gemini CLI, Copilot CLI, Droid, Goose, and Antigravity) after you install their hooks, and runs the same check. A large change that lands on an open file from outside the focused editor can raise the check even without hooks. Edits an agent makes through its Bash or PowerShell tool are not hook events. Those are caught only when the file is open and the disk copy changes.
- **AI-powered comprehension checks:** when an API key is configured, the extension generates a context-specific question for the snippet and opens a webview quiz. In **free-text** mode your answer is graded by an LLM-as-judge against atomic criteria; in **multiple-choice** mode you pick an option and grading is deterministic. Without an API key, it falls back to the simple modal prompt ("What does this code do?") with a minimum explanation length.
- **Local learning stats:** attempts (including concept tags and pass/fail) are stored in the extension's global state.
- **Bypass** button on the quiz, plus a one-shot "Bypass Next Insertion" command. Either one inserts the code without answering.
- Status bar indicator showing On / Off / Bypass armed (click to toggle).

## Setup: API key

1. Set `comprehensionGuard.provider` (and optionally `comprehensionGuard.model`) in Settings.
2. Run **Comprehension Guard: Set API Key** from the Command Palette. The key is stored encrypted in VS Code **SecretStorage** (per provider).

To remove a key, run **Comprehension Guard: Clear API Key**.

Design details for question generation and grading: [docs/llm-grading.md](docs/llm-grading.md).

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `comprehensionGuard.enabled` | `true` | Enable/disable the guard. |
| `comprehensionGuard.charThreshold` | `200` | Minimum characters in a single paste, inline insertion, or AI-agent edit before the check triggers. |
| `comprehensionGuard.minAnswerLength` | `15` | Minimum explanation length (characters) for the **offline** input-box fallback when no API key is set. |
| `comprehensionGuard.provider` | `openai` | LLM provider. API providers: `openai`, `anthropic`, `gemini`. No key required: `ollama` (local), or `claude-cli`, `cursor-cli`, `codex-cli`, `gemini-cli`, `copilot-cli` (the matching CLI must be installed and signed in). |
| `comprehensionGuard.model` | `""` | Model id; empty uses a sensible mid-tier default for the provider. |
| `comprehensionGuard.gradingMode` | `free-text` | `free-text` (LLM judge) or `multiple-choice` (deterministic). |
| `comprehensionGuard.nonCriticalPassFraction` | `0.5` | Fraction of non-critical rubric criteria that must pass (all critical criteria must pass). |
| `comprehensionGuard.maxFollowups` | `3` | Maximum follow-up questions in one gate session. |

## Commands

- `Comprehension Guard: Paste (guarded)` - bound to `Ctrl+V` / `Cmd+V`.
- `Comprehension Guard: Toggle On/Off`.
- `Comprehension Guard: Bypass Next Insertion (deadline escape hatch)`.
- `Comprehension Guard: Set API Key`.
- `Comprehension Guard: Clear API Key`.
- `Comprehension Guard: Show Learning Stats` - summary in the **Comprehension Guard** output channel.
- `Comprehension Guard: Install AI Agent Hooks` - register hooks for every supported coding agent so edits from those agents raise the same check. Safe to run again.

## Output channel and judge validation

When an API key is configured, judge and generator logs (config id, verdicts, latency, `no_decision` reasons, etc.) are appended to the **Comprehension Guard** output channel (View > Output, then select the channel).

To regression-test the judge against a small gold set. It uses the extension's own judge prompt and reports wrong passes and wrong fails for each question goal. It needs `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or `EVAL_PROVIDER=claude-cli` to use your signed-in Claude Code. Without any of these it only checks the file format:

```powershell
npm run eval:judge
npm run test:agent   # agent-edit detection, no editor required
```

## Develop and run from source

Prerequisites: Node.js 20+.

```powershell
npm install
```

Then press `F5` in VS Code / Cursor. This runs the `watch` build task and launches an **Extension Development Host** window with the extension loaded. Open a file in that window and try pasting a large block of code (200+ characters) or triggering an AI completion to see the comprehension check.

Other scripts:

```powershell
npm run compile   # one-off production build to dist/
npm run watch     # rebuild on change (used automatically by F5)
```

## Install into your own VS Code / Cursor

To use it day-to-day (outside the debug host), package it into a `.vsix` and install:

```powershell
npm run package
```

This produces `comprehension-guard-0.0.1.vsix` in the project root.

On a Mac, `cursor` in the terminal is usually the agent CLI (`cursor agent`). That program cannot install extensions and reports "No Cursor IDE installation found" for `--install-extension`. Use the app instead:

```bash
npm run install:cursor
```

That builds the VSIX and installs it with the Cursor app binary (`/Applications/Cursor.app/.../bin/cursor`), including when Cursor lives in your home `Applications` folder. For VS Code, `code --install-extension comprehension-guard-0.0.1.vsix` still works.

You can also install from the UI: Extensions panel, `...` menu, **Install from VSIX...**.

Reload the window after installing. The status bar should show a shield icon with "Guard: On".

> Note: the first `npm run package` may prompt about a missing publisher or repository field; those are fine to ignore for local installs, or add a `publisher` to `package.json` before publishing to a marketplace.

## How detection works

- **Paste path:** a keybinding remaps `Ctrl+V` to `comprehensionGuard.paste`, which reads the clipboard, checks the threshold, runs the gate, and then calls the built-in paste command. See [src/pasteGuard.ts](src/pasteGuard.ts).
- **Inline path:** `workspace.onDidChangeTextDocument` flags any single insertion at or above the threshold in the focused editor. The inserted code stays visible during the check and is removed if you do not pass. A re-entrancy flag ensures the guard ignores its own edits. See [src/editGuard.ts](src/editGuard.ts).
- **Agent path:** Claude Code, Codex, Cursor, Gemini CLI, Copilot CLI, Droid, Goose, and Antigravity can run `hook/notify.js` after they edit a file. The script posts the edit to the extension on localhost, or leaves it in an inbox if the editor is closed. The same check runs, and a failed check reverts that edit. See [AI coding agents](#ai-coding-agents) and [src/agentGuard.ts](src/agentGuard.ts).

## AI coding agents

Paste and inline detection only see edits made inside the editor. Supported coding agents write files from their own processes. Hooks are how the extension hears about those writes. A command installs them for you.

1. Open this extension (F5 for a development host, or an installed VSIX).
2. Run **Comprehension Guard: Install AI Agent Hooks** from the Command Palette.
3. Start a **new** agent session so it picks up the hooks. The editor window has to stay open with the extension running.

The command copies `hook/notify.js` to `~/.comprehension-guard/notify.js` and merges user-level hook config. It does not change the project, and running it again refreshes the script without duplicating hooks.

| Agent | Config file | What it listens for |
| --- | --- | --- |
| Claude Code | `~/.claude/settings.json` | `PreToolUse` snapshots the file, then `PostToolUse` on `Edit`, `Write`, `NotebookEdit`, and `MultiEdit` notifies the extension. `Bash` and `PowerShell` report when a command starts and ends, including with `PostToolUseFailure` |
| Codex | `~/.codex/hooks.json` | Same pair of hooks for `apply_patch` (also matched as Edit/Write). Open `/hooks` in Codex and trust the comprehension-guard hook |
| Cursor agent (`cursor agent` or `agent`) | `.cursor/hooks.json` in this repo, and `~/.cursor/hooks.json` from the install command | `afterFileEdit` runs `node hook/notify.js`. `preToolUse`, `postToolUse`, and `postToolUseFailure` report when a `Shell` command starts and ends. Trust the folder when Cursor asks. The Cursor app has to be open with this extension running so the quiz can appear |
| Gemini CLI | `~/.gemini/settings.json` | `BeforeTool` snapshots the file and can pause `write_file` and `replace`. `AfterTool` notifies the extension. Shell commands are not paused. This is the `gemini` command, not Gemini inside another chat app |
| Copilot CLI | `~/.copilot/hooks/comprehension-guard.json` | `PreToolUse` and `PostToolUse` on `Edit` and `Write`. Shell is not paused |
| Droid | `~/.factory/hooks.json` | `PreToolUse` and `PostToolUse` on `Create`, `Edit`, and `ApplyPatch`. `Execute` is not paused |
| Goose | `~/.agents/plugins/comprehension-guard/` | `PreToolUse` and `PostToolUse` on `write` and `edit`. A denied call is a policy block, so Goose may tell the model not to retry that same call |
| Antigravity | `~/.gemini/config/hooks.json` | `PreToolUse` and `PostToolUse` on `write_file`, `edit_file`, and `run_command`, plus the older names `write_to_file`, `replace_file_content`, and `multi_replace_file_content`. `run_command` is not paused |

The notifier needs Node.js on your PATH (Node 20+, the same requirement as building this extension). It always exits successfully and prints nothing, so the agent is not blocked and is not asked to judge the quiz. Re-run the install command after you upgrade the extension or switch Node installs (for example nvm).

What you should see: ask the agent to edit a source file with a change of at least `comprehensionGuard.charThreshold` characters (200 by default). The generated code stays in the quiz, not in the file, and the file stays locked. A correct answer or **Bypass** writes that code into the file. Closing or failing leaves the file without it.

If you are working in another window when a check opens, Windows shows a notification that names the changed file, with one reminder after a minute. Clicking it opens the editor window that has the quiz. The editor may ask once whether the extension can open the link. If Windows notifications are turned off, the editor's taskbar button flashes instead. Turn this off with `comprehensionGuard.quizNotifications`. It does not run on macOS or Linux yet.

Claude Code and Codex also show "if a quiz is open in your editor, answer it to continue" while the hook holds them. Claude Code gets this message when the extension updates. For Codex, run the install command again and trust the hook in `/hooks`, because Codex skips a changed hook until you do. Older versions wrote Codex hooks that could not start on Windows, and one that Codex skipped everywhere. The extension repairs them when it updates, and you need to trust them once in `/hooks`.

If the editor was not running, the event waits in `~/.comprehension-guard/inbox` for about three minutes and is picked up when the extension activates.

Files written by a terminal command are found by watching the workspace while the command runs, and are checked when it ends. A command that never reports its end stops counting after 30 minutes. When the extension starts, it records the source files in the workspace so a failed check can put them back. If it has no earlier copy of a file, such as one over 400,000 characters, it skips the check instead of risking the file. A failed check moves a file the agent created to the trash.

Without hooks, there is a narrower fallback for files you already have open. A large change that arrives from disk, and that is not a single insertion in the editor you are typing in, raises the same quiz. More than three files changing at once (a git checkout or pull) does not, so branch switches stay quiet. Hooks are what cover files that are not open.

### Agent checks

The agent finishes writing, then DrawBridge holds that code and runs the check. Tree-sitter scores the new functions and decides how many questions to ask. The model chooses each question type from the ones the preset and strictness allow. Quick keeps the code out of the editor until the questions pass, then pastes it in. Standard and Deep highlight each planned chunk and lock it against edits and copying. Presets are `quick`, `standard` (the default), and `deep`. Set them with `comprehensionGuard.checkPreset`, `comprehensionGuard.strictness`, `comprehensionGuard.preferredLanguage`, and **Comprehension Guard: Set Study Preferences**.

Each question also has a goal, picked from what you have already shown on that function's concept:

| Goal | Asks | Opens |
|---|---|---|
| Code flow | What happens for this input | Always |
| Purpose | Why this step or function is needed | Always, when the code around it or your request gives a reason |
| Failure cases | What breaks it, and what the caller sees | Mastery 0.4 |
| Complexity | How the work grows with the input | Mastery 0.4, for loops and recursion |
| Changing the code | What to edit for a small new requirement | Mastery 0.4 |
| Tradeoffs | When a named alternative would be better | Mastery 0.7 (0.4 on Deep), after a passed code flow question. Never on Quick |

Purpose, tradeoff, and written change questions have more than one good answer. If you miss one, **Next Question** gives you a code flow question about the same function, and passing that keeps the code. The miss is still recorded. The question writer and the grader see up to 1,500 characters of the surrounding file, plus your request to the agent when its hook supplies it. That text goes to the AI provider you chose, and is not added to the dashboard or cloud history.

The hold runs for Claude Code, Codex, the Cursor agent, Gemini CLI, Copilot CLI, Droid, Goose, and Antigravity. It does not run for Copilot inline chat, ChatGPT, Aider, or Continue, because those tools have no pre-tool hook that can hold one edit and then continue. Cline's hook cancels the whole task, so it is not installed. Shell commands are not paused. A Read is never paused. If the editor is closed, or the hook cannot get a decision, the tool is allowed so the agent is not trapped. While a check is open, the next write is refused until you pass, fail, or bypass.

## Roadmap

Still planned, not implemented yet:

- Local LLM via Ollama/Qwen (free, private; separate validation from hosted judges).
- Translate hard languages (e.g. C) to plain English or a familiar language.
- Full web learning dashboard (Next.js + Supabase/Firebase on Vercel).
- Generate practice and interview questions from your history.
- Instructor/university enforcement and proctoring.
