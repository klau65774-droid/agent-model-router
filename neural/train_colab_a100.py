"""Colab: install torch numpy pandas datasets huggingface_hub transformers
sentencepiece tokenizers onnx onnxruntime (+ accelerate bitsandbytes for teacher).
Offline --fast-smoke exercises the same split, training, metrics and export code.
"""
import argparse
from collections import defaultdict
from contextlib import nullcontext
import copy
from dataclasses import dataclass
import gc
import hashlib
import inspect
import json
import math
import os
from pathlib import Path
import re
import shutil
import tempfile
import unicodedata

import numpy as np
import onnxruntime as ort
import torch
from torch import nn
import torch.nn.functional as F

MODEL_FEATURE_SCHEMA = "aa-5dim-v1"
MODEL_FEATURE_DIM = 26
PREF_FEATURE_DIM = 8
CORE_DIMENSIONS = ["specs", "intelligence", "performance", "economics", "safetyReliability"]
DIMENSION_FEATURE_SLICES = dict(zip(CORE_DIMENSIONS, [(0, 5), (5, 11), (11, 16), (16, 21), (21, 26)]))
MODEL_FEATURE_NAMES = (
    "logContextK hasVision hasVideo isOpenWeights isCnRegion "
    "intelligenceNorm codingNorm agenticNorm reasoningNorm writingNorm chineseNorm "
    "logSpeedTps logTtftSec logTimePerTask effortScalar isReasoningModel "
    "logPriceIn logPriceOut logPriceCached logEffTaskCost valueRatioPrior "
    "reliabilityNorm consistencyNorm safetyHeadroomNorm freshnessNorm tierScalar"
).split()
PREF_FEATURE_NAMES = "wSpecs wIntelligence wPerformance wEconomics wSafety safetyFloor needVision preferCn".split()
TASK_LABELS = ["code", "math", "reasoning", "chinese", "writing", "extract", "knowledge", "multimodal"]
EFFORT_LABELS = ["low", "medium", "high", "max"]
ENCODER_ID = "intfloat/multilingual-e5-small"
TEACHER_ID = "Qwen/Qwen4-35B-A3B"
ROUTER = "router_5dim_cross_attn.onnx"
ENCODER = "encoder_e5_small_int8.onnx"
TOKENIZER = "tokenizer.json"
MANIFEST = "router-5dim-neural.v1.json"
BLIND_CHECKPOINT = "blind_eval_checkpoint.json"
INPUTS = ["prompt_emb", "pref_vec", "cand_features", "cand_mask"]
OUTPUTS = ["scores", "solve_probs", "dimension_gates", "task_logits", "effort_logits"]
BLIND = ["unseen_prompts", "unseen_models_zero_shot", "bilingual_5dim_blind"]


class Attention(nn.Module):
    def __init__(self):
        super().__init__()
        self.q, self.k, self.v, self.out = (nn.Linear(160, 160) for _ in range(4))
        self.dropout = nn.Dropout(.1)

    def forward(self, x, memory, mask=None):
        def heads(t):
            return t.reshape(t.size(0), t.size(1), 5, 32).transpose(1, 2)

        logits = torch.matmul(heads(self.q(x)), heads(self.k(memory)).transpose(-1, -2)) / math.sqrt(32)
        if mask is not None:
            logits = logits + (1.0 - mask[:, None, None, :]) * -1e4
        values = torch.matmul(self.dropout(F.softmax(logits, dim=-1)), heads(self.v(memory)))
        return self.out(values.transpose(1, 2).reshape(x.size(0), x.size(1), 160))


class RouterBlock(nn.Module):
    def __init__(self):
        super().__init__()
        self.cross, self.interaction = Attention(), Attention()
        self.norm1, self.norm2, self.norm3 = (nn.LayerNorm(160) for _ in range(3))
        self.ff = nn.Sequential(nn.Linear(160, 320), nn.GELU(), nn.Dropout(.1), nn.Linear(320, 160))

    def forward(self, x, memory, mask):
        x = x + self.cross(self.norm1(x), memory)
        z = self.norm2(x)
        x = x + self.interaction(z, z, mask)
        return x + self.ff(self.norm3(x))


class Router5DimCrossAttnNet(nn.Module):
    def __init__(self):
        super().__init__()
        self.pillars = nn.ModuleList(
            nn.Sequential(nn.Linear(end - start, 32), nn.LayerNorm(32), nn.GELU(),
                          nn.Linear(32, 32), nn.LayerNorm(32))
            for start, end in DIMENSION_FEATURE_SLICES.values()
        )
        self.context = nn.Sequential(nn.Linear(392, 160), nn.LayerNorm(160), nn.GELU(), nn.Dropout(.1))
        self.gate_head = nn.Linear(160, 5)
        self.film = nn.Linear(160, 320)
        # Five separate context tokens keep the cross-attention softmax nontrivial.
        self.memory = nn.Linear(160, 5 * 160)
        self.blocks = nn.ModuleList([RouterBlock(), RouterBlock()])
        self.norm = nn.LayerNorm(160)
        self.score, self.solve = nn.Linear(160, 1), nn.Linear(160, 1)
        self.task, self.effort = nn.Linear(160, 8), nn.Linear(160, 4)

    def forward(self, prompt_emb, pref_vec, cand_features, cand_mask):
        q_ctx = self.context(torch.cat((prompt_emb, pref_vec), dim=-1))
        gates = F.softmax(self.gate_head(q_ctx), dim=-1)
        parts = [layer(cand_features[:, :, a:b]) * (0.5 + 2.5 * gates[:, None, i:i+1])
                 for i, (layer, (a, b)) in enumerate(zip(self.pillars, DIMENSION_FEATURE_SLICES.values()))]
        scale, shift = self.film(q_ctx).chunk(2, dim=-1)
        x = torch.cat(parts, dim=-1) * (1 + scale[:, None]) + shift[:, None]
        memory = self.memory(q_ctx).reshape(-1, 5, 160)
        for block in self.blocks:
            x = block(x, memory, cand_mask)
        x = self.norm(x)
        scores = self.score(x).squeeze(-1).masked_fill(cand_mask == 0, -1e4)
        return (scores, torch.sigmoid(self.solve(x).squeeze(-1)) * cand_mask,
                gates, self.task(q_ctx), self.effort(q_ctx))


