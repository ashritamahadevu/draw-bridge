---
name: drawbridge-dogfood
description: File a DrawBridge dogfood bug on GitHub when the user says a check was wrong, the editor stuck, code was kept or deleted by mistake, a quiz never appeared, a hook did not fire, or "file this." Reads the redacted local report and opens an issue only after the user agrees.
---

# DrawBridge dogfood issues

When the user says a check was wrong, the editor stuck, a file was not reverted, code was kept or deleted by mistake, a quiz never appeared, a hook did not fire, or "file this":

1. Read `~/.comprehension-guard/dogfood.json` if it exists. It is a redacted report: extension version, editor, OS, settings, and the last few checks. It has no source code.
2. Draft a GitHub issue from that file plus the one sentence the user gives you. The title starts with `Dogfood:`.
3. Show the title and body. Run this only after the user agrees:

   `gh issue create --repo ashritamahadevu/convergent-collector-app --label dogfood`

4. Do not put project source, absolute paths, API keys, question text, or student answers in the issue. If the dogfood label is missing, create the issue without it and say so.
5. Skip a single harsh-but-fair question. File a bug when code lands with no check, code is deleted that the user meant to keep, the editor or quiz is stuck, a quiz never appears, a grade is clearly wrong, or a hook does not fire.

Leave the editor open while you edit files so the guard can quiz the user.
