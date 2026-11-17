#!/usr/bin/env bash
#
# scripts/download-synthea-fixtures.sh
#
# 下载 Synthea 公开 FHIR R4 样例数据（Bundle 形式）到 tests/fixtures/synthea/。
#
# 用途：
#   - 端到端测试（T27 / T28 / T29）需要 mock FHIR server 与 OBX 自由文本样本
#   - 验收要求：≥100 条 DiagnosticReport + ≥500 条 Observation（实测 ~11k DR + ~46k Obs）
#   - 公开数据集，**不连真实生产库**；本地缓存命中时跳过下载
#
# 用法：
#   bash scripts/download-synthea-fixtures.sh                  # 默认行为（断网时用缓存）
#   bash scripts/download-synthea-fixtures.sh --force          # 强制重下（忽略缓存）
#   bash scripts/download-synthea-fixtures.sh --offline        # 仅校验已有缓存，不下载
#
# 数据源（按顺序回退）：
#   1. https://synthea.mitre.org/downloads/fhir/latest/synthea_sample_data_fhir_latest.zip
#   2. https://raw.githubusercontent.com/synthetichealth/synthea-sample-data/main/downloads/latest/synthea_sample_data_fhir_latest.zip
#
# 缓存位置：tests/fixtures/synthea/.cache/synthea_sample_data_fhir_latest.zip
# 校验：通过 python 解析每个 Bundle 统计 DiagnosticReport / Observation 数量

set -euo pipefail

# -----------------------------------------------------------------------------
# 路径与常量
# -----------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
FIXTURES_DIR="${PROJECT_ROOT}/tests/fixtures/synthea"
CACHE_DIR="${FIXTURES_DIR}/.cache"
ZIP_PATH="${CACHE_DIR}/synthea_sample_data_fhir_latest.zip"

# 已知 ZIP 大小（来自 github synthetichealth/synthea-sample-data @ main），用于磁盘预占校验
EXPECTED_ZIP_SIZE=29595199

# 最小数据规模
MIN_DIAGNOSTIC_REPORT=100
MIN_OBSERVATION=500

# 下载源（按顺序回退）
PRIMARY_URL="https://synthea.mitre.org/downloads/fhir/latest/synthea_sample_data_fhir_latest.zip"
MIRROR_URL="https://raw.githubusercontent.com/synthetichealth/synthea-sample-data/main/downloads/latest/synthea_sample_data_fhir_latest.zip"

# 选项解析
FORCE=0
OFFLINE=0
for arg in "$@"; do
  case "${arg}" in
    --force) FORCE=1 ;;
    --offline) OFFLINE=1 ;;
    -h|--help)
      sed -n '2,30p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *)
      echo "未知参数: ${arg}" >&2
      exit 2
      ;;
  esac
done

log() { printf '[synthea-fixtures] %s\n' "$*"; }
err() { printf '[synthea-fixtures] ERROR: %s\n' "$*" >&2; }

# -----------------------------------------------------------------------------
# 校验已有缓存（若满足最小规模则跳过下载）
# -----------------------------------------------------------------------------

verify_cache() {
  if [[ ! -d "${FIXTURES_DIR}" ]]; then
    return 1
  fi

  # 计数 DiagnosticReport / Observation
  local counts
  counts="$(python3 - <<'PY' "${FIXTURES_DIR}"
import json, glob, os, sys
fixtures_dir = sys.argv[1]
files = sorted(glob.glob(os.path.join(fixtures_dir, '*.json')))
if not files:
    print('0 0 0')
    raise SystemExit(0)
total_dr = 0
total_obs = 0
total_pat = 0
for f in files:
    try:
        with open(f) as fh:
            b = json.load(fh)
        for e in b.get('entry', []):
            rtype = e.get('resource', {}).get('resourceType', '')
            if rtype == 'DiagnosticReport':
                total_dr += 1
            elif rtype == 'Observation':
                total_obs += 1
            elif rtype == 'Patient':
                total_pat += 1
    except Exception:
        pass
print(f'{total_dr} {total_obs} {total_pat}')
PY
)"

  local dr obs pat
  read -r dr obs pat <<<"${counts}"

  if [[ "${dr}" -ge "${MIN_DIAGNOSTIC_REPORT}" && "${obs}" -ge "${MIN_OBSERVATION}" ]]; then
    log "本地缓存命中: ${dr} DiagnosticReport + ${obs} Observation（≥ ${MIN_DIAGNOSTIC_REPORT}/${MIN_OBSERVATION}）"
    log "缓存路径: ${FIXTURES_DIR}/*.json（${pat} 患者 Bundle）"
    return 0
  fi
  log "本地缓存不足: ${dr} DR + ${obs} Obs（要求 ≥ ${MIN_DIAGNOSTIC_REPORT}/${MIN_OBSERVATION}），需重新下载"
  return 1
}

