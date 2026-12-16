"""Run with python neural/test_neural_smoke.py. All artifacts are temporary."""
import sys
sys.dont_write_bytecode = True

import hashlib
from contextlib import redirect_stdout
from dataclasses import replace
from http.client import HTTPConnection
import io
import json
import math
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import numpy as np
import onnx
import torch

import train_colab_a100 as t

HERE = Path(__file__).resolve().parent


@torch.no_grad()
def forward_test():
    torch.manual_seed(91)
    torch.set_num_threads(2)
    net = t.Router5DimCrossAttnNet().eval()
    for n in [1, 5, 19]:
        p, w, x = torch.randn(2, 384), torch.rand(2, 8), torch.rand(2, n, 26)
        mask = torch.ones(2, n)
        outputs = net(p, w, x, mask)
        assert [tuple(v.shape) for v in outputs] == [(2, k) for k in (n, n, 5, 8, 4)]
        torch.testing.assert_close(outputs[2].sum(1), torch.ones(2))
        padded = net(p, w, torch.cat([x, torch.zeros(2, 9, 26)], 1), torch.nn.functional.pad(mask, (0, 9)))
        for i, v in enumerate(outputs):
            torch.testing.assert_close(v, padded[i][:, :n] if i < 2 else padded[i], atol=1e-5, rtol=0)
    print("PASS gating and zero padding N=1,5,19")


def split_test():
    records, source = t.smoke_records()
    data, info = t.routerbench(records, source, 0, 42)
    held = set(info["holdouts"].values())
    assert len(held) == 3 and not held.intersection(info["trainModels"])
    for row in records:
        if t.prompt_fold(row["prompt"]) == "blind":
            for name in held.union(info["trainModels"]):
                row[name] = 1 - row[name]
                row[name+"|total_cost"] *= 99
    changed, new_info = t.routerbench(records, source, 0, 42)
    assert info == new_info
    for split in ("train", "val", t.BLIND[0], t.BLIND[1]):
        for a, b in zip(data[split], changed[split], strict=True):
            if split != t.BLIND[1]:
                assert held.isdisjoint(a.names)
            assert a.names == b.names
            np.testing.assert_array_equal(a.features, b.features)
            np.testing.assert_array_equal(a.pref, b.pref)
            if split in ("train", "val"):
                np.testing.assert_array_equal(a.utility, b.utility)
    mixed = data[t.BLIND[1]]
    names = {name for r in mixed for name in r.names}
    assert held.issubset(names) and names.intersection(info["trainModels"])
    assert any(held.intersection(r.names) and set(r.names)-held for r in mixed)
    original, _ = t.routerbench(*t.smoke_records(), 0, 42, train_profiles=1)
    assert len(data["train"]) == 2*len(original["train"])
    for a, b in zip(data["train"][::2], data["train"][1::2], strict=True):
        assert a.prompt == b.prompt and a.pref[5] != b.pref[5]
    for split in ("val", *t.BLIND[:2]):
        for a, b in zip(data[split], original[split], strict=True):
            np.testing.assert_array_equal(a.pref, b.pref)
            np.testing.assert_array_equal(a.utility, b.utility)
    assert t.prompt_fold(" A  b ") == t.prompt_fold("a B")
    assert t.auc([0, 1, 0, 1], [0, 1, .5, .5]) == .875
    assert t.bootstrap([0., 0.], 10)["p_two_sided"] == 1
    print("PASS combined pool, model isolation, train-only profiles and blind-label mutation")
    return data["train"][:4]


def stability_test(rows):
    net = t.Router5DimCrossAttnNet().train()
    vectors = {r.prompt: np.zeros(384, dtype=np.float32) for r in rows}
    for bias in (-1000., 1000.):
        net.zero_grad(set_to_none=True)
        with torch.no_grad():
            net.solve.bias.fill_(bias)
        loss = t.loss_for(net, rows, vectors, "cpu")
        assert torch.isfinite(loss)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 1., error_if_nonfinite=True)
    for steps in (1, 2, 3, 20):
        opt = torch.optim.AdamW([torch.nn.Parameter(torch.zeros(1))], lr=1.)
        scheduler, warmup = t.lr_schedule(opt, 1., steps)
        rates = []
        for i in range(steps):
            rates.append(opt.param_groups[0]["lr"])
            opt.step()
            if i+1 < steps:
                scheduler.step()
        assert math.isclose(rates[warmup], 1.) and math.isclose(rates[-1], 1. if steps == 1 else .05)
        assert rates[:warmup+1] == sorted(rates[:warmup+1])
        assert rates[warmup:] == sorted(rates[warmup:], reverse=True)
    print("PASS saturated solve gradients and LR schedules for 1, 2, 3, 20 updates")


