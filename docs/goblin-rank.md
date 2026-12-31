# Goblin rank

The dashboard goblin has five stats. The stage (peasant, squire, knight, wizard, king) is the result of those stats, not a sixth number. A student starts as a peasant. King needs every stat near the top.

Quiet days do not change anything. A stat moves when they code and a quiz or a follow-up check actually happens.

## Stats

| Stat | What it measures | What does not move it |
|---|---|---|
| Streak | Consecutive checks where they answered at least one question | A day with no coding, or a grader that could not decide. It breaks only when a quiz fires and they leave it without answering anything. |
| IQ | Average concept mastery from the knowledge-tracing model | A weekly pass rate. One easy pass cannot fill the bar, and one miss cannot empty it. |
| Recall | How well they still remember the functions they have reviewed | A week with no follow-up due |
| Range | How many concepts are above the mastery line (0.75) | A quiz that does not push a concept across that line |
| Grit | Share of the questions in recent checks they actually answered | A quiet week, or a grader that could not decide |

Bypass and "I don't know" keep the code but do not count as knowing it. A disputed grade ("my answer was right") counts as a real pass.

## How 100 is defined

| Stat | 0 | 100 |
|---|---|---|
| IQ | Average concept mastery at 0.25 or below | Average concept mastery at 0.87 |
| Range | No concept above 0.75 | 8 concepts above 0.75 |
| Recall | Every reviewed function was missed last time | Average chance of remembering a reviewed concept is 0.9 |
| Grit | Nothing in the last 20 checks was answered | Every question in the last 20 was answered |
| Streak | Nothing answered in the latest check | 10 checks in a row with an answer |

Until they have had two follow-up checks, Recall is treated as 50, not 0, so a new student is not stuck at peasant for lack of reviews.

A function's chance of being remembered is `0.9 ^ (days since review / interval in days)`, so it is 0.9 on the day it is due and falls while it is overdue. A function missed in its last review counts as 0 until it is passed again. Recall is the average over reviewed functions, divided by 0.9 and capped at 100.

Displayed IQ maps mastery `m` with `clamp((m - 0.25) / 0.62, 0, 1) * 100`. The ends are about where mastery settles when every written answer is wrong, and when every one is right. One concept's mastery stops at 0.95, because at exactly 1 a wrong answer could never lower it again.

Range is `min(concepts above 0.75, 8) / 8 * 100`. IQ and Range use the ten standard concepts. An answer that matched none of them is saved as "unspecified" and left out.

A question counts as answered if it was graded, if the grader failed on it, or if they answered and then asked for the explanation. Bypassing, closing, or asking for the explanation first does not count. Grit averages the answered share of the last 20 checks. Streak is `min(answered checks in a row, 10) / 10 * 100`.

## Weights

IQ 30, Recall 25, Range 20, Grit 15, Streak 10.

Understanding that lasts is 75 of the score. Showing up and not skipping is 25.

## Stages

A stage requires every floor, not just the weighted total.

| Stage | IQ | Range | Recall | Grit | Streak | Total |
|---|---|---|---|---|---|---|
| Peasant | — | — | — | — | — | start |
| Squire | 35 | — | — | 50 | 20 (2 sessions) | 30 |
| Knight | 55 | 37.5 (3 concepts) | 45, and at least 2 follow-ups | 65 | 40 (4 sessions) | 50 |
| Wizard | 70 | 62.5 (5 concepts) | 70 | 80 | 60 (6 sessions) | 70 |
| King | 90 | 87.5 (7 concepts) | 85 | 90 | 80 (8 sessions) | 90 |

Squire means they answer the check when they code. Knight is the first stage that requires follow-up memory and a few real concepts. Wizard requires those to be broad and stable. King requires all five near the top.

A stage drops only if a floor stays missed across two weekly snapshots. One bad session does not demote them. A quiet week does not demote them.
