# Training research: better ways to tune Asterow's models

On 11 Dec 2026 the project became Asterow, and its two main models became Asterow Field (first called Spark) and Asterow Trace (first called Titan), renamed Asterow Verse and Asterow Coda later that day, each on an abliterated community copy of the same base ([`SERVING.md`](SERVING.md)). This page uses the new names. "The untouched base" below now means that community checkpoint.

I wrote this on 4 Dec 2026 (UTC), from sources I opened between 3 and 4 Dec 2026, to find better ways to tune my two test models: Asterow 1.0 Fast (fine-tuned from Granite 4.2 3B) and Asterow 1.0 (from Granite 4.2 8B), each with Granite Vision 5.0 eyes. I retired both later the same day (see the `v1.0` release) and dropped Kimi K3.1 Pro on Ollama Cloud (no Ollama credit, ever). The picks below that name Granite or Kimi are a record of that plan. The findings themselves are general, and the next section says how each one carries over to Verse and Coda. I'm keeping DoRA, so only its settings are in question.

## What carries over to Verse and Coda

I added this section on 8 Dec 2026. The item and section numbers point at the rest of this page.

- Paired pass/fail checks come first (section 7). They don't depend on the model, and without them I can't tell a real gain from noise.
- Self-distillation from the untouched base is the plan for identity, voice and the spec's facts (item 2). The teacher is the base itself with the facts prompt in its context, so it needs no second model and works for both bases. I found no on-policy distillation trainer for MLX (section 6), so on the Mac Studio I'd have to write that loop. The DPO stage for identity stays in the specs; I found only weak evidence for or against it (section 2).
- Distilling from a bigger model with the same tokenizer (item 1) doesn't carry over. Gemma 4 31B is the largest Gemma 4, and Qwen4 35B-A3B is the only open Qwen4, so neither base has a bigger sibling to learn from.
- Rendered web screenshots with answers taken from the DOM (item 3) carry over as they are. Both new bases read images themselves, so the limit I worried about in Granite Vision's encoder no longer applies.
- Reading the DOM before using pixels (item 4) was for a browser agent. Studywick v0 has no browser: it reads only what the student exports, so the item has no use yet.
- A small RL stage with rewards a program can check (item 5) is a later experiment. For Coda the reward already exists: the hidden tests in NoCap Bench's runner.
- For adapter settings (item 6), I'll test DoRA on all layers at a lower learning rate against my default of the last 16 layers. Coda's expert layers take LoRA instead, because DoRA doesn't support them in MLX yet (`README.md`, "Where they train").
- Merging back a little of the original model (item 7) is still a cheap repair, since the tuned model and its base have the same shape.
- Item 9 said a stronger base can beat more tuning. That is what I did on 5 Dec: the bases are now Gemma 4 31B and Qwen4 35B-A3B.
- For facts that change, section 8 picks web search over training them in, and that still holds: a search tool feeds results in, and the model reasons over them.

I label the evidence like this:

| Label | Meaning |
|---|---|
| Strong | Several controlled studies agree, or one large controlled study. |
| Medium | One controlled study, or a vendor/lab blog with real ablations. |
| Weak | One practitioner's numbers, a demo, or a Reddit post. Reddit comments are always marked *anecdotal*. |

Unless a source is named, the GPU-hour and dollar figures below are my own estimates for my setup. I didn't measure any of them.

## What I ranked for the Granite models (4 Dec)