def auxiliary_weight_test(row):
    # Identical rows isolate the source weight from all other training signals.
    rows = [row, replace(row, language="zh")]
    vectors = {row.prompt: np.zeros(384, dtype=np.float32)}
    n = len(row.names)
    outputs = [torch.full((2, size), value, requires_grad=True)
               for size, value in [(n, 0.), (n, .5), (5, .2), (8, 0.), (4, 0.)]]
    loss = t.loss_for(lambda *args: outputs, rows, vectors, "cpu")
    loss.backward()
    for output, factor in zip(outputs, [1, 1, 1, 3, 3]):
        torch.testing.assert_close(output.grad[1], factor*output.grad[0])
    print("PASS 3x bilingual task and effort gradients only, unchanged ranking, solve and gates")


def bilingual_test():
    for prompt, expected in [
        ("帮我写一个生产级 Rust 异步并发代理服务", 0),
        ("把这份客户反馈提取成 CSV 表格", 5),
        ("将常见问题改写成地道中文", 3),
        ("证明这个概率上界", 1), ("排查故障链", 2), ("撰写公文", 4),
        ("潮汐是如何形成的", 6), ("看图找出异常", 7),
        ("Write an async proxy in Go", 0), ("Translate this guide into Mandarin", 3),
    ]:
        assert t.task_of({}, prompt) == expected, prompt
    with patch.object(sys, "argv", ["train_colab_a100.py"]):
        assert t.parse_args().bilingual_samples == 16000
    splits, manifest = t.bilingual(1920, 42)
    seen_prompts, seen_families, seen_templates = set(), set(), set()
    for split, rows in splits.items():
        bank = manifest[split]["templateBank"]
        templates = {text for variants in t.JOBS[bank] for pair in variants for text in pair}
        prompts = {t.normalize(r.prompt) for r in rows}
        families = set(manifest[split]["families"])
        assert seen_templates.isdisjoint(templates) and seen_prompts.isdisjoint(prompts)
        assert seen_families.isdisjoint(families)
        seen_templates.update(templates)
        seen_prompts.update(prompts)
        seen_families.update(families)
        assert {(r.language, r.task) for r in rows} == {(lang, k) for lang in ("en", "zh") for k in range(8)}
        assert all(t.task_of({}, r.prompt) == r.task for r in rows)
        safety = [r for r in rows if r.preset == "safety"]
        assert safety and all(r.effort >= 2 and min(r.safety) >= .80 for r in safety)
        assert np.mean([r.names[r.utility.argmax()].endswith(("@high", "@max")) for r in safety]) > .8
    print("PASS bilingual task labels, disjoint template banks and families, safety oracle")


