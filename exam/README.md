# Exams

This is my plan for exams the Hyperal models never train on. Exam v2 has a coding part for both main models, Spark and Titan, and an everyday part for Spark. I put it on hold on 4 December 2026, and it has to exist before any model is scored. The old Luau/Roblox exams were deleted on 21 November 2026.

Grading happens on my Mac, with hidden tests in the sandboxed runner (`../training/runner.mjs`). Only the task text ever leaves the Mac. No model is ever trained or tuned on any exam. When exam v2 exists, its folders will go here (for example `practice/` and a sealed `final/`) as `questions.json` files, which `../training/exam-filter.mjs` reads to keep training tasks away from them.

## Exam v2 (to build)
- The coding part is for Spark and Titan, and it is Titan's main test. It has two new 60-task sets, a practice set and a sealed final, in every language the runner supports (Python, JavaScript and TypeScript today). The tasks cover bugs, refactors, multi-file changes, algorithms and agentic work.
- The everyday part is for Hyperal Spark: writing, explaining, planning, reasoning and instruction-following. It is graded by checks where possible and by a neutral judge model where not.
- A neutral model writes the exam, meaning one that isn't a base or teacher of any Hyperal model (gpt-oss-120b or Gemma 4). A second model checks every hidden test, and each reference solution must pass in the runner.
- I'll calibrate it so the strongest model scores about 50-70%, and drop tasks that every model passes or that none does.
- Every model is graded twice. The rough cost is $10-20, and I'll price it before it runs.
- The final is sealed from Claude too. Claude never opens its questions, ideas or answer files; it only runs the grader and writes the scores.
- Alongside it, I'll use public benchmarks (SWE-bench Verified, LiveCodeBench) to compare with Opus and Sonnet's published scores.
