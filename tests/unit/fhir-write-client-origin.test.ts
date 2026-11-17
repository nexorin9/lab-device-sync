/**
 * tests/unit/fhir-write-client-origin.test.ts
 * T18 验收 —— FhirWriteClient URL origin 白名单校验（防 SSRF）。
 *
 * 覆盖维度（来自 task.json #18 proof）：
 *   - 白名单内 → 构造成功，baseUrl 为已校验的 URL 对象
 *   - 白名单外 → 构造阶段抛 FhirConfigError（fail-fast）
 *   - 空白名单/未配置 → 构造阶段抛 FhirConfigError
 *
 * 附加边界（不破坏 task 字段，提升稳健性）：
 *   - 非 http(s) scheme（file:// / gopher:// / ftp://）立即抛 FhirConfigError
 *   - 非法 URL → 抛 FhirConfigError
 *   - 拼写大小写不一致（origin 大小写不敏感严格匹配）
 *   - token 字段保留（构造后 getAuthorizationHeader 取到 Bearer + token）
 *   - getAllowedOrigins 返回入参副本（不可变更）
 *   - buildFhirWriteClientFromConfig 工厂 + cfg 注入 + cfg 缺失字段
 *   - 模块 marker 自检（防止 export 被误删仍绿）
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  FhirWriteClient,
  FhirError,
  FhirConfigError,
  FhirAuthError,
  FhirBadRequestError,
  FhirUnavailableError,
  validateWriteOrigin,
  buildFhirWriteClientFromConfig,
  __fhirWriteClientModuleMarker,
} from '../../src/fhir/write-client';

const FHIR_BASE = 'https://cdr.example-region.cn/fhir';
const FHIR_HOST = 'https://cdr.example-region.cn';
const TOKEN = 'test-fhir-write-token';

// ─── happy path：白名单内构造成功 ─────────────────────────────
describe('FhirWriteClient — 白名单内', () => {
  it('origin 在白名单 → 构造成功，baseUrl 为已校验的 URL 对象', () => {
    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: [FHIR_HOST],
    });
    expect(client.baseUrl).toBeInstanceOf(URL);
    expect(client.baseUrl.origin).toBe(FHIR_HOST);
    expect(client.baseUrl.pathname).toBe('/fhir');
    expect(client.baseUrl.protocol).toBe('https:');
  });

  it('token + allowedOrigins 在 client 上保留，不可变更', () => {
    const origins = [FHIR_HOST, 'https://cdr2.region.cn'];
    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: origins,
    });
    expect(client.getAuthorizationHeader()).toBe(`Bearer ${TOKEN}`);
    expect(client.getAllowedOrigins()).toEqual(origins);

    // 改原数组不应影响 client 持有的副本
    origins.push('https://evil.example.cn');
    expect(client.getAllowedOrigins()).toHaveLength(2);
  });

  it('origin 大小写不敏感（区域平台配置可能大写 HTTPS://）', () => {
    const client = new FhirWriteClient({
      baseUrl: 'HTTPS://CDR.EXAMPLE-REGION.CN/fhir',
      token: TOKEN,
      allowedOrigins: ['HTTPS://CDR.example-region.CN'], // 全部大写同样命中
    });
    expect(client.baseUrl.origin).toBe('https://cdr.example-region.cn');
  });

  it('多 origin 白名单 —— 任一命中即放行', () => {
    const origins = [
      'https://mpi.example-region.cn',
      FHIR_HOST,
      'https://cdr2.region.cn',
    ];
    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: origins,
    });
    expect(client.baseUrl.origin).toBe(FHIR_HOST);
  });

  it('trailing slash in 白名单 origin —— 容错', () => {
    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: [`${FHIR_HOST}/`], // 末尾多一个 /
    });
    expect(client.baseUrl.origin).toBe(FHIR_HOST);
  });
});

// ─── 白名单外 → 构造期抛 FhirConfigError ─────────────────────
describe('FhirWriteClient — 白名单外', () => {
  it('origin 不在白名单 → 构造期抛 FhirConfigError', () => {
    expect(() => {
      new FhirWriteClient({
        baseUrl: 'https://cdr.example-region.cn/fhir',
        token: TOKEN,
        allowedOrigins: ['https://cdr2.region.cn'],
      });
    }).toThrowError(FhirConfigError);
  });

  it('白名单外的 base URL（port 错误） → 抛 FhirConfigError，错误信息含 origin 与白名单', () => {
    expect(() => {
      new FhirWriteClient({
        baseUrl: 'https://cdr.example-region.cn:8443/fhir',
        token: TOKEN,
        allowedOrigins: [FHIR_HOST],
      });
    }).toThrowError(/origin.*不在白名单/i);
  });

  it('子串匹配不命中 —— example-region.cn 不等于 cdr.example-region.cn', () => {
    expect(() => {
      new FhirWriteClient({
        baseUrl: 'https://example-region.cn/fhir',
        token: TOKEN,
        allowedOrigins: [FHIR_HOST], // cdr.example-region.cn
      });
    }).toThrowError(FhirConfigError);
  });

  it('内网 IP 试图发包（10.x / 169.254.x） → 抛 FhirConfigError', () => {
    expect(() => {
      new FhirWriteClient({
        baseUrl: 'https://10.0.0.5/internal-api',
        token: TOKEN,
        allowedOrigins: [FHIR_HOST],
      });
    }).toThrowError(FhirConfigError);

    expect(() => {
      new FhirWriteClient({
        baseUrl: 'http://169.254.169.254/latest/meta-data/',
        token: TOKEN,
        allowedOrigins: [FHIR_HOST],
      });
    }).toThrowError(FhirConfigError);
  });
});

// ─── 空配置 / 缺关键字段 ────────────────────────────────────
describe('FhirWriteClient — 空配置/缺关键字段', () => {
  it('allowedOrigins 为空数组 → 抛 FhirConfigError', () => {
    expect(() => {
      new FhirWriteClient({
        baseUrl: FHIR_BASE,
        token: TOKEN,
        allowedOrigins: [],
      });
    }).toThrowError(/FHIR_ALLOWED_ORIGINS.*未配置|FHIR_ALLOWED_ORIGINS.*空/i);
  });

  it('allowedOrigins 为 undefined → 抛 FhirConfigError', () => {
    expect(() => {
      new FhirWriteClient({
        baseUrl: FHIR_BASE,
        token: TOKEN,
        // 故意传 undefined（强类型 TS 应禁止，但运行时仍可能发生）
        allowedOrigins: undefined as unknown as readonly string[],
      });
    }).toThrowError(FhirConfigError);
  });

  it('baseUrl 不是合法 URL → 抛 FhirConfigError', () => {
    expect(() => {
      new FhirWriteClient({
        baseUrl: 'not-a-url',
        token: TOKEN,
        allowedOrigins: [FHIR_HOST],
      });
    }).toThrowError(FhirConfigError);
  });

  it('baseUrl 为非 http(s) scheme（file://） → 立即抛 FhirConfigError', () => {
    expect(() => {
      new FhirWriteClient({
        baseUrl: 'file:///etc/passwd',
        token: TOKEN,
        allowedOrigins: [FHIR_HOST],
      });
    }).toThrowError(FhirConfigError);

    expect(() => {
      new FhirWriteClient({
        baseUrl: 'gopher://internal-api',
        token: TOKEN,
        allowedOrigins: [FHIR_HOST],
      });
    }).toThrowError(FhirConfigError);

    expect(() => {
      new FhirWriteClient({
        baseUrl: 'ftp://internal.ftp/',
        token: TOKEN,
        allowedOrigins: [FHIR_HOST],
      });
    }).toThrowError(FhirConfigError);

    expect(() => {
      new FhirWriteClient({
        baseUrl: 'ws://internal.ws:8080/',
        token: TOKEN,
        allowedOrigins: [FHIR_HOST],
      });
    }).toThrowError(FhirConfigError);
  });
});

// ─── 错误类层级（业务侧仅需 instanceof FhirConfigError 即可）──
describe('FhirWriteClient — 错误类层级', () => {
  it('FhirConfigError 同时是 FhirError 子类，含 baseUrl 字段', () => {
    let captured: unknown;
    try {
      new FhirWriteClient({
        baseUrl: 'https://evil.example.cn/fhir',
        token: TOKEN,
        allowedOrigins: [FHIR_HOST],
      });
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeInstanceOf(FhirConfigError);
    expect(captured).toBeInstanceOf(FhirError);
    if (captured instanceof FhirConfigError) {
      expect(captured.baseUrl).toBe('https://evil.example.cn/fhir');
      expect(captured.name).toBe('FhirConfigError');
    }
  });

  it('T19 占位错误类（AuthError / BadRequestError / UnavailableError）已 export', () => {
    const auth = new FhirAuthError('auth', 401, 'https://x');
    expect(auth).toBeInstanceOf(FhirError);
    expect(auth.status).toBe(401);

    const bad = new FhirBadRequestError('bad', 400, 'https://x');
    expect(bad).toBeInstanceOf(FhirError);
    expect(bad.status).toBe(400);

    const unavail = new FhirUnavailableError('unavail', 3, 503);
    expect(unavail).toBeInstanceOf(FhirError);
    expect(unavail.attempts).toBe(3);
    expect(unavail.lastStatus).toBe(503);
  });
});

// ─── validateWriteOrigin 导出函数直接测试 ────────────────────
describe('validateWriteOrigin — 直接调用', () => {
  it('合法 http URL 命中白名单 → 返回 URL 对象', () => {
    const result = validateWriteOrigin('http://cdr.example.cn/fhir', [
      'http://cdr.example.cn',
    ]);
    expect(result).toBeInstanceOf(URL);
    expect(result.origin).toBe('http://cdr.example.cn');
  });

  it('空白名单 → 抛 FhirConfigError', () => {
    expect(() => {
      validateWriteOrigin(FHIR_BASE, []);
    }).toThrowError(FhirConfigError);
  });

  it('非 http(s) scheme → 抛 FhirConfigError，message 含 scheme', () => {
    expect(() => {
      validateWriteOrigin('data:text/plain,test', [FHIR_HOST]);
    }).toThrowError(/scheme/i);
  });

  it('非法 URL → 抛 FhirConfigError（baseUrl 字段填回原值）', () => {
    try {
      validateWriteOrigin('not-a-url', [FHIR_HOST]);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(FhirConfigError);
      if (e instanceof FhirConfigError) {
        expect(e.baseUrl).toBe('not-a-url');
      }
    }
  });
});

// ─── 工厂：buildFhirWriteClientFromConfig ─────────────────────
describe('buildFhirWriteClientFromConfig — 工厂', () => {
  // 隔离 process.env，避免污染其它测试
  let originalEnv: Record<string, string | undefined>;
  beforeEach(() => {
    originalEnv = {
      REGIONAL_FHIR_BASE_URL: process.env.REGIONAL_FHIR_BASE_URL,
      REGIONAL_FHIR_TOKEN: process.env.REGIONAL_FHIR_TOKEN,
      FHIR_ALLOWED_ORIGINS: process.env.FHIR_ALLOWED_ORIGINS,
    };
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  });

  it('cfg 注入全部字段 → 构造成功', () => {
    const client = buildFhirWriteClientFromConfig({
      REGIONAL_FHIR_BASE_URL: FHIR_BASE,
      REGIONAL_FHIR_TOKEN: TOKEN,
      FHIR_ALLOWED_ORIGINS: FHIR_HOST,
    });
    expect(client.baseUrl.origin).toBe(FHIR_HOST);
    expect(client.getAuthorizationHeader()).toBe(`Bearer ${TOKEN}`);
  });

  it('cfg 逗号分隔多 origin → 全 split 命中', () => {
    const client = buildFhirWriteClientFromConfig({
      REGIONAL_FHIR_BASE_URL: FHIR_BASE,
      REGIONAL_FHIR_TOKEN: TOKEN,
      FHIR_ALLOWED_ORIGINS: `https://mpi.region.cn, ${FHIR_HOST},https://cdr2.region.cn`,
    });
    expect(client.getAllowedOrigins()).toEqual([
      'https://mpi.region.cn',
      'https://cdr.example-region.cn',
      'https://cdr2.region.cn',
    ]);
  });

  it('cfg 缺 REGIONAL_FHIR_BASE_URL → 抛 FhirConfigError', () => {
    expect(() => {
      buildFhirWriteClientFromConfig({
        REGIONAL_FHIR_TOKEN: TOKEN,
        FHIR_ALLOWED_ORIGINS: FHIR_HOST,
      });
    }).toThrowError(/REGIONAL_FHIR_BASE_URL.*未配置/);
  });

  it('cfg 缺 REGIONAL_FHIR_TOKEN → 抛 FhirConfigError', () => {
    expect(() => {
      buildFhirWriteClientFromConfig({
        REGIONAL_FHIR_BASE_URL: FHIR_BASE,
        FHIR_ALLOWED_ORIGINS: FHIR_HOST,
      });
    }).toThrowError(/REGIONAL_FHIR_TOKEN.*未配置/);
  });

  it('cfg 缺 FHIR_ALLOWED_ORIGINS → 抛 FhirConfigError', () => {
    expect(() => {
      buildFhirWriteClientFromConfig({
        REGIONAL_FHIR_BASE_URL: FHIR_BASE,
        REGIONAL_FHIR_TOKEN: TOKEN,
      });
    }).toThrowError(/FHIR_ALLOWED_ORIGINS.*未配置/);
  });

  it('空 cfg → fall back 到 process.env（清理 env 后抛 FhirConfigError）', () => {
    delete process.env.REGIONAL_FHIR_BASE_URL;
    delete process.env.REGIONAL_FHIR_TOKEN;
    delete process.env.FHIR_ALLOWED_ORIGINS;
    expect(() => {
      buildFhirWriteClientFromConfig();
    }).toThrowError(FhirConfigError);
  });

  it('cfg 中 baseUrl origin 不在白名单 → 抛 FhirConfigError', () => {
    expect(() => {
      buildFhirWriteClientFromConfig({
        REGIONAL_FHIR_BASE_URL: 'https://malicious.example.cn/fhir',
        REGIONAL_FHIR_TOKEN: TOKEN,
        FHIR_ALLOWED_ORIGINS: FHIR_HOST,
      });
    }).toThrowError(/origin.*不在白名单/);
  });
});

// ─── 模块完整性自检（防止 export 被误删仍绿）──────────────────
describe('__fhirWriteClientModuleMarker', () => {
  it('export 列表完整', () => {
    expect(__fhirWriteClientModuleMarker.name).toBe('fhir-write-client');
    expect(__fhirWriteClientModuleMarker.version).toBe('0.2.0');
    expect(__fhirWriteClientModuleMarker.exports).toContain('FhirError');
    expect(__fhirWriteClientModuleMarker.exports).toContain('FhirConfigError');
    expect(__fhirWriteClientModuleMarker.exports).toContain('FhirAuthError');
    expect(__fhirWriteClientModuleMarker.exports).toContain(
      'FhirBadRequestError'
    );
    expect(__fhirWriteClientModuleMarker.exports).toContain(
      'FhirUnavailableError'
    );
    expect(__fhirWriteClientModuleMarker.exports).toContain('validateWriteOrigin');
    expect(__fhirWriteClientModuleMarker.exports).toContain('FhirWriteClient');
    expect(__fhirWriteClientModuleMarker.exports).toContain(
      'buildFhirWriteClientFromConfig'
    );
    // T19 新增导出（post() 实现 + 类型契约）
    expect(__fhirWriteClientModuleMarker.exports).toContain('FhirWriteStatus');
    expect(__fhirWriteClientModuleMarker.exports).toContain('FhirWriteResult');
    expect(__fhirWriteClientModuleMarker.exports).toContain('FetchImpl');
    expect(__fhirWriteClientModuleMarker.exports).toContain(
      'FhirWriteClientEvent'
    );
    expect(__fhirWriteClientModuleMarker.exports).toContain(
      'FhirWriteClientSleepFn'
    );
  });
});
