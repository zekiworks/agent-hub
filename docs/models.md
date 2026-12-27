# Models used by the optional services

Agent Hub works without any local model. The default wake rule does not use a model. This page lists the models the
optional services use and the alternatives that were measured.

## Speech to text

English goes to [Liquid AI LFM3-Audio-2B](https://huggingface.co/LiquidAI/LFM3-Audio-2B) by default: about four times
faster than Whisper on a CPU (0.4 s against 1.5 s per recording) with nearly the same accuracy (5.3% against 4.9%
wrong words, table below). It needs an LFM3-Audio server (llama-server) and `STT_LIQUID_URL` set for `packages/stt`.
A recording over 45 seconds goes to it in parts, cut at a quiet moment.
faster-whisper large-v3-turbo is the fallback: it picks the language, writes every other language, and writes English
where no LFM3-Audio server is set, when it fails, and for anyone who chose Whisper in Settings.

With **Speech** checked in the installer the Hub runs `packages/stt` itself, for English only, or with Whisper beside
LFM3-Audio when you name other languages ([INSTALL.md](../INSTALL.md#small-models-after-installing-optional)).

**Which one to run** is a choice for the whole Hub:

| Your people speak | Run | Memory at the most | 3 seconds of speech, busy CPU |
|---|---|---:|---:|
| English only, no graphics card | LFM3-Audio-2B alone (`STT_ENGLISH_ONLY=1`) | 2.9 GB | 0.3 s |
| Other languages too, little memory | Whisper alone (no `STT_LIQUID_URL`) | 1.7 GB | 4.3 s |
| Both, English fast | both (`STT_LIQUID_URL`) | 4.6 GB | English 0.3 s |
| Any, with an NVIDIA card | Whisper on it ([`STT_DEVICE=cuda`](optional-services.md)) | 1.4 GB of the card | 0.2 to 0.35 s for 3 to 10 seconds |

Measured on 25 Dec on the CPU above with 12 threads, while other models kept it busy (load 34 to 45 on 48 threads), over 36
recordings of 3 to 30 seconds: the memory of all processes together, LFM3-Audio-2B in llama-server with `-c 4096 -np 1
--cache-ram 0`. A busy CPU slows Whisper most: the table below has it at 1.5 s on a free one.

Measured on the same 100 English [FLEURS](https://huggingface.co/datasets/google/fleurs) recordings on the CPU of an
AMD Ryzen Threadripper PRO 9965WX (24 cores), one recording at a time; times are medians. LFM3-Audio-2B ran as Q4_K_M
with its audio part (mmproj) as Q8_0, in llama-server; Whisper as int8 in faster-whisper; both with 16 threads:

| Model | Wrong words | Wrong words, numbers as digits or words both counted right | Time per recording |
|---|---|---|---|
| Whisper large-v3-turbo (fallback; every other language) | 4.9% | 4.7% | 1.5 s |
| LFM3-Audio-2B (default for English; needs `STT_LIQUID_URL`) | 5.3% | 5.0% | 0.4 s |
| [IBM Granite Speech 5.0 2B](https://huggingface.co/ibm-granite/granite-speech-5.0-2b) (audio.cpp Q8_0; not supported) | 5.6% | 4.1% | 0.9 s |

Granite writes numbers out ("seventy" for 70), which explains the difference between the two columns. In Turkish,
LFM3-Audio gets 55% of words wrong and Granite Speech has no Turkish, so Turkish stays with Whisper.

## Small models

The defaults are **LFM3-1.7B** for typing suggestions, **d1-2B** for the optional suggestion of which agent to
ask, **d1-2B with d1-Omni-2B** for the Inbox's "Waiting for your answer" picks (GLiDE-2B is a choice beside them), and
**LFM3-Audio-2B** to read messages aloud.

### Why these models

They are small, run on your own computer, and are the best balance of quality and speed we measured for each job:

- **Typing suggestions, LFM3-1.7B.** After fine-tuning it fits in 4.1 GB of GPU memory, answers in well under a
  second and costs about $0.20 per 1,000 suggestions. Fine-tuning helped it more than any other small model we tried:
  from 12.7% to 17.1% of places where a suggestion is shown and right (3,000 places, 29 Nov). In another run that day,
  Qwen3.8-27B, not trained on our messages, reached 22.2% on 3,000 places where LFM3-1.7B reached 16.5%, but took
  5.5 s per suggestion against 0.05 s (medians, 8 requests at a time). The hardware differed: Qwen ran on a shared
  DGX Spark over the network, LFM3 on an RTX PRO 6000 GPU. On the CPU above, with 12 threads, we tried five
  suggestions in each of 40 drafts: the first took 0.97 s, as the model reads the conversation then, and the next four
  0.33 s each (medians, 23 Dec). Its memory there (BF16, llama.cpp b12557 on Linux, `-c 32768 --cache-ram 1024`) was
  3.97 GB once loaded and 5.17 GB after 40 stand-in replies, four at a time, with short answers.
- **English speech to text and read aloud, LFM3-Audio-2B.** On a CPU it writes English faster than Whisper: about four
  times on 100 read sentences (FLEURS: 0.4 s vs 1.5 s per recording, with nearly the same accuracy, table above) and
  about twice by the median on 230 accented, conversational clips (EdAcc: 1.03 s vs 1.92 s, 19.6% vs 17.1% wrong
  words). By the average it is 2.17 s vs 2.59 s, and both are rough: another model was using the same CPU. The same
  model reads messages aloud on your own computer (1.4 GB to download).
- **Inbox picks, d1-2B with d1-Omni-2B.** GLiDE-2B can be offered beside them (`ASK_GLIDE_URL`). When d1-2B says an
  agent's message needs you, one of our coding agents agrees 87% of the time (300 agent messages, untrained).

The other models below were measured as alternatives on
[Model Atlas](https://zekiworks.github.io/analysis/?section=All+benches), in
[Reading](https://zekiworks.github.io/analysis/?section=Reading+%26+Grammar),
[Logic](https://zekiworks.github.io/analysis/?section=Logic),
[Maths](https://zekiworks.github.io/analysis/?section=Maths),
[Science](https://zekiworks.github.io/analysis/?section=Science),
[Tool Calling](https://zekiworks.github.io/analysis/?section=Toolbench) and
[Answer Check](https://zekiworks.github.io/analysis/?section=Answer+Check). These general benchmarks do not show how
well a model completes messages or picks the right agent; Agent Hub's own runners measure that before a model is
deployed.

**Small chat models measured on Model Atlas** (typing suggestions; in use: LFM3-1.7B, privately fine-tuned on
shared-room messages)

| Model | Maker | Hugging Face |
|---|---|---|
| LFM3-1.7B | Liquid AI | [LiquidAI/LFM3-1.7B](https://huggingface.co/LiquidAI/LFM3-1.7B) |
| MiniCPM5-2B | OpenBMB | [openbmb/MiniCPM5-2B](https://huggingface.co/openbmb/MiniCPM5-2B) |
| Qwen3.5-2B | Alibaba | [Qwen/Qwen3.5-2B](https://huggingface.co/Qwen/Qwen3.5-2B) |
| Qwen3.5-4B | Alibaba | [Qwen/Qwen3.5-4B](https://huggingface.co/Qwen/Qwen3.5-4B) |
| Gemma 4 E2B | Google | [google/gemma-4-E2B-it](https://huggingface.co/google/gemma-4-E2B-it) |
| Gemma 4 E4B | Google | [google/gemma-4-E4B-it](https://huggingface.co/google/gemma-4-E4B-it) |
| Gemma 4 12B | Google | [google/gemma-4-12B-it](https://huggingface.co/google/gemma-4-12B-it) |
| Granite 4.2 3B | IBM | [ibm-granite/granite-4.2-3b](https://huggingface.co/ibm-granite/granite-4.2-3b) |
| Raon-1 nano | KRAFTON | [KRAFTON/Raon-1-nano](https://huggingface.co/KRAFTON/Raon-1-nano) |
| SmolLM3-3B | Hugging Face | [HuggingFaceTB/SmolLM3-3B](https://huggingface.co/HuggingFaceTB/SmolLM3-3B) |
| Aion 1.0 Instruct | Microsoft | [microsoft/Aion-1.0-Instruct-2.3B](https://huggingface.co/microsoft/Aion-1.0-Instruct-2.3B) |
| Nemotron-Labs-Sigma-3B-instruct | NVIDIA | [nvidia/Nemotron-Labs-Sigma-3B-instruct](https://huggingface.co/nvidia/Nemotron-Labs-Sigma-3B-instruct) |

**Small decision models measured on Model Atlas** (agent suggestion and Inbox picks; in use: d1-2B, and d1-Omni-2B
for the Inbox)

| Model | Maker | Hugging Face |
|---|---|---|
| d1-2B | Liquid AI | [LiquidAI/d1-2B](https://huggingface.co/LiquidAI/d1-2B) |
| d1-Omni-2B | Liquid AI | [LiquidAI/d1-Omni-2B](https://huggingface.co/LiquidAI/d1-Omni-2B) |
| d1-3B | Liquid AI | [LiquidAI/d1-3B](https://huggingface.co/LiquidAI/d1-3B) |
| GLiDE-2B | Fastino | [fastino/GLiDE-2B](https://huggingface.co/fastino/GLiDE-2B) |
| GLiDE-0.8B | Fastino | [fastino/GLiDE-0.8B](https://huggingface.co/fastino/GLiDE-0.8B) |
| KnowLine-2B-Gen1 | PelaAI | [PelaAI/KnowLine-2B-Gen1](https://huggingface.co/PelaAI/KnowLine-2B-Gen1) |
| StartLux-Decision v1.1 2B | StartLux | [startlux-models/StartLux-Decision-v1.1-2B-Instant](https://huggingface.co/startlux-models/StartLux-Decision-v1.1-2B-Instant) |
| Chinese Decision Pointer 4B | quincyqiang | [quincyqiang/chinese-decision-pointer-4b](https://huggingface.co/quincyqiang/chinese-decision-pointer-4b) |
| Verdin-4B-v1.1 | victorbennett | [victorbennett/Verdin-4B-v1.1](https://huggingface.co/victorbennett/Verdin-4B-v1.1) |
| Metask-Jev-4B | Metask Lab | [wayfind/metask-jev-4b-policy-mix](https://huggingface.co/wayfind/metask-jev-4b-policy-mix) |
| Perplexity Decider Flash v1.3 | Perplexity | [perplexity-ai/pplx-decider-flash-v1.3](https://huggingface.co/perplexity-ai/pplx-decider-flash-v1.3) |
| vera-medium-omni | scar-ai | [scar-ai/vera-medium-omni](https://huggingface.co/scar-ai/vera-medium-omni) |

## Fine-tuning on your own messages

Typing suggestions are trained on your team's own shared messages (rooms and projects, never DMs), on your own
computer, with the [train-suggestions command](https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md#typing-suggestions-trained-on-your-own-messages-optional).
A new model replaces the running one only if it scores better on the team's newer messages. Our runs with LFM3-1.7B,
each measured on 3,000 places in messages written after the training data:

| Run | Before | After | Result |
|---|---|---|---|
| 20 Nov, first fine-tune (shared rooms only) | 11.9% | 16.7% | became the live model |
| 29 Nov, weekly retrain | 16.1% | 17.2% | better, installed |
| 22 Nov, weekly retrain | 15.5% | 15.2% | not better, the running model stayed |

With "Help fine-tune the decision models with my ✓ / ✕" ticked in Settings, your Inbox ratings are saved as examples
for fine-tuning the decision models. A fine-tune of LFM3-Audio on one person's own voice messages is being tried.

