import assert from "node:assert/strict";
import { test } from "node:test";
import { checkName } from "../src/dashboard/checkName";

const named = (topic: string, filePath: string | null = null, extra: Partial<Parameters<typeof checkName>[0]> = {}) =>
  checkName({ topic, filePath, concepts: ["control-flow"], ...extra });

test("a check is named after its function, with the question type and file beside it", () => {
  assert.deepEqual(
    named("C:\\Users\\me\\App\\src\\features.py:def _joint_bends(points):", "src/features.py", { goal: "trace" }),
    { name: "_joint_bends()", detail: "Code flow · features.py" },
  );
  assert.deepEqual(named("/home/me/app/src/a.py:def f(a: int, b: str):", "src/a.py"), { name: "f()", detail: "Control flow · a.py" });
  assert.deepEqual(named("def read(self):"), { name: "read()", detail: "Control flow" });
});

test("a whole-file check is named after the file", () => {
  assert.deepEqual(named("C:\\Users\\me\\App\\README.md", "README.md", { concepts: [], goal: "purpose" }), { name: "README.md", detail: "Purpose" });
  assert.deepEqual(named("", "docs/PLAN.md", { concepts: [] }), { name: "PLAN.md", detail: "" });
  assert.equal(named("C:\\Users\\me\\App\\README.md").name, "README.md");
});

test("signatures from other languages give the declared name", () => {
  const cases: [string, string][] = [
    ["class Hand:", "Hand"],
    ["class Hand(Base):", "Hand"],
    ["async def load(self):", "load()"],
    ["export default async function run(type: string) {", "run()"],
    ["export const add = (a: number) => {", "add()"],
    ["const LIMIT = 4", "LIMIT"],
    ["async load(id: string): Promise<void> {", "load()"],
    ["func (s *Server) Handle(w Writer) {", "Handle()"],
    ["pub fn parse(input: &str) -> Ast {", "parse()"],
    ["public static int sum(int a) {", "sum()"],
    ["Store.save", "Store.save"],
    ["createApp()", "createApp()"],
    ["weekly check 4", "weekly check 4"],
  ];
  for (const [topic, name] of cases) assert.equal(named(topic, "src/x.ts").name, name, topic);
});

test("a check with no function or file still has a name", () => {
  assert.deepEqual(named(""), { name: "Control flow check", detail: "" });
  assert.deepEqual(named("", null, { concepts: [] }), { name: "Untitled check", detail: "" });
});
