# DrawBridge dogfood

Repo owner, once, before the first test:

```sh
gh label create dogfood --repo ashritamahadevu/convergent-collector-app --description "Found while using DrawBridge on a personal project"
```

If that label is missing, issues still open. The filer says so.

## Note to send teammates

Paste this to the agent in the editor where you want to test. Leave that chat open. After it finishes setup, tell that same agent whenever something breaks.

```
You are setting up DrawBridge dogfooding in this editor, then filing bugs for me while I use it on my own project.

Product repo: https://github.com/ashritamahadevu/convergent-collector-app
Issues go to that repo with the label dogfood. I need permission to open issues there.

Do this setup, then come back to the project I have open:

1. Clone the product repo if it is not already on this machine. In that checkout run npm install, then npm run package. Install the VSIX into this editor (Cursor or VS Code). On a Mac, npm run install:cursor installs into the Cursor app. Reload the window. The status bar should say Guard: On.
2. Install the GitHub CLI if gh is missing, then run gh auth login. Stop and let me finish the browser login.
3. Run Comprehension Guard: Install AI Agent Hooks from the command palette. If this session is Codex, run /hooks and trust the comprehension-guard hook.
4. Tell me to start a new agent session. This chat will not see the new skill. In the new session, real questions need Comprehension Guard: Set API Key. Offline mode still works if I skip that.

From the new session on, while I use this editor:

- Leave the editor open when you edit files, so the guard can quiz me.
- When I say a check was wrong, the editor stuck, code was kept or deleted by mistake, a quiz never appeared, or "file this," read ~/.comprehension-guard/dogfood.json. Draft a GitHub issue from that file plus the one sentence I give you. Show me the title and body, and run gh issue create --repo ashritamahadevu/convergent-collector-app --label dogfood only after I agree.
- Do not put my project source, absolute paths, API keys, or question text in the issue. The json file is already redacted. If the label is missing, create the issue without it and say so.
- File: code kept with no check, code deleted that I meant to keep, the editor or quiz stuck, a quiz that never appears, a grade that is clearly wrong, or a hook that does not fire. Skip a single harsh-but-fair question.
```
