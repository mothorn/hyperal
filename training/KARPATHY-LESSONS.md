# What Karpathy's video teaches us (for training Hyperal)

Video: Karpathy's "Let's build GPT: from scratch, in code, spelled out", watched in full 2026-10-30 (local copy deleted 2026-11-21).

He builds a tiny GPT (10 million parameters) on 1 MB of Shakespeare, then explains how ChatGPT is made.
ChatGPT is made in two stages:
1. **Pre-training:** trillions of tokens on thousands of GPUs. The result just babbles; it completes documents.
2. **Fine-tuning:** a few thousand question → answer examples teach it to answer. Then raters rank its answers, a "reward model" learns their taste, and RL pushes the model toward high-reward answers.

## The lessons we use

1. **We skip stage 1.** Both bases are already pre-trained (and already fine-tuned). Our job is a small stage-2 fine-tune: a DoRA (a stronger LoRA variant) on our own examples, plus test-passing coding answers.
2. **Thousands of examples, not millions.** He says big models are "very sample efficient" in fine-tuning. That's why a cloud round costs tens of dollars, not thousands.
3. **Our reward model is the hidden tests.** OpenAI needs human raters to say which answer is better. We have hidden tests that say pass/fail, with no opinions. Only answers that pass go into the training data.
4. **Hold data back (his 90/10 train/validation split).** If the training score keeps rising but the held-back score stops, the model is memorizing, not learning. For us:
   - 10% of our training examples are held out and never trained on.
   - The practice exam is the validation set.
   - The final exam stays sealed and is only a checkpoint.
5. **One measurement is noisy (his `estimate_loss` averages many batches).** One exam run can swing by a point or two. On the old exams, 73.5 vs 75.5 vs 76 counted as a tie. Run each checkpoint at least twice before believing a change.
6. **Bigger model → smaller learning rate.** He lowers it when the model grows, because attention "can't tolerate" high rates. For our 26B–28B bases, use a low adapter learning rate and few epochs, so the new skills don't wreck old ones.
7. **Context is limited (his `block_size`).** A model never sees more than its window. Whole codebases and doc sets don't fit, so training bakes the most-used knowledge in.
8. **Every model has its own tokenizer.** Each model's vocabulary is different (he compares 65 characters vs GPT-2's 50,257 tokens), so different models can't be weight-merged. Hyperal learns from a stronger model by training on its answers (`training-2.txt`), never by merging weights.
9. **Small models train here, big ones on rented chips.** He says not to train even his 10M model on a MacBook; it took 15 minutes on an A100. Small DoRAs are fine on this Mac (lazy-train trained a 2B in ~15 minutes, and Hyperal 1.0 Fast, a 3B, trained here); the main duo trains on Google Cloud or the Mac Studio once it's bought (see `../models/README.md`).
