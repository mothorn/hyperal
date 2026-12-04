# Exams

Coding for both main-duo models, plus an everyday set for Spark. The old Luau/Roblox exams were deleted on 2026-11-21; exam v2 is on hold (Aarav, 4 Dec 2026) and must exist before any model is scored. Graded on this Mac by hidden tests in the sandboxed runner (`../training/runner.mjs`); only task text ever leaves the Mac. Never train or tune on any exam. When exam v2 exists, its folders go here (for example `practice/` and a sealed `final/`) as `questions.json` files, which `../training/exam-filter.mjs` reads to keep training tasks away from them.

## Exam v2 (to build)
- **Coding (Spark and Titan; Titan's main test):** two new 60-task sets, a practice and a sealed final, in every language the runner supports (Python, JavaScript, TypeScript today): bugs, refactors, multi-file changes, algorithms, agentic tasks.
- **Everyday (Hyperal Spark):** writing, explaining, planning, reasoning and instruction-following, graded by checks where possible and a neutral judge model where not.
- Written by a neutral model (not a base or teacher of any Hyperal model; gpt-oss-120b or Gemma 4); a second model checks every hidden test; each reference solution must pass in the runner.
- Calibrated so the strongest model scores about 50-70%: tasks everyone passes or nobody passes are dropped.
- Every model is graded twice. Rough cost $10-20, priced before it runs.
- The sealed final is sealed from Claude: Claude never opens its questions, ideas or answer files, only runs the grader and writes scores.
- Alongside it, public benchmarks (SWE-bench Verified, LiveCodeBench) for comparing with Opus and Sonnet's published scores.
