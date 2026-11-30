# Minimal HTTP wrapper around Argos Translate (fully local, no external calls).
# LibreTranslate-compatible core so the client stays simple:
#   GET  /health -> {"ok": true, "languages": [...]}
#   POST /translate  {q: str | [str], source: "auto"|lang, target: lang, format: "text"}
#     -> {"translatedText": str | [str]}
# Language packages for every requested pair auto-download on first use.
import fcntl
import os
import threading

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from argostranslate import translate, package

LANGS = [l.strip().lower() for l in os.getenv("ARGOS_LANGS", "en,de,fr,nl,it,es,pt,pl,cs,sk,hu,ro,bg,fi,sv,da").split(",") if l.strip()]
DL_LOCK = threading.Lock()  # between threads of this worker process
# uvicorn runs a single worker; keep downloads serialized anyway in case
# package downloads race in future multi-worker setups via a file lock
INSTALL_LOCK_PATH = os.path.join(os.path.expanduser("~"), ".argos-install.lock")
_installed: set[str] = set()

app = FastAPI()


def pair_key(a: str, b: str) -> str:
    return f"{a}>{b}"


def _download(src: str, tgt: str) -> bool:
    """Download+install src->tgt under a cross-process file lock.
    Returns False when the pair does not exist upstream."""
    with open(INSTALL_LOCK_PATH, "w") as lockfile:
        fcntl.flock(lockfile, fcntl.LOCK_EX)
        # re-check inside the lock: another worker process may have just
        # finished installing this pair
        if any(
            p.from_code == src and p.to_code == tgt
            for p in package.get_installed_packages()
        ):
            return True
        available = {
            (p.from_code, p.to_code)
            for p in package.get_available_packages()
        }
        if (src, tgt) not in available:
            return False
        print(f"[argos] downloading language package {src}->{tgt}", flush=True)
        pkg = next(p for p in package.get_available_packages() if p.from_code == src and p.to_code == tgt)
        pkg.install()
        return True


def ensure_pair(src: str, tgt: str) -> bool:
    """Install+load the src->tgt package if missing. Returns True when available."""
    key = pair_key(src, tgt)
    if key in _installed:
        return True
    with DL_LOCK:
        if key in _installed:
            return True
        # already installed on disk?
        have = [
            p
            for p in package.get_installed_packages()
            if p.from_code == src and p.to_code == tgt
        ]
        if not have and not _download(src, tgt):
            return False
        _installed.add(key)
        print(f"[argos] ready: {src}->{tgt}", flush=True)
        return True


@app.on_event("startup")
def warmup() -> None:
    # install en<->X for every configured language in the background; requests
    # for not-yet-ready pairs trigger ensure_pair themselves
    def install_all() -> None:
        for lang in LANGS:
            if lang == "en":
                continue
            ensure_pair(lang, "en")
            ensure_pair("en", lang)
        print(f"[argos] warmup done for {LANGS}", flush=True)

    threading.Thread(target=install_all, daemon=True).start()


class TranslateBody(BaseModel):
    q: str | list[str]
    source: str = "auto"
    target: str = "en"
    format: str = "text"


def detect(text: str) -> str | None:
    try:
        from langdetect import detect as _detect, DetectorFactory

        DetectorFactory.seed = 0
        code = _detect(text)
        return code if code in LANGS else None
    except Exception:
        return None


def get_pipeline(src: str, tgt: str):
    """Loaded src->tgt pipeline (raises if the pair is not installed)."""
    return translate.get_translation_from_codes(src, tgt)


def pick_pipeline(src: str, text: str, tgt: str):
    """Return a loaded pipeline src->tgt; for 'auto', detect the language and
    fall back to trying installed pipelines (best-effort detection for short
    product titles)."""
    if src != "auto":
        if not ensure_pair(src, tgt):
            return None
        try:
            return get_pipeline(src, tgt)
        except Exception:
            return None

    code = detect(text)
    if code and code != tgt and ensure_pair(code, tgt):
        try:
            tr = get_pipeline(code, tgt)
        except Exception:
            tr = None
        if tr:
            return tr
    # fallback: try the installed X->tgt pipelines (alphabetical, deterministic)
    for lang in LANGS:
        if lang == tgt:
            continue
        if ensure_pair(lang, tgt):
            try:
                tr = get_pipeline(lang, tgt)
            except Exception:
                tr = None
            if tr:
                return tr
    return None


@app.get("/health")
def health():
    return {"ok": True, "languages": LANGS}


@app.post("/translate")
def do_translate(body: TranslateBody):
    tgt = body.target.lower().strip()
    if tgt not in LANGS:
        raise HTTPException(status_code=400, detail=f"unsupported target {tgt}")

    items = body.q if isinstance(body.q, list) else [body.q]
    if not items or not all(isinstance(x, str) for x in items):
        raise HTTPException(status_code=400, detail="q must be a string or list of strings")

    out: list[str] = []
    for text in items:
        text = text[:4000]
        if not text.strip():
            out.append(text)
            continue
        tr = pick_pipeline(body.source.lower().strip(), text, tgt)
        if tr is None:
            raise HTTPException(status_code=503, detail=f"no pipeline for {body.source}->{tgt}")
        out.append(tr.translate(text))
    return {"translatedText": out if isinstance(body.q, list) else out[0]}
