# What Karpathy's video taught me about training Asterow

I watched Andrej Karpathy's video "Let's build GPT: from scratch, in code, spelled out" in full on 30 October 2026 (my local copy was deleted on 21 November 2026). In it, he builds a tiny GPT (10 million parameters) on 1 MB of Shakespeare, then explains how ChatGPT is made. ChatGPT is made in two stages:

1. Pre-training uses trillions of tokens on thousands of GPUs. The result just babbles: it completes documents.
2. Fine-tuning uses a few thousand question-and-answer examples to teach it to answer. Then raters rank its answers, a "reward model" learns their taste, and RL pushes the model toward high-reward answers.

## The lessons I use

1. I skip stage 1. Both bases are already pre-trained (and already fine-tuned). My job is a small stage-2 fine-tune: a DoRA (a stronger LoRA variant) on my own examples, plus coding answers that pass the tests.
2. Fine-tuning needs only thousands of examples. He says big models are "very sample efficient" in fine-tuning, which is why a cloud round costs only tens of dollars.
3. The hidden tests are my reward model. OpenAI needs human raters to say which answer is better. I have hidden tests that say pass or fail, with no opinions, and only answers that pass go into the training data.
4. I hold data back, as in his 90/10 train/validation split. If the training score keeps rising but the held-back score stops, the model is only memorizing. For Asterow:
   - 10% of my training examples are held out and never trained on.
   - The practice exam is the validation set.
   - The final exam stays sealed and is only a checkpoint.
5. One measurement is noisy, so his `estimate_loss` averages many batches. One exam run can swing by a point or two: on the old exams, 73.5, 75.5 and 76 counted as a tie. I run each checkpoint at least twice before believing a change.
6. A bigger model needs a smaller learning rate. He lowers it when the model grows, because attention "can't tolerate" high rates. For bases as big as mine (Gemma 4 31B, and Qwen4 35B-A3B at 57B in its checkpoint), that means a low adapter learning rate and few epochs, so the new skills don't wreck old ones.
7. Context is limited (his `block_size`). A model never sees more than its window. Whole codebases and doc sets don't fit, so training bakes the most-used knowledge in.
8. Every model has its own tokenizer. Each model's vocabulary is different (he compares 65 characters with GPT-2's 50,257 tokens), so different models can't be weight-merged. Asterow learns from a stronger model by training on its answers (`training-2.txt`), never by merging weights.
9. Small models train on my Mac, and big ones need a bigger machine. He says not to train even his 10M model on a MacBook; it took 15 minutes on an A100. Small DoRAs are fine on my Mac (lazy-train trained a 2B in about 15 minutes, and Asterow 1.0 Fast, a 3B, trained on it too). The main duo, Asterow Field and Asterow Trace, is far too big for it: the plan is a Mac Studio with 512 GB of memory, with Kaggle's free GPUs for checks that fit and Google Cloud as the only paid route (see `../models/README.md`).
