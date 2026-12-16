"""CPU-only ONNX scoring sidecar for lib/neural-scorer-client.mjs."""
import argparse
from functools import lru_cache
import hashlib
import ipaddress
import json
import math
import os
from pathlib import Path
from time import perf_counter

from fastapi import Body, FastAPI, HTTPException
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer
import uvicorn

MODEL_FEATURE_SCHEMA = "aa-5dim-v1"
MODEL_FEATURE_DIM = 26
PREF_FEATURE_DIM = 8
CORE_DIMENSIONS = ["specs", "intelligence", "performance", "economics", "safetyReliability"]
TASK_LABELS = ["code", "math", "reasoning", "chinese", "writing", "extract", "knowledge", "multimodal"]
EFFORT_LABELS = ["low", "medium", "high", "max"]
ROUTER = "router_5dim_cross_attn.onnx"
ENCODER = "encoder_e5_small_int8.onnx"
TOKENIZER = "tokenizer.json"
MANIFEST = "router-5dim-neural.v1.json"
ARTIFACTS = Path(__file__).resolve().parent/"artifacts"
THREADS = min(4, os.cpu_count() or 2)
MAX_CANDIDATES = 512
MAX_PROMPT_CHARS = 4096


def verify(root, manifest=None):
    path = Path(manifest) if manifest is not None else root/MANIFEST
    if manifest is None and not path.exists():
        return "router-5dim-cross-attn-v1"
    info = json.loads(path.read_text(encoding="utf-8"))
    fields = {"schema": MODEL_FEATURE_SCHEMA, "featureDim": MODEL_FEATURE_DIM, "prefDim": PREF_FEATURE_DIM,
              "taskLabels": TASK_LABELS, "effortLabels": EFFORT_LABELS, "coreDimensions": CORE_DIMENSIONS}
    if any(info.get(k, v) != v for k, v in fields.items()):
        raise ValueError("Incompatible routing schema")
    for file in (ROUTER, ENCODER, TOKENIZER):
        with (root/file).open("rb") as f:
            actual = hashlib.file_digest(f, "sha256").hexdigest()
        if actual != info.get("sha256", {}).get(file):
            raise ValueError(f"SHA-256 mismatch or missing digest for {file}")
    return info.get("modelVersion", "router-5dim-cross-attn-v1")


def vector(values, dim):
    if not isinstance(values, list) or len(values) != dim or not all(
        type(x) in (int, float) and -3.40282346e38 <= x <= 3.40282346e38 and math.isfinite(x)
        for x in values
    ):
        raise HTTPException(400, f"Expected {dim} finite float32 values")
    return values


def create_app(artifacts_dir=ARTIFACTS, manifest=None, threads=THREADS):
    if threads < 1:
        raise ValueError("threads must be positive")
    root = Path(artifacts_dir)
    version = verify(root, manifest)
    options = ort.SessionOptions()
    options.intra_op_num_threads = threads
    options.inter_op_num_threads = 1
    encoder, router = (ort.InferenceSession(str(root/file), options, providers=["CPUExecutionProvider"])
                       for file in (ENCODER, ROUTER))
    tokenizer = Tokenizer.from_file(str(root/TOKENIZER))
    tokenizer.enable_truncation(max_length=256)
    tokenizer.no_padding()

    @lru_cache(maxsize=256)
    def embedding(prompt):
        tokens = tokenizer.encode("query: " + prompt)
        if not tokens.ids:
            raise HTTPException(400, "Prompt produced no tokens")
        return encoder.run(["prompt_emb"], {
            "input_ids": np.asarray([tokens.ids], dtype=np.int64),
            "attention_mask": np.asarray([tokens.attention_mask], dtype=np.int64),
        })[0]

    def predict(prompt, pref, features):
        n = len(features)
        values = router.run(["scores", "solve_probs", "dimension_gates", "task_logits", "effort_logits"], {
            "prompt_emb": embedding(prompt[:MAX_PROMPT_CHARS]),
            "pref_vec": np.asarray([pref], dtype=np.float32),
            "cand_features": np.asarray([features], dtype=np.float32),
            "cand_mask": np.ones((1, n), dtype=np.float32),
        })
        if any(v.shape != (1, size) or not np.isfinite(v).all()
               for v, size in zip(values, (n, n, 5, 8, 4))):
            raise HTTPException(400, "Input produced invalid predictions")
        scores, solve, gates, task, effort = values
        return dict(scores=scores[0].tolist(), solveProbs=solve[0].tolist(), dimensionGates=gates[0].tolist(),
                    predictedTask=TASK_LABELS[int(task.argmax())], predictedEffort=EFFORT_LABELS[int(effort.argmax())])

    start = perf_counter()
    predict("warmup", [.1, .38, .16, .22, .14, .55, 0, 0], [[0.]*26])
    warmup = (perf_counter()-start)*1000
    embedding.cache_clear()
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    common = dict(ok=True, modelVersion=version, schema=MODEL_FEATURE_SCHEMA)

    @app.exception_handler(RequestValidationError)
    async def malformed(request, exc):
        return JSONResponse({"detail": "Invalid JSON body"}, status_code=400)

    @app.get("/health")
    def health():
        return dict(**common, encoderFile=ENCODER, routerFile=ROUTER, warmupLatencyMs=warmup,
                    threads=threads, cacheSize=embedding.cache_info().currsize)

    @app.post("/v1/score")
    def score(payload: dict = Body(...)):
        started = perf_counter()
        if (payload.get("schema") != MODEL_FEATURE_SCHEMA or payload.get("featureDim", 26) != 26
                or payload.get("prefDim", 8) != 8 or not isinstance(payload.get("prompt"), str)):
            raise HTTPException(400, "Invalid schema, dimensions or prompt")
        pref = vector(payload.get("prefVector"), PREF_FEATURE_DIM)
        candidates = payload.get("candidates")
        if (not isinstance(candidates, list) or not 1 <= len(candidates) <= MAX_CANDIDATES
                or not all(isinstance(c, dict) for c in candidates)):
            raise HTTPException(400, f"Expected 1 to {MAX_CANDIDATES} candidates")
        features = [vector(c.get("features"), MODEL_FEATURE_DIM) for c in candidates]
        result = predict(payload["prompt"], pref, features)
        return dict(**common, **result, latencyMs=(perf_counter()-started)*1000)

    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--allow-non-loopback", action="store_true")
    parser.add_argument("--port", type=int, default=8789)
    parser.add_argument("--artifacts-dir", type=Path, default=ARTIFACTS)
    parser.add_argument("--manifest", type=Path)
    parser.add_argument("--threads", type=int, default=THREADS)
    args = parser.parse_args()
    host = "127.0.0.1" if args.host.lower() == "localhost" else args.host
    if not args.allow_non_loopback:
        try:
            local = ipaddress.ip_address(host).is_loopback
        except ValueError:
            local = False
        if not local:
            parser.error("Non-loopback host requires --allow-non-loopback")
    uvicorn.run(create_app(args.artifacts_dir, args.manifest, args.threads), host=host, port=args.port)


if __name__ == "__main__":
    main()