# -----------------------------------------------------------------------------
# 下载 ZIP
# -----------------------------------------------------------------------------

download_zip() {
  mkdir -p "${CACHE_DIR}"

  local urls=("${PRIMARY_URL}" "${MIRROR_URL}")
  for url in "${urls[@]}"; do
    log "尝试下载: ${url}"
    if curl --fail --silent --show-error --location \
         --max-time 300 --connect-timeout 15 \
         --retry 3 --retry-delay 5 --retry-all-errors \
         --output "${ZIP_PATH}.tmp" "${url}"; then
      mv "${ZIP_PATH}.tmp" "${ZIP_PATH}"
      log "下载完成: ${ZIP_PATH} ($(stat -f %z "${ZIP_PATH}" 2>/dev/null || stat -c %s "${ZIP_PATH}") bytes)"
      return 0
    fi
    log "下载失败: ${url}"
    rm -f "${ZIP_PATH}.tmp"
  done

  err "所有下载源失败。请检查网络或使用 --offline 仅校验本地缓存。"
  return 1
}

verify_zip() {
  if [[ ! -f "${ZIP_PATH}" ]]; then
    err "ZIP 不存在: ${ZIP_PATH}"
    return 1
  fi

  local actual
  actual="$(stat -f %z "${ZIP_PATH}" 2>/dev/null || stat -c %s "${ZIP_PATH}")"
  if [[ "${actual}" -lt $((EXPECTED_ZIP_SIZE - 1024)) ]]; then
    err "ZIP 大小异常: actual=${actual} expected~${EXPECTED_ZIP_SIZE}"
    return 1
  fi

  # unzip -t 完整性测试（容错：磁盘 IO 中断可能损坏 ZIP）
  if ! unzip -t "${ZIP_PATH}" >/dev/null 2>&1; then
    err "ZIP 损坏: ${ZIP_PATH}"
    return 1
  fi
  log "ZIP 完整性 OK: ${actual} bytes"
  return 0
}

# -----------------------------------------------------------------------------
# 解压与清理
# -----------------------------------------------------------------------------

extract_zip() {
  # 清空旧 fixtures（保留 .cache/ 与 .gitkeep）
  find "${FIXTURES_DIR}" -mindepth 1 -maxdepth 1 \
       ! -name '.cache' ! -name '.gitkeep' \
       -exec rm -rf {} +

  log "解压到: ${FIXTURES_DIR}/"
  if ! unzip -q "${ZIP_PATH}" -d "${FIXTURES_DIR}"; then
    err "解压失败: ${ZIP_PATH}"
    return 1
  fi
  log "解压完成: $(ls "${FIXTURES_DIR}"/*.json 2>/dev/null | wc -l) JSON 文件"
}

# -----------------------------------------------------------------------------
# 主流程
# -----------------------------------------------------------------------------

mkdir -p "${FIXTURES_DIR}"

# 1) 缓存优先（除非 --force）
if [[ "${FORCE}" -eq 0 ]] && verify_cache; then
  exit 0
fi

# 2) --offline：仅校验，不下载
if [[ "${OFFLINE}" -eq 1 ]]; then
  err "--offline 模式：本地缓存不满足最小规模，需联网下载"
  exit 1
fi

# 3) 下载（若缓存 ZIP 存在且未指定 --force 直接复用）
if [[ "${FORCE}" -eq 0 && -f "${ZIP_PATH}" ]]; then
  log "复用本地 ZIP 缓存: ${ZIP_PATH}"
else
  download_zip
fi

verify_zip

# 4) 解压
extract_zip

# 5) 再次校验解压结果
if ! verify_cache; then
  err "解压后仍未满足最小数据规模"
  exit 1
fi

log "完成。fixtures 路径: ${FIXTURES_DIR}"
