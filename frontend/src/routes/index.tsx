import { Link } from '@tanstack/react-router';

/**
 * HomePage — 首页 / 电梯 pitch。
 * 用户进来一句话说明「这是什么 / 我下一步该去哪」。
 */
export function HomePage() {
  return (
    <main className="min-h-screen flex items-center justify-center px-6">
      <div className="max-w-2xl w-full bg-white shadow-sm rounded-2xl border border-slate-200 p-10">
        <h1 className="text-3xl font-semibold text-slate-900 mb-3">
          检验仪器数据同步系统
        </h1>
        <blockquote className="text-slate-600 italic mb-8 border-l-4 border-emerald-500 pl-4">
          登记一台 LIS 仪器 → 自动拉取 ASTM / HL7 报文 → 写 LIS 主库 → 危急值推护士站，
          中间每一次同步 run 都在仪表板可核对。
        </blockquote>

        <section className="grid grid-cols-2 gap-4 mb-8">
          <Link
            to="/dashboard"
            className="block rounded-xl border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 px-4 py-3 text-emerald-900 font-medium"
          >
            仪器同步看板
            <span className="block text-sm font-normal text-emerald-700 mt-1">
              在用 / 异常 / 按厂商三宫格
            </span>
          </Link>
          <Link
            to="/channels"
            className="block rounded-xl border border-sky-200 bg-sky-50 hover:bg-sky-100 px-4 py-3 text-sky-900 font-medium"
          >
            通道管理
            <span className="block text-sm font-normal text-sky-700 mt-1">
              登记一台仪器 / 探活 / 重置 / 删除
            </span>
          </Link>
          <Link
            to="/runs"
            className="block rounded-xl border border-violet-200 bg-violet-50 hover:bg-violet-100 px-4 py-3 text-violet-900 font-medium"
          >
            同步 run 流水
            <span className="block text-sm font-normal text-violet-700 mt-1">
              每次 run 的状态 / 原始报文预览 / 重试
            </span>
          </Link>
          <Link
            to="/subscriptions"
            className="block rounded-xl border border-amber-200 bg-amber-50 hover:bg-amber-100 px-4 py-3 text-amber-900 font-medium"
          >
            事件订阅
            <span className="block text-sm font-normal text-amber-700 mt-1">
              危急值等四类事件 → 护士站 / HIS webhook
            </span>
          </Link>
        </section>

        <p className="text-sm text-slate-500">
          仅供检验科与信息科内部使用 · 详见
          <Link to="/dashboard" className="text-emerald-700 underline ml-1">
            仪表板
          </Link>
        </p>
      </div>
    </main>
  );
}
