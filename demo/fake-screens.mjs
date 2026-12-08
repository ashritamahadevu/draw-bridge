// Renders stills of the comprehension check for sharing.
//   node demo/fake-screens.mjs
// Writes PNGs to demo/out/fake-screens/.
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const { chromium } = createRequire(path.join(root, "desktop", "app", "package.json"))("playwright");
const config = createRequire(import.meta.url)("./config.cjs");

const source = fs.readFileSync(path.join(root, "src", "quizPanel.ts"), "utf8");
const style = source.slice(source.indexOf("<style>") + "<style>".length, source.indexOf("</style>"));
const media = path.join(root, "media").replace(/\\/g, "/");
const q = config.extension.demoQuestion;

const assets = {
  logo: `${media}/drawbridge-logo.png`,
  sleep: `${media}/goblin-sleep.png`,
  idle: `${media}/goblin-idle.png`,
  bridgeLeft: `${media}/bridge-open-left.png`,
  bridgeRight: `${media}/bridge-open-right.png`,
  dot1: `${media}/e0bf4.svg`,
  dot2: `${media}/12289.svg`,
  dotEmpty: `${media}/a822a.svg`,
};

function options(items) {
  return items
    .map(
      (text) => `<label class="mcq-option">
        <input type="radio" name="mcq">
        <span class="mcq-radio" aria-hidden="true"></span>
        <span>${text}</span>
      </label>`,
    )
    .join("");
}

function page(body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  :root { --vscode-font-family: "Segoe UI", sans-serif; --vscode-font-size: 13px; }
  ${style}
  html, body, .app-shell { height: auto !important; overflow: visible !important; }
  .screen { min-height: 0; }
  .stage { display: flex; align-items: stretch; width: 1280px; background: #1e1e1e; }
  .stage .app-shell { width: 440px; flex: none; }
  .editor { flex: 1; min-width: 0; color: #d4d4d4; font-family: Consolas, "Cascadia Mono", monospace; font-size: 13px; }
  .editor .tab { height: 35px; display: flex; align-items: end; padding: 0 16px; background: #181818; color: #fff; border-bottom: 1px solid #2b2b2b; }
  .ed-body { padding: 12px 0 24px; }
  .ed-line { display: flex; line-height: 1.55; }
  .ed-line .ln { width: 42px; flex: none; text-align: right; padding-right: 16px; color: #858585; }
  .ed-line code { white-space: pre; }
  .ed-line.bug-line { background: rgba(255, 90, 90, 0.22); box-shadow: inset 3px 0 0 #e06c75; }
</style>
</head>
<body>
  ${body}
</body>
</html>`;
}

function editor(source, bug) {
  const lines = source.split("\n").map((line, index) => {
    const marked = bug && line.includes(bug) ? " bug-line" : "";
    return `<div class="ed-line${marked}"><span class="ln">${index + 1}</span><code>${line || " "}</code></div>`;
  }).join("");
  return `<aside class="editor"><div class="tab">order-totals.ts</div><div class="ed-body">${lines}</div></aside>`;
}

function questionScreen(prompt, answer, source, bug) {
  return page(`
  <div class="stage">
  ${editor(source, bug)}
  <div class="app-shell">
  <div class="screen" id="screen-question">
    <img src="${assets.logo}" class="brand-logo-img" alt="">
    <header class="q-meta">
      <span class="q-label">Question 1</span>
      <div class="progress-dots">
        <img src="${assets.dot1}" width="22" height="22" alt="">
        <img src="${assets.dot2}" width="22" height="22" alt="">
        <img src="${assets.dotEmpty}" width="22" height="22" alt="">
        <img src="${assets.dotEmpty}" width="22" height="22" alt="">
        <img src="${assets.dotEmpty}" width="22" height="22" alt="">
      </div>
    </header>
    <button type="button" class="bridge-bypass" aria-label="Drop the bridge">
      <span class="bridge-half bridge-half-left">
        <img class="bridge-fixed" src="${assets.bridgeLeft}" alt="">
        <span class="bridge-leaf"><img src="${assets.bridgeLeft}" alt=""></span>
      </span>
      <span class="bridge-half bridge-half-right">
        <img class="bridge-fixed" src="${assets.bridgeRight}" alt="">
        <span class="bridge-leaf"><img src="${assets.bridgeRight}" alt=""></span>
      </span>
    </button>
    <div class="goblin-area">
      <button type="button" class="goblin-btn" aria-label="Show explanation and skip this question">
        <img src="${assets.sleep}" class="goblin-btn-img" alt="">
        <span class="goblin-tooltip">Show explanation</span>
      </button>
    </div>
    <div class="question-card">
      <p class="question-text">${prompt}</p>
      <div class="answer-area">${answer}</div>
      <button type="button" class="submit-pill">Submit!</button>
    </div>
  </div>
  </div>
  </div>`);
}

const code = `function lineSubtotal(line: OrderLine): number {
  return line.quantity * line.price;
}

function merchandiseTotal(lines: OrderLine[]): number {
  return lines.reduce((sum, line) => sum + lineSubtotal(line), 0);
}

function taxDue(merchandise: number, taxRate: number): number {
  return merchandise * taxRate;
}

function orderTotal(lines: OrderLine[], taxRate: number): number {
  const merchandise = merchandiseTotal(lines);
  return Math.round((merchandise + taxDue(merchandise, taxRate)) * 100) / 100;
}`;
const buggyLine = "return Math.round(merchandise * 100) / 100;";
const buggy = code.replace(
  "return Math.round((merchandise + taxDue(merchandise, taxRate)) * 100) / 100;",
  buggyLine,
);

const mcq = questionScreen(
  q.question,
  `<fieldset class="mcq-fieldset"><div class="mcq-options">${options(q.options)}</div></fieldset>`,
  code,
);
const explain = questionScreen(
  "Explain what orderTotal(lines, taxRate) returns.",
  `<textarea id="answer-input" placeholder="Explain in your own words, then press Submit!"></textarea>`,
  code,
);
const decode = questionScreen(
  "orderTotal no longer adds the tax.<br><br>Edit the code in the editor. Make the smallest change that restores the original behavior.",
  "",
  buggy,
  buggyLine,
);

const explanation = page(`
  <div class="app-shell"><div class="screen" id="screen-explanation">
    <div class="explanation-goblin-area">
      <img src="${assets.idle}" class="explanation-goblin-img" alt="">
    </div>
    <h2 class="exp-heading">${q.question}</h2>
    <div class="exp-text-box">${q.explanation}</div>
    <p class="exp-answer-label">Correct answer</p>
    <div class="exp-answer-block">${q.options[q.correctIndex]}</div>
    <button type="button" class="exp-next-btn">Next Question</button>
  </div></div>`);

const outDir = path.join(here, "out", "fake-screens");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "mcq.html"), mcq);
fs.writeFileSync(path.join(outDir, "explain.html"), explain);
fs.writeFileSync(path.join(outDir, "decode.html"), decode);
fs.writeFileSync(path.join(outDir, "explanation.html"), explanation);

const browser = await chromium.launch({ channel: "msedge" });
const context = await browser.newContext({ viewport: { width: 1280, height: 1200 }, deviceScaleFactor: 2 });
for (const name of ["mcq", "explain", "decode", "explanation"]) {
  const page = await context.newPage();
  await page.goto(path.join(outDir, `${name}.html`));
  await page.waitForTimeout(900);
  const shot = page.locator(".stage");
  await ((await shot.count()) ? shot : page.locator(".app-shell")).screenshot({ path: path.join(outDir, `${name}.png`) });
  await page.close();
}
await browser.close();
console.log(outDir);
