/**
 * src/hl7/parser.ts
 * 把一段 HL7 v2 MLLP 帧体（已被 Hl7Connection.decodeFrame 解码为 UTF-8 字符串）
 * 解析为 HL7Message 结构化对象 + zod 字段校验。
 *
 * 输入格式（ORU^R01 典型）：
 *   MSH|^~\&|HIS_APP|HIS_FAC|REGIONAL_APP|REGIONAL_FAC|20261108120000||ORU^R01|MSG00001|P|2.5|||AL|NE||||UNICODE\r
 *   PID|1||MRN12345^^^HOSP^MRN||张^三||19800101|M\r
 *   OBR|1||A20261108-001|||||20261108113000|||||||||||||F\r
 *   OBX|1|NM|6690-2^白细胞计数^LN||6.8|10^9/L|4.0-10.0|N|||F\r
 *   OBX|2|NM|789-8^红细胞计数^LN||4.5|10^12/L|3.5-5.5|N|||F\r
 *
 * 输出：HL7Message（zod 校验通过后）
 * 错误：Hl7ParseError（reason: encoding_error | structure_error | data_error）
 *
 * 设计参考 github_ref/medplum/packages/hl7/src/parse.ts:parseMessage + parseSegments 模式：
 *   - MSH 段按 | 切后 fields[0]='MSH' fields[1]=encoding chars fields[2...]=MSH-3...
 *   - 段间分隔用 \r
 *   - 字段可重复（OBX 多条）用 Map<string, string[]> 累积
 */

import {
  hl7MessageSchema,
  obxSegmentSchema,
  obrSegmentSchema,
  pidSegmentSchema,
  pv1SegmentSchema,
  mshSegmentSchema,
  splitComponents,
  HL7_DEFAULT_DELIMITERS,
  Hl7ParseError,
  type HL7Message,
  type MSHSegment,
  type PIDSegment,
  type PV1Segment,
  type OBRSegment,
  type OBXSegment,
} from './types';

// ─── HL7 v2 段分隔符与帧边界常量 ─────────────────────────
/**
 * HL7 v2 段间分隔：CR（0x0D）；ORU^R01 几乎都用 \r 而非 \n 或 \r\n。
 * 帧切分已在 Hl7Connection.parseFrames 完成（剥除 VT/FS/CR），这里只处理段间 \r 与「尾 \r / \n / \r\n / 空格」。
 */
export const SEGMENT_DELIMITER = '\r';

/** 把"MSH 段第一个字段是字段分隔符 |"这个事实显式化 */
export const HL7_FIELD_SEPARATOR = '|';

// ─── MSH 特殊解析 ────────────────────────────────────────
/**
 * 解析 MSH 段。MSH 段在 HL7 v2 标准里是固定的 18 字段：
 *   fields[0] = 'MSH'
 *   fields[1] = encoding characters (e.g. '^~\&')
 *   fields[2] = MSH-3 sending application
 *   ...
 *   fields[18] = MSH-18 character set
 *
 * 注意：fields[0]='MSH'，是段名；但 MSH-1 在 HL7 实际语义里就是字段分隔符 '|' 本身，
 * 不进入 fields 数组。所以 fields[i] 对应 HL7 文档中的 MSH-(i+1)；i=1 是 MSH-2（编码字符）。
 */
function parseMSHSegment(mshLine: string): MSHSegment {
  if (!mshLine.startsWith('MSH' + HL7_FIELD_SEPARATOR)) {
    throw new Hl7ParseError(
      `MSH segment must start with "MSH|" but got: ${mshLine.slice(0, 8)}`,
      'structure_error',
      { mshLinePrefix: mshLine.slice(0, 8) }
    );
  }
  // 按 field separator 切 —— MSH 段的 field separator 是字符 '|'
  // MSH 在 split('|') 后：fields[0]='MSH'（段名，非字段），fields[1]=MSH-2 编码字符，
  // fields[2]=MSH-3 ... fields[17]=MSH-18 字符集。完整 MSH 共 18 elements（17 个 '|' 分隔符）。
  const fields = mshLine.split(HL7_FIELD_SEPARATOR);
  if (fields.length < 18) {
    throw new Hl7ParseError(
      `MSH segment requires 18 fields but got ${fields.length - 1} (excluding segment name)`,
      'structure_error',
      { fieldCount: fields.length, mshLine }
    );
  }
  const encodingChars = fields[1]!;
  if (encodingChars.length < 4) {
    throw new Hl7ParseError(
      `MSH-2 encoding characters must be at least 4 chars (got ${encodingChars.length})`,
      'encoding_error',
      { encodingChars }
    );
  }
  const raw = {
    sendingApp: fields[2] ?? '',
    sendingFacility: fields[3] ?? '',
    receivingApp: fields[4] ?? '',
    receivingFacility: fields[5] ?? '',
    messageDatetime: fields[6] ?? '',
    messageType: fields[8] ?? '',
    controlId: fields[9] ?? '',
    characterSet: fields[17] ?? '',
    fieldSeparator: HL7_FIELD_SEPARATOR,
    componentSeparator: encodingChars[0]!,
  };
  const result = mshSegmentSchema.safeParse(raw);
  if (!result.success) {
    throw new Hl7ParseError(
      `MSH zod validation failed: ${result.error.issues.map((i) => i.message).join('; ')}`,
      'structure_error',
      { zodIssues: result.error.issues, raw }
    );
  }
  return result.data;
}