def js_parity_test():
    if not shutil.which("node") or not (HERE.parent/"lib/joint-recommender.mjs").exists():
        return
    pool = t.synthetic_pool(0, np.random.default_rng(12))
    candidates = []
    for c in pool:
        metrics = dict(zip(t.MODEL_FEATURE_NAMES[5:11], c.quality))
        metrics.update(zip(t.MODEL_FEATURE_NAMES[21:25], c.features[21:25]))
        metrics.update(contextK=c.context, priceIn=c.price_in, priceOut=c.price_out,
                       priceInCached=round(c.price_in*.25, 4), effectiveTaskCost=c.cost,
                       timePerTaskSeconds=round(10**c.logs[1]-1, 2), speedTps=c.speed, ttftSeconds=c.ttft)
        candidates.append(dict(candidateId=c.name, family=c.name.split("@")[0], metrics=metrics,
                               tier={.3: "lite", .65: "balanced", 1.: "flagship"}[c.features[25]],
                               modalities=dict(image=c.vision, video=c.video), openWeights=c.opened,
                               isReasoningModel=c.reasoning, region="cn" if c.cn else "us",
                               effort=t.EFFORT_LABELS[c.effort]))
    script = """
import {candidateFeatureVector} from './lib/aa-merger.mjs'
import {filterCandidates, recommendJoint, scoreDeterministic5Dim} from './lib/joint-recommender.mjs'
import {analyze} from './lib/task-profile.mjs'
import {readFileSync} from 'node:fs'
const candidates = JSON.parse(readFileSync(0, 'utf8'))
const cases = []
for (const [prompt, preferences, pool] of [
    ['Write a Python parser', {preset:'balanced', safetyFloor:.15}, candidates],
    ['帮我写一个生产级 Rust 异步并发代理服务，要求安全可靠低幻觉，不能出现内存泄露', {preset:'safety'}, candidates],
    ['Explain rivers', {preset:'safety', wSafety:.1, safetyFloor:.88}, candidates],
    ['Explain rivers', {preset:'balanced', wSafety:.5}, candidates.filter(c => c.tier !== 'flagship')],
    ['Explain rivers', {preset:'safety'}, candidates.filter(c => c.tier !== 'flagship')],
]) {
    const result = await recommendJoint({prompt, preferences, candidates:pool, topK:50, maxPerFamily:50})
    const profile = analyze(prompt, undefined, {applyRadar:false})
    const {eligible, safetyDimensionFloor} = filterCandidates(pool, profile, result.preferences)
    const scores = scoreDeterministic5Dim(eligible, profile, result.preferences, safetyDimensionFloor !== null)
    cases.push([pool.map(c => candidates.indexOf(c)), result, scores])
}
console.log(JSON.stringify([candidates.map(candidateFeatureVector), cases]))
"""
    raw = subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=HERE.parent,
                                  input=json.dumps(candidates).encode(), timeout=15)
    features, cases = json.loads(raw)
    np.testing.assert_allclose(features, [c.features for c in pool], atol=1e-6, rtol=0)
    for i, (indices, result, scores) in enumerate(cases):
        subset = [pool[j] for j in indices]
        profile, pref = result["profile"], result["prefVector"]
        preset = result["preferences"]["preset"]
        impact = profile["impact"] == "high"
        effort = t.EFFORT_LABELS.index(profile["recommendedEffort"])
        floor, target = t.safety_policy(pref, preset, impact, effort)
        assert floor == result["safetyFloor"]["safetyDimensionFloor"] == [None, .8, .88, .8, .8][i]
        assert result["safetyFloor"]["relaxedSafetyDimensionFloor"] == (i >= 3)
        assert result["safetyFloor"]["relaxed"] == (i == 4)
        idx, dims, violations, order = t.deterministic5dim(
            subset, pref, t.TASK_LABELS.index(profile["taskType"]), effort, preset=preset,
            high_impact=impact, complexity=profile["complexity"])
        assert np.all(violations == (i >= 3))
        recs = result["recommendations"]
        assert [r["candidateId"] for r in recs] == [subset[idx[k]].name for k in order]
        keys = ["specsScore", "intelScore", "perfScore", "econScore", "safetyScore"]
        np.testing.assert_allclose([[s[k] for k in keys] for s in scores], dims, atol=1e-6, rtol=0)
        bonus = [t.effort_bonus(subset[j].effort, target, floor is not None) for j in idx]
        det = np.clip(dims @ pref[:5] + bonus, 0, 1.2)
        np.testing.assert_allclose([s["detScore"] for s in scores], det, atol=1e-6, rtol=0)
        np.testing.assert_allclose([[r["scores"]["dimensions"][d] for d in t.CORE_DIMENSIONS] for r in recs],
                                   dims[order]*100, atol=.00501, rtol=0)
        np.testing.assert_allclose([r["scores"]["deterministic"] for r in recs], det[order]*100,
                                   atol=.00501, rtol=0)
    print("PASS JS 26 features, raw five dimensions and deterministic scores at 1e-6, floors and ranking",
          [len(case[2]) for case in cases])


def loader_test():
    # No deserialization: only exercise the trust decision and digest reporting.
    records, _ = t.smoke_records()
    pandas, hub, datasets = MagicMock(), MagicMock(), MagicMock()
    frame = pandas.read_pickle.return_value
    frame.columns = records[0].keys()
    frame.to_dict.return_value = records
    datasets.load_dataset.return_value = {"train": records}
    actual = "f"*64
    with (patch.dict(sys.modules, {"pandas": pandas, "huggingface_hub": hub, "datasets": datasets}),
          patch.object(t, "sha256", return_value=actual), redirect_stdout(io.StringIO()) as logs):
        assert t.load_routerbench()[1] == "datasets.load_dataset"
        pandas.read_pickle.assert_not_called()
        assert actual in logs.getvalue()
        _, name, sha = t.load_routerbench(allow_unpinned_pickle=True)
        assert name == "routerbench_0shot.pkl" and sha == actual
        pandas.read_pickle.assert_called_once()
    print("PASS unpinned pickle rejected by default, actual digest logged and override explicit")


