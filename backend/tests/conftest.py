"""共享 pytest 配置 / 自定义 CLI 选项。

注册 ``--update-snapshots`` 选项供契约测试使用：把契约测试 (T28 / T29)
的 snapshot 重新写盘，作为下次比对的基线。

也同时支持 ``UPDATE_ASTM_SNAPSHOTS=1`` / ``UPDATE_HL7_SNAPSHOTS=1``
环境变量触发同样行为，便于在 CI 中通过环境变量控制。
"""

from __future__ import annotations


def pytest_addoption(parser: object) -> None:
    """注册 ``--update-snapshots`` 全局选项。"""

    parser.addoption(
        "--update-snapshots",
        action="store_true",
        default=False,
        help="重写契约测试 snapshot 基线（ASTM / HL7）。",
    )
