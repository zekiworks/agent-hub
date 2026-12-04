# Experiment: a small model answering offline on a phone

Agent Hub's phone app is its website saved to the Home Screen. Every answer comes from the Hub's computer, so in
airplane mode the phone has nothing to answer with. This experiment checks whether a phone could answer on its own:
[Liquid AI LFM3-1.7B](https://huggingface.co/LiquidAI/LFM3-1.7B) (the base model of the Hub's typing suggestions)
running inside a web page, with no network. It is a test page, not part of Agent Hub.

## How it works

- One static page runs llama.cpp compiled to WebAssembly, through [wllama](https://github.com/ngxson/wllama) 4.0.0
  (bundling llama.cpp b12637). On the CPU, no graphics card.
- The page downloads the model once and keeps it in the browser's storage (OPFS); a service worker keeps the page
  itself. After that it needs no network: close it, turn on airplane mode, reopen it, ask.
- Model file: Liquid's `LFM3-1.7B-QAD-Q4_0.gguf` (1,001 MiB), trained to keep its accuracy at 4 bits.
- The page is served with the cross-origin headers that allow several threads (SharedArrayBuffer).

## Measured so far (4 Dec 2026)

Headless Chrome, phone-size page, 4 CPU cores of a desktop computer, 4 threads, network cut after the download:

| Build | Tokens per second (5 runs) | First token, new question | Right answers |
|---|---|---|---|
| Main (Chrome) | 19–28 | 0.44 s | 5 of 5 |
| Compat (what Safari runs) | 17–19 | 0.60 s | 5 of 5 |

Memory: the download is 1,001 MiB; llama.cpp allocates 1,085 MiB in the page (model 993, the rest working memory);
the largest browser process peaked at 1.2–1.6 GB.

**On an iPhone: not measured yet.** Safari reportedly allows one page about 1.5 GB on an iPhone (less on models with
less memory), so the model may just fit, or iOS may close the page. Safari also runs the slower compat build. This
page will give the iPhone numbers once they are measured.

## For comparison

Artificial Analysis measured LFM3-1.7B on an iPhone 18 Pro with llama.cpp as an app (not in a browser): about 80
tokens per second on short prompts and about 1.5 GB of memory
([phone results](https://artificialanalysis.ai/hardware-inference-stack/mobile-phones); their phone measurements were
made in a partnership with Liquid AI).