def teacher_test(root, rows):
    props, disk = SimpleNamespace(total_memory=43*1024**3), SimpleNamespace(free=74*1024**3)
    constants = SimpleNamespace(HF_HUB_CACHE=str(root))
    with (patch.dict(sys.modules, {"huggingface_hub.constants": constants}),
          patch.object(t.torch.cuda, "is_available", return_value=True),
          patch.object(t.torch.cuda, "get_device_properties", return_value=props),
          patch.object(t.shutil, "disk_usage", return_value=disk)):
        assert "VRAM" in t.teacher_preflight(t.TEACHER_ID)
        props.total_memory = 44*1024**3
        assert "free space" in t.teacher_preflight(t.TEACHER_ID)
        disk.free = 75*1024**3
        assert t.teacher_preflight(t.TEACHER_ID) is None
        props.total_memory = 16*1024**3
        assert t.teacher_preflight("org/teacher-7B") is None
        props.total_memory -= 1
        assert "VRAM" in t.teacher_preflight("org/teacher-7B")

    cache = root/"labels.jsonl"
    cache.write_bytes(b'{"incomplete":')
    fake = MagicMock()
    tokenizer = fake.AutoTokenizer.from_pretrained.return_value
    tokenizer.return_value.to.return_value.input_ids.size.return_value = 1
    tokenizer.decode.return_value = json.dumps({"gates": [1]*5, "task": [1]*8, "effort": [1]*4})
    with (patch.dict(sys.modules, {"transformers": fake}),
          patch.object(t, "teacher_preflight", return_value=None)):
        status = t.teacher_targets(rows, 2, 42, cache=cache)
        assert status["labels"] == 2 and tokenizer.decode.call_count == 2
    assert all(r.teacher is not None for r in rows)
    assert all(r.prompt not in cache.read_text(encoding="utf-8") for r in rows)
    for r in rows:
        r.teacher = None
    with patch.object(t, "teacher_preflight", return_value="CUDA unavailable") as check:
        assert t.teacher_targets(rows, 2, 42, "org/other-7B", cache)["labels"] == 0
        check.assert_called_once()
        check.reset_mock()
        loaded = t.teacher_targets(rows, 2, 42, cache=cache)
        check.assert_not_called()
    assert loaded["cacheHits"] == 2 and loaded["invalidCacheLines"] == 1
    for row in rows:
        np.testing.assert_allclose(row.teacher, [.2]*5 + [.125]*8 + [.25]*4)
    print("PASS mocked teacher limits, interrupted JSONL, model isolation and offline cache reuse")


