#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${KUPA_CN_BASE_URL:-https://raw.githubusercontent.com/kupakupar/kupa-cn-toolkit/main}"
BASE_URL="${BASE_URL%/}"
TARGET_DIR="${KUPA_CN_TARGET_DIR:-$HOME/.gemini/config/plugins/prompt-injector}"
SKIP_SHORTCUT="${KUPA_CN_SKIP_SHORTCUT:-${KUPA_CN_SKIP_PATCH:-0}}"

TMP_ROOT="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

echo "[1/4] 正在获取 Kupa CN Toolkit 最新发布清单 ($BASE_URL)..."
curl -fsSL "$BASE_URL/manifest.json" -o "$TMP_ROOT/manifest.json"

MANIFEST_FIELDS="$(python3 - "$TMP_ROOT/manifest.json" "$BASE_URL" <<'PY'
import json, sys, urllib.parse
m = json.load(open(sys.argv[1], "r", encoding="utf-8"))
base_url = sys.argv[2]
dl = str(m.get("downloadUrl") or "")
if not m.get("version") or not m.get("sha256") or not dl:
    raise SystemExit("发布清单缺少必要字段")
zip_url = dl if dl.startswith(("http://", "https://")) else f"{base_url}/{dl.lstrip('/')}"
b_u = urllib.parse.urlparse(base_url)
z_u = urllib.parse.urlparse(zip_url)
same_origin = (b_u.scheme == z_u.scheme and b_u.netloc == z_u.netloc)
official_release = zip_url.startswith((
    "https://github.com/kupakupar/kupa-cn-toolkit/",
    "https://raw.githubusercontent.com/kupakupar/kupa-cn-toolkit/",
))
if not (same_origin or official_release):
    raise SystemExit(f"拒绝非官方下载地址: {zip_url}")
print(m["version"], str(m["sha256"]).lower(), int(m.get("size") or 0), zip_url)
PY
)"
read -r VERSION EXPECTED_SHA EXPECTED_SIZE ZIP_URL <<< "$MANIFEST_FIELDS"

ZIP_PATH="$TMP_ROOT/kupa-cn-toolkit-v${VERSION}.zip"
echo "[2/4] 正在下载 Kupa CN Toolkit v${VERSION}..."
curl -fsSL "$ZIP_URL" -o "$ZIP_PATH"

echo "[3/4] 正在校验 SHA-256 并安全解压到 $TARGET_DIR..."
EXTRACT_DIR="$TMP_ROOT/extracted"
mkdir -p "$EXTRACT_DIR"
python3 - "$ZIP_PATH" "$EXPECTED_SHA" "$EXPECTED_SIZE" "$EXTRACT_DIR" <<'PY'
import hashlib, os, sys, zipfile
zip_path, expected_sha, expected_size, out_dir = sys.argv[1], sys.argv[2], int(sys.argv[3]), os.path.realpath(sys.argv[4])
with open(zip_path, "rb") as f:
    raw = f.read()
if expected_size > 0 and len(raw) != expected_size:
    raise SystemExit(f"文件大小校验失败: 期望 {expected_size}, 实际 {len(raw)}")
actual = hashlib.sha256(raw).hexdigest().lower()
if actual != expected_sha:
    raise SystemExit(f"SHA-256 校验失败: 期望 {expected_sha}, 实际 {actual}")
with zipfile.ZipFile(zip_path, "r") as zf:
    for info in zf.infolist():
        rel = info.filename.replace("\\", "/").lstrip("/")
        if not rel or rel.endswith("/"):
            continue
        parts = [p for p in rel.split("/") if p]
        lower = rel.lower()
        if ".." in parts or ":" in parts[0]:
            raise SystemExit(f"非法路径条目: {rel}")
        if rel in ("rules/AGENTS.md", "agents/kupadesk.md") or lower.startswith(("scripts/", ".git/", "node_modules/")) or lower.endswith((".pem", ".key")):
            raise SystemExit(f"禁止条目: {rel}")
        dest = os.path.realpath(os.path.join(out_dir, *parts))
        if not dest.startswith(out_dir + os.sep):
            raise SystemExit(f"路径越界: {rel}")
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with zf.open(info, "r") as src, open(dest, "wb") as dst:
            dst.write(src.read())
if not os.path.isfile(os.path.join(out_dir, "plugin.json")):
    raise SystemExit("安装包缺少 plugin.json")
PY

BACKUP_DIR="$TMP_ROOT/backup-old"
if [ -d "$TARGET_DIR" ]; then
  mkdir -p "$BACKUP_DIR"
  cp -R "$TARGET_DIR"/. "$BACKUP_DIR"/ || true
fi

rm -rf "$TARGET_DIR"
mkdir -p "$TARGET_DIR"
if ! cp -R "$EXTRACT_DIR"/. "$TARGET_DIR"/; then
  if [ -d "$BACKUP_DIR" ]; then
    rm -rf "$TARGET_DIR"
    mkdir -p "$TARGET_DIR"
    cp -R "$BACKUP_DIR"/. "$TARGET_DIR"/ || true
  fi
  exit 1
fi

echo "Kupa CN Toolkit v${VERSION} 已安装到: $TARGET_DIR（全程不修改 app.asar）"
if [ "$SKIP_SHORTCUT" != "1" ] && [ "$(uname -s)" = "Linux" ] && command -v node >/dev/null 2>&1 && [ -f "$TARGET_DIR/lib/cdp-launcher.cjs" ]; then
  echo "[4/4] 正在创建 Linux 桌面免改原包启动项..."
  if ! node "$TARGET_DIR/lib/cdp-launcher.cjs" configure-shortcuts >/dev/null 2>&1; then
    echo "提示：未自动探测到 Antigravity 安装目录，打开软件后在左侧栏点击 Kupa CN Toolkit 即可一键启用。"
  fi
elif [ "$(uname -s)" = "Darwin" ]; then
  echo "[4/4] macOS 可执行以下命令开启实时增强，或打开 Antigravity 输入 /cn 一键启用："
  echo "      open -a Antigravity --args --remote-debugging-port=0"
fi
echo "安装完成！打开 Antigravity 输入 /cn 即可打开官方侧边面板。"