// ─── PID 段解析（Patient Identification）─────────────────
function parsePIDSegment(pidLine: string): PIDSegment {
  const fields = pidLine.split(HL7_FIELD_SEPARATOR);
  // PID 段：fields[0]='PID'，fields[1]=set id，fields[2]=patient id (external)，fields[3]=patient identifier list
  const identifierList = fields[3] ?? '';
  const identifierComponents = splitComponents(identifierList, HL7_DEFAULT_DELIMITERS.component);
  const familyComponents = splitComponents(fields[5] ?? '', HL7_DEFAULT_DELIMITERS.component);
  const raw = {
    identifier: identifierComponents[0] ?? '',
    familyName: familyComponents[0] ?? '',
    givenName: familyComponents[1] ?? '',
    birthDate: fields[7] ?? '',
    sex: fields[8] ?? '',
  };
  const result = pidSegmentSchema.safeParse(raw);
  if (!result.success) {
    throw new Hl7ParseError(
      `PID zod validation failed: ${result.error.issues.map((i) => i.message).join('; ')}`,
      'data_error',
      { zodIssues: result.error.issues, raw, pidLine }
    );
  }
  return result.data;
}

// ─── PV1 段解析（Patient Visit）────────────────────────
function parsePV1Segment(pv1Line: string): PV1Segment {
  const fields = pv1Line.split(HL7_FIELD_SEPARATOR);
  const attending = splitComponents(fields[7] ?? '', HL7_DEFAULT_DELIMITERS.component);
  const raw = {
    patientClass: fields[2] ?? '',
    assignedLocation: fields[3] ?? '',
    attendingDoctorFamily: attending[0] ?? '',
    attendingDoctorGiven: attending[1] ?? '',
    visitNumber: fields[19] ?? '',
  };
  const result = pv1SegmentSchema.safeParse(raw);
  if (!result.success) {
    throw new Hl7ParseError(
      `PV1 zod validation failed: ${result.error.issues.map((i) => i.message).join('; ')}`,
      'data_error',
      { zodIssues: result.error.issues, raw }
    );
  }
  return result.data;
}

// ─── OBR 段解析（Observation Request）───────────────────
function parseOBRSegment(obrLine: string): OBRSegment {
  const fields = obrLine.split(HL7_FIELD_SEPARATOR);
  const raw = {
    placerOrderNumber: fields[2] ?? '',
    accessionNumber: fields[3] ?? '', // OBR-3 = filler order number = accession
    universalServiceId: fields[4] ?? '',
    observationDateTime: fields[7] ?? '',
    resultsStatus: fields[25] ?? '',
  };
  const result = obrSegmentSchema.safeParse(raw);
  if (!result.success) {
    throw new Hl7ParseError(
      `OBR zod validation failed: ${result.error.issues.map((i) => i.message).join('; ')}`,
      'data_error',
      { zodIssues: result.error.issues, raw, obrLine }
    );
  }
  return result.data;
}