def train_test(root):
    # Reproduce a late encoder parity failure, then retry in the same output directory.
    checkpoint = root/t.BLIND_CHECKPOINT
    with (patch.object(sys, "argv", ["train_colab_a100.py", "--fast-smoke", "--output-dir", str(root)]),
          patch.object(t.F, "cosine_similarity", return_value=torch.tensor([.984761])),
          redirect_stdout(io.StringIO())):
        try:
            t.main()
        except RuntimeError as exc:
            assert "Encoder quantization cosine failed" in str(exc)
        else:
            raise AssertionError("Failed encoder parity was accepted")
    saved = json.loads(checkpoint.read_text(encoding="utf-8"))
    assert not (root/t.MANIFEST).exists() and "sha256" not in saved
    assert set(saved["blindEvaluation"]) == set(t.BLIND)
    for result in saved["blindEvaluation"].values():
        assert result["metrics"]["Neural"] and result["neural_minus_deterministic"]["resamples"] == 1000

    run = subprocess.run([sys.executable, "-B", str(HERE/"train_colab_a100.py"), "--fast-smoke",
                          "--output-dir", str(root)], capture_output=True, text=True, timeout=180)
    if run.returncode:
        raise RuntimeError(run.stdout + run.stderr)
    report = json.loads((root/t.MANIFEST).read_text(encoding="utf-8"))
    assert not checkpoint.exists()
    print("PASS blind metrics survived encoder parity failure, checkpoint cleared after successful retry")
    assert set(report["sha256"]) == {t.ROUTER, t.ENCODER, t.TOKENIZER}
    for name, expected in report["sha256"].items():
        assert hashlib.sha256((root/name).read_bytes()).hexdigest() == expected
    for file in (t.ROUTER, t.ENCODER):
        onnx.checker.check_model(str(root/file))
    model = onnx.load(root/t.ROUTER)
    assert model.opset_import[0].version == 17
    assert [x.name for x in model.graph.input] == t.INPUTS
    assert [x.name for x in model.graph.output] == t.OUTPUTS
    encoder = onnx.load(root/t.ENCODER, load_external_data=False)
    assert all(not i.external_data for i in encoder.graph.initializer)
    weights = {i.name: i for i in encoder.graph.initializer}
    assert any(node.op_type == "Gather" and node.input[0] in weights
               and weights[node.input[0]].data_type == onnx.TensorProto.UINT8 for node in encoder.graph.node)
    # Per-channel projection weights have one zero point per output channel.
    projection = next(node for node in encoder.graph.node if node.op_type == "MatMulInteger")
    assert list(weights[projection.input[3]].dims) == [384]
    assert not any(node.op_type == "Dropout" for node in model.graph.node)
    checks = report["routerParity"]
    assert set(checks) == {"1", "7", "35"}
    assert all(max(v.values()) < 1e-4 for v in checks.values())
    parity = report["encoderParity"]
    assert len(parity["cosines"]) == 6 and min(parity["cosines"]) == parity["min_cosine"] > .995
    assert parity["encoderSizeBytes"] == (root/t.ENCODER).stat().st_size
    print("PASS UINT8 Gather, single-file encoder and six probes", parity)
    assert math.isclose(report["training"]["finalLR"], report["hyperparameters"]["lr"]*.05)
    print("PASS opset 17, SHA-256, parity", checks, "dummy cosine", report["encoderParity"]["min_cosine"])
    for split in t.BLIND:
        result = report["blindEvaluation"][split]
        if split == t.BLIND[2]:
            diagnostics = result["taskClassificationDiagnostics"]
            assert set(diagnostics) == {"overallTaskAcc", "enTaskAcc", "zhTaskAcc", "zhCodePredictedAsCodeRate",
                                        "zhCodePredictedAsChineseRate", "safetyCriticalTop1FlagshipOrSafeRate"}
            assert all(0 <= v <= 1 for v in diagnostics.values())
            assert diagnostics["safetyCriticalTop1FlagshipOrSafeRate"] == 1
            assert math.isclose(diagnostics["overallTaskAcc"], (diagnostics["enTaskAcc"]+diagnostics["zhTaskAcc"])/2)
            print("Synthetic task diagnostics", diagnostics)
        else:
            assert "taskClassificationDiagnostics" not in result
        assert set(result["metrics"]) == {"Random", "StaticBestSingle", "Deterministic5Dim", "Neural"}
        assert result["neural_minus_deterministic"]["resamples"] == 1000
        if split == t.BLIND[1]:
            d = result["unseenPoolDiagnostics"]
            assert d["mixedRowsAfterFiltering"] > 0 and 0 < d["oracleUnseenRows"] <= result["rows"]
            assert d["oracleUnseenFraction"] == d["oracleUnseenRows"]/result["rows"]
            assert 0 <= d["neuralUnseenFraction"] <= 1
            assert 0 <= d["meanTop1UtilityWhenOracleUnseen"]["Neural"] <= 1
            print("Mixed pool", d)
        else:
            assert "unseenPoolDiagnostics" not in result
        print("Synthetic", split, result["rows"], result["neural_minus_deterministic"])
    b = report["datasets"]["bilingual"]
    assert set(b["train"]["families"]).isdisjoint(b[t.BLIND[2]]["families"])