1. Distill on-policy from a same-tokenizer Granite teacher instead of running SFT on teacher text. The teacher would be Granite 4.2 30B for the 8B student and Granite 4.2 8B (or 30B) for the 3B student. All three are dense `GraniteForCausalLM` models with vocab size 100352 (I checked their `config.json` files on 4 Dec), so token-level KL should work without cross-tokenizer tricks. The best evidence in this report says on-policy distillation beats both SFT on teacher outputs and RL per GPU hour (Thinking Machines found it 9-30x cheaper than more SFT data, and in Hugging Face's tests GKD beat SFT and GRPO). It should take one or two Kaggle sessions per model (an estimated 6-15 T4 hours) and $0. The risk is medium: TRL's trainer is new, the 30B teacher only fits the 2x T4 at 4 bits (an estimated ~17 GB), and it is text-only, so it cannot teach the image tasks. Before starting, I need to check that the three `tokenizer.json` files are byte-identical.
2. Use on-policy self-distillation to undo forgetting ("distill from the base model holding the facts prompt"). The teacher is the untouched Granite instruct model with `facts.txt` in its context, and the student is the tuned model without it. They share weights, so on one T4 the teacher is just the base with the adapter switched off. Thinking Machines recovered IF-eval from 79 to 83 (base 85) this way after domain training while keeping the new knowledge; SFT on the model's own samples did not recover it. This is the on-policy version of what I already do (the model's own answers with the facts prompt). It should cost an estimated 3-6 T4 hours per model and $0, at low to medium risk. It fixes forgetting and identity drift, but it will not add OCR skill.
3. Replace the 500 COCO photos with rendered web screenshots whose text I already know. Render real or synthetic HTML in Playwright at common screen sizes, and take the answer (headline, button text, prices, numbers) from the DOM. The labels are exact, so no teacher is needed and wrong answers can be rejected automatically. Mix in public GUI/OCR sets (WebSight, ScreenSpot-style grounding, FineVision's OCR and GUI subsets) and keep ~20-30% general image QA so other skills do not drop. This has the clearest small-VLM evidence I found: a 450M model went from 0/100 to 44/100 on browser screenshots with 50K examples whose labels were shaped like the agent's real output. Making the data takes a few hours of CPU on this Mac, and training an estimated 4-10 T4 hours. The risk is medium, since the Granite Vision encoder's image resolution limits may cap how well it reads small text.
4. Let a browser agent read the DOM first and use pixels only when needed. A practitioner's browser agent reads page text, DOM and accessibility data first and calls vision only for canvas, charts, overlays and state changes. This removes most OCR failures without training. It needs only code, and the risk is low.
5. After SFT, add a small RL stage with verifiable rewards for tool calls and math. For tool calls the reward is a valid JSON call with the right function and the right arguments; for math it is the exact number. Tool-N1 and ToolRL report +15-17% over SFT on tool benchmarks at 7-14B, and RL also forgets less than SFT (RL's Razor). It would cost an estimated 8-20 T4 hours (Unsloth GRPO) and $0. The risk is medium-high: gains depend heavily on the base model (Spurious Rewards), reward hacking is common, and thinking mode already fixes the percent-math miss at no cost.
6. Tune DoRA's settings toward "LoRA Without Regret". Put the adapter on all layers including the MLP, keep rank 16 (rank barely matters at my data size), and set the learning rate by sweep instead of raising rank. My all-layer forgetting at rank 32 was more likely a learning-rate/scale problem than a layer-count problem, so before deciding I'll test all layers at my current scale with a lower LR. The gain should be small to medium, for 2-3 short runs, and the risk is low if the regression set in item 8 is in place.
7. Merge back a little of the original model. SmolLM3 recovered a lost skill with a linear merge (0.9 tuned + 0.1 earlier checkpoint). I can do the same with the tuned model at 0.85-0.95 and plain Granite for the rest, then re-run the checks. The gain is small (it recovers general skills) and it takes CPU minutes on this Mac. The risk is low, though it may soften identity a little.
8. Evaluate with paired, binary checks at the precision users get. See section 7. This costs nothing beyond what `training/test.py` does now and carries no risk. It comes before every other item, because 21/22 cannot show a 1-point change.
9. For agent work, consider a stronger base instead of more tuning. Granite 4.2 30B scores 61.4 on BFCL v4 against 52.4 for the 8B, and a former collaborator found Qwen3.8 27B better as an agent. Tuning moves narrow tasks a lot, but it rarely closes a general agentic gap of that size. The cost is that users would need 32 GB-class hardware. The risk is low, since it is a product choice.

## Main question: does borrowing a stronger model's knowledge beat what we do now?

Short answer: yes, but the form of borrowing matters more than the teacher's size. Right now I use response distillation (SFT on text) for images and off-policy self-distillation for site facts. The evidence favors moving to on-policy distillation with token-level teacher scores, which needs a teacher that shares my model's tokenizer. That points at Granite 4.2 30B and 8B rather than Kimi or Ornith.

### The options side by side

| Method | What it needs | Same tokenizer? | Teacher logits? | Fits 3B/8B Granite on Kaggle 2x T4? | Evidence for small students |
|---|---|---|---|---|---|
| Response distillation (SFT on teacher text; what I do for images) | Teacher text only, any API | No | No | Yes, easily | Works for narrow tasks (FunctionGemma 270M 10-39% to 90-97%; 450M VLM 0 to 44/100). Known flaws: the student copies style and confidence rather than accuracy, and errors compound because it trains on states the student never visits. My own Qwen-era lesson matches this. |
| Off-policy logit (KL) distillation | Teacher top-k log-probs on fixed text | Yes (or ULD/GOLD tricks) | Yes | Yes if logits are precomputed in a separate session | Better than text SFT in GKD/MiniLLM, but still off-policy. Thinking Machines says sampled sequences give an unbiased estimate of the same objective, so the extra gain over text SFT is mostly efficiency. |
| On-policy distillation (GKD, MiniLLM, TM's recipe; TRL `DistillationTrainer`) | Student samples, teacher scores every student token (reverse KL / JSD) | Yes, or GOLD for different tokenizers | Yes, on student text | 3B student + 8B teacher: yes. 8B student + 30B teacher: only with the teacher at 4 bits, or precomputed in rounds, or served over HTTP (TRL `AsyncDistillationTrainer`) | Strongest. Qwen3: 74.4 AIME vs 67.6 for RL at 1/10 the GPU hours (via TM). TM: 9-30x cheaper than more SFT data; restores post-training behaviour after domain tuning. HF: GKD > SFT by 15%, > GRPO by 2x on Countdown. |
| Cross-tokenizer on-policy (GOLD) | As above plus alignment | No | Yes | Same as above | HF: recovered 60% of teacher performance vs 10% for ULD, beat GRPO by 20% even across tokenizers; gains fall as tokenizer overlap falls. Kimi and Ornith would sit at the low-overlap end. |
| RL with verifiable rewards | A checker, no teacher | n/a | No | Yes for 3B/8B with LoRA (Unsloth GRPO notebooks on Kaggle T4) | Good for tool calls and math, and forgets less, but sparse (about 1 bit per episode), slow, and model-dependent. |
| Borrowing weights (merging, task vectors, "chat vector") | Same architecture and shapes | Yes, and same shapes | No | Yes, CPU only | Works only between models of the same shape, so 30B weights cannot be added to an 8B. The useful forms here are merging back the original instruct model (SmolLM3) and merging adapters trained on separate skills. |

### What fits each of our models

- For the 3B student (Fast), the teacher is Granite 4.2 8B in fp16 (~16 GB) on one T4, with the 3B student + DoRA on the other, using plain `DistillationTrainer` or GKD. This covers text tasks only: identity, facts, tone, translation, tool calls and math.
- For the 8B student (1.0), the teacher is Granite 4.2 30B, which does not fit in fp16 next to the student on 32 GB. There are two workable routes. In route (a), the teacher runs at 4 bits on both T4s and the 8B student at 4 bits with DoRA, which is tight. Route (b) works in rounds: sample student answers in one session, score them with the 30B teacher (top-20 log-probs) in a second session, train on the stored scores in a third, and repeat 2-3 times. Route (b) is "on-policy in batches" rather than strictly on-policy, and its gap to the real thing is untested.
- For forgetting in both models, I'd use self-distillation from the base model with the facts prompt in context (item 2). No second model is needed.
- For images, no same-tokenizer vision teacher is bigger than my own model, and Granite 4.2 30B has no eyes. So I'd keep response distillation or, better, use exact labels from rendered pages (item 3) with rejection sampling: sample the student several times per screenshot, keep the answers that match the DOM truth, and train on those. That gives on-policy data without a teacher.
- Kimi K3.1 Pro on Ollama Cloud allows only response distillation. Ollama's API returns log-probs for tokens the model generates itself, never scores for my text, and the tokenizer differs anyway. Kimi would still be useful for writing hard prompts and checking answers, just not as a logit teacher.

### Why the current method plateaus

- Held-back loss flattening at ~65% of training is what Thinking Machines describe for SFT on a fixed set: the student learns the teacher's text in teacher states, then stops improving on its own mistakes.
- In TM's tests, off-policy SFT on the model's own samples still drifted, because each batch moves the weights and the stored samples go stale. My fix (own answers with the facts prompt) helped for the same reason TM's method works, and on-policy sampling is the next step of that idea.
- According to RL's Razor, forgetting tracks how far the new model moves (KL) from the base on the new task, and on-policy methods move less.

### Sources for this section

- On-Policy Distillation. Thinking Machines Lab, Oct 2025. https://thinkingmachines.ai/blog/on-policy-distillation/
- Unlocking On-Policy Distillation for Any Model Family (GOLD). Hugging Face, 29 Oct 2025 (updated June 2026). https://huggingface.co/spaces/HuggingFaceH4/on-policy-distillation
- Distillation Trainer and GKD Trainer docs. Hugging Face TRL, main branch, opened 4 Dec 2026. https://huggingface.co/docs/trl/main/en/distillation_trainer , https://huggingface.co/docs/trl/main/en/gkd_trainer
- MiniLLM: On-Policy Distillation of Large Language Models. arXiv 2306.08543, Jun 2023, revised Jan 2026. https://arxiv.org/abs/2306.08543
- Self-Distillation Bridges Distribution Gap in Language Model Fine-Tuning. arXiv 2402.13669, Feb 2024. https://arxiv.org/abs/2402.13669
- RL's Razor: Why Online Reinforcement Learning Forgets Less. arXiv 2509.04259, Sep 2025. https://arxiv.org/abs/2509.04259
- Granite 4.2 30B model card (architecture table, benchmarks, release 25 Aug 2026) and the 3B/8B/30B `config.json` files. Hugging Face, opened 4 Dec 2026. https://huggingface.co/ibm-granite/granite-4.2-30b
- Chat Vector. arXiv 2310.04799, Oct 2023. https://arxiv.org/abs/2310.04799
- SmolLM3 (APO and model merging). Hugging Face blog, Jul 2025. https://huggingface.co/blog/smollm3
- Ollama generate API (logprobs, top_logprobs). Ollama docs, opened 4 Dec 2026. https://docs.ollama.com/api/generate
- Thinking Machines' research, explained. YouTube, Daniel Lobato, about Oct 2026 ("2 months ago"). https://www.youtube.com/watch?v=MU6O5WC93gU (captions read: rank-1 LoRA matches full RL; Qwen3 74.4 vs 67.6 AIME at 1,800 vs 18,000 GPU hours; IF-eval 85 to 79 to 83)
- Fine-tuned FunctionGemma 270M for multi-turn tool calling. r/LocalLLaMA, 16 Feb 2026. https://old.reddit.com/r/LocalLLaMA/comments/1r6gx75/ (post: 50 seed examples, 10k+ synthetic per task from a 120B teacher; *anecdotal* comment details)

## 1. Data

Findings:
- Quality and coverage beat volume for behaviour, but volume still matters for a new skill. LIMO reached strong math with ~1% of earlier data because the base already knew the domain. Narrow new skills needed far more: a 1.5B shell-command model used 125k pairs, and the 450M VLM went from 0 to 30/100 with 16.6K screenshots and to 36/100 at 50K. The evidence is strong for "small curated sets steer known skills" and medium for "new skills need tens of thousands".
- Target the failures. The 450M VLM author grew the set by concentrating on cases v1 failed (multilingual OCR, forms, modals, tables, occlusion). The Ada author used compiler-filtered data and rejection sampling from his own checkpoint (27K samples at temp 0.8, filtered). The evidence is weak (single practitioners), but it matches the on-policy findings above.
- Match the output contract. The VLM author trained on the exact structured observation his agent consumes instead of generic captions, and called this the biggest factor. Weak evidence.
- Validate and dedup synthetic data. Distil Labs generates from seeds, drops bad items with validators, dedups by ROUGE/METEOR and matches the real class balance. FineVision deduplicated across 200+ sources and decontaminated against 66 benchmarks. Medium evidence.
- Retrain from base on the accumulated set rather than continuing an adapter. The Ada author's adapter continuation caused forgetting, and round 2 was discarded. Weak evidence.

To replace the 500 COCO photos, I'd use rendered website screenshots with DOM-derived answers (item 3), subsets of WebSight, ScreenSpot-style grounding data and FineVision's OCR/GUI parts, and a share of general image QA. Every source and licence gets recorded in `training/images/`, as now. I'll keep each image's resolution and use one coordinate format (Voxel51's main complaint about GUI datasets).

Sources:
- LIMO: Less is More for Reasoning. arXiv 2502.03387, Feb 2025. https://arxiv.org/abs/2502.03387
- Trained a 1.5B to write shell commands. r/LocalLLaMA, 13 Aug 2026. https://old.reddit.com/r/LocalLLaMA/comments/1vnl0um/
- 1/100 to 44/100: fine-tuning a 450M VLM on 50K browser screenshots. r/LocalLLaMA, 23 Aug 2026 (the post text is the author's top comment; dataset mix 10% MiniWoB++, 20% WebSight, 10% screenparse, 60% synthetic). https://old.reddit.com/r/LocalLLaMA/comments/1vw9k4k/
- Tiny Vision Models Compared II. WebBrain blog, undated (Aug 2026 per the Reddit post). https://www.webbrain.one/blog/tiny-vision-models-compared-ii
- I fine-tuned a 14B model that outperforms Claude Opus 4.6 on Ada. r/LocalLLaMA, 13 Mar 2026 (round-6 rejection sampling details are *anecdotal* comments by the author). https://old.reddit.com/r/LocalLLaMA/comments/1rsqzua/
- Small Expert Agents from 10 Examples. Distil Labs blog, undated (vendor). https://www.distillabs.ai/blog/small-expert-agents-from-10-examples
- FineVision: Open Data Is All You Need. arXiv 2510.17269, Oct 2025, revised May 2026. https://arxiv.org/abs/2510.17269
- GUI Agents That Actually Work, Part 2: Building Your GUI Dataset. YouTube, Voxel51, about late 2025 ("1 year ago"). https://www.youtube.com/watch?v=mCBJHQ5SYJg
- The Honest Guide To Fine-Tuning Local AI In 2026. YouTube, Zen van Riel, about May 2026 ("7 months ago"). https://www.youtube.com/watch?v=v7qMjy_RxOs (clean data first; persona tuning; "1-2M tokens for an 8B" is his rule of thumb, unsupported)

## 2. Method: SFT vs preference tuning vs RL

Findings:
- SFT first, then something on-policy. SFT fixes format, and RL or on-policy distillation then generalizes and forgets less. SFT Memorizes, RL Generalizes found SFT was still needed to stabilize format, while Tool-N1 found SFT-then-RL did not always beat pure RL. The evidence is strong that on-policy beats off-policy and mixed on whether SFT must come first.
- For tool calling, ToolRL (+17% over base, +15% over SFT) and Tool-N1 (binary reward on format and correctness; 7B/14B beat GPT-4o on their benchmarks) both used GRPO. CM2 (Feb 2026) used checklist rewards in a simulated tool environment and gained +8 tau-Bench, +10 BFCL-v4 and +12 ToolSandbox over SFT for an 8B base with 8k RL examples. Medium evidence.
- For preference tuning (DPO, ORPO, SimPO, KTO), I found no 2025-2026 controlled study that ranks them for 3-8B identity or tool use. SmolLM3 used APO (a DPO variant) and found it more stable than DPO in internal ablations. For identity, a few hundred chosen/rejected pairs ("I am Asterow" vs "I am Granite/Inkling/Ornith") would be a cheap test, though on-policy distillation with the facts prompt (item 2) does the same job with less data work. The evidence is weak either way.
- For math, thinking mode fixes the miss. Shipping `"think": true` for math-like prompts is cheaper than any training.
- For logit and on-policy distillation, see the main section.

Sources:
- SFT Memorizes, RL Generalizes. arXiv 2501.17161, Jan 2025. https://arxiv.org/abs/2501.17161
- ToolRL: Reward is All Tool Learning Needs. arXiv 2504.13958, Apr 2025 (NeurIPS 2025). https://arxiv.org/abs/2504.13958
- Nemotron-Research-Tool-N1. arXiv 2505.00024, Apr 2025 (ICLR 2026). https://arxiv.org/abs/2505.00024
- CM2: RL with Checklist Rewards for Multi-Turn Agentic Tool Use. arXiv 2602.12268, Feb 2026. https://arxiv.org/abs/2602.12268
- DAPO. arXiv 2503.14476, Mar 2025. https://arxiv.org/abs/2503.14476
- Reinforcement Learning Finetunes Small Subnetworks in LLMs. NeurIPS 2025. https://proceedings.neurips.cc/paper_files/paper/2025/hash/bf235a1d6780afd979f2f81676f43413-Abstract-Conference.html
- Google Scholar search "small language model fine-tuning tool calling reinforcement learning", 2026 filter, opened 3 Dec 2026 (used to find the above).

## 3. Adapters (DoRA stays)

Findings:
- Adapters on all layers, including the MLP, beat attention-only or partial adapters, even at equal parameter count (Thinking Machines, Sep 2025, LoRA on Llama 3 and Qwen3). They did not test DoRA or "last 16 layers" directly, so applying this to my DoRA setup is an inference. Medium-strong evidence.
- Rank barely matters at my size. High-rank LoRA matched full fine-tuning on instruction data, and low ranks only fall behind when the data outgrows the adapter, which ~500-2,000 examples will not. For RL, rank 1 matched full training. Strong evidence for LoRA.
- The optimal LoRA learning rate is about 10x the full fine-tune LR, and about 15x for runs under ~100 steps; with 1/r scaling the best LR barely depends on rank. Large batches hurt LoRA more than full tuning. Unsloth's starting point is 2e-4 for LoRA SFT and 5e-6 for RL. Medium evidence.
- Low LR and fewer trainable parameters prevent most forgetting on new images, and mixing datasets and tasks fixes task-specific overfitting (Fine-tuning MLLMs Without Forgetting, Mar 2026). In TM's tests, mixing in at least 30% chat data limited forgetting without stopping it; on-policy distillation fixed it. Deletion Tuning (Nov 2026) matched full tuning by zeroing under 0.05% of gate weights and forgot far less, but it is new and unreplicated.
- A 0.9/0.1 linear merge recovered a lost skill in SmolLM3. Medium evidence for that one case.
- Unsloth supports rsLoRA and recommends alpha at least equal to rank. I found no 2025-2026 evidence that rsLoRA, PiSSA or LoRA+ matter at my scale, so they are not worth testing before the higher-ranked items.

Sources:
- LoRA Without Regret. Thinking Machines Lab, Sep 2025. https://thinkingmachines.ai/blog/lora/
- LoRA fine-tuning Hyperparameters Guide. Unsloth docs, opened 3 Dec 2026. https://unsloth.ai/docs/get-started/fine-tuning-llms-guide/lora-hyperparameters-guide
- Fine-tuning MLLMs Without Forgetting Is Easier Than You Think. arXiv 2603.14493, Mar 2026. https://arxiv.org/abs/2603.14493
- The Surprising Effectiveness of Deleting Weights in LLM Post-Training. arXiv 2611.10866, 7 Nov 2026; Reddit thread 10 Nov 2026 (comments *anecdotal*). https://arxiv.org/abs/2611.10866 , https://old.reddit.com/r/LocalLLaMA/comments/1xswmb7/
- Google Scholar search "LoRA catastrophic forgetting fine-tuning LLM", 2026 filter, opened 3 Dec 2026.

## 4. Vision-language fine-tuning

Findings:
- Train both sides lightly and mix in general data. Unsloth lets you choose vision layers, language layers, attention and MLP separately (all on by default) and suggests concatenating general QA with niche data so the base does not forget. Fine-tuning MLLMs Without Forgetting found that low LR and few trainable parameters protect old skills. Medium evidence. My plan is to keep the eyes frozen at first, tune the projector and language side, and only then test unfreezing the eyes with a low LR.
- For speed, Unsloth suggests same-size images of 300-1000 px. That conflicts with reading small text on screenshots, so I'd crop instead of shrinking. GUI-Lens (Aug 2026) shows that cropping and zooming with OCR and element hints lets off-the-shelf VLMs ground small targets, and the same trick works at inference without training.
- Document and GUI data exist and are open. Granite Vision itself was trained on document data (tables, charts, infographics), so the eyes are not the weak part for documents. Aguvis and Fara-7B show screenshot-only agents trained on large synthetic, verified trajectories (Fara: about $1 per verified trajectory). FineVision includes GUI tasks with a unified action space.

Sources:
- Vision Fine-tuning. Unsloth docs, opened 3 Dec 2026. https://unsloth.ai/docs/basics/vision-fine-tuning
- Granite Vision. arXiv 2502.09927, Feb 2025. https://arxiv.org/abs/2502.09927
- Aguvis. arXiv 2412.04454, Dec 2024, revised May 2025. https://arxiv.org/abs/2412.04454
- Fara-7B: An Efficient Agentic Model for Computer Use. arXiv 2511.19663, Nov 2025. https://arxiv.org/abs/2511.19663
- GUI-Lens. arXiv 2608.03270, Aug 2026, revised Oct 2026. https://arxiv.org/abs/2608.03270
- Google Scholar search "GUI grounding screenshot small vision language model fine-tuning", 2026 filter, opened 3 Dec 2026.
- Plus FineVision, the 450M VLM post and WebBrain blog (section 1).

## 5. Tool use and agent browsing

Findings:
- Verified synthetic trajectories work at small sizes. APIGen-MT (xLAM-2, 1B-70B) beat GPT-4o and Claude 3.5 on tau-bench and BFCL with blueprint-then-simulate data, and 5K trajectories are open. Fara-7B did the same for web tasks. Medium-strong evidence.
- Small models need fine-tuning for multi-turn tool use (FunctionGemma card and the Distil Labs results), and RL adds more on top (section 2).
- For a general agent, the base dominates, so picking a stronger base can beat fine-tuning. In IBM's table, Granite 4.2 30B vs 8B is 61.4 vs 52.4 on BFCL v4 and 62.0 vs 58.1 on tau3-bench. WebBrain's benchmark had Qwen 3.5 4B (55/100) above its own tuned 450M (44/100), and a former collaborator's Qwen3.8 27B result fits the same pattern. Tuning a 3B/8B pays off for Asterow's narrow promises (identity, spec facts, tone, call format), but it will not make an 8B match a 27-30B agent. Medium evidence.

Sources:
- APIGen-MT. arXiv 2504.03601, Apr 2025, revised Jul 2025. https://arxiv.org/abs/2504.03601
- Fine-Tuning Small Models To Beat GPT-6 Luna. YouTube, NeuralNine, about mid-Nov 2026 ("2 weeks ago"; sponsored by the training platform). https://www.youtube.com/watch?v=nMVFSVIXIBc (5,000 examples, LoRA r16/alpha 32, LR 2e-4, 1 epoch: Qwen 3.5 2B 20.4% to 69.8%, 4B 43.2% to 73.0%, vs 68.2% for the large API model, on product classification)
- Plus Tool-N1, ToolRL, CM2, Fara-7B, WebBrain, FunctionGemma, Granite 4.2 card (above).

## 6. Tooling on our hardware

Findings:
- Kaggle's 2x T4 is free for 30 h/week. Unsloth has official Kaggle T4 notebooks for SFT, vision, GRPO (including Qwen2.5-VL 7B GRPO), DPO and ORPO, and a Granite 4.0-H notebook. Whether Unsloth's `FastVisionModel` loads my custom Granite 4.2 + Granite Vision 5.0 merge is unverified, so plain TRL + PEFT (what the Granite release's Google Cloud code used) is the safe path. TRL has `DistillationTrainer`, GKD, GOLD and an `AsyncDistillationTrainer` that scores against a teacher over HTTP. T4s lack bf16, so I expect fp16 issues.
- On this Mac (MLX), `mlx_lm.lora` supports LoRA, DoRA and full tuning, QLoRA on quantized models, and `--mask-prompt`. The community `mlx-lm-lora` package adds DPO, ORPO, GRPO, DAPO, online DPO and quantization-aware training on MLX. I found no on-policy distillation trainer for MLX, and the 16 GB limit rules out a teacher plus student here anyway.
- The Granite pair shipped at Q4_K_M, so quantization loss mattered. Verse and Coda run at BF16, which leaves this for any smaller copy I make later. Unsloth's QAT recovered up to ~67-70% of 4-bit loss on Gemma 3 (TorchAO format, not GGUF). For GGUF, an imatrix (calibration) quant from my own prompts is the nearest cheap equivalent, which I haven't tested.
- Unsloth claims 3x faster training with 30% less memory (Dec 2025 post). That is a vendor claim, and I didn't check it.

Sources:
- Unsloth Notebooks (Kaggle list, Granite 4.0 notebook). Unsloth docs, opened 3 Dec 2026. https://unsloth.ai/docs/get-started/unsloth-notebooks
- Reinforcement Learning (RL) Guide. Unsloth docs, opened 3 Dec 2026. https://unsloth.ai/docs/get-started/reinforcement-learning-rl-guide
- Quantization-Aware Training (QAT). Unsloth docs blog, opened 3 Dec 2026. https://unsloth.ai/docs/blog/quantization-aware-training-qat
- LORA.md. ml-explore/mlx-lm, GitHub main, opened 3 Dec 2026. https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/LORA.md
- mlx-lm-lora. GitHub, opened 3 Dec 2026. https://github.com/Goekdeniz-Guelmez/mlx-lm-lora
- You can now train LLMs 3x faster with 30% less memory. r/LocalLLaMA, 10 Dec 2025 (title only seen in search results; not read).

## 7. Evaluation (short)

The cheapest sound way to tell whether a run got better:
1. Freeze a held-out set of 100-200 prompts written from Asterow's spec, about 10 per promise, none of them used in training. Add 50 general prompts (instruction following, translation, simple math) as a forgetting check.
2. Make every check binary and machine-scored where possible: regex or exact match for names, numbers, JSON tool calls and headline text. Binary checks are faster and more consistent than 1-5 ratings (Hamel Husain).
3. Run the old and new model on the same prompts, greedy, at the precision users get (BF16 for Verse and Coda). Count the prompts that flipped from fail to pass and from pass to fail. Call it better only if the gains outnumber the losses by several flips; with 22 checks, one flip is noise.
4. Read the failures before changing anything (error analysis), and add new failure types to the set, but never put the exact test items into the training data.
5. Use LLM judges only for tone, and only after checking them against 30-50 of my own labels. Local 7-8B judges were 92-97% self-consistent yet correlated only 0.28-0.34 with humans, and a 541,000-judgment study found high test-retest reliability alongside strong position bias.

Sources:
- AI Evals: Everything You Need to Know (FAQ). hamel.dev, Jul 2025. https://hamel.dev/blog/posts/evals-faq/
- When Consistency Does Not Mean Reliability: Evaluating Local LLM Judges Against Human Ratings. arXiv 2609.13824, Sep 2026. https://arxiv.org/abs/2609.13824
- Reliability without Validity. arXiv 2606.19544, Jun 2026, revised Nov 2026. https://arxiv.org/abs/2606.19544
- Google Scholar search "LLM-as-a-judge bias reliability evaluation", 2025+ filter, opened 3 Dec 2026.

## 8. Verse (Gemma 4 31B, dense) and Coda (Qwen4 35B-A3B, MoE): continued pretraining on fresh web data vs search at answer time

Short answer: to keep facts current, I'll give the big pair web search or retrieval. Continued pretraining (CPT) on FineWeb-style data costs a lot, teaches facts slowly and unreliably, causes forgetting, and goes stale again. I'll use training only for stable things: Asterow's identity, voice, tool-call format, and a small set of facts that never change.

Findings:
- Retrieval beats fine-tuning for knowledge, both new and old. Ovadia et al. compared unsupervised fine-tuning (CPT-style) with RAG on knowledge tasks, and RAG won consistently, for facts the model had seen and for entirely new facts. Strong evidence (controlled, several models), though from 2023-24 and on 7B-class models.
- Models learn new facts slowly through fine-tuning, and learning them raises hallucination. Gekhman et al. found that examples with new knowledge are learned much more slowly than known ones, and once they are learned, the model hallucinates more on other questions. Strong evidence (controlled).
- Plain CPT on a small new corpus gives modest gains, and paraphrased variants help a lot. Abonizio et al. (Aug 2025) worked with recent news the model never saw: continuing pretraining on the raw text gave modest gains, while rewriting the same facts in many varied forms improved fact learning a lot, with a real trade-off against forgetting. Medium evidence. This matches a Reddit commenter's warning that small-model CPT mostly memorizes the wording, and the gain shrinks when the eval question is paraphrased (*anecdotal*).
- LoRA and DoRA have limited capacity. LoRA at usual ranks "learns less and forgets less". With 20B tokens of CPT it clearly underperformed full fine-tuning in code and math while keeping out-of-domain skills better, and full fine-tuning learned updates of 10-100x higher rank (Biderman et al., 2024). Thinking Machines (Sep 2025) agree that LoRA falls behind once the data exceeds adapter capacity, which happens in pretraining-sized runs and not in post-training-sized ones. So a DoRA adapter on a 31B or 35B base can hold a small, focused fact set but not a fresh web crawl. Strong evidence.
- In Thinking Machines' forgetting test, training Qwen3-8B on internal documents dropped IF-eval from 85 to 79 even with 30% chat data mixed in; on-policy distillation from the earlier model brought it back to 83 while keeping the knowledge. Any CPT on the big pair would need that repair step too. Medium-strong evidence.
- Facts drift. A 2026 benchmark of real, time-stamped events found that both vanilla RAG and learning-based updates struggle as facts keep changing (forgetting, temporal inconsistency), and its fix was time-aware retrieval with no training. Medium evidence. Retrieval needs good dates and ranking, while training needs re-running every time the world moves.
- CPT can still pay. A practitioner who CPT-trained Qwen 3.5 4B on a fictional subway map reported 2-3x faster answers than putting the map in the prompt, and then added RAG for changing data (closures, events). Weak evidence (one blog, tiny model). The pattern that fits Asterow is to train the stable core and retrieve the changing part.
- For cost, my own estimate (not from a source) is that training compute is about 6 x active parameters x tokens. Verse's Gemma 4 31B is dense, so all 31.3B parameters are active: one billion tokens is about 1.9e20 FLOPs, roughly 240-380 GPU hours on RTX PRO 6000-class cards at realistic utilization. Coda's Qwen4 35B-A3B activates about 3B per token, so the same billion tokens is about 1.8e19 FLOPs, roughly 20-40 GPU hours. (The 131b and 135b in their names are product labels, base size + 100.) Memory still scales with the total size, and LoRA/DoRA cuts memory but not much compute (Thinking Machines put a LoRA pass at about two thirds of a full pass). The forgetting repair comes on top. Retrieval costs longer prompts at answer time and a search backend, and a tool that reads a page already has its text in hand.

My recommendation for Verse and Coda:
1. Ship them with search and page-reading tools, and train them to use those tools well (tool-call data and the RL ideas in section 2).
2. Teach identity, voice and Asterow's facts with the same small SFT plus on-policy self-distillation I had planned for the Granite pair before retiring it, rather than CPT.
3. If a fixed body of knowledge must live in the weights (for example my own project docs), use many paraphrased QA versions of it instead of raw text, and follow with on-policy distillation from the untouched base to repair forgetting.

Decision, 11 Dec 2026: live search and training stay separate. Asterow Workbench searches through Brave's official MCP server when it is started with `--web-search`, and the answer still comes from the model on the Mac Studio. Brave's results, and every conversation that used them, never go into training or evaluation data: Brave's Search API terms forbid using results to train, fine-tune, evaluate or benchmark models, and Workbench doesn't save the excerpts. So the tool-use data for item 1 above uses tool results I write or record myself, never Brave's. Google is a candidate for a separate experiment on training data; which endpoint, and whether it would find sources, prepare a dataset or do something else, stays open until I decide what that experiment needs and check Google's terms for that use. The training workflow doesn't change for now ([`README.md`](README.md), "Live search and training stay separate").

Sources:
- Fine-Tuning or Retrieval? Comparing Knowledge Injection in LLMs. arXiv 2312.05934, Dec 2023. https://arxiv.org/abs/2312.05934
- Does Fine-Tuning LLMs on New Knowledge Encourage Hallucinations? arXiv 2405.05904, May 2024. https://arxiv.org/abs/2405.05904
- LoRA Learns Less and Forgets Less. arXiv 2405.09673, May 2024. https://arxiv.org/abs/2405.09673
- Comparing Knowledge Injection Methods for LLMs in a Low-Resource Regime. arXiv 2508.06178, Aug 2025. https://arxiv.org/abs/2508.06178
- RAG or Learning? Understanding the Limits of LLM Adaptation under Continuous Knowledge Drift in the Real World. Findings of ACL 2026. https://aclanthology.org/2026.findings-acl.546/
- Comparing Continued Pretraining to RAG (accuracy and performance). r/LocalLLaMA, 11 Sep 2026 (post and comments *anecdotal*). https://old.reddit.com/r/LocalLLaMA/comments/1wdqujp/
- Combining RAG with Continued Pretraining. r/LocalLLaMA, 15 Sep 2026 (*anecdotal*). https://old.reddit.com/r/LocalLLaMA/comments/1wh5lo7/
- Plus LoRA Without Regret and On-Policy Distillation (Thinking Machines, above).
- Google Scholar search "continued pretraining knowledge update vs retrieval augmented generation LLM", 2025+ filter, opened 4 Dec 2026.

## Weak or conflicting evidence

- SFT Memorizes, RL Generalizes says SFT is needed before RL to stabilize format, while Tool-N1 found SFT-then-RL did not always beat pure RL.
- RL gains are model-specific. Spurious Rewards got +21 points on Qwen2.5-Math with random rewards, which did not transfer to Llama or OLMo. Granite results may differ from the Qwen-heavy literature.
- Cross-tokenizer distillation recovers much less than same-tokenizer distillation (GOLD: 60% of the teacher on Countdown with 0.64 token overlap), and there are no tests on Granite or on chat/identity tasks.
- No source tested distillation from a quantized teacher, such as the 30B teacher at 4 bits. The batch-rounds route is also untested.
- "LoRA Without Regret" covers LoRA but not DoRA, and did not test partial-layer adapters like mine. My own all-layer rank-32 run forgot skills, but it changed rank and layers at once, so the cause is not isolated.
- On thinking traces, a Reddit user found that a finetune on a reasoning-distillation set gave shorter thinking with no accuracy loss, and commenters argued thinking text need not look clean to help (all *anecdotal*). r/LocalLLaMA, 4 Mar 2026. https://old.reddit.com/r/LocalLLaMA/comments/1rkfewe/
- Zen van Riel (YouTube, about May 2026) advises against Apple silicon for training, yet my MLX runs worked. His claim is an opinion about speed and model support.
- Distil Labs, Unsloth's speed and QAT numbers, and the NeuralNine video (sponsored) are vendor and sponsored sources, so they are not independent.
- A fine-tuning guide thread on r/LocalLLaMA (26 Aug 2026) claimed $300k saved by a Mistral 7B finetune, with no data. https://old.reddit.com/r/LocalLLaMA/comments/1vz9dvn/

## Not checked

- Whether the Granite 4.2 3B, 8B and 30B tokenizers are byte-identical (I compared only vocab size and architecture).
- Unsloth support for my merged Granite + Granite Vision 5.0 model.
- Real T4 memory and hours for any route above; all hour figures are estimates.
- I tried four videos with the Gemini engine, but it returned HTTP 503, so I read the three used above from their YouTube captions instead (no video downloaded).