// ─── OBX 段解析（Observation Result）────────────────────
function parseOBXSegment(obxLine: string): OBXSegment {
  const fields = obxLine.split(HL7_FIELD_SEPARATOR);
  const identifierComponents = splitComponents(fields[3] ?? '', HL7_DEFAULT_DELIMITERS.component);
  const raw = {
    valueType: fields[2] ?? '',
    observationIdentifier: fields[3] ?? '',
    observationCode: identifierComponents[0] ?? '',
    observationDisplay: identifierComponents[1] ?? '',
    observationSystem: identifierComponents[2] ?? '',
    observationValue: fields[5] ?? '',
    units: fields[6] ?? '',
    referenceRange: fields[7] ?? '',
    abnormalFlags: fields[8] ?? '',
  };
  const result = obxSegmentSchema.safeParse(raw);
  if (!result.success) {
    throw new Hl7ParseError(
      `OBX zod validation failed: ${result.error.issues.map((i) => i.message).join('; ')}`,
      'data_error',
      { zodIssues: result.error.issues, raw, obxLine }
    );
  }
  return result.data;
}

// ─── HL7Message 顶层解析（段分发）────────────────────────
/**
 * 把一段 HL7 v2 消息字符串解析为结构化 HL7Message。
 *
 * 步骤：
 *   1. 段切分（按 \r），剥除头尾空白与孤立空段
 *   2. 段类型分发（MSH/PID/PV1/OBR/OBX）
 *   3. zod schema 校验
 *   4. 组装 HL7Message
 */
export function parseHl7Message(rawText: string): HL7Message {
  if (typeof rawText !== 'string') {
    throw new Hl7ParseError('parseHl7Message input must be string', 'structure_error', {
      got: typeof rawText,
    });
  }
  // 帧边界剥离（HsipConnection 已剥 VT/FS/CR，但部分 LIS 会塞头尾空白）
  const text = rawText
    .replace(/^/, '') // VT
    .replace(/\x1C\x0D$/, '') // FS+CR
    .trim();
  if (text.length === 0) {
    throw new Hl7ParseError('HL7 message body is empty', 'structure_error', { rawText });
  }
  // 按 CR 切段（ORU^R01 主流 \r；罕见 \r\n / \n 兼容处理）
  const segments = text
    .split(/\r\n|\r|\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new Hl7ParseError('HL7 message has no segments after split', 'structure_error', {
      rawText,
    });
  }

  // MSH 必须首段
  const mshLine = segments[0]!;
  if (!mshLine.startsWith('MSH' + HL7_FIELD_SEPARATOR)) {
    throw new Hl7ParseError(
      `First segment must be MSH but got: ${mshLine.slice(0, 8)}`,
      'structure_error',
      { firstSegmentPrefix: mshLine.slice(0, 8) }
    );
  }
  const msh = parseMSHSegment(mshLine);

  // 后续段：按段名前缀分发
  let pid: PIDSegment | null = null;
  let pv1: PV1Segment | null = null;
  let obr: OBRSegment | null = null;
  const obxSegments: OBXSegment[] = [];

  for (let i = 1; i < segments.length; i++) {
    const line = segments[i]!;
    const segName = line.slice(0, 3);
    try {
      switch (segName) {
        case 'PID':
          pid = parsePIDSegment(line);
          break;
        case 'PV1':
          pv1 = parsePV1Segment(line);
          break;
        case 'OBR':
          obr = parseOBRSegment(line);
          break;
        case 'OBX':
          obxSegments.push(parseOBXSegment(line));
          break;
        default:
          // 其他段（IN1/NTE/GT1 等）按需扩展；此处忽略
          break;
      }
    } catch (err) {
      if (err instanceof Hl7ParseError) {
        // 透传 + 携带段名/段体给上游
        throw new Hl7ParseError(
          `[${segName}] ${err.message}`,
          err.reason,
          { ...err.details, segmentName: segName, segmentBody: line }
        );
      }
      throw err;
    }
  }

  if (pid === null) {
    throw new Hl7ParseError('HL7 message missing required PID segment', 'data_error', {
      segmentNames: segments.map((s) => s.slice(0, 3)),
    });
  }
  if (obr === null) {
    throw new Hl7ParseError('HL7 message missing required OBR segment', 'data_error', {
      segmentNames: segments.map((s) => s.slice(0, 3)),
    });
  }

  const message: HL7Message = {
    msh,
    pid,
    pv1: pv1 ?? undefined,
    obr,
    obxSegments,
  };
  const finalCheck = hl7MessageSchema.safeParse(message);
  if (!finalCheck.success) {
    throw new Hl7ParseError(
      `HL7 message zod validation failed: ${finalCheck.error.issues
        .map((i) => i.message)
        .join('; ')}`,
      'structure_error',
      { zodIssues: finalCheck.error.issues, message }
    );
  }
  return finalCheck.data;
}

/** 占位导出避免被 tree-shake 误删 */
export const __parserModuleMarker = 'lab-device-sync/src/hl7/parser';