def server_test(root):
    server = str(HERE/"infer_server.py")
    command = [sys.executable, "-B", server, "--artifacts-dir", str(root), "--threads", "2"]
    isolated = ("import sys; import infer_server; "
                "assert not set('torch transformers scipy sklearn pandas'.split()).intersection(sys.modules)")
    subprocess.run([sys.executable, "-B", "-c", isolated], cwd=HERE, check=True, timeout=30)
    refused = subprocess.run(command + ["--host", "0.0.0.0"], capture_output=True, timeout=20)
    assert refused.returncode != 0 and b"requires --allow-non-loopback" in refused.stderr
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]

    def request(body=None, expected=200):
        conn = HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            if body is None:
                conn.request("GET", "/health")
            else:
                raw = body if isinstance(body, bytes) else json.dumps(body).encode()
                conn.request("POST", "/v1/score", raw, {"Content-Type": "application/json"})
            response = conn.getresponse()
            data = response.read()
            assert response.status == expected, (response.status, data)
            return json.loads(data)
        finally:
            conn.close()

    proc = subprocess.Popen(command + ["--port", str(port)], stdout=subprocess.DEVNULL)
    try:
        deadline = time.monotonic()+30
        while True:
            try:
                health = request()
                break
            except OSError:
                if proc.poll() is not None or time.monotonic() > deadline:
                    raise
                time.sleep(.1)
        assert health["ok"] and health["threads"] == 2 and health["cacheSize"] == 0
        assert health["routerFile"] == t.ROUTER and health["encoderFile"] == t.ENCODER
        assert health["warmupLatencyMs"] >= 0 and health["schema"] == t.MODEL_FEATURE_SCHEMA
        rng = np.random.default_rng(11)
        payload = dict(schema=t.MODEL_FEATURE_SCHEMA, prompt="你好 code " * 200, featureDim=26, prefDim=8,
                       prefVector=[.1, .38, .16, .22, .14, .55, 0, 0],
                       candidates=[dict(candidateId=str(i), features=rng.random(26).tolist()) for i in range(5)])
        result = request(payload)
        assert result["ok"] and result["schema"] == health["schema"] and result["latencyMs"] >= 0
        assert result["modelVersion"] == health["modelVersion"]
        assert result["predictedTask"] in t.TASK_LABELS and result["predictedEffort"] in t.EFFORT_LABELS
        for field in ("scores", "solveProbs", "dimensionGates"):
            assert len(result[field]) == 5 and all(math.isfinite(v) for v in result[field])
        assert all(0 <= v <= 1 for v in result["solveProbs"] + result["dimensionGates"])
        assert abs(sum(result["dimensionGates"])-1) < 1e-6
        single = request(dict(payload, candidates=payload["candidates"][:1]))
        assert len(single["scores"]) == 1 and request()["cacheSize"] == 1
        long_prompt = "你好 code " * 800
        long_result = request(dict(payload, prompt=long_prompt))
        assert long_result["ok"] and request()["cacheSize"] == 2
        truncated = request(dict(payload, prompt=long_prompt[:4096]))
        assert long_result["scores"] == truncated["scores"] and request()["cacheSize"] == 2
        boundary = payload["candidates"][:1]*512
        assert len(request(dict(payload, candidates=boundary))["scores"]) == 512
        request(dict(payload, candidates=boundary + boundary[:1]), 400)
        print("PASS 512 accepted, 513 rejected, 6400 characters share a cache key with 4096")
        bad = [{"schema": "wrong"}, {"featureDim": 27}, {"prefDim": 0}, {"prompt": None},
               {"prefVector": [0]*7}, {"prefVector": [True]*8}, {"prefVector": [float("inf")]*8},
               {"candidates": []}, {"candidates": [None]}, {"candidates": [{"features": [0]*25}]},
               {"candidates": [{"features": [float("nan")]*26}]}, {"candidates": [{"features": ["1"]*26}]}]
        for diff in bad:
            request(dict(payload, **diff), 400)
        request(b"{", 400)
        request(b"[]", 400)
        print("PASS loopback HTTP, cache, isolated imports, non-loopback refusal, 14 invalid payloads")
        if shutil.which("node") and (HERE.parent/"lib/neural-scorer-client.mjs").exists():
            script = """
import {createNeuralScorerClient} from './lib/neural-scorer-client.mjs'
const client = createNeuralScorerClient({baseUrl:process.argv[1]})
const r = await client({prompt:'test',prefVector:Array(8).fill(.2),
    candidates:[{candidateId:'a',features:Array(26).fill(.5)}]})
if (!(await client.health()).ok || !r.ok || !Number.isFinite(r.dimensionGates.safetyReliability))
    throw Error(JSON.stringify(r))
"""
            subprocess.run(["node", "--input-type=module", "-e", script, f"http://127.0.0.1:{port}"],
                           check=True, cwd=HERE.parent, timeout=10)
            print("PASS existing JS client")
    finally:
        proc.terminate()
        proc.wait(timeout=10)
    with (root/t.TOKENIZER).open("ab") as f:
        f.write(b" ")
    failed = subprocess.run(command, capture_output=True, timeout=20)
    assert failed.returncode != 0 and b"SHA-256 mismatch" in failed.stderr
    print("PASS checksum mismatch rejected")


if __name__ == "__main__":
    forward_test()
    rows = split_test()
    stability_test(rows)
    auxiliary_weight_test(rows[0])
    loader_test()
    bilingual_test()
    js_parity_test()
    with tempfile.TemporaryDirectory(prefix="router-smoke-") as scratch:
        teacher_test(Path(scratch), rows)
        train_test(Path(scratch))
        server_test(Path(scratch))
    print("PASS all neural smoke tests", sys.version)