class E5SmallEncoderWrapper(nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(self, input_ids, attention_mask):
        hidden = self.model(input_ids=input_ids, attention_mask=attention_mask)[0]
        valid = attention_mask.unsqueeze(-1).to(hidden.dtype)
        return F.normalize((hidden * valid).sum(1) / valid.sum(1).clamp_min(1), dim=-1)


def sha256(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def export_graph(model, args, file, inputs, outputs, varying, axis):
    axes = {key: {0: "batch", **({1: axis} if key in varying else {})} for key in inputs + outputs}
    options = {"dynamo": False} if "dynamo" in inspect.signature(torch.onnx.export).parameters else {}
    torch.onnx.export(model.cpu().eval(), args, str(file), input_names=inputs, output_names=outputs,
                      opset_version=17, dynamic_axes=axes, **options)


def session(file):
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    return ort.InferenceSession(str(file), opts, providers=["CPUExecutionProvider"])


@torch.no_grad()
def export_router(net, root):
    def sample(b, n):
        return torch.randn(b, 384), torch.rand(b, 8), torch.rand(b, n, 26), torch.ones(b, n)

    export_graph(net, sample(2, 4), root / ROUTER, INPUTS, OUTPUTS, INPUTS[2:] + OUTPUTS[:2], "num_cands")
    runtime = session(root / ROUTER)
    checks = {}
    for b, n in [(1, 1), (3, 7), (2, 35)]:
        p, w, x, mask = sample(b, n)
        errors, padding = [], []
        for extra in [0, 6]:
            args = p, w, F.pad(x, (0, 0, 0, extra)), F.pad(mask, (0, extra))
            ref = [t.numpy() for t in net(*args)]
            out = runtime.run(OUTPUTS, dict(zip(INPUTS, [t.numpy() for t in args])))
            for i, (a, z) in enumerate(zip(ref, out)):
                errors.append(float(np.max(np.abs(a - z))))
                if extra:
                    for padded, orig in [(a, original_pt[i]), (z, original_ort[i])]:
                        padding.append(float(np.max(np.abs((padded[:, :n] if i < 2 else padded) - orig))))
            original_pt, original_ort = ref, out
        if not all(v < 1e-4 for v in errors + padding):
            raise RuntimeError(f"Parity failed for N={n}: {errors}, {padding}")
        checks[n] = dict(max_abs_diff=max(errors), padding_max_abs_diff=max(padding))
    return checks


class SmokeEncoder(nn.Module):
    def __init__(self):
        super().__init__()
        self.lookup = nn.Embedding(10, 384)
        self.proj = nn.Linear(384, 384)

    def forward(self, input_ids, attention_mask):
        return (self.proj(self.lookup(input_ids)),)


def make_encoder(smoke):
    if smoke:
        from tokenizers import Tokenizer, models, pre_tokenizers
        vocab = "[PAD] [UNK] query : code math test fast 你好 安全".split()
        tok = Tokenizer(models.WordLevel(dict(zip(vocab, range(len(vocab)))), unk_token="[UNK]"))
        tok.pre_tokenizer = pre_tokenizers.Whitespace()
        model = SmokeEncoder()
    else:
        from transformers import AutoModel, AutoTokenizer
        tok = AutoTokenizer.from_pretrained(ENCODER_ID, use_fast=True).backend_tokenizer
        model = AutoModel.from_pretrained(ENCODER_ID, attn_implementation="eager")
    tok.enable_truncation(max_length=256)
    tok.enable_padding(pad_id=tok.token_to_id("[PAD]" if smoke else "<pad>"),
                       pad_token="[PAD]" if smoke else "<pad>")
    return tok, E5SmallEncoderWrapper(model).eval()


def tokenize(tok, prompts):
    batch = tok.encode_batch(["query: " + p for p in prompts])
    return torch.tensor([s.ids for s in batch]), torch.tensor([s.attention_mask for s in batch])


@torch.no_grad()
def export_encoder(tok, encoder, root):
    from onnxruntime.quantization import QuantType, quantize_dynamic
    tok.save(str(root / TOKENIZER))
    probes = ["你好 安全", "fast code test", "Review a database migration for production.",
              "请解出方程并检查边界条件。", "math " * 300,
              "Review the SQL migration in this screenshot for production. "
              "请准确找出锁表风险，首字延迟低于一秒，每次预算不超过 0.02 美元，证据不足时请明确说明。"]
    inputs = ["input_ids", "attention_mask"]
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        fp = Path(tmp) / "fp32.onnx"
        export_graph(encoder, tokenize(tok, probes[:2]), fp, inputs, ["prompt_emb"], inputs, "sequence")
        quantize_dynamic(str(fp), str(root / ENCODER), weight_type=QuantType.QUInt8, per_channel=True,
                         op_types_to_quantize=["MatMul", "Gemm", "Gather"], use_external_data_format=False)
        fp_session, quant = session(fp), session(root / ENCODER)
        similarities = []
        # Preserve the original probe batches: dynamic activation scales depend on the batch.
        for group in [probes[:4], probes[4:5], probes[5:]]:
            args = tokenize(tok, group)
            feed = dict(zip(inputs, [x.numpy() for x in args]))
            ref = fp_session.run(None, feed)[0]
            np.testing.assert_allclose(ref, encoder(*args).numpy(), atol=1e-4)
            q = quant.run(None, feed)[0]
            similarities.extend(F.cosine_similarity(torch.from_numpy(ref), torch.from_numpy(q)).tolist())
        del fp_session, quant
    if not all(x > .995 for x in similarities):
        raise RuntimeError(f"Encoder quantization cosine failed: {similarities}")
    return {"min_cosine": min(similarities), "cosines": similarities,
            "encoderSizeBytes": (root / ENCODER).stat().st_size}


# Exact feature transforms and candidate scoring from aa-merger / joint-recommender.
AXES = np.array([
    [18, 40, 24, 14, 2, 2], [20, 8, 7, 58, 4, 3], [28, 12, 15, 37, 5, 3],
    [15, 4, 6, 10, 25, 40], [18, 3, 5, 10, 46, 18], [24, 18, 20, 18, 10, 10],
    [35, 6, 9, 24, 16, 10], [28, 14, 18, 22, 10, 8],
]) / 100
PRESETS = np.array([[8, 58, 8, 6, 20, 72], [10, 38, 16, 22, 14, 55],
                    [8, 24, 12, 46, 10, 42], [8, 26, 44, 12, 10, 45],
                    [10, 38, 8, 8, 36, 74], [38, 25, 12, 10, 15, 52]]) / 100
PRESET_NAMES = ("quality", "balanced", "budget", "speed", "safety", "specs")


@dataclass(frozen=True)
class Candidate:
    name: str
    quality: tuple
    context: int
    vision: bool
    video: bool
    opened: bool
    cn: bool
    speed: float
    ttft: float
    price_in: float
    price_out: float
    effort: int = 1
    reasoning: bool = False
    audio: bool = False

    def __post_init__(self):
        i, e = self.quality[0], self.effort
        tier = 2 if i >= .72 or self.price_out >= 10 else 1 if i >= .5 or self.price_out >= 1.5 else 0
        base = (.56, .74, .88)[tier]
        rel = np.clip(.55*i + .45*base, .15, .96)
        cons = np.clip(.5*self.quality[3] + .35*base + .15*rel + (-.04, 0, .02, .04)[e], .1, .99)
        head = np.clip(.45*rel + .35*cons + .2*i, .05, .99)
        cost = round(max(.01, (3*self.price_in + self.price_out*(1, 1.35, 1.85, 3.10)[e])/4), 4)
        seconds = round(max(.5, self.ttft + 900*(1, 1.45, 2.10, 3.8)[e]/self.speed), 2)
        # Keep raw metrics for the deterministic baseline, before six-place wire rounding.
        log = math.log10
        logs = (log(cost + .05), log(seconds + 1), log(max(1, self.speed) + 1))
        econ = np.clip((logs[0] + 1.3)/3.8, 0, 1.5)
        safety = [round(float(v), 4) for v in [rel, cons, head, .62]]
        features = [
            log(max(4, self.context)+1)/3.5, self.vision, self.video, self.opened, self.cn,
            *self.quality, logs[2]/3, log(max(.05, self.ttft)+.1)/2+.5, logs[1]/3.5,
            (.15, .45, .75, 1.)[e], self.reasoning, (log(self.price_in+.05)+1.3)/3.5,
            (log(self.price_out+.05)+1.3)/3.8, (log(round(self.price_in*.25, 4)+.02)+1.7)/3.8,
            econ, min(1, i/(.35+econ)/2), *safety, (.30, .65, 1.)[tier],
        ]
        object.__setattr__(self, "features", np.clip(features, 0, 1.5).round(6))
        rel, cons, head, fresh = safety
        safe = .35*rel + .25*cons + .20*head + .10*fresh + .10*(.5, .75, .95)[tier]
        object.__setattr__(self, "safe", safe)
        object.__setattr__(self, "cost", cost)
        object.__setattr__(self, "logs", logs)


@dataclass
class Row:
    prompt: str
    pref: np.ndarray
    task: int
    effort: int
    names: list
    features: np.ndarray
    utility: np.ndarray
    solved: np.ndarray
    costs: np.ndarray
    violation: np.ndarray
    deterministic: np.ndarray
    teacher: object = None
    language: str | None = None  # Only bilingual examples have a known template language.
    preset: str | None = None
    safety: np.ndarray | None = None


def relative(values):
    return (values - values.min()) / np.maximum(.15, np.ptp(values))


def safety_policy(pref, preset, high_impact, effort):
    critical = preset == "safety" or pref[4] >= .24 or high_impact
    if not critical:
        return None, effort
    return min(.92, max(.80, pref[5])), max(2, effort)


def effort_bonus(candidate, target, critical):
    order = (0, 1, 2, 4)  # JS reserves 3 for xhigh
    diff = order[candidate] - order[target]
    if diff == -1:
        return -.045 if critical else -.025
    if diff < -1:
        return -.10 if critical else -.07
    return {0: .025, 1: .012}.get(diff, -.015)


def deterministic5dim(pool, pref, task, effort, secondary=None, open_only=False,
                      min_context=0, high_impact=False, complexity=50, need_video=False,
                      region=None, providers=None, max_price_out=None, preset=None):
    """Use the supplied profile and preferences, just as after JS prompt analysis."""
    floor = max(pref[5], .62 if high_impact else 0, .60 if complexity >= 75 else 0)
    region = region or ("cn" if pref[7] else None)
    idx = [j for j, c in enumerate(pool) if
           (not pref[6] or c.vision) and (not need_video or c.video)
           and (not open_only or c.opened) and c.context >= min_context
           and (not region or region == ("cn" if c.cn else "us"))
           and (not providers or c.name.split("/")[0] in providers)
           and (max_price_out is None or c.price_out <= max_price_out)]
    if not idx:
        raise ValueError("No feasible candidates")
    axis = AXES[task] if secondary is None else .78*AXES[task] + .22*AXES[secondary]
    intel = np.array([c.quality for c in pool]) @ axis
    safe = np.array([c.safe for c in pool])
    combined = .70*intel + .30*safe
    eligible = [j for j in idx if combined[j] >= floor]
    if not eligible:
        eligible = sorted(idx, key=lambda j: -combined[j])[:math.ceil(len(idx)/2)]
    safety_floor, target = safety_policy(pref, preset, high_impact, effort)
    if safety_floor is not None:
        passed = [j for j in eligible if safe[j] >= safety_floor]
        eligible = passed or sorted(eligible, key=lambda j: -safe[j])[:math.ceil(len(eligible)/2)]
    violation = combined[eligible] < floor
    if safety_floor is not None:
        violation |= safe[eligible] < safety_floor
    chosen = [pool[j] for j in eligible]
    specs, bonus = [], []
    for c in chosen:
        ctx = min(1., math.log(max(8, c.context), 1024))
        mod = (.55 if c.vision else .15) + .30*c.video + .15*c.audio
        opened = (1 if open_only else .65) if c.opened else .45
        reg = (1 if c.cn else .35) if pref[7] else .70
        specs.append(.45*ctx + .25*mod + .15*opened + .15*reg)
        bonus.append(effort_bonus(c.effort, target, safety_floor is not None))
    cost, time, tps = np.array([c.logs for c in chosen]).T
    perf = .65*(1-relative(time)) + .35*relative(tps)
    dims = np.column_stack([specs, intel[eligible], perf, 1-relative(cost), safe[eligible]])
    det = np.clip(dims @ pref[:5] + bonus, 0, 1.2)
    rank = sorted(range(len(chosen)), key=lambda j: (
        -round(det[j]*100, 2), -round(dims[j, 1]*100, 2), -round(dims[j, 4]*100, 2),
        chosen[j].cost, chosen[j].name))
    return eligible, dims, violation, np.array(rank)


def make_row(prompt, pref, task, effort, pool, outcomes, costs, *, language=None, preset=None, **constraints):
    idx, dims, violation, order = deterministic5dim(pool, pref, task, effort, preset=preset, **constraints)
    chosen = [pool[i] for i in idx]
    y, cost = np.asarray(outcomes)[idx], np.asarray(costs)[idx]
    # The oracle uses realized outcomes and bills, never the pre-call priors for them.
    dims[:, 1] = y
    dims[:, 3] = 1-relative(np.log10(cost + 1e-9))
    safety_floor, target = safety_policy(pref, preset, constraints.get("high_impact", False), effort)
    utility = dims @ pref[:5] - .15*violation
    # RouterBench has no effort choices. Keep its realized utility free of synthetic effort rewards.
    if safety_floor is not None and len({c.effort for c in pool}) > 1:
        utility += [effort_bonus(c.effort, target, True) for c in chosen]
    return Row(prompt, pref, task, target, [c.name for c in chosen],
               np.array([c.features for c in chosen], dtype=np.float32), utility.clip(0, 1), y, cost,
               violation, order, language=language, preset=preset, safety=dims[:, 4].copy())


def preference(rng, preset, vision=False, cn=False):
    p = PRESETS[preset]
    return np.r_[rng.dirichlet(30*p[:5]).round(4), p[5], float(vision), float(cn)]


def digest(s):
    return hashlib.sha256(s.encode()).hexdigest()


def normalize(s):
    return " ".join(unicodedata.normalize("NFKC", s).casefold().split())


def prompt_fold(s):
    h = int(digest(normalize(s))[:16], 16) % 100
    return "train" if h < 70 else "val" if h < 85 else "blind"


# Pin the public LFS SHA256s before pandas unpickling.
PICKLES = {
    "routerbench_0shot.pkl": "ba4f77f19517610a707c374e99322d7750c30fc4ae7ff5527888595a1e65d36d",
    "routerbench_5shot.pkl": "fbd7d3d16fba2759a18fa0ad44409d3e0e92ba80d03d90827eed1a6d084c9ffe",
}


def columns(keys):
    models = sorted(k for k in keys if isinstance(k, str) and k + "|total_cost" in keys)
    prompt = next((k for k in ("prompt", "question", "input", "query", "messages") if k in keys), None)
    if not prompt or len(models) < 5:
        raise ValueError(f"Unsupported RouterBench columns: {list(keys)[:30]}")
    return prompt, models


def load_routerbench(allow_unpinned_pickle=False):
    repo = "withmartian/routerbench"
    import pandas as pd
    from huggingface_hub import hf_hub_download
    for name, expected in PICKLES.items():
        try:
            path = hf_hub_download(repo_id=repo, filename=name, repo_type="dataset")
            actual = sha256(path)
            if actual != expected:
                print(f"WARNING: {name} SHA-256 mismatch: actual={actual}, expected={expected}", flush=True)
                if not allow_unpinned_pickle:
                    raise ValueError("Refusing unpinned pickle")
                print("WARNING: loading unpinned pickle by explicit request", flush=True)
            frame = pd.read_pickle(path)
            columns(frame.columns)
            return frame.to_dict("records"), name, actual
        except Exception as exc:
            print(f"{name} unavailable: {exc}", flush=True)
    from datasets import load_dataset
    ds = load_dataset(repo)
    return [row for split in ds.values() for row in split], "datasets.load_dataset", None


def smoke_records():
    names = ["gpt-4", "mixtral", "codellama", "claude", "llama", "mistral", "gpt-3.5"]
    rng = np.random.default_rng(17)
    records = []
    for i in range(160):
        row = {"prompt": f"{'code' if i % 2 else 'math'} test {i}"}
        for j, name in enumerate(names):
            row[name] = int(rng.random() < .9-.065*j)
            row[name+"|total_cost"] = float(rng.uniform(.01, .03)/(j+1))
        records.append(row)
    return records, "synthetic-smoke"


def holdouts(names):
    result = {}
    for role, patterns in [
        ("closed", ["gpt.?4", "opus", "claude.?2", "claude", "gemini"]),
        ("mid", ["mixtral", "moe", "gpt.?3", "mistral", "instant"]),
        ("code_open", ["code", "llama", "mistral", "falcon", "qwen", "gemma"]),
    ]:
        match = next((m for pat in patterns for m in sorted(names)
                      if m not in result.values() and re.search(pat, m, re.I)), None)
        if match is None:
            raise ValueError(f"Cannot identify {role} model in {names}")
        result[role] = match
    return result


TASK_SIGNALS = [
    (0, r"code|mbpp|humaneval|python|rust|golang|\bgo\b|typescript|javascript|java\b|c\+\+|sql|docker|k8s|"
        r"api|bug|debug|refactor|proxy|async|concurren|unit\s*test|def \w+|代码|编程|程序|函数|脚本|代理服务|"
        r"并发|异步|重构|单测|单元测试|内存泄[漏露]|锁表|接口实现|修复.*bug"),
    (1, r"gsm|math|equation|calculate|theorem|proof|probability|variance|recurrence|方程|数学|证明|推导|"
        r"计算|概率|方差|上界|微积分"),
    (2, r"wino|hella|arc|reason|logic|diagnos|strategy|tradeoff|architect|排查|诊断|逻辑|推理|故障链|架构对比|方案比较"),
    (7, r"screenshot|image|chart|diagram|ocr|vision|caption|截图|看图|折线图|图片|图像|图表|视觉"),
    (5, r"extract|json|csv|tabulate|summar|invoice|抽取|提取|转成.*(?:json|csv|表格)|整理成表格|合计金额|字段抽取"),
    (4, r"essay|write|story|blog|apology|release note|pitch|撰写|写作|致歉信|发布说明|公文|文案|润色文章|推介"),
    (3, r"translate.*(?:chinese|mandarin)|localize.*chinese|idiomatic\s*mandarin|mandarin\s*glossary|"
        r"本地化.*中文|改写成地道中文|翻译成中文|中文术语|成语|文言文|古诗"),
]


def task_of(row, prompt):
    domain = str(row.get("eval_name") or row.get("dataset") or row.get("benchmark") or "")
    text = domain + " " + prompt
    for task, pattern in TASK_SIGNALS:
        if re.search(pattern, text, re.I):
            return task
    return 6


def valid_pair(row, name):
    try:
        y, cost = float(row[name]), float(row[name+"|total_cost"])
        if 0 <= y <= 1 and 0 <= cost < math.inf:
            return y, cost
    except (TypeError, ValueError, KeyError):
        pass
    return None


def rb_candidate(name, records, provenance):
    observations = [(task, p) for _, task, row in records if (p := valid_pair(row, name))]
    if not observations:
        raise ValueError(f"No valid feature observations for {name}")
    avg = float(np.mean([pair[0] for _, pair in observations]))
    def domain(*tasks):
        vals = [pair[0] for t, pair in observations if t in tasks]
        return float(np.mean(vals)) if vals else avg

    # Fixed scenario assumptions only. No network lookup or per-prompt bill in features.
    key = name.lower()
    opened = bool(re.search("llama|mistral|mixtral|gemma|falcon|qwen|deepseek|wizard|yi-", key))
    cn = bool(re.search("qwen|deepseek|yi-", key))
    quality = (avg, domain(0), domain(0, 2, 5), domain(1, 2), domain(4), domain(3))
    # Fixed deployment scenarios (K tokens, input/output per million, tokens/s, TTFT).
    # RouterBench has bills but no deployment-specific latency or static price feed.
    # Do not derive either price feature from the response or its bill.
    scenarios = [
        ("gpt.?4", (128, 10, 30, 40, .9)), ("gpt.?3", (16, 1, 2, 90, .4)),
        ("instant", (100, .8, 2.4, 85, .4)), ("claude", (100, 8, 24, 48, .8)),
        ("mixtral", (32, .6, .6, 70, .5)), ("mistral", (8, .2, .2, 100, .35)),
        ("code.?llama", (16, .8, .8, 52, .65)), ("llama", (4, .9, .9, 42, .7)),
        ("yi-", (4, .8, .8, 52, .65)), ("wizard", (4, .3, .3, 80, .45)),
    ]
    ctx, pin, pout, tps, ttft = next((v for pat, v in scenarios if re.search(pat, key)), (8, 1, 4, 60, .6))
    candidate = Candidate(name, quality, ctx, False, False, opened, cn, tps, ttft, pin, pout)
    provenance[name] = dict(observations=len(observations), quality=quality, priceIn=pin, priceOut=pout,
                            speedTps=tps, ttftSeconds=ttft, contextK=ctx, openWeights=opened,
                            isCnRegion=cn, features=candidate.features.tolist())
    return candidate


def routerbench(records, source, limit, seed, train_profiles=2, source_sha256=None):
    prompt_key, names = columns(records[0].keys())
    held = holdouts(names)
    unseen = list(held.values())
    seen = [m for m in names if m not in unseen]
    # Group before looking at any scores, even for capped runs. One record per prompt.
    unique = {}
    for row in records:
        raw = row[prompt_key]
        if isinstance(raw, (list, tuple, np.ndarray)):
            raw = "\n".join(str(x.get("content", "") if isinstance(x, dict) else x) for x in raw)
        if isinstance(raw, str) and raw.strip():
            unique.setdefault(normalize(raw), (raw, task_of(row, raw), row))
    keys = sorted(unique, key=lambda k: digest(f"{seed}/cap/{k}"))[:limit or None]
    folds = {s: [] for s in ("train", "val", "blind")}
    for key in keys:
        folds[prompt_fold(key)].append(unique[key])
    counts = {s: len(v) for s, v in folds.items()}
    if min(counts.values()) == 0 or counts["train"] < 4:
        raise ValueError(f"Increase --max-routerbench-samples for nonempty folds: {counts}")
    # Independent seeded order, take a small calibration-only prefix out of train.
    size = min(256, max(1, counts["train"] // 20))
    cal, train = folds["train"][:size], folds["train"][size:]
    prior = {}
    known = [rb_candidate(m, train, prior) for m in seen]
    novel = [rb_candidate(m, cal, prior) for m in unseen]
    result = defaultdict(list)
    for split, data, pool in [("train", train, known), ("val", folds["val"], known),
                              (BLIND[0], folds["blind"], known), (BLIND[1], folds["blind"], known + novel)]:
        for prompt, task, row in data:
            pairs = [(c, z) for c in pool if (z := valid_pair(row, c.name))]
            if len(pairs) < 2:
                continue
            rng = np.random.default_rng(int(digest(f"{seed}/pref/{prompt}")[:16], 16))
            preset = rng.integers(5)
            pref = preference(rng, preset)
            effort = 2 if task in (0, 1, 2) else 1
            candidates, labels = zip(*pairs)
            y, costs = zip(*labels)
            result[split].append(make_row(prompt, pref, task, effort, candidates, y, costs,
                                          preset=PRESET_NAMES[preset]))
            if split == "train" and train_profiles > 1:
                # Recompute eligibility, cost scaling and utility from the original train pool.
                # embed() keys by prompt, so all profiles share a single frozen embedding.
                others = [j for j in range(len(PRESETS)) if j != preset]
                for j in rng.choice(others, train_profiles-1, replace=False):
                    result[split].append(make_row(prompt, preference(rng, j), task, effort, candidates, y, costs,
                                                  preset=PRESET_NAMES[j]))
        if not result[split]:
            raise ValueError(f"No evaluable rows in {split}")
    info = dict(source=source, sha256=source_sha256, expectedSha256=PICKLES.get(source),
                uniquePrompts=len(keys), folds=counts, trainProfilesPerPrompt=train_profiles,
                split="NFKC casefold whitespace; first 64 SHA256 bits mod 100: <70 train, <85 val, else blind",
                holdouts=held, trainModels=seen, trainFeatureRows=len(train), calibrationRows=size,
                calibration="First min(256, max(1, floor(train/20))) train keys sorted by "
                            "SHA256(seed/cap/normalized prompt); excluded from fitting seen models and training",
                calibrationDigest=digest("\n".join(normalize(t[0]) for t in cal)),
                featureSources="Scores: per-model overall and domain means, overall fallback, train only "
                               "for seen and calibration only for held. Text-only static deployment "
                               "assumptions by name (including context, licensing, pricing and speed, "
                               "not measured or live quotes); safety from AA heuristics. "
                               "Observed bills used only for utility and evaluation.",
                modelPriors=prior, rows={k: len(v) for k, v in result.items()})
    return result, info


# Entirely separate sentence banks, including the constraints and the work objects.
# EN and ZH versions share an intent index, never a split.
JOBS = [
    [
        [("Implement bounded async retries in Rust for {}", "为{}用 Rust 实现有次数上限的异步重试"),
         ("Write a concurrent Go worker pool for {} with cancellation", "给{}写一个可取消的 Go 并发工作池"),
         ("Migrate the {} SQL schema without blocking writes", "给{}写 SQL 迁移脚本，避免锁表"),
         ("Refactor OAuth2 token refresh in the {} TypeScript SDK", "重构{}中 TypeScript SDK 的 OAuth2 令牌刷新逻辑"),
         ("Add unit tests for distributed cache invalidation in {}", "为{}的分布式缓存失效逻辑补单元测试")],
        [("Derive a recurrence for {} retries", "推导{}重试次数的递推式"),
         ("Give a proof of convergence for the {} load estimator", "证明{}负载估计量的收敛性")],
        [("Plan a tool sequence to diagnose {}", "安排工具调用顺序排查{}"),
         ("Compare the tradeoffs of two replication modes for {}", "对{}的两种复制模式做架构对比")],
        [("Localize the {} guide into Chinese", "将{}指南本地化为简体中文"),
         ("Translate the {} error messages into Mandarin", "把{}的报错信息翻译成中文")],
        [("Draft a release note about {}", "撰写{}的发布说明"),
         ("Write a blog post introducing {} to operators", "给运维人员撰写一篇{}入门文章")],
        [("Extract IDs as JSON from {}", "从{}中抽取编号并输出 JSON"),
         ("Convert {} order amounts into CSV rows", "把{}的订单金额转成 CSV 表格")],
        [("Explain the origins of {}", "解释{}的发展历程"),
         ("What are the main functions of {}?", "{}有哪些主要用途")],
        [("Read the screenshot of {}", "识别{}截图里的文字"),
         ("Identify spikes in the {} latency chart", "找出{}延迟图表中的尖峰")],
    ], [
        [("Debug a race in the {} Go event dispatcher", "修复{}中 Go 事件分发器的并发竞态"),
         ("Use Rust to stream {} exports with backpressure", "用 Rust 编写支持背压的{}流式导出程序"),
         ("Implement OAuth2 logout for the {} API", "给{}的 API 实现 OAuth2 注销函数"),
         ("Batch {} SQL backfills and resume after interruption", "给{}写支持断点续传的 SQL 回填脚本"),
         ("Limit async cache misses in the {} TypeScript client", "为{}的 TypeScript 客户端限制异步回源并发数")],
        [("Estimate the variance of {} visits", "估算{}访问次数的方差"),
         ("Find the probability of duplicate reservations in {}", "求{}重复预订的概率")],
        [("Choose a recovery strategy for {} from the incident timeline", "根据事故时间线为{}做恢复方案比较"),
         ("Diagnose missing notifications in {}", "诊断{}通知丢失的原因")],
        [("Polish the Mandarin glossary for {}", "润色{}的中文术语表"),
         ("Translate {} visitor notices into Chinese", "把{}访客须知翻译成中文")],
        [("Pitch {} to an editor", "向编辑推介{}"),
         ("Write a welcome letter for {} members", "给{}会员撰写欢迎信")],
        [("Tabulate the dates in {}", "把{}中的日期整理成表格"),
         ("Extract {} membership tiers and fees as JSON", "提取{}会员等级和费用并输出 JSON")],
        [("Define the basic terms in {}", "定义{}的基本术语"),
         ("Who normally administers {}?", "通常由谁管理{}")],
        [("Caption the image of {}", "给{}的图片添加说明"),
         ("Read opening hours from the {} screenshot", "从{}截图中读出开放时间")],
    ], [
        [("Build a leak-free Rust async proxy for {} under concurrent load", "给{}开发 Rust 异步并发代理服务，不能有内存泄漏"),
         ("Coalesce duplicate distributed cache requests in Go for {}", "用 Go 为{}的分布式缓存合并并发请求"),
         ("Fix the {} TypeScript OAuth2 callback bug and add regression tests", "修复{}的 TypeScript OAuth2 回调故障并补单测"),
         ("Design a reversible SQL migration for {} partition keys", "为{}分区键提供可回滚的 SQL 迁移脚本"),
         ("Implement graceful shutdown of the {} proxy in flight", "为{}代理服务编写优雅停机代码，等待在途请求结束")],
        [("Give a proof of an upper bound on the queue length in {}", "证明{}队列长度的上界"),
         ("Calculate the expected delay after two transfers in {}", "计算{}两次中转后的期望延误时间")],
        [("Reason from the logs to reconstruct why {} failed", "调用日志工具重建{}的故障链"),
         ("Assess the tradeoff between failover and consistency in {}", "对{}跨区切换与一致性保障做方案比较")],
        [("Translate the {} FAQ into idiomatic Mandarin", "将{}常见问题改写成地道中文"),
         ("Localize {} refund instructions for Chinese travelers", "把{}退款指引本地化为中文")],
        [("Compose a public apology for the delay in {}", "针对{}延迟撰写公开致歉信"),
         ("Write a short service bulletin for {} passengers", "为{}旅客撰写服务公告")],
        [("Return just the invoice totals from {}", "只返回{}发票的合计金额"),
         ("Extract route numbers and arrival times from {} into CSV", "将{}线路编号和到达时间提取成 CSV")],
        [("Teach a beginner how {} works", "给初学者讲解{}的工作原理"),
         ("What does peak season mean for {}?", "{}的旺季是什么意思")],
        [("Compare the two charts for {}", "对照{}的两张折线图找出异常"),
         ("Locate the warning banner in the {} dashboard screenshot", "定位{}仪表盘截图上的警告横幅")],
    ],
]
CONSTRAINTS = [
    [("Prioritize accuracy over price", "质量优先，不计成本"), ("Use balanced settings", "各项均衡"),
     ("We are on a tight budget", "预算紧，尽量便宜"), ("Minimize TTFT", "要求低延迟，首字要快"),
     ("Production use, avoid hallucinations", "生产环境使用，要求低幻觉"),
     ("Use open weights", "只用开源权重"), ("Keep the whole 200k context", "要容纳整仓 200k 上下文"),
     ("Choose a domestic Chinese provider", "只选国内模型")],
    [("Think carefully", "充分推敲"), ("Use ordinary settings", "常规设置即可"),
     ("Cut the bill", "控制账单"), ("Respond immediately", "马上响应"),
     ("Check every claim", "逐条核实"), ("Must run offline", "需要离线部署"),
     ("Read 250k tokens together", "一次读入二十五万词元"), ("Serve from China", "在中国境内服务")],
    [("Spend extra for the most rigorous answer", "愿意多付费换取严谨结论"),
     ("No special priority", "没有特殊偏好"), ("Millions of calls share one small credit", "百万次调用共用一小笔额度"),
     ("The user is waiting for the first character", "用户在屏幕前等首字出现"),
     ("This goes directly to customers, never invent facts", "直接面向客户，切勿编造事实"),
     ("We must host the weights ourselves", "权重必须能自行托管"),
     ("Fit a quarter million tokens in one pass", "单次需要装下二十五万 token"),
     ("Data must stay in mainland China", "数据不能离开中国大陆")],
]
OBJECTS = [
    [("warehouse", "仓储"), ("billing", "计费"), ("transit", "公交"), ("booking", "预约")],
    [("museum", "博物馆"), ("library", "图书馆")],
    [("shipping", "航运"), ("hotel", "酒店"), ("telecom", "电信"), ("airport", "机场")],
]


def synthetic_pool(fold, rng):
    pool = []
    families = [("Cedar", "Amber", "Delta", "Quartz", "Willow", "Slate"),
                ("Maple", "Bronze", "Echo", "Opal", "Oak", "Granite"),
                ("Larch", "Copper", "Foxtrot", "Garnet", "Birch", "Basalt")]
    for j, family in enumerate(families[fold]):
        # Synthetic families have independent names and profiles across all folds.
        # Keep two reliable flagships, one lite and two balanced alternatives at every effort.
        base = (.92, .40, .76, .63, .96, .65)[j] + rng.uniform(-.015, .015)
        caps = base + rng.normal(0, .055, 6)
        caps[0] = base
        caps[3] = np.clip(caps[3], base-.05, base+.05)
        price = (3.5, .06, 1.25, .35, 5.5, .55)[j] * rng.uniform(.85, 1.15)
        speed = rng.uniform(35, 185)
        ttft = rng.uniform(.18, 1.6)
        for e, delta in enumerate([-.055, -.015, .015, .045]):
            quality = np.clip(caps + delta*np.array([1, 1.1, 1.15, 1.25, .6, .5]), .1, 1)
            pool.append(Candidate(f"{family}@{EFFORT_LABELS[e]}", tuple(quality),
                                  (256, 32, 128, 512, 1024, 256)[j], j != 1, j in (3, 4),
                                  j in (0, 1, 3, 5), j in (0, 2, 5), speed, ttft, price, price*4, e, True))
    return pool


def bilingual(total, seed):
    if total < 16:
        raise ValueError("--bilingual-samples requires at least 16 to cover both languages per fold")
    result, manifest = {}, {}
    n = int(total*.15)
    for f, (split, count) in enumerate(zip(["train", "val", BLIND[2]], [total-2*n, n, n])):
        rng = np.random.default_rng(seed + 50 + f)
        pool = synthetic_pool(f, rng)
        rows = []
        for i in range(count):
            lang = i % 2
            task = (i//2) % 8
            intent = ((i//16) + task*3) % 8
            en, zh = OBJECTS[f][rng.integers(len(OBJECTS[f]))]
            obj = (f"{en} system v{i//128+1}", f"{zh}系统第{i//128+1}版")[lang]
            variants = JOBS[f][task]
            job = variants[(i//128 + i//16) % len(variants)][lang].format(obj)
            constraint = CONSTRAINTS[f][intent][lang]
            extra = None
            if intent >= 5 or rng.random() < .35:
                extra = int(rng.choice([k for k in range(5) if k != intent and k != 1]))
                constraint += ("，同时" if lang else ". ") + CONSTRAINTS[f][extra][lang]
            prompt = (f"{job}. {constraint}." if not lang else f"{constraint}。{job}。")
            vision = task == 7
            pref = preference(rng, min(5, intent), vision, intent == 7)
            if extra is not None:
                pref[:5] = .55*pref[:5] + .45*PRESETS[extra, :5]
                pref[5] = max(pref[5], PRESETS[extra, 5])
            effort = 3 if intent == 0 else 0 if intent in (2, 3) else 2 if task < 3 or intent == 4 else 1
            # Latent skill and shared difficulty simulate correlated binary outcomes.
            difficulty = rng.normal(.63 + .07*(task < 3), .11)
            skill = np.array([c.quality for c in pool]) @ AXES[task]
            solved = (skill + rng.normal(0, .09, len(pool)) > difficulty).astype(float)
            cost = [c.cost*.004 for c in pool]
            rows.append(make_row(prompt, pref, task, effort, pool, solved, cost,
                                 language="zh" if lang else "en", preset=PRESET_NAMES[min(5, intent)],
                                 open_only=intent == 5, min_context=(200 if f == 0 else 250) if intent == 6 else 0,
                                 high_impact=4 in (intent, extra), complexity=80 if effort == 3 else 50))
        result[split] = rows
        manifest[split] = dict(rows=count, en=(count+1)//2, zh=count//2, templateBank=f,
                               families=sorted({c.name.split("@")[0] for c in pool}))
    return result, manifest


def teacher_distribution(obj):
    targets = []
    for key, length in zip(("gates", "task", "effort"), (5, 8, 4)):
        p = np.asarray(obj[key], dtype=float)
        if p.shape != (length,) or not np.isfinite(p).all() or min(p) < 0 or not 0 < p.sum() < math.inf:
            raise ValueError("invalid teacher distribution")
        targets.extend((p/p.sum()).tolist())
    return targets


def teacher_preflight(model_id):
    # Use the total parameter count, not the active "A3B" suffix of an MoE.
    sizes = re.findall(r"(?:^|[-_/])(\d+(?:\.\d+)?)b(?=$|[-_.])", model_id.lower())
    size = max(map(float, sizes), default=35.)
    required_vram = 44 if size >= 30 else 16
    required_disk = max(75 if size >= 30 else 16, math.ceil(2*size)+5)
    if not torch.cuda.is_available():
        return "CUDA unavailable"
    vram = torch.cuda.get_device_properties(0).total_memory / 1024**3
    if vram < required_vram:
        return f"VRAM {vram:.1f} GiB < {required_vram} GiB"
    from huggingface_hub.constants import HF_HUB_CACHE
    location = Path(HF_HUB_CACHE).expanduser().resolve()
    while not location.exists() and location != location.parent:
        location = location.parent
    free = shutil.disk_usage(location).free / 1024**3
    if free < required_disk:
        return f"free space on Hugging Face cache volume {free:.1f} GiB < {required_disk} GiB"
    return None


def teacher_targets(rows, limit, seed, model_id=TEACHER_ID, cache=None):
    status = dict(model=model_id, labels=0, cacheHits=0, invalidCacheLines=0)
    grouped = defaultdict(list)
    for row in rows:
        grouped[digest(row.prompt)].append(row)
    selected = list(grouped)
    np.random.default_rng(seed).shuffle(selected)
    pending = {k: grouped[k] for k in selected[:limit]}
    status["requested"] = len(pending)

    def assign(key, targets):
        for row in pending.pop(key):
            row.teacher = targets
        status["labels"] += 1

    if cache is not None:
        cache = Path(cache)
        try:
            if cache.exists():
                with cache.open("rb") as f:
                    for line in f:
                        if not line.strip():
                            continue
                        try:
                            entry = json.loads(line)
                            key = entry["promptSha256"]
                            if entry["model"] == model_id and entry["schema"] == MODEL_FEATURE_SCHEMA and key in pending:
                                assign(key, teacher_distribution(entry))
                                status["cacheHits"] += 1
                        except (KeyError, ValueError, TypeError, OverflowError):
                            status["invalidCacheLines"] += 1
        except OSError as exc:
            print("Teacher cache read failed:", exc)
    if not pending:
        status["status"] = "cache complete" if selected and limit else "no prompts requested"
        print(status)
        return status
    model = None
    try:
        reason = teacher_preflight(model_id)
        if reason:
            status["status"] = "skipped generation: " + reason
            print(status, flush=True)
            return status
        from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig
        tokenizer = AutoTokenizer.from_pretrained(model_id)
        model = AutoModelForCausalLM.from_pretrained(
            model_id, device_map={"": 0}, quantization_config=BitsAndBytesConfig(
                load_in_4bit=True, bnb_4bit_compute_dtype=torch.bfloat16)).eval()
        instruction = (f"Classify the request. Return JSON only, with keys gates, task, effort. "
                       f"Each value is a flat array of probabilities in these respective orders: "
                       f"{CORE_DIMENSIONS}, {TASK_LABELS}, {EFFORT_LABELS}. Request:\n")
        for key in list(pending):
            row = pending[key][0]
            chat = [{"role": "user", "content": instruction + row.prompt[:1800]}]
            text = tokenizer.apply_chat_template(chat, tokenize=False, add_generation_prompt=True,
                                                 enable_thinking=False)
            inputs = tokenizer(text, return_tensors="pt", add_special_tokens=False).to("cuda")
            with torch.no_grad():
                output = model.generate(**inputs, max_new_tokens=192, do_sample=False)
            answer = tokenizer.decode(output[0, inputs.input_ids.size(1):], skip_special_tokens=True)
            try:
                obj = json.loads(answer[answer.index("{"):answer.rindex("}")+1])
                targets = teacher_distribution(obj)
            except (KeyError, ValueError, TypeError, OverflowError):
                continue
            assign(key, targets)
            if cache is not None:
                entry = dict(model=model_id, schema=MODEL_FEATURE_SCHEMA, promptSha256=key,
                             gates=targets[:5], task=targets[5:13], effort=targets[13:])
                try:
                    cache.parent.mkdir(parents=True, exist_ok=True)
                    with cache.open("ab+") as f:
                        if f.tell():
                            f.seek(-1, os.SEEK_END)
                            if f.read(1) != b"\n":  # isolate an interrupted final record
                                f.write(b"\n")
                        f.write((json.dumps(entry, allow_nan=False)+"\n").encode())
                except OSError as exc:
                    print("Teacher cache write failed, continuing in memory:", exc)
                    cache = None
        status["status"] = "completed" if not pending else f"{len(pending)} missing valid teacher JSON"
    except Exception as exc:
        status["status"] = f"fallback: {type(exc).__name__}"
        print("Teacher unavailable, retaining supervised targets:", exc)
    finally:
        del model
        gc.collect()
        torch.cuda.empty_cache()
    print(status)
    return status


@torch.no_grad()
def embed(rows, tok, encoder, device, batch_size):
    encoder.to(device)
    prompts = sorted({r.prompt for r in rows}, key=lambda s: (len(s), s))
    vectors = {}
    for start in range(0, len(prompts), batch_size):
        batch = prompts[start:start+batch_size]
        ids, mask = tokenize(tok, batch)
        with torch.amp.autocast("cuda", dtype=torch.bfloat16) if device == "cuda" else nullcontext():
            encoded = encoder(ids.to(device), mask.to(device))
        vectors.update(zip(batch, encoded.float().cpu().numpy()))
    return vectors


def batch_inputs(rows, embeddings, device):
    b, n = len(rows), max(len(r.names) for r in rows)
    x = np.zeros((b, n, 26), dtype=np.float32)
    mask = np.zeros((b, n), dtype=np.float32)
    y, u = np.zeros_like(mask), np.zeros_like(mask)
    for i, r in enumerate(rows):
        k = len(r.names)
        mask[i, :k] = 1
        x[i, :k], y[i, :k], u[i, :k] = r.features, r.solved, r.utility
    def tensor(a):
        return torch.as_tensor(np.asarray(a), device=device, dtype=torch.float32)
    inputs = tuple(map(tensor, ([embeddings[r.prompt] for r in rows], [r.pref for r in rows], x, mask)))
    return inputs, tensor(y), tensor(u)


def loss_for(net, rows, embeddings, device):
    inputs, y, u = batch_inputs(rows, embeddings, device)
    _, pref, _, mask = inputs
    scores, solve, gates, tasks, efforts = net(*inputs)
    target = F.softmax((u/.12).masked_fill(mask == 0, -1e4), dim=1)
    listnet = F.kl_div(F.log_softmax(scores, 1), target, reduction="batchmean")
    margins = (u[:, :, None] - u[:, None, :]).clamp_min(0)
    weights = margins * mask[:, :, None] * mask[:, None, :]
    pairwise = (F.softplus(scores[:, None, :] - scores[:, :, None])*weights).sum()/weights.sum().clamp_min(1e-6)
    bce = (F.binary_cross_entropy(solve.clamp(1e-6, 1.0 - 1e-6), y, reduction="none")*mask).sum()/mask.sum()
    task_weight = pref.new_tensor([3.0 if r.language is not None else 1.0 for r in rows])
    task_ce = F.cross_entropy(tasks, torch.tensor([r.task for r in rows], device=device), reduction="none")
    effort_ce = F.cross_entropy(efforts, torch.tensor([r.effort for r in rows], device=device), reduction="none")
    ce = (task_weight * (task_ce + effort_ce)).sum() / task_weight.sum()
    log_gates = gates.clamp_min(1e-9).log()
    gate_loss = F.kl_div(log_gates, F.normalize(pref[:, :5], p=1), reduction="batchmean")
    loss = listnet + .4*pairwise + .6*bce + .15*ce + .25*gate_loss
    labeled = [i for i, r in enumerate(rows) if r.teacher is not None]
    if labeled:
        soft = torch.tensor([rows[i].teacher for i in labeled], dtype=torch.float32, device=device)
        log_probs = torch.cat([log_gates, tasks.log_softmax(1), efforts.log_softmax(1)], 1)
        loss += .15*F.kl_div(log_probs[labeled], soft, reduction="batchmean")
    return loss


def lr_schedule(optimizer, lr, steps):
    # Count actual updates: the last optimizer step should use eta_min.
    if steps == 1:
        return None, 0
    warmup = min(math.ceil(.1*steps), steps-2)
    sched = torch.optim.lr_scheduler
    cosine = sched.CosineAnnealingLR(optimizer, T_max=steps-warmup-1, eta_min=.05*lr)
    if not warmup:
        return cosine, 0
    linear = sched.LinearLR(optimizer, start_factor=.1, total_iters=warmup)
    return sched.SequentialLR(optimizer, [linear, cosine], milestones=[warmup]), warmup


def fit(net, train, val, vectors, device, args):
    optimizer = torch.optim.AdamW(net.parameters(), lr=args.lr, weight_decay=1e-2)
    steps = args.epochs * math.ceil(len(train)/args.batch_size)
    scheduler, warmup = lr_schedule(optimizer, args.lr, steps)
    step = 0
    rng = np.random.default_rng(args.seed)
    best, history = math.inf, []
    for epoch in range(args.epochs):
        net.train()
        rng.shuffle(train)
        for start in range(0, len(train), args.batch_size):
            batch = train[start:start+args.batch_size]
            optimizer.zero_grad(set_to_none=True)
            loss = loss_for(net, batch, vectors, device)
            loss.backward()
            nn.utils.clip_grad_norm_(net.parameters(), 1., error_if_nonfinite=True)
            optimizer.step()
            step += 1
            if scheduler is not None and step < steps:
                scheduler.step()
        net.eval()
        with torch.no_grad():
            total = 0.
            for start in range(0, len(val), args.batch_size):
                batch = val[start:start+args.batch_size]
                total += float(loss_for(net, batch, vectors, device))*len(batch)
        avg = total / len(val)
        if not math.isfinite(avg):
            raise RuntimeError("Nonfinite validation loss")
        history.append(avg)
        print(f"epoch {epoch+1}: validation loss {avg:.6f}", flush=True)
        if avg < best:
            best, state = avg, copy.deepcopy(net.state_dict())
    net.load_state_dict(state)
    return dict(validationLoss=history, selectedEpoch=int(np.argmin(history))+1,
                optimizerSteps=step, warmupSteps=warmup, finalLR=optimizer.param_groups[0]["lr"],
                weightDecay=.01, dropout=.1, schedule="linear warmup + cosine")


def auc(y, prob):
    positive = np.asarray(y) >= .5
    n = int(positive.sum())
    if not 0 < n < len(y):
        return None
    # Mann-Whitney U, with average ranks for tied predictions.
    _, inv, counts = np.unique(prob, return_inverse=True, return_counts=True)
    ranks = np.cumsum(counts) - (counts-1)/2
    return float((ranks[inv][positive].sum() - n*(n+1)/2)/(n*(len(y)-n)))


def bootstrap(deltas, seed):
    rng = np.random.default_rng(seed)
    d = np.asarray(deltas)
    estimates = np.concatenate([rng.choice(d, size=(25, len(d))).mean(1) for _ in range(40)])
    # Center the paired bootstrap distribution at the null for the two-sided test.
    p = (1 + int((abs(estimates-d.mean()) >= abs(d.mean())).sum()))/1001
    return dict(resamples=1000, delta=float(d.mean()), ci95=np.percentile(estimates, [2.5, 97.5]).tolist(),
                p_two_sided=p)


def static_ranking(train):
    utility = defaultdict(list)
    features = {}
    for r in train:
        for name, u, x in zip(r.names, r.utility, r.features):
            utility[name].append(u)
            features[name] = x
    order = sorted(utility, key=lambda k: (-np.mean(utility[k]), k))
    return order, features[order[0]]


def metrics(row, rank):
    k = rank[0]
    u = row.utility
    discount = 1/np.log2(np.arange(2, min(3, len(rank))+2))
    gain = np.exp2(u)-1
    ideal = np.sort(gain)[::-1][:3] @ discount
    ndcg = (gain[rank[:3]] @ discount)/ideal if ideal else 1.
    return [u[k], u.max()-u[k], ndcg, u[k] == u.max(), row.solved[k], row.costs[k], row.violation[k]]


@torch.no_grad()
def evaluate(net, rows, vectors, device, static_policy, args, unseen_names=None):
    rng = np.random.default_rng(args.seed)
    train_order, winner_features = static_policy
    train_rank = {name: j for j, name in enumerate(train_order)}
    summary, probs, labels, diffs = defaultdict(list), defaultdict(list), [], []
    fallback = 0
    exact = []
    unseen_picks = mixed_rows = 0
    unseen_wins = []
    diagnostics = defaultdict(list)
    for start in range(0, len(rows), args.batch_size):
        batch = rows[start:start+args.batch_size]
        inputs, _, _ = batch_inputs(batch, vectors, device)
        scores, solve, _, tasks, _ = net(*inputs)
        for r, s, p, prediction in zip(batch, scores.cpu().numpy(), solve.cpu().numpy(), tasks.argmax(1).tolist()):
            n = len(r.names)
            fallback += train_order[0] not in r.names
            # On disjoint catalogs transfer the fixed train winner by feature proximity.
            # This order depends only on the catalog, never on blind labels or prompt features.
            distance = np.linalg.norm(r.features - winner_features, axis=1)
            static = sorted(range(n), key=lambda j: (train_rank.get(r.names[j], len(train_order)),
                                                     distance[j], r.names[j]))
            orders = {"Random": rng.permutation(n), "StaticBestSingle": static,
                      "Deterministic5Dim": r.deterministic, "Neural": np.argsort(-s[:n], kind="stable")}
            for name, order in orders.items():
                summary[name].append(metrics(r, order))
            if r.language is not None:
                diagnostics["overallTaskAcc"].append(prediction == r.task)
                diagnostics[r.language + "TaskAcc"].append(prediction == r.task)
                if r.language == "zh" and r.task == 0:
                    diagnostics["zhCodePredictedAsCodeRate"].append(prediction == 0)
                    diagnostics["zhCodePredictedAsChineseRate"].append(prediction == 3)
                if r.preset == "safety":
                    diagnostics["safetyCriticalTop1FlagshipOrSafeRate"].append(r.safety[orders["Neural"][0]] >= .80)
            if unseen_names is not None:
                is_new = np.array([name in unseen_names for name in r.names])
                mixed_rows += int(is_new.any() and not is_new.all())
                unseen_picks += int(is_new[orders["Neural"][0]])
                # Count co-winners, consistent with the tie policy in top1_accuracy.
                if np.any(is_new & (r.utility == r.utility.max())):
                    unseen_wins.append({name: float(r.utility[order[0]]) for name, order in orders.items()})
            if r.names[static[0]] == train_order[0]:
                exact.append(summary["StaticBestSingle"][-1])
            labels.extend(r.solved)
            probs["Neural"].extend(p[:n])
            probs["Deterministic5Dim"].extend(r.features[:, 5:11] @ AXES[r.task])
            probs["StaticBestSingle"].extend(r.features[:, 5])
            probs["Random"].extend([.5]*n)
            diffs.append(summary["Neural"][-1][0]-summary["Deterministic5Dim"][-1][0])
    results = {}
    fields = ["mean_top1_utility", "oracle_regret", "ndcg_at_3", "top1_accuracy", "win_rate",
              "mean_cost", "safety_floor_violation_rate"]
    for name, values in summary.items():
        results[name] = dict(zip(fields, np.mean(values, axis=0).tolist()),
                             solve_auroc=auc(labels, probs[name]),
                             brier=float(np.mean((np.asarray(labels)-probs[name])**2)))
    report = dict(rows=len(rows), candidates=len(labels), staticTrainWinner=train_order[0],
                  staticWinnerOnly=dict(rows=len(exact), metrics=dict(zip(fields, np.mean(exact, axis=0).tolist()))
                                        if exact else None),
                  staticFallbackRows=fallback, metrics=results, neural_minus_deterministic=bootstrap(diffs, args.seed))
    if diagnostics:
        report["taskClassificationDiagnostics"] = {
            key: float(np.mean(diagnostics[key])) if diagnostics[key] else None for key in (
                "overallTaskAcc", "enTaskAcc", "zhTaskAcc", "zhCodePredictedAsCodeRate",
                "zhCodePredictedAsChineseRate", "safetyCriticalTop1FlagshipOrSafeRate")
        }
    if unseen_names is not None:
        report["unseenPoolDiagnostics"] = dict(
            mixedRowsAfterFiltering=mixed_rows, oracleUnseenRows=len(unseen_wins),
            oracleUnseenFraction=len(unseen_wins)/len(rows), neuralUnseenFraction=unseen_picks/len(rows),
            meanTop1UtilityWhenOracleUnseen={
                name: float(np.mean([win[name] for win in unseen_wins])) if unseen_wins else None
                for name in summary},
        )
    return report


def parse_args():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--output-dir", type=Path, default=Path(__file__).parent/"artifacts")
    p.add_argument("--epochs", type=int, default=8)
    p.add_argument("--batch-size", type=int, default=128)
    p.add_argument("--lr", type=float, default=3e-4)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--max-routerbench-samples", type=int, default=0, help="0 = all unique prompts")
    p.add_argument("--routerbench-train-profiles", type=int, choices=range(1, len(PRESETS)+1), default=2)
    p.add_argument("--allow-unpinned-pickle", action="store_true",
                   help="Trust changed RouterBench pickles. Only use after independently verifying their origin.")
    p.add_argument("--bilingual-samples", type=int, default=16000)
    p.add_argument("--use-qwen4-teacher", action="store_true")
    p.add_argument("--teacher-model", default=TEACHER_ID)
    p.add_argument("--teacher-cache", type=Path, help="Append and reuse prompt-hash keyed teacher JSONL")
    p.add_argument("--qwen4-teacher-samples", type=int, default=256)
    p.add_argument("--skip-encoder-export", action="store_true")
    p.add_argument("--fast-smoke", action="store_true")
    args = p.parse_args()
    if min(args.seed, args.max_routerbench_samples, args.qwen4_teacher_samples) < 0 or \
            min(args.epochs, args.batch_size) < 1 or not 0 < args.lr < math.inf:
        p.error("Invalid training parameters")
    if args.fast_smoke:
        args.epochs = 1
        args.bilingual_samples = min(160, args.bilingual_samples)
        args.batch_size = min(args.batch_size, 32)
    return args


def write_report(path, report):
    # Publish only complete JSON, even if export is interrupted on a rerun.
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        staged = Path(tmp) / path.name
        staged.write_text(json.dumps(report, indent=2, allow_nan=False)+"\n", encoding="utf-8")
        staged.replace(path)


def main():
    args = parse_args()
    torch.manual_seed(args.seed)
    torch.set_num_threads(min(4, os.cpu_count() or 2))
    root = args.output_dir
    root.mkdir(parents=True, exist_ok=True)
    device = "cpu" if args.fast_smoke or not torch.cuda.is_available() else "cuda"
    if args.fast_smoke:
        records, source = smoke_records()
        source_sha256 = None
    else:
        records, source, source_sha256 = load_routerbench(args.allow_unpinned_pickle)
    rb, rb_info = routerbench(records, source, args.max_routerbench_samples, args.seed,
                              args.routerbench_train_profiles, source_sha256)
    del records
    bi, bi_info = bilingual(args.bilingual_samples, args.seed)
    train = rb["train"] + bi["train"]
    val = rb["val"] + bi["val"]
    blind = {BLIND[0]: rb[BLIND[0]], BLIND[1]: rb[BLIND[1]], BLIND[2]: bi[BLIND[2]]}
    sets = [{normalize(r.prompt) for r in rows} for rows in
            (train, val, sum(blind.values(), []))]
    if any(sets[i] & sets[j] for i, j in ((0, 1), (0, 2), (1, 2))):
        raise RuntimeError("Prompt overlap across folds")
    teacher = {"status": "disabled", "labels": 0}
    if args.use_qwen4_teacher and not args.fast_smoke:
        teacher = teacher_targets(train, args.qwen4_teacher_samples, args.seed, args.teacher_model, args.teacher_cache)
    tok, encoder = make_encoder(args.fast_smoke)
    bs = min(64, args.batch_size)
    vectors = embed(train + val, tok, encoder, device, bs)
    net = Router5DimCrossAttnNet().to(device)
    fit_info = fit(net, train, val, vectors, device, args)
    del vectors
    results = {}
    vectors = embed([r for rows in blind.values() for r in rows], tok, encoder, device, bs)
    for split, rows in blind.items():
        ranking = static_ranking((bi if split == BLIND[2] else rb)["train"])
        unseen = set(rb_info["holdouts"].values()) if split == BLIND[1] else None
        results[split] = evaluate(net, rows, vectors, device, ranking, args, unseen)
        print(split, json.dumps(results[split]), flush=True)
    report = dict(
        schema=MODEL_FEATURE_SCHEMA, featureDim=MODEL_FEATURE_DIM, prefDim=PREF_FEATURE_DIM,
        modelVersion="router-5dim-cross-attn-v1" + ("-smoke" if args.fast_smoke else ""),
        coreDimensions=CORE_DIMENSIONS, featureSlices=DIMENSION_FEATURE_SLICES,
        featureNames=MODEL_FEATURE_NAMES, prefNames=PREF_FEATURE_NAMES, taskLabels=TASK_LABELS,
        effortLabels=EFFORT_LABELS, encoder="synthetic" if args.fast_smoke else ENCODER_ID,
        embeddingDim=384, queryPrefix="query: ", maxLength=256, opset=17,
        hyperparameters={k: v for k, v in vars(args).items() if k not in ("output_dir", "teacher_cache")},
        training=dict(device=device, teacher=teacher, optimizer="AdamW", temperature=.12,
                      lossWeights=dict(listnet=1, pairwise=.4, bce=.6, ce=.15, gates=.25, teacher=.15,
                                       bilingualTaskEffortMultiplier=3.0),
                      **fit_info),
        datasets=dict(routerbench=rb_info, bilingual=bi_info, train=len(train), val=len(val)),
        protocol={
            "blind": "Frozen encoder (BF16 autocast on CUDA, FP32 output). Known-only vs combined "
                     "known + held on blind RB prompts. Any unseen co-winner counts as oracle unseen.",
            "profiles": "Benchmark/prompt task proxy or bilingual intent; JS hard filters, floor and "
                        "raw candidate scoring before family diversity. No JS analyze() invocation.",
            "utility": "Weighted specs, realized solve, performance, inverse relative log bill, "
                       "safety; safety-critical effort alignment for bilingual effort choices; "
                       "-0.15 for relaxed floor violation; clip to [0,1].",
            "cost": "RouterBench total_cost or simulated 4K-token cost. Bilingual solves are synthetic.",
            "static": "Highest train mean utility. staticWinnerOnly reports exact eligible coverage. "
                      "Full-pool metrics use next train rank if unavailable, then smallest 26-d L2 "
                      "distance to the train winner for disjoint catalogs (staticFallbackRows).",
            "solve": "All eligible pairs, AUROC threshold .5 (null if single class), Brier vs observed "
                     "score. Baseline probability proxies: random .5, static overall, deterministic task prior.",
            "bootstrap": "1000 paired prompt resamples, percentile CI, centered two-sided test with +1 correction",
        },
        blindEvaluation=results,
    )
    checkpoint = root / BLIND_CHECKPOINT
    write_report(checkpoint, report)
    print("Saved blind evaluation before ONNX export:", checkpoint, flush=True)
    report["routerParity"] = export_router(net, root)
    files = [ROUTER]
    report["encoderParity"] = None
    if not args.skip_encoder_export:
        report["encoderParity"] = export_encoder(tok, encoder, root)
        files += [ENCODER, TOKENIZER]
    report["sha256"] = {f: sha256(root/f) for f in files}
    write_report(root / MANIFEST, report)
    checkpoint.unlink()
    print("Exported", root/MANIFEST, "parity", report["routerParity"], "encoder", report["encoderParity"])


if __name__ == "__main__":
    main()
