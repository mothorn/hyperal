# Asterow demo

Two short tasks I'll record on the Mac Studio, one for each model. The commands are ready; the recordings and results will go in this folder once Verse and Coda pass the serving check ([`../models/SERVING.md`](../models/SERVING.md)). Until then, nothing here says what either model can do.

## Verse: an everyday question and a screenshot

From the repository folder, on the Studio or with `MODEL_RUNNER_HOST` pointing at it:

```bash
python3 training/model_runner.py verse "A recipe for 12 cookies needs 3/4 cup of sugar. How much sugar do I need for 30 cookies?"
python3 training/model_runner.py verse "What is the main headline on this page?" training/test-images/ada-lovelace.jpg
```

The right answer to the first is 1 7/8 cups (30 / 12 × 3/4). The second is a text-only screenshot of a Wikipedia article whose headline is "Ada Lovelace". Verse counts as reading images only after this works through the real route.

## Workbench and Coda: fix a failing test

[`tiny-repo/`](tiny-repo/) is a two-file project with one bug: `average` leaves ungraded work out of the sum but still divides by every assignment, so one of its three tests fails. The fix is one line.

```bash
asterow --model coda --mode edits --cwd demo/tiny-repo
```

Then ask: "The tests in this folder fail. Find out why, fix the code, run `bun test`, and tell me what you changed." In `edits` mode Workbench may change files without asking, but it still asks before it runs a command, so the recording shows the approval for `bun test`, the diff, the test run and Coda's report.

## What gets recorded

For each run: the exact command, the full output, the Model Runner ID and digest of the model that answered (from `bun models/doctor.ts --live`), the time it took, and whether the answer was right. Results from the 9B stand-in model on my Mac mini don't count as Verse or Coda results, and I'll label them if I include any.
