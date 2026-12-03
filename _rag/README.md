# Testimonies RAG (EN + ZH)

Cross-lingual semantic retrieval over `bible/backend/testimonies_{en,zh}.jsonl`, using **BAAI/bge-m3** for a shared multilingual embedding space and FAISS for top-k search.

A Chinese query can surface relevant English testimonies and vice versa — both languages live in the same vector space. Language isolation is a query-time concern (`--lang-id`), applied as a FAISS `IDSelector` pre-filter so a filtered query still returns a full `top_k`.

> **Index status:** the committed `index/` currently holds **English only** (74,918 chunks, all `lang_id: 1`). The Chinese corpus has not been embedded yet; see *Build the index* below.

## CPU-only

This project runs **CPU-only** end to end — both the one-time index build and
query/hosting. No GPU is required or assumed.

| Phase | When |
|-------|------|
| **Index build** (`rag index`) | One-time setup: chunk corpus + embed all chunks. CPU; slow but fine as a one-off (~75k chunks). |
| **Query / hosting** (`rag retrieve`, app) | Production. Loads the pre-built FAISS index and encodes each user query on CPU — sub-10ms FAISS search at this corpus size. |

The embedding code falls back to CPU automatically when CUDA is absent, so the
`--gpus` flag below is a no-op on a CPU host.

## Install

```bash
cd bible/_rag
poetry install
```

Install the CPU torch wheel in the Poetry env:

```bash
poetry run pip install --upgrade torch --index-url https://download.pytorch.org/whl/cpu
```

Model weights (~2.3 GB) are cached under `_rag/hf_home/` (gitignored). Set `HF_HOME` to override.

## Build the index (CPU)

Reads both JSONL corpora, chunks per language, embeds with BGE-M3, writes FAISS + metadata. This is a one-time, CPU-bound job — expect it to take a while over the full corpus, but it only runs when the corpus or chunking changes.

```bash
cd bible/_rag

# Full corpus: 24,877 docs → ~271,620 chunks (en 74,918 + zh 196,702), ~1.11 GB
poetry run rag index --batch-size 32
```

Embedding is the expensive half and it is CPU-bound, so budget accordingly — Chinese is ~2.6× the English chunk count. The build checkpoints as it goes (see *Artifacts*), so an interrupted run resumes.

Custom corpora or output dir:

```bash
poetry run rag index \
  --corpus ../backend/testimonies_en.jsonl ../backend/testimonies_zh.jsonl \
  --index-dir ./index
```

### Chunk sizes (per language)

Chunking is language-aware so chunks stay within BGE-M3’s 512-token encode limit:

- **English:** word windows (default 300 words, 40-word overlap) — a median 1,606 characters per chunk
- **Chinese:** character windows (default 400 chars, 64-char overlap)

The two are sized to carry comparable *information*, not comparable character counts: roughly 1 English word ≈ 1.3–1.5 Chinese characters, so 300 words ≈ 400 zh chars. Both land under BGE-M3's 512-token encode limit (en ~390 tokens, zh ~280–400). Shrinking the zh window much further inflates the index without adding recall — 200 chars yields 462k chunks (1.89 GB), while holding only ~50% of an English chunk's content.

At 400 zh chars the built index is **289,497 chunks / 1.19 GB** of vectors over 24,872 items (315,859 before 58 Word pages saved in UTF-16 were re-read on 3 Dec 2026: their page code had been indexed instead of their text).

Override via env before `rag index`:

```bash
export RAG_EN_CHUNK_WORDS=300
export RAG_EN_CHUNK_WORD_OVERLAP=40
export RAG_ZH_CHUNK_CHARS=400
export RAG_ZH_CHUNK_CHAR_OVERLAP=64
```

Other env: `RAG_MODEL`, `RAG_INDEX_DIR`, `HF_HOME`.

### Artifacts

Written to `_rag/index/` (or `RAG_INDEX_DIR`):

- `faiss.index` — FAISS `IndexFlatIP`, 1024-dim, L2-normalized vectors (cosine via inner product)
- `metadata.jsonl` — row-aligned chunk records (`chunk_id`, `filename`, `link`, `category`, `lang_id`, `item_id`, `chunk_index`, `text`)

While `rag index` is running, partial state is kept as `embeddings.partial.f32` and `embed_checkpoint.json`. If the job stops, rerun the same command to resume; use `--fresh` to discard partial embeddings and start over.

Rebuild the index after changing chunk parameters or updating the corpus.

## Query / hosting (CPU)

Force CPU so a visible GPU is never used (recommended for production):

```bash
CUDA_VISIBLE_DEVICES="" poetry run rag retrieve "What does the Bible say about prayer?" --top-k 10

CUDA_VISIBLE_DEVICES="" poetry run rag retrieve "關於禱告與禁食聖經怎麼說？" --top-k 8
```

Optional filters:

```bash
# English only (lang_id 1) or Chinese only (lang_id 2)
CUDA_VISIBLE_DEVICES="" poetry run rag retrieve "prayer" --lang-id 1 --top-k 5

# Category prefix filter (comma-separated)
CUDA_VISIBLE_DEVICES="" poetry run rag retrieve "fasting" --category "Sermons"
```

FAISS search is CPU-only; only the query embedding step touches the model. With `CUDA_VISIBLE_DEVICES=""`, BGE-M3 runs on CPU for that single-vector encode.

## HTTP API (CPU, optional)

`scripts/serve_api.sh` is intended for CPU-only hosting (`CUDA_VISIBLE_DEVICES=""`). It is not yet wired to the `faiss.index` / `metadata.jsonl` artifacts from `rag index` — use `rag retrieve` above for production queries until the FastAPI layer is updated.

When available, the server will listen on `0.0.0.0:8801` (`HOST` / `PORT` overrides). Do not set `RAG_DEVICES` to CUDA in production.

## Notes

- **Retrieval-only (v1).** No generation step yet. Ranked chunks are returned; a separate LLM can consume them for grounded answers.
- The FAISS index is exact (`IndexFlatIP`). At ~316k vectors (both languages), queries stay in the low tens of ms on CPU. If the corpus grows past ~1M vectors, consider HNSW or IVFPQ.
- **Two-phase ops (both CPU):** run `rag index` once to produce `_rag/index/`, then host `faiss.index` + `metadata.jsonl` for the app to fetch at boot. Production serving is **in-process** in `backend/rag_search.py` (single Railway service), not this CLI — see `backend/README.md`.
