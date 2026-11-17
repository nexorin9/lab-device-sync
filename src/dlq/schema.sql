-- src/dlq/schema.sql
-- 失败闭环存储 DDL —— dlq_template 是 schema-only template, dlq_YYYY_MM 是按月物理分区表
-- 命名约定: dlq_{YYYY}_{MM},  YYYY=4 位年份, MM=01-12(补零)
-- 自动创建见 src/dlq/migrations.ts::createMonthlyPartition()
-- 查询跨月数据: src/dlq/store.ts::read(from, to) 用 UNION 拼接各月份表
-- 重放依赖: src/dlq/store.ts::replay(accession) 通过 raw_hl7_path 读原始 HL7 重新走 pipeline

-- ----------------------------------------------------------------------
-- 1. dlq_template —— 仅作 schema 模板(不存业务数据,工程参考)
--    物理上由每月分区表承载同一份 DDL;模板表本身始终保持空
-- ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dlq_template (
  accession       TEXT     PRIMARY KEY,
  msh10           TEXT     NOT NULL,
  received_at     TEXT     NOT NULL,
  raw_hl7_path    TEXT     NOT NULL,
  last_error      TEXT     NOT NULL,
  attempts        INTEGER  NOT NULL DEFAULT 0,
  payload_json    TEXT
);

-- ----------------------------------------------------------------------
-- 2. dlq_YYYY_MM —— 按月物理分区表(命名示例)
--    SQL 中以 dlq_YYYY_MM 作为字面占位,运行时由 createMonthlyPartition
--    替换为 dlq_2026_11 等具体名称后执行
-- ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dlq_YYYY_MM (
  accession       TEXT     PRIMARY KEY,
  msh10           TEXT     NOT NULL,
  received_at     TEXT     NOT NULL,
  raw_hl7_path    TEXT     NOT NULL,
  last_error      TEXT     NOT NULL,
  attempts        INTEGER  NOT NULL DEFAULT 0,
  payload_json    TEXT
);

-- 索引:支持按时间范围查询(GET /dlq?from=...&to=...)
CREATE INDEX IF NOT EXISTS idx_received_at ON dlq_YYYY_MM (received_at);
