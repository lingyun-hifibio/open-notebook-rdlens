"""Issue #613：启动时必须校验最新迁移的 schema。

背景：校验代码原先只写在 ``run_migration_up()`` 末尾，而 API 启动路径只在
``needs_migration()`` 为真时才调用该函数 ⇒「账本已最新但 schema 缺失」
（字段被手工删除、或迁移被回滚后账本行残留）会被静默跳过：应用照常启动，
``SCHEMAFULL`` 再次静默丢弃身份字段写入（issue #66 的「写-丢闭环」）。
"""

from typing import cast
from unittest.mock import AsyncMock

import pytest

from open_notebook.database.async_migrate import (
    AsyncMigration,
    AsyncMigrationManager,
    MigrationSchemaError,
)


class _FakeMigration:
    def __init__(self, version: int = 24):
        self.version = version
        self.run = AsyncMock()


def _manager_with_fake_latest(verify):
    manager = AsyncMigrationManager(verify_schema=verify)
    fake = _FakeMigration()
    # 替身只实现 `run`/`version`，运行时由迁移管理器直接调用，这里按
    # `AsyncMigration` 的形状断言类型，避免把测试替身写成完整子类。
    manager.up_migrations = [*manager.up_migrations[:-1], cast(AsyncMigration, fake)]
    return manager, fake


@pytest.mark.asyncio
async def test_heals_missing_schema_by_replaying_latest_migration():
    """缺定义 ⇒ 幂等重放最新迁移的 up-SQL，然后复验通过（不抛错）。"""
    calls = []

    async def verify(version: int) -> None:
        calls.append(version)
        if len(calls) == 1:
            raise MigrationSchemaError("rdlens_content_hash missing")

    manager, fake = _manager_with_fake_latest(verify)

    await manager.verify_latest_schema()

    fake.run.assert_awaited_once_with(bump=True)
    assert calls == [24, 24]


@pytest.mark.asyncio
async def test_persistent_mismatch_fails_loudly():
    """自愈后仍不匹配 ⇒ 抛 MigrationSchemaError（启动失败，而非静默运行）。"""

    async def verify(version: int) -> None:
        raise MigrationSchemaError("incompatible rdlens_* definition")

    manager, fake = _manager_with_fake_latest(verify)

    with pytest.raises(MigrationSchemaError):
        await manager.verify_latest_schema()

    fake.run.assert_awaited_once_with(bump=True)


@pytest.mark.asyncio
async def test_no_verify_callable_is_a_noop():
    manager, fake = _manager_with_fake_latest(None)
    manager.verify_schema = None

    await manager.verify_latest_schema()

    fake.run.assert_not_awaited()


@pytest.mark.asyncio
async def test_unknown_future_version_warns_instead_of_silently_passing():
    """#613 复审 LOW-2：新增迁移时必须扩展校验，否则**告警**而非静默 no-op。"""
    from loguru import logger

    from open_notebook.database.async_migrate import verify_migration_schema

    records: list[str] = []
    sink_id = logger.add(lambda message: records.append(str(message)), level="WARNING")
    try:
        await verify_migration_schema(25)
    finally:
        logger.remove(sink_id)

    assert any("no schema contract for migration 25" in r for r in records), records
