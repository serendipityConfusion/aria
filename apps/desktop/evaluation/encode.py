"""Offline M2 encoder. Accept only explicitly prepared local safetensors."""
import hashlib
import json
import os
import resource
import sys
import time
from pathlib import Path
from memory_index import MemoryIndex, Scope

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
kind, location = sys.argv[1:]
path = Path(location).resolve(strict=True)
if kind not in ("bge", "qwen") or not (path / "model.safetensors").is_file():
    sys.exit("Expected bge or qwen with local model.safetensors")

# Pin the two public checkpoints. Hashing is preparation, outside inference timing.
revisions = {
    "bge": ("7999e1d3359715c523056ef9478215996d62a620", "354763b9b1357bc9c44f62c6be2276321081ed2567773608c0d0785b61d5a026"),
    "qwen": ("97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3", "0437e45c94563b09e13cb7a64478fc406947a93cb34a7e05870fc8dcd48e23fd"),
}
revision, digest = revisions[kind]
with (path / "model.safetensors").open("rb") as weights:
    if hashlib.file_digest(weights, "sha256").hexdigest() != digest:
        sys.exit("Unexpected model weights")

start = time.perf_counter()
import torch
import transformers
from transformers import AutoModel, AutoTokenizer

torch.set_num_threads(4)
batch = json.load(sys.stdin)
tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True, trust_remote_code=False)
model = AutoModel.from_pretrained(
    path, local_files_only=True, trust_remote_code=False, use_safetensors=True,
    torch_dtype=torch.float32,
).eval()
types = {"bge": ("bert", 512), "qwen": ("qwen3", 1024)}
if (model.config.model_type, model.config.hidden_size) != types[kind]:
    sys.exit("Unexpected architecture or dimension")
prefix = {
    "bge": "为这个句子生成表示以用于检索相关文章：",
    "qwen": "Instruct: Given a user query, retrieve relevant personal memories that answer the query\nQuery: ",
}[kind]


@torch.inference_mode()
def encode(text):
    # One input at a time, without padding: the last position is always valid.
    tokens = tokenizer(text, return_tensors="pt", truncation=True, max_length=512)
    hidden = model(**tokens, use_cache=False) if kind == "qwen" else model(**tokens)
    vector = hidden.last_hidden_state[0, 0 if kind == "bge" else -1]
    return torch.nn.functional.normalize(vector, dim=0)


scope = Scope("synthetic", "work", kind, revision, model.config.hidden_size, "raw-512-v1")
cache = MemoryIndex()
rows = list(zip(batch["ids"], batch["versions"], batch["texts"], strict=True))
index = torch.stack(cache.sync(scope, rows, encode))


def score(text):
    return (index @ encode(prefix + text)).tolist()


queries = batch["queries"]
scores = [score(queries[0])]
cold = time.perf_counter() - start
scores.extend(score(text) for text in queries[1:])
samples = []
for i in range(100):
    j = i % len(queries)
    before = time.perf_counter()
    result = score(queries[j])
    samples.append((time.perf_counter() - before) * 1000)
    if max(abs(a - b) for a, b in zip(result, scores[j])) > 1e-6:
        sys.exit("Unstable query scores")
print(json.dumps(dict(
    revision=revision, scores=scores, dimension=index.size(1), coldMs=cold * 1000,
    peakBytes=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024),
    modelBytes=(path / "model.safetensors").stat().st_size,
    warmP95Ms=sorted(samples)[94], torch=torch.__version__, transformers=transformers.__version__,
)))
